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
