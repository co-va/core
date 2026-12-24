import {Prisma} from '@prisma/client';
import {communicationCanRead} from './communication-account-owner';
import { PrismaService } from '../prisma.service';

export type MessengerUnreadDirection = 'inbound' | 'outbound';
type ReadMessage = {id:string;readAt:Date;deliveredAt:Date;status:string};

async function markDirectRead(prisma:PrismaService,tenantId:string,scope:Prisma.Sql,direction:MessengerUnreadDirection,accountId?:string,legacyExternal=false) {
  return prisma.$queryRaw<ReadMessage[]>`
    UPDATE "CommunicationMessage" m
    SET "readAt"=CURRENT_TIMESTAMP,"deliveredAt"=COALESCE(m."deliveredAt",CURRENT_TIMESTAMP),"status"='read'
    WHERE m."tenantId"=${tenantId} AND ${scope}
      AND m."purpose"='DIRECT' AND (m."channel" IN ('IN_APP','PUSH') OR (${legacyExternal} AND m."channel"='TELEGRAM'))
      AND m."direction"=${direction} AND m."readAt" IS NULL AND m."failedAt" IS NULL AND m."status"<>'failed'
      AND (${!accountId} OR EXISTS(SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId"
        AND (c."type"<>'DIRECT' OR ${communicationCanRead('m',accountId||'')})))
    RETURNING m.id,m."readAt",m."deliveredAt",m."status"
  `;
}

export async function markMessengerConversationRead(prisma:PrismaService,tenantId:string,conversationId:string,direction:MessengerUnreadDirection,accountId?:string){
  const read=await markDirectRead(prisma,tenantId,Prisma.sql`m."conversationId"=${conversationId}
    AND EXISTS(SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId" AND c."tenantId"=m."tenantId"
      AND (c."type"<>'DIRECT' OR (c."accountId" IS NOT NULL AND m."accountId"=c."accountId" AND m."recipientResolved"
        AND (${!accountId} OR c."accountId"=${accountId||''}))))`,direction,accountId);
  return {readCount:read.length};
}

// Professional's existing history route may contain service notices and
// external channels. Acknowledge only actual inbound direct messages returned; Telegram read is local to the professional, not an external receipt.
export async function markLegacyThreadRead(prisma:PrismaService,tenantId:string,ids:string[]){
  if(!ids.length)return [];
  return markDirectRead(prisma,tenantId,Prisma.sql`m.id IN (${Prisma.join(ids)})`,'inbound',undefined,true);
}
