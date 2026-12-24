import {BadRequestException} from '@nestjs/common';
import type {BusinessStateService} from '../business-state/business-state.service';
import type {PrismaService} from '../prisma.service';
import {Prisma} from '@prisma/client';

export function communicationOwner(alias:'m'|'c') {
  const tbl=alias==='m'?Prisma.raw('m'):Prisma.raw('c');
  return Prisma.sql`CASE WHEN ${tbl}."recipientResolved" THEN ${tbl}."accountId" ELSE COALESCE(${tbl}."accountId",communication_legacy_account_id(
    ${tbl}."tenantId",${tbl}."personPhone",${tbl}."uei",${tbl}."createdAt")) END`;
}
export function communicationCanRead(alias:'m'|'c',accountId:string) {
  const tbl=alias==='m'?Prisma.raw('m'):Prisma.raw('c');
  return Prisma.sql`communication_account_can_read(${tbl}."tenantId",${communicationOwner(alias)},${tbl}."uei",${accountId})`;
}
export async function bindStableLegacyCommunicationInTx(tx:Prisma.TransactionClient,accountId:string,phone:string) {
  if(!phone)return;
  await tx.$executeRaw`UPDATE "CommunicationMessage" m SET "accountId"=${accountId},"recipientResolved"=TRUE
    WHERE m."accountId" IS NULL AND m."purpose"='DIRECT' AND m."personPhone"=${phone}
      AND ${communicationOwner('m')}=${accountId}`;
  await tx.$executeRaw`UPDATE "MessengerConversation" c SET "accountId"=${accountId},"recipientResolved"=TRUE
    WHERE c."accountId" IS NULL AND c."type"='DIRECT' AND c."personPhone"=${phone}
      AND ${communicationOwner('c')}=${accountId}
      AND NOT EXISTS (SELECT 1 FROM "MessengerConversation" existing WHERE existing."tenantId"=c."tenantId"
        AND existing."accountId"=${accountId} AND existing."uei"=c."uei" AND existing."type"='DIRECT')`;
}

function text(value:unknown){return String(value??'').trim();}
function objectValue(value:unknown):Record<string,unknown>{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}
function canonicalPhone(value:unknown){const digits=text(value).replace(/\D/g,'');if(digits.length===10)return '7'+digits;if(digits.length===11&&digits.startsWith('8'))return '7'+digits.slice(1);return digits;}
export async function resolveDirectAccount(prisma:PrismaService,businessState:BusinessStateService,tenantId:string,phoneValue:unknown,ueiValue:unknown) {
    const phone=canonicalPhone(phoneValue),uei=text(ueiValue)==='0000'?'':text(ueiValue);
    const ids=await businessState.accountIdsForIdentity(tenantId,uei?'':phone,uei);
    if(ids.length) {
      const active=await prisma.account.findMany({where:{id:{in:ids}}});
      const valid=active.filter(row=>!text(objectValue(row.profileData).deletedAt));
      if(uei) {
        const exact:string[]=[];
        for(const row of valid) {
          const identity=await businessState.bookingIdentityForAccount(tenantId,row.id);
          if(identity?.uei===uei)exact.push(row.id);
        }
        if(exact.length) {
          const matched=valid.filter(row=>exact.includes(row.id)&&canonicalPhone(row.phone)===phone);
          if(matched.length===1)return matched[0].id;
          if(!phone&&exact.length===1)return exact[0];
          if(phone&&matched.length===0)throw new BadRequestException('Номер не соответствует выбранному аккаунту контакта');
          throw new BadRequestException('Выберите конкретный аккаунт контакта');
        }
        throw new BadRequestException('Связь клиента с диалогом изменена');
      }
      const matched=valid.filter(row=>canonicalPhone(row.phone)===phone);
      if(matched.length===1)return matched[0].id;
      throw new BadRequestException('Контакт связан с другим аккаунтом или неоднозначен');
    }
    if(uei||!phone)return '';
    const contact=await prisma.accountContact.findUnique({where:{type_value:{type:'PHONE',value:phone}},
      include:{account:true}});
    return contact?.isPrimary && canonicalPhone(contact.account.phone)===phone &&
      !text(objectValue(contact.account.profileData).deletedAt)?contact.account.id:'';
  }


export async function verifiedDirectEmailOwner(prisma:PrismaService,businessState:BusinessStateService,tenantId:string,phone:unknown,uei:unknown,address:unknown) {
  const email=text(address).toLowerCase();
  if(!email)return '';
  const rows=await prisma.$queryRaw<Array<{id:string}>>`SELECT a.id FROM "Account" a
    JOIN "AccountContact" c ON c."accountId"=a.id AND c."type"='EMAIL' AND c."isPrimary" AND c."value"=${email}
    WHERE LOWER(a."email")=${email} AND a."emailVerifiedAt" IS NOT NULL AND COALESCE(a."profileData"->>'deletedAt','')=''`;
  if(rows.length!==1)return '';
  const selected=await resolveDirectAccount(prisma,businessState,tenantId,phone,uei);
  if(selected===rows[0].id)return selected;
  return '';
}

/** Only an email actually sent to this verified account belongs in its
 * unified history. Old phone-derived ownership alone is not email proof. */
export function communicationEmailCanRead(accountId:string|Prisma.Sql) {
  return Prisma.sql`m."channel"='EMAIL' AND m."direction"='outbound' AND m."purpose"='DIRECT'
    AND m."accountId"=${accountId} AND m."recipientResolved" AND m."externalThreadId"<>''
    AND m."status" IN ('sent','delivered','read') AND (
      EXISTS(SELECT 1 FROM "_prisma_migrations" x WHERE x.migration_name='20261222173300_direct_communication_account_owner'
        AND x.rolled_back_at IS NULL AND (x.finished_at AT TIME ZONE 'UTC')<=m."createdAt")
      OR EXISTS(SELECT 1 FROM "Account" a JOIN "AccountContact" p ON p."accountId"=a.id
        WHERE a.id=m."accountId" AND p."type"='EMAIL' AND p."isPrimary" AND LOWER(p."value")=LOWER(m."externalThreadId")
          AND LOWER(a.email)=LOWER(m."externalThreadId") AND a."emailVerifiedAt"<=m."createdAt" AND a."createdAt"<=m."createdAt"
          AND EXISTS(SELECT 1 FROM "_prisma_migrations" x WHERE x.migration_name='20261106233000_account_owned_history'
            AND x.rolled_back_at IS NULL AND (x.finished_at AT TIME ZONE 'UTC')<=m."createdAt")
          AND NOT EXISTS(SELECT 1 FROM "AccountHistoryEvent" h WHERE h."accountId"=a.id AND h."entityType"='account'
            AND h."occurredAt">=m."createdAt" AND h."data"->'changedFields' ? 'email'))
    )`;
}
