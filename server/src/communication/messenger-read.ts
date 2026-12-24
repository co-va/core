import {communicationCanRead} from './communication-account-owner';
import { PrismaService } from '../prisma.service';

export type MessengerUnreadDirection = 'inbound' | 'outbound';

export async function markMessengerConversationRead(
  prisma: PrismaService,
  tenantId: string,
  conversationId: string,
  direction: MessengerUnreadDirection,
  accountId?:string,
) {
  const readCount = await prisma.$executeRaw`
    UPDATE "CommunicationMessage" m
    SET "readAt" = CURRENT_TIMESTAMP,
        "deliveredAt" = COALESCE("deliveredAt", CURRENT_TIMESTAMP),
        "status" = 'read'
    WHERE "tenantId" = ${tenantId}
      AND "conversationId" = ${conversationId}
      AND "purpose" = 'DIRECT'
      AND "channel" IN ('IN_APP','PUSH')
      AND "direction" = ${direction}
      AND "readAt" IS NULL
      AND "failedAt" IS NULL
      AND (${!accountId} OR EXISTS(SELECT 1 FROM "MessengerConversation" c WHERE c.id=m."conversationId"
        AND (c."type"<>'DIRECT' OR ${communicationCanRead('m',accountId||'')})))
  `;

  return { readCount: Math.max(0, Number(readCount || 0)) };
}
