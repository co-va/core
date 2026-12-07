import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { InventoryService } from '../inventory/inventory.service';
import type { PrismaService } from '../prisma.service';
import {syncPersonalAccountDebt} from '../loyalty/personal-account-state';

type Db=PrismaService|Prisma.TransactionClient;
type Obj=Record<string,unknown>;
const obj=(v:unknown):Obj=>v&&typeof v==='object'&&!Array.isArray(v)?v as Obj:{};
const arr=(v:unknown):unknown[]=>Array.isArray(v)?v:[];
const text=(v:unknown)=>typeof v==='string'?v.trim():'';
const json=(v:unknown)=>v as Prisma.InputJsonValue;

function cents(v:unknown){
  if(typeof v!=='number'||!Number.isFinite(v)||v<0||!Number.isSafeInteger(Math.round(v*100))||
     Math.abs(v*100-Math.round(v*100))>1e-5)throw new Error('INVALID_PAYMENT_FACTS');
  return Math.round(v*100);
}
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const snapshotWhere=(tenantId:string,recordId:string)=>({tenantId,sourceType:'record',sourceId:recordId});

/** Reads persisted facts only. Professional interprets dates, prices, programme
 * eligibility, wallet allocation and settlement; Core supplies one revision. */
export async function readProfessionalJournalCashFacts(db:Db,tenantId:string,recordId:string){
  const record=await db.record.findUnique({where:{tenantId_recordId:{tenantId,recordId}}});
  if(!record)return null;
  const raw=obj(record.data),recordPerson=obj(raw.person);
  const personKey=text(recordPerson.key)||text(recordPerson.personKey)||text(recordPerson.id);
  if(!personKey)return null;
  const source=snapshotWhere(tenantId,recordId);
  const workplaceKey=text(raw.workplaceId);
  const [settlement,payments,auxiliary,programs,workplace,person,recordEvents,debts]=await Promise.all([
    db.financeSettlement.findUnique({where:{tenantId_sourceType_sourceId:source}}),
    db.financeOperation.findMany({where:{...source,kind:{in:['payment','refund']}},orderBy:{operationId:'asc'},
      select:{operationId:true,kind:true,status:true,originalOperationId:true,updatedAt:true,data:true}}),
    db.businessAuxiliaryState.findUnique({where:{tenantId}}),
    db.loyaltyDepositInstance.findMany({where:{tenantId,personKey},orderBy:{depositId:'asc'},
      select:{depositId:true,status:true,terms:true,updatedAt:true}}),
    workplaceKey?db.workplace.findUnique({where:{tenantId_key:{tenantId,key:workplaceKey}}}):null,
    db.person.findUnique({where:{tenantId_key:{tenantId,key:personKey}}}),
    db.recordEvent.findMany({where:{tenantId,recordId},orderBy:{id:'asc'},select:{id:true,data:true}}),
    db.$queryRaw<Array<{id:string;updatedAt:Date}>>`SELECT id, "updatedAt" FROM "LoyaltyPersonalAccountDebt"
      WHERE "tenantId"=${tenantId} AND "sourceType"='record' AND "sourceId"=${recordId}`,
  ]);
  const aux=obj(auxiliary?.data);
  return {
    version:hash({record:record.updatedAt,settlement:settlement?.updatedAt,payments:payments.map(p=>[p.operationId,p.updatedAt]),
      walletState:auxiliary?.updatedAt,programs:programs.map(p=>[p.depositId,p.updatedAt]),workplace,person:person?.updatedAt,recordEvents,debt:debts[0]}),
    record:{...raw,id:recordId,person:{...recordPerson,key:personKey}},
    settlement:settlement?.data??null,payments,programs,workplace,timeZone:workplace?.timeZone??null,
    wallets:arr(aux.wallets),deletedWalletIds:arr(aux.walletDeletedIds),personData:person?.data??null,recordEvents,debt:debts[0]??null,
  };
}

function checkWrites(plan:Obj,kind:'payment'|'refund'){
  const entries=arr(plan.entries).map(obj),data=obj(plan.data),settlement=obj(plan.settlement);
  const entryIds=new Set<string>();
  if(!entries.length||entries.length>40||!Array.isArray(settlement.items)||!settlement.items.length)throw new Error('INVALID_PAYMENT_FACTS');
  if(kind==='payment'&&!['prepayment','settlement'].includes(text(data.paymentTiming)))
    throw new Error('INVALID_PAYMENT_FACTS');
  const serviceType=kind==='refund'?'SERVICE_REFUND':
    data.paymentTiming==='prepayment'?'SERVICE_PREPAYMENT':'SERVICE_REVENUE';
  let service=0,tips=0;
  for(const entry of entries){
    const id=text(entry.entryId),walletId=text(entry.walletId),amount=cents(entry.amount);
    const component=text(entry.component);
    if(!id||entryIds.has(id)||!walletId||!amount||entry.direction!==(kind==='refund'?'OUT':'IN'))throw new Error('INVALID_PAYMENT_FACTS');
    if(component==='service'&&entry.economicType===serviceType)service+=amount;
    else if(component==='tips'&&entry.economicType===(kind==='refund'?'TIPS_REFUND':'TIPS'))tips+=amount;
    else throw new Error('INVALID_PAYMENT_FACTS');
    entryIds.add(id);
  }
  if(service!==cents(data.serviceAmount)||tips!==cents(data.tips)||service+tips!==cents(data.total))
    throw new Error('INVALID_PAYMENT_FACTS');
  return {entries,data,settlement};
}

/** Storage only: scope, immutable snapshot, balanced facts and one transaction.
 * Called only by the authenticated Professional service, never from browser data. */
export async function persistProfessionalJournalCashFacts(db:PrismaService,tenantId:string,recordId:string,payload:unknown,inventory?:InventoryService){
  const plan=obj(payload),requestId=text(plan.requestId),operationId=text(plan.operationId),version=text(plan.version);
  const occurredAt=new Date(text(plan.occurredAt));
  const intent=text(plan.intent),kind=plan.kind==='refund'?'refund':'payment';
  const originalOperationId=kind==='refund'?text(plan.originalOperationId):'';
  if(plan.recordId!==recordId||!tenantId||!recordId||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{9,127}$/.test(requestId)||!/^(professional-cash|professional-cash-refund):[a-f0-9]{64}$/.test(operationId)||
    (kind==='refund'&&(!originalOperationId||!operationId.startsWith('professional-cash-refund:')))||
    (kind==='payment'&&!operationId.startsWith('professional-cash:'))||
    !/^[a-f0-9]{64}$/.test(version)||!/^[a-f0-9]{64}$/.test(intent)||!Number.isFinite(occurredAt.getTime()))throw new Error('INVALID_PAYMENT_FACTS');
  const {entries,data,settlement}=checkWrites(plan,kind);
  const due=cents(plan.dueAfter??0)/100;
  const debt=obj(obj(plan.effects).debt);
  const stockPlan=plan.stockPlan;
  if(stockPlan!=null&&(kind!=='payment'||!inventory))throw new Error('INVALID_PAYMENT_FACTS');
  const entryDigest=hash({recordId,operationId,kind,originalOperationId,requestId,occurredAt,entries,settlement,data,due,debt,stockPlan});
  return db.$transaction(async tx=>{
    await tx.$queryRaw`SELECT id FROM "BusinessRecord" WHERE "tenantId"=${tenantId} AND "recordId"=${recordId} FOR UPDATE`;
    const receipt=await tx.financeOperation.findUnique({where:{tenantId_operationId:{tenantId,operationId}}});
    if(receipt){
      const recorded=obj(obj(receipt.data).professionalWrite);
      if(receipt.sourceType!=='record'||receipt.sourceId!==recordId||receipt.kind!==kind||receipt.originalOperationId!==originalOperationId||recorded.requestId!==requestId||recorded.intent!==intent)
        throw new Error('PAYMENT_REQUEST_CONFLICT');
      return {operationId,replayed:true,due:cents(recorded.due??0)/100};
    }
    const current=await readProfessionalJournalCashFacts(tx,tenantId,recordId);
    if(!current||current.version!==version)throw new Error('PAYMENT_FACTS_CHANGED');
    const source=snapshotWhere(tenantId,recordId);
    if(kind==='refund'&&!current.payments.some(row=>row.kind==='payment'&&row.status==='completed'&&row.operationId===originalOperationId))
      throw new Error('PAYMENT_FACTS_CHANGED');
    // The following writes share the payment's transaction. The stock writer
    // verifies its version before these new finance rows alter the snapshot.
    if(stockPlan!=null&&inventory)await inventory.persistProfessionalRecordStockPlanInTx(tx,tenantId,recordId,[],stockPlan);
    if(kind==='payment')await tx.financeSettlement.upsert({where:{tenantId_sourceType_sourceId:source},
      create:{...source,data:json(settlement)},update:{data:json(settlement)}});
    const written=await tx.financeOperation.create({
      data:{...source,operationId,kind,originalOperationId,occurredAt,
        data:json({...data,professionalWrite:{requestId,entitlement:'journal-cash',entryDigest,intent,due}})},
    });
    await tx.financeLedgerEntry.createMany({data:entries.map(entry=>({
      ...source,financeOperationId:written.id,entryId:text(entry.entryId),walletId:text(entry.walletId),
      amount:cents(entry.amount)/100,direction:text(entry.direction),economicType:text(entry.economicType),occurredAt,
      data:json({component:entry.component,walletName:entry.walletName}),
    }))});
    if(Object.keys(debt).length){
      if(text(debt.personKey)!==text(obj(current.record.person).key)||cents(debt.outstandingAmount)!==cents(due))
        throw new Error('INVALID_PAYMENT_FACTS');
      await syncPersonalAccountDebt(tx,{tenantId,personKey:text(debt.personKey),sourceType:'record',sourceId:recordId,
        occurredAt,outstandingAmount:due,data:{settlement,workplace:data.workplace,...(kind==='refund'?{refundOperationId:operationId}:{paymentOperationId:operationId})}});
    }
    return {operationId,replayed:false,due};
  },{isolationLevel:'Serializable'});
}
