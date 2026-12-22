import { PrismaService } from '../prisma.service';

export type ExternalDeliveryChannel = 'EMAIL' | 'PUSH' | 'TELEGRAM';

// A claim is never recycled: a process can die after the provider accepts the
// message but before it commits the acknowledgement. Replaying could duplicate it.
export async function claimExternalDelivery(prisma: PrismaService, tenantId: string, deliveryId: string, channel: ExternalDeliveryChannel) {
  return (await prisma.$executeRaw`
    UPDATE "NotificationDelivery"
    SET "status" = 'processing', "processingAt" = CURRENT_TIMESTAMP
    WHERE "tenantId" = ${tenantId} AND "id" = ${deliveryId} AND "channel" = ${channel}
      AND "status" = 'created'
  `) === 1;
}

// All three transports have bounded send timeouts. A delayed or dead worker
// becomes unconfirmed after two minutes, never eligible for a second send.
export async function expireExternalDeliveryClaims(prisma: PrismaService, tenantId: string, channel: ExternalDeliveryChannel) {
  await prisma.$executeRaw`
    UPDATE "NotificationDelivery"
    SET "status" = 'unknown', "error" = 'DELIVERY_RESULT_UNCONFIRMED'
    WHERE "tenantId" = ${tenantId} AND "channel" = ${channel} AND "status" = 'processing'
      AND "processingAt" < CURRENT_TIMESTAMP - INTERVAL '2 minutes'
  `;
}

export async function markExternalDeliveryUnknown(prisma: PrismaService, tenantId: string, deliveryId: string, channel: ExternalDeliveryChannel) {
  await prisma.$executeRaw`
    UPDATE "NotificationDelivery"
    SET "status" = 'unknown', "error" = 'DELIVERY_RESULT_UNCONFIRMED'
    WHERE "tenantId" = ${tenantId} AND "id" = ${deliveryId} AND "channel" = ${channel}
      AND "status" = 'processing'
  `;
}

export async function settleExternalDelivery(prisma: PrismaService, tenantId: string, deliveryId: string,
  channel: ExternalDeliveryChannel, status: 'sent' | 'failed', now: Date, message = '') {
  // A positive/negative provider acknowledgement arriving after the safe window
  // is still exact. It may settle the same claim, never downgrade delivered/read.
  return (await prisma.$executeRaw`
    UPDATE "NotificationDelivery"
    SET "status" = ${status},
      "sentAt" = CASE WHEN ${status} = 'sent' THEN ${now} ELSE "sentAt" END,
      "failedAt" = CASE WHEN ${status} = 'failed' THEN ${now} ELSE NULL END,
      "error" = ${message.slice(0, 2000)}
    WHERE "tenantId" = ${tenantId} AND "id" = ${deliveryId} AND "channel" = ${channel}
      AND "processingAt" IS NOT NULL AND "status" IN ('processing','unknown')
  `) === 1;
}

export async function skipExternalDelivery(prisma:PrismaService,tenantId:string,deliveryId:string,channel:ExternalDeliveryChannel,
  reason:'RECIPIENT_CHANGED'|'CHANNEL_NOT_ALLOWED'|'PUSH_SUBSCRIPTION_REQUIRED'|'EMAIL_NOT_VERIFIED'|'SOURCE_DELETED') {
  return (await prisma.$executeRaw`
    UPDATE "NotificationDelivery" SET "status"='skipped',"error"=${reason}
    WHERE "tenantId"=${tenantId} AND "id"=${deliveryId} AND "channel"=${channel} AND "status"='processing'
  `)===1;
}

// Only before any transport call, when permission/recipient lookup itself fails.
export async function releaseUnsentExternalClaim(prisma:PrismaService,tenantId:string,deliveryId:string,channel:ExternalDeliveryChannel) {
  await prisma.$executeRaw`
    UPDATE "NotificationDelivery" SET "status"='created',"processingAt"=NULL
    WHERE "tenantId"=${tenantId} AND "id"=${deliveryId} AND "channel"=${channel} AND "status"='processing'
  `;
}
