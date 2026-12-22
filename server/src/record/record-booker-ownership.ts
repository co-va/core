import {Prisma} from '@prisma/client';

// Pin the single provable old creator (or the explicit unresolved result)
// before contact replacement, so losing a conflicting contact cannot reassign
// an old booking to the remaining owner.
// never write the Record JSON or its immutable history.
export async function bindStableLegacyRecordBookersInTx(tx:Prisma.TransactionClient,accountId:string,phone:string,email:string) {
  if(!accountId||(!phone&&!email))return;
  await tx.$executeRaw`INSERT INTO "RecordBookerOwnership"("tenantId","recordId","accountId")
    SELECT r."tenantId",r."recordId",record_legacy_booker_account_id(r."data",r."createdAt") FROM "BusinessRecord" r
    WHERE btrim(COALESCE(r."data"#>>'{createdBy,accountId}',''))=''
      AND btrim(COALESCE(r."data"#>>'{createdBy,booker,accountId}',''))=''
      AND ((${phone}<>'' AND record_booker_phone(r."data"#>>'{createdBy,booker,phone}')=${phone})
        OR (${email}<>'' AND lower(btrim(COALESCE(r."data"#>>'{createdBy,booker,email}','')))=${email}))
    ON CONFLICT DO NOTHING`;
}
