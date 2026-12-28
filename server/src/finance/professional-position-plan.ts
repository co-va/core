import { ServiceUnavailableException } from '@nestjs/common';
import { requestProfessionalPositionPlan } from './professional-payment-plan';
type Row = Record<string,any>;
const text = (value:unknown)=>String(value??'');
const record = (value:unknown):Row => value&&typeof value==='object'&&!Array.isArray(value)?value as Row:{};
const rows = (value:unknown):Row[] => Array.isArray(value)?value.map(record):[];
const finite = (value:unknown) => {
  const num=Number(value);return Number.isFinite(num)?num:0;
};
const optional = (value:unknown) => value==null?null:finite(value);
const kind = (value:unknown) => /^[a-z-]{0,30}$/.test(text(value))?text(value):'other';
const route = (value:unknown) => /^[A-Z_]{1,60}$/.test(text(value))?text(value):'OTHER';
const fail = () => new ServiceUnavailableException('Professional не подтвердил распределение оплаты по позициям. Операция не записана.');
const parsed = (value:unknown) => { try { const x=JSON.parse(text(value));return Array.isArray(x)?x:null; }catch{return null;} };
function timestamp(value:unknown){
  if(!value)return '';
  const d=value instanceof Date?value:typeof value==='number'?new Date(value):new Date(text(value));
  return Number.isFinite(d.getTime())?d.toISOString():'';
}

class Codec {
  private maps = new Map<string,Map<string,string>>();
  private back = new Map<string,string>();
  private positionKeys = new Map<string,string>();

  ref(prefix:string,value:unknown) {
    const raw=text(value);if(!raw)return '';
    let map=this.maps.get(prefix);
    if(!map){map=new Map();this.maps.set(prefix,map);}
    let alias=map.get(raw);
    if(!alias){alias=prefix+String(map.size).padStart(6,'0');map.set(raw,alias);this.back.set(alias,raw);}
    return alias;
  }

  raw(value:unknown) {
    if(value==='')return '';
    if(value==='personal-account'||value==='Личный счёт')return value;
    const raw=typeof value==='string'?this.back.get(value):undefined;
    if(raw===undefined)throw fail();
    return raw;
  }

  source(kindValue:unknown,value:unknown) {
    return kindValue==='personal'&&value==='personal-account'?'personal-account':
      this.ref(kindValue==='deposit'?'d':kindValue==='wallet'?'w':'y',value);
  }

  partId(value:unknown) {
    const pair=parsed(value);
    if(pair&&pair.length===2&&typeof pair[0]==='string'&&pair[0]&&Number.isSafeInteger(pair[1])&&pair[1]>=0&&pair[1]<=999999){
      return JSON.stringify([this.ref('o',pair[0]),pair[1]]);
    }
    return this.ref('p',value);
  }

  rawPartId(value:unknown) {
    const pair=parsed(value);
    if(pair&&pair.length===2&&Number.isSafeInteger(pair[1])&&pair[1]>=0)return JSON.stringify([this.raw(pair[0]),pair[1]]);
    return this.raw(value);
  }

  positionKey(value:unknown,positionType:unknown) {
    const raw=text(value);if(!raw)return '';
    const triple=parsed(raw);
    const canonical=triple&&triple.length===3&&['procedure','product'].includes(triple[0])&&
      typeof triple[1]==='string'&&triple[1]&&Number.isSafeInteger(triple[2])&&triple[2]>=0&&triple[2]<=999999;
    const encoded=canonical
      ? JSON.stringify([triple[0],this.ref('i',triple[1]),triple[2]])
      : JSON.stringify([positionType==='product'?'product':'procedure',this.ref('n',raw),0]);
    if(!canonical)this.positionKeys.set(encoded,raw);
    return encoded;
  }

  rawPositionKey(value:unknown) {
    if(value==='')return '';
    if(typeof value==='string'&&this.positionKeys.has(value))return this.positionKeys.get(value)!;
    const triple=parsed(value);
    if(!triple||triple.length!==3||!['procedure','product'].includes(triple[0])||!Number.isSafeInteger(triple[2]))throw fail();
    return JSON.stringify([triple[0],this.raw(triple[1]),triple[2]]);
  }

  part(row:Row) {
    return { id:this.partId(row.id),originalPartId:this.partId(row.originalPartId),
      sourceKind:kind(row.sourceKind),sourceId:this.source(row.sourceKind,row.sourceId),sourceName:this.ref('n',row.sourceName),
      entryId:this.ref('e',row.entryId),component:kind(row.component),amount:finite(row.amount),
      positionKey:this.positionKey(row.positionKey,row.positionType),positionId:this.ref('i',row.positionId),
      positionName:this.ref('n',row.positionName),positionType:kind(row.positionType),route:route(row.route) };
  }

  decodePart(value:unknown) {
    const row=record(value);
    if(!row.id||!['wallet','deposit','personal'].includes(row.sourceKind)||!['position','tips'].includes(row.component)||
      !['product','procedure'].includes(row.positionType)||typeof row.amount!=='number'||!Number.isFinite(row.amount)||row.amount<=0)throw fail();
    const id=this.rawPartId(row.id);
    const result:Row={ id,sourceKind:row.sourceKind,sourceId:this.raw(row.sourceId),sourceName:this.raw(row.sourceName),
      entryId:this.raw(row.entryId),component:row.component,amount:row.amount,
      positionKey:this.rawPositionKey(row.positionKey),positionId:this.raw(row.positionId),positionName:this.raw(row.positionName),
      positionType:row.positionType,route:route(row.route) };
    if(row.originalPartId)result.originalPartId=this.rawPartId(row.originalPartId);
    if(row.depositComponents&&typeof row.depositComponents==='object')result.depositComponents=row.depositComponents;
    return result;
  }

  data(value:unknown) {
    const data=record(value),settlement=record(data.settlement);
    return {
      allocations:rows(data.allocations).map(row=>({walletId:this.ref('w',row.walletId)})),
      depositAllocations:rows(data.depositAllocations).map(row=>({
        depositId:this.ref('d',row.depositId||row.sourceId||row.id),amount:finite(row.amount),name:this.ref('n',row.name||row.label),
        principalAmount:optional(row.principalAmount),benefitAmount:optional(row.benefitAmount),
      })),
      serviceAmount:finite(data.serviceAmount), tips:finite(data.tips),
      personalAccountAmount:finite(data.personalAccountAmount),personalAccountRestored:finite(data.personalAccountRestored),
      paymentTiming:kind(data.paymentTiming),
      ...(data.recordProcedureCorrection===true?{recordProcedureCorrection:true}:{}),
      settlement:{pricePercentTotal:finite(settlement.pricePercentTotal),items:rows(settlement.items).map(row=>{
        const id=row.sourceId||row.id;
        return {sourceType:kind(row.sourceType||'procedure'),sourceId:this.ref('i',id),
          name:this.ref(id?'n':'i',row.name),planAmount:optional(row.planAmount)};
      })},
      positionMovements:Array.isArray(data.positionMovements)?rows(data.positionMovements).map(row=>this.part(row)):null,
      depositDiscount:{depositId:this.ref('d',record(data.depositDiscount).depositId)},
      priceCondition:{depositId:this.ref('d',record(data.priceCondition).depositId),programType:kind(record(data.priceCondition).programType)},
    };
  }
}

async function planPositionScope(operations:Row[],ledger:Row[],lastId='') {
  const codec=new Codec();
  operations.map(row=>text(row.id)).sort((a,b)=>a.localeCompare(b)).forEach(id=>codec.ref('z',id));
  const result=await requestProfessionalPositionPlan('position-movements',{
    operations:operations.map(row=>({id:codec.ref('z',row.id),operationId:codec.ref('o',row.operationId),
      originalOperationId:codec.ref('o',row.originalOperationId),sourceType:codec.ref('x',row.sourceType),
      sourceId:codec.ref('y',row.sourceId),occurredAt:timestamp(row.occurredAt),createdAt:timestamp(row.createdAt),
      status:kind(row.status),kind:kind(row.kind),data:codec.data(row.data)})),
    ledger:ledger.map(row=>({financeOperationId:codec.ref('z',row.financeOperationId),entryId:codec.ref('e',row.entryId),
      walletId:codec.ref('w',row.walletId),direction:['IN','OUT'].includes(row.direction)?row.direction:'other',
      economicType:route(row.economicType),amount:finite(row.amount),
      data:{walletName:codec.ref('n',record(row.data).walletName),component:kind(record(row.data).component)}})),
    lastId:codec.ref('z',lastId),
  });
  if(!Array.isArray(result.positions))throw fail();
  const expected=new Set(operations.filter(row=>['payment','refund'].includes(row.kind)).map(row=>text(row.operationId)));
  const map=new Map<string,Row[]|null>();
  for(const entry of result.positions){
    if(!Array.isArray(entry)||entry.length!==2)throw fail();
    const id=codec.raw(entry[0]);if(!expected.delete(id))throw fail();
    if(entry[1]!==null&&!Array.isArray(entry[1]))throw fail();
    map.set(id,entry[1]===null?null:entry[1].map((row:unknown)=>codec.decodePart(row)));
  }
  if(expected.size)throw fail();
  return map;
}

export async function planProfessionalDepositPositionDetails(parts:Row[],data:Row,movementKind:string,accounting:Row[]): Promise<Row[]> {
  if(!parts.some(row=>row.sourceKind==='deposit'))return parts;
  const codec=new Codec();
  const result=await requestProfessionalPositionPlan('position-deposit-details',{
    parts:parts.map(row=>codec.part(row)),data:codec.data(data),kind:kind(movementKind),
    accounting:accounting.map(row=>({
      depositId:codec.ref('d',row.depositId),confirmed:row.confirmed===true,
      ...Object.fromEntries(['netAmount','realDelta','benefitDelta','grossAmount','benefitGranted','benefitReversed','benefitUsed','benefitRestored']
        .map(key=>[key,optional(row[key])])),
    })),
  });
  if(!Array.isArray(result.parts)||result.parts.length!==parts.length)throw fail();
  return result.parts.map((value,i)=>{
    const part=codec.decodePart(value),original=parts[i];
    if(part.id!==original.id||part.amount!==original.amount||part.positionKey!==original.positionKey)throw fail();
    const { depositComponents, ...originalWithoutDetails }=original;
    return {...originalWithoutDetails,...(part.depositComponents?{depositComponents:part.depositComponents}:{})};
  });
}

export async function planProfessionalPositionMovements(operations:Row[],ledger:Row[],lastId='') {
  const groups=new Map<string,Row[]>();
  const entries=new Map<string,Row[]>();
  for(const entry of ledger){
    const id=text(entry.financeOperationId),set=entries.get(id)??[];
    set.push(entry);entries.set(id,set);
  }
  for(const row of operations){
    if(!['payment','refund'].includes(row.kind))continue;
    const key=JSON.stringify([text(row.sourceType),text(row.sourceId)]),group=groups.get(key)??[];
    group.push(row);groups.set(key,group);
  }
  const combined=new Map<string,Row[]|null>(),scopes=[...groups.values()];
  for(let offset=0;offset<scopes.length;offset+=6){
    const chunk=await Promise.all(scopes.slice(offset,offset+6).map(group=>
      planPositionScope(group,group.flatMap(row=>entries.get(text(row.id))??[]),lastId)));
    for(const result of chunk)for(const [id,parts] of result)combined.set(id,parts);
  }
  return combined;
}
