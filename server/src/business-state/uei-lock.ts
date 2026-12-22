import { Prisma } from '@prisma/client';

// Every read-modify-write of the tenant identity registry uses one transaction lock,
// including when the row does not yet exist.
export async function lockTenantUEIInTx(tx: Prisma.TransactionClient, tenantId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${tenantId}), hashtext('uei-state'))::text`;
  await tx.$queryRaw`SELECT id FROM "UeiState" WHERE "tenantId"=${tenantId} FOR UPDATE`;
}
