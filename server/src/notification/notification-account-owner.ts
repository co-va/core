import { Prisma } from '@prisma/client';

// Fixed internal SQL aliases, never caller supplied.
export function notificationAccountOwner(alias: 'n'|'other') {
  const tbl=alias==='n'?Prisma.raw('n'):Prisma.raw('other');
  return Prisma.sql`COALESCE(${tbl}."accountId",notification_legacy_account_id(
    ${tbl}."tenantId",${tbl}."id",${tbl}."personPhone",${tbl}."createdAt"))`;
}

// Preserve proven old ownership before an edit replaces the old contact row.
export async function bindStableLegacyNotificationsInTx(tx: Prisma.TransactionClient, accountId:string, personPhone:string) {
  if(!personPhone)return;
  await tx.$executeRaw`
    UPDATE "Notification" n SET "accountId"=${accountId}
    WHERE n."accountId" IS NULL AND n."personPhone"=${personPhone}
      AND notification_legacy_account_id(n."tenantId",n."id",n."personPhone",n."createdAt")=${accountId}
  `;
}

/** A queued, not-yet-attempted delivery must not reference a deleted
 * current appointment/payment. Existing sent history and the explicit
 * booking.deleted event are historical facts, not active sources. */
export function notificationSourceGone(alias:'n') {
  const tbl=alias==='n'?Prisma.raw('n'):Prisma.raw('n');
  return Prisma.sql`(
    (${tbl}."entityType"='record' AND COALESCE(${tbl}."entityId",'')<>'' AND ${tbl}."type"<>'booking.deleted'
      AND NOT EXISTS(SELECT 1 FROM "BusinessRecord" r WHERE r."tenantId"=${tbl}."tenantId" AND r."recordId"=${tbl}."entityId"))
    OR (${tbl}."entityType"='preliminary-booking' AND NOT EXISTS(SELECT 1 FROM "PreliminaryBooking" p WHERE p."tenantId"=${tbl}."tenantId" AND p.id=${tbl}."entityId" AND p."convertedAt" IS NULL AND p."snapshot"->>'deletedAt' IS NULL))
    OR (${tbl}."entityType"='finance-operation' AND COALESCE(${tbl}."entityId",'')<>''
      AND NOT EXISTS(SELECT 1 FROM "FinanceOperation" f WHERE f."tenantId"=${tbl}."tenantId" AND f."operationId"=${tbl}."entityId"))
    OR (${tbl}."entityType"=\'chat-message\' AND NOT EXISTS(SELECT 1 FROM "CommunicationMessage" m
      WHERE m."tenantId"=${tbl}."tenantId" AND m.id=${tbl}."entityId" AND m."accountId"=${tbl}."accountId"
        AND m."direction"=\'outbound\' AND m."purpose"=\'DIRECT\' AND m."deletedAt" IS NULL))
  )`;
}

/** Existing record notices plus active preliminary requests. Both the
 * Account feed and background Push badge use the identical scope. A direct
 * preliminary organizer is supported without granting access to tenant data. */
export function accountAppointmentNoticeScope(accountId:string) {
  return Prisma.sql`(
    (n."entityType"='record' AND EXISTS (
      SELECT 1 FROM "AccountTenantLink" link
      WHERE link."accountId"=${accountId} AND link."tenantId"=n."tenantId"
    ))
    OR (n."entityType"='preliminary-booking'
      AND n."type" IN ('booking.preliminary-created','booking.preliminary-dates-opened')
      AND EXISTS (
        SELECT 1 FROM "PreliminaryBooking" p
        WHERE p."tenantId"=n."tenantId" AND p.id=n."entityId" AND p."convertedAt" IS NULL AND p."snapshot"->>'deletedAt' IS NULL
          AND (p."bookerAccountId"=${accountId} OR (p."bookerAccountId" IS NULL AND EXISTS (
            SELECT 1 FROM "AccountTenantLink" link
            WHERE link."accountId"=${accountId} AND link."tenantId"=n."tenantId"
          )))
      ))
  )`;
}
