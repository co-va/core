import {Prisma} from '@prisma/client';

export const SUPPORT_NOTICE_TYPES=['ACCESS_STATUS_CHANGED','CAPABILITY_CHANGED','LIVE_ENABLED'];
export const supportUnreadForAccount=(accountId:string)=>Prisma.sql`(
  SELECT COUNT(*) FROM "PlatformSupportMessage" m JOIN "PlatformSupportThread" t ON t.id=m."threadId"
  WHERE t."accountId"=${accountId} AND m."direction"='outbound' AND m."channel"='IN_APP' AND m."readAt" IS NULL
)`;
export const supportUnreadForProfessional=(platformAccountId:string,tenantId:string)=>Prisma.sql`(
  SELECT COUNT(*) FROM "PlatformSupportMessage" m JOIN "PlatformSupportThread" t ON t.id=m."threadId"
  JOIN "Membership" p ON p.id=t."membershipId" WHERE p."platformAccountId"=${platformAccountId}
    AND (${tenantId}='' OR p."tenantId"=${tenantId}) AND m."direction"='outbound' AND m."channel"='IN_APP' AND m."readAt" IS NULL
)`;
