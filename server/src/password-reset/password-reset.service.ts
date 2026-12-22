import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { hash } from 'bcryptjs';
import { Prisma } from '@prisma/client';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { TransactionalEmailService } from '../transactional-email/transactional-email.service';

type ResetSubjectType = 'PLATFORM' | 'ACCOUNT';
type ResetTicketRow = {
  id: string;
  subjectType: ResetSubjectType;
  subjectId: string;
  expiresAt: Date;
  usedAt: Date | null;
};
type RecoveryRow = { id: string; email: string; emailVerifiedAt: Date | null };
type IdRow = { id: string };

const RESET_TTL_MS = 30 * 60 * 1000;
const GENERIC_ACCEPTED = { accepted: true } as const;

function text(value: unknown) { return String(value ?? '').trim(); }
function email(value: unknown) {
  const normalized = text(value).toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : '';
}
function canonicalPhone(value: unknown) {
  const digits = text(value).replace(/\D/g, '');
  if (digits.length === 10) return `7${digits}`;
  if (digits.length === 11 && digits.startsWith('8')) return `7${digits.slice(1)}`;
  return digits;
}
function sha256(value: string) { return createHash('sha256').update(value).digest('hex'); }
function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;',
  })[char] || char);
}

@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly transactionalEmail: TransactionalEmailService,
  ) {}

  private resetUrl(subjectType: ResetSubjectType, token: string, surface = '') {
    const production = process.env.NODE_ENV === 'production';
    if (subjectType === 'ACCOUNT') {
      const base = text(process.env.ACCOUNT_APP_URL)
        || (production ? 'https://user.va-tools.ru' : text(process.env.FRONTEND_ORIGIN) || 'http://localhost:8080');
      const url = new URL('/reset-password.html', base);
      url.searchParams.set('kind', 'account');
      url.searchParams.set('token', token);
      return url.toString();
    }

    const admin = text(surface).toLowerCase() === 'admin';
    const base = production
      ? (admin ? 'https://admin.va-tools.ru' : 'https://prof.va-tools.ru')
      : text(process.env.FRONTEND_ORIGIN) || 'http://localhost:8080';
    const path = admin ? '/admin/reset-password.html' : '/reset-password.html';
    const url = new URL(path, base);
    url.searchParams.set('kind', 'platform');
    url.searchParams.set('token', token);
    return url.toString();
  }

  private async lockSubject(tx: Prisma.TransactionClient, subjectType: ResetSubjectType, subjectId: string) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'password-reset:'+subjectType}), hashtext(${subjectId}))::text`;
  }

  private async stillVerified(tx: Prisma.TransactionClient, type: ResetSubjectType, subjectId: string, expectedEmail: string) {
    // Verification is a migration-backed SQL column, not a Prisma model field.
    const rows = type === 'PLATFORM'
      ? await tx.$queryRaw<RecoveryRow[]>`SELECT "id","email","emailVerifiedAt" FROM "PlatformAccount" WHERE "id"=${subjectId} FOR SHARE`
      : await tx.$queryRaw<RecoveryRow[]>`SELECT "id","email","emailVerifiedAt" FROM "Account" WHERE "id"=${subjectId} FOR SHARE`;
    const current=rows[0];
    return Boolean(current?.emailVerifiedAt && email(current.email) === expectedEmail);
  }

  private async issueTicket(subjectType: ResetSubjectType, subjectId: string, expectedEmail: string) {
    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256(token);
    const id = randomUUID();

    const {previous,expiresAt} = await this.prisma.$transaction(async (tx) => {
      // Both first issuance and all later requests serialize by the same
      // account identity, even when no ticket row exists yet.
      await this.lockSubject(tx,subjectType,subjectId);
      if (!await this.stillVerified(tx,subjectType,subjectId,expectedEmail))
        throw new BadRequestException('Ссылка восстановления недействительна или истекла');
      const expiresAt = new Date(Date.now() + RESET_TTL_MS);
      const invalidated = await tx.$queryRaw<Array<{id:string;usedAt:Date}>>`
        UPDATE "PasswordResetTicket"
        SET "usedAt" = CURRENT_TIMESTAMP
        WHERE "subjectType" = ${subjectType}
          AND "subjectId" = ${subjectId}
          AND "usedAt" IS NULL AND "expiresAt" > CURRENT_TIMESTAMP
        RETURNING "id","usedAt"
      `;
      await tx.$executeRaw`
        INSERT INTO "PasswordResetTicket" ("id", "subjectType", "subjectId", "tokenHash", "expiresAt", "createdAt")
        VALUES (${id}, ${subjectType}, ${subjectId}, ${tokenHash}, ${expiresAt}, CURRENT_TIMESTAMP)
      `;
      await tx.$executeRaw`
        DELETE FROM "PasswordResetTicket"
        WHERE "expiresAt" < CURRENT_TIMESTAMP - INTERVAL '7 days'
      `;
      return {previous:invalidated,expiresAt};
    });

    return { id, token, expiresAt, previous };
  }

  private async restoreUnsentTicket(type: ResetSubjectType, subjectId: string, expectedEmail: string,
    issued: {id:string; previous:Array<{id:string;usedAt:Date}>}) {
    // Only a definite pre-SMTP configuration rejection calls this method.
    // The failed new link was never disclosed. Never reactivate older links
    // if a newer request or successful consume has already superseded it.
    await this.prisma.$transaction(async tx => {
      await this.lockSubject(tx,type,subjectId);
      const rows=await tx.$queryRaw<Array<{usedAt:Date|null}>>`
        SELECT "usedAt" FROM "PasswordResetTicket"
        WHERE "id"=${issued.id} AND "subjectType"=${type} AND "subjectId"=${subjectId}
      `;
      if(!rows.length)return;
      const restore=rows[0].usedAt==null&&await this.stillVerified(tx,type,subjectId,expectedEmail);
      await tx.$executeRaw`
        DELETE FROM "PasswordResetTicket"
        WHERE "id"=${issued.id} AND "subjectType"=${type} AND "subjectId"=${subjectId}
      `;
      if(restore)for(const previous of issued.previous)await tx.$executeRaw`
        UPDATE "PasswordResetTicket" SET "usedAt"=NULL
        WHERE "id"=${previous.id} AND "subjectType"=${type} AND "subjectId"=${subjectId}
          AND "usedAt"=${previous.usedAt} AND "expiresAt" > CURRENT_TIMESTAMP
      `;
    });
  }

  private async sendResetEmail(to: string, resetUrl: string) {
    const safeUrl = escapeHtml(resetUrl);
    await this.transactionalEmail.send({
      to,
      subject: 'Восстановление пароля VA Tools',
      text: `Для изменения пароля откройте ссылку: ${resetUrl}\n\nСсылка действует 30 минут. Если вы не запрашивали восстановление, ничего делать не нужно.`,
      html: `<div style="font-family:Arial,sans-serif;line-height:1.5"><p>Для изменения пароля откройте ссылку:</p><p><a href="${safeUrl}">Изменить пароль</a></p><p>Ссылка действует 30 минут.</p><p>Если вы не запрашивали восстановление, ничего делать не нужно.</p></div>`,
      tag: 'password-reset',
    });
  }

  private async platformByIdentifier(rawIdentifier: unknown): Promise<RecoveryRow | null> {
    const raw = text(rawIdentifier);
    const emailIdentifier = email(raw);
    if (emailIdentifier) {
      const rows = await this.prisma.$queryRawUnsafe<RecoveryRow[]>(
        'SELECT "id","email","emailVerifiedAt" FROM "PlatformAccount" WHERE LOWER("email")=LOWER($1) LIMIT 1',
        emailIdentifier,
      );
      return rows[0] || null;
    }

    const phone = canonicalPhone(raw);
    if (phone.length < 10) return null;
    const ids = await this.prisma.$queryRawUnsafe<IdRow[]>(
      `SELECT DISTINCT p."platformAccountId" AS "id"
       FROM "Profile" p
       WHERE CASE
         WHEN LENGTH(REGEXP_REPLACE(p."phone", '[^0-9]', '', 'g')) = 10
           THEN '7' || REGEXP_REPLACE(p."phone", '[^0-9]', '', 'g')
         WHEN LENGTH(REGEXP_REPLACE(p."phone", '[^0-9]', '', 'g')) = 11
           AND LEFT(REGEXP_REPLACE(p."phone", '[^0-9]', '', 'g'), 1) = '8'
           THEN '7' || SUBSTRING(REGEXP_REPLACE(p."phone", '[^0-9]', '', 'g') FROM 2)
         ELSE REGEXP_REPLACE(p."phone", '[^0-9]', '', 'g')
       END = $1
       LIMIT 2`,
      phone,
    );
    if (ids.length !== 1) return null;
    const rows = await this.prisma.$queryRawUnsafe<RecoveryRow[]>(
      'SELECT "id","email","emailVerifiedAt" FROM "PlatformAccount" WHERE "id"=$1 LIMIT 1',
      ids[0].id,
    );
    return rows[0] || null;
  }

  private async accountByIdentifier(rawIdentifier: unknown): Promise<RecoveryRow | null> {
    const raw = text(rawIdentifier);
    const emailIdentifier = email(raw);
    const phoneIdentifier = canonicalPhone(raw);
    let ids: IdRow[] = [];

    if (emailIdentifier) {
      ids = await this.prisma.$queryRawUnsafe<IdRow[]>(
        `SELECT DISTINCT "accountId" AS "id" FROM "AccountContact"
         WHERE "type"='EMAIL' AND LOWER("value")=LOWER($1) LIMIT 2`,
        emailIdentifier,
      );
    } else if (phoneIdentifier.length >= 10) {
      ids = await this.prisma.$queryRawUnsafe<IdRow[]>(
        `SELECT DISTINCT "accountId" AS "id" FROM "AccountContact"
         WHERE "type"='PHONE' AND CASE
           WHEN LENGTH(REGEXP_REPLACE("value", '[^0-9]', '', 'g')) = 10
             THEN '7' || REGEXP_REPLACE("value", '[^0-9]', '', 'g')
           WHEN LENGTH(REGEXP_REPLACE("value", '[^0-9]', '', 'g')) = 11
             AND LEFT(REGEXP_REPLACE("value", '[^0-9]', '', 'g'), 1) = '8'
             THEN '7' || SUBSTRING(REGEXP_REPLACE("value", '[^0-9]', '', 'g') FROM 2)
           ELSE REGEXP_REPLACE("value", '[^0-9]', '', 'g')
         END = $1 LIMIT 2`,
        phoneIdentifier,
      );
    }
    if (ids.length !== 1) return null;
    const rows = await this.prisma.$queryRawUnsafe<RecoveryRow[]>(
      'SELECT "id","email","emailVerifiedAt" FROM "Account" WHERE "id"=$1 LIMIT 1',
      ids[0].id,
    );
    return rows[0] || null;
  }

  async requestPlatform(rawIdentifier: unknown, rawSurface: unknown = '') {
    const account = await this.platformByIdentifier(rawIdentifier);
    const deliveryEmail = email(account?.email);
    if (!account || !account.emailVerifiedAt || !deliveryEmail) return GENERIC_ACCEPTED;

    let ticket: Awaited<ReturnType<PasswordResetService['issueTicket']>> | undefined;
    try {
      ticket = await this.issueTicket('PLATFORM', account.id, deliveryEmail);
      await this.sendResetEmail(deliveryEmail, this.resetUrl('PLATFORM', ticket.token, text(rawSurface)));
    } catch (error) {
      if(ticket&&error instanceof ServiceUnavailableException)
        await this.restoreUnsentTicket('PLATFORM',account.id,deliveryEmail,ticket).catch(error=>this.logger.error('Password reset could not restore the prior ticket: '+(error instanceof Error?error.message:String(error))));
      const message = error instanceof Error ? error.message : String(error || '');
      this.logger.error(`Platform password reset delivery failed: ${message}`);
    }
    return GENERIC_ACCEPTED;
  }

  async requestAccount(rawIdentifier: unknown) {
    const account = await this.accountByIdentifier(rawIdentifier);
    const deliveryEmail = email(account?.email);
    if (!account || !account.emailVerifiedAt || !deliveryEmail) return GENERIC_ACCEPTED;

    let ticket: Awaited<ReturnType<PasswordResetService['issueTicket']>> | undefined;
    try {
      ticket = await this.issueTicket('ACCOUNT', account.id, deliveryEmail);
      await this.sendResetEmail(deliveryEmail, this.resetUrl('ACCOUNT', ticket.token));
    } catch (error) {
      if(ticket&&error instanceof ServiceUnavailableException)
        await this.restoreUnsentTicket('ACCOUNT',account.id,deliveryEmail,ticket).catch(error=>this.logger.error('Password reset could not restore the prior ticket: '+(error instanceof Error?error.message:String(error))));
      const message = error instanceof Error ? error.message : String(error || '');
      this.logger.error(`Account password reset delivery failed: ${message}`);
    }
    return GENERIC_ACCEPTED;
  }

  private async consumeTicket(subjectType: ResetSubjectType, rawToken: unknown, rawNewPassword: unknown) {
    const token = text(rawToken);
    const next = String(rawNewPassword ?? '');
    if (next.length < 8) throw new BadRequestException('Новый пароль должен содержать минимум 8 символов');
    if (token.length < 32) throw new BadRequestException('Ссылка восстановления недействительна или истекла');
    const tokenHash = sha256(token);

    return this.prisma.$transaction(async (tx) => {
      const candidate = await tx.$queryRaw<Array<{subjectId:string}>>`
        SELECT "subjectId" FROM "PasswordResetTicket"
        WHERE "tokenHash"=${tokenHash} AND "subjectType"=${subjectType}
          AND "usedAt" IS NULL AND "expiresAt">CURRENT_TIMESTAMP
        LIMIT 1
      `;
      if(!candidate.length)throw new BadRequestException('Ссылка восстановления недействительна или истекла');
      await this.lockSubject(tx,subjectType,candidate[0].subjectId);
      // Re-read after the subject lock: another issuance/consume can have
      // invalidated this token while we were waiting for the lock.
      const rows = await tx.$queryRaw<ResetTicketRow[]>`
        SELECT "id", "subjectType", "subjectId", "expiresAt", "usedAt"
        FROM "PasswordResetTicket"
        WHERE "tokenHash" = ${tokenHash}
          AND "subjectType" = ${subjectType}
          AND "subjectId" = ${candidate[0].subjectId}
          AND "usedAt" IS NULL
          AND "expiresAt" > CURRENT_TIMESTAMP
        LIMIT 1
        FOR UPDATE
      `;
      const ticket = rows[0];
      if (!ticket) throw new BadRequestException('Ссылка восстановления недействительна или истекла');

      const passwordHash = await hash(next, 12);
      if (subjectType === 'PLATFORM') {
        const updated = await tx.platformAccount.updateMany({ where: { id: ticket.subjectId }, data: { passwordHash } });
        if (!updated.count) throw new BadRequestException('Ссылка восстановления недействительна или истекла');
      } else {
        const updated = await tx.account.updateMany({ where: { id: ticket.subjectId }, data: { passwordHash } });
        if (!updated.count) throw new BadRequestException('Ссылка восстановления недействительна или истекла');
      }

      await tx.$executeRaw`
        UPDATE "PasswordResetTicket"
        SET "usedAt" = CURRENT_TIMESTAMP
        WHERE "id" = ${ticket.id} AND "usedAt" IS NULL
      `;
      await tx.$executeRaw`
        UPDATE "PasswordResetTicket"
        SET "usedAt" = CURRENT_TIMESTAMP
        WHERE "subjectType" = ${subjectType}
          AND "subjectId" = ${ticket.subjectId}
          AND "usedAt" IS NULL
      `;
      return { changed: true };
    });
  }

  confirmPlatform(token: unknown, newPassword: unknown) {
    return this.consumeTicket('PLATFORM', token, newPassword);
  }

  confirmAccount(token: unknown, newPassword: unknown) {
    return this.consumeTicket('ACCOUNT', token, newPassword);
  }
}
