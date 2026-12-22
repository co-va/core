import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { stripTypeScriptTypes } from 'node:module';

const root = new URL('../server/src/notification/', import.meta.url);
const source = name => readFile(new URL(name, root), 'utf8');
const formatSrc = await source('notification-delivery-log-format.ts');
const format = await import('data:text/javascript;base64,' + Buffer.from(stripTypeScriptTypes(formatSrc)).toString('base64'));

test('provider accepted is not delivery; unknown channels and states are not guessed', () => {
  for (const [input, expected] of [['SENT', 'sent'], ['delivered', 'delivered'], ['created', 'pending'], ['RETRY', 'pending'], ['READ', 'read'], ['in flight adapter code', 'unknown']]) {
    assert.equal(format.deliveryStatus(input), expected);
  }
  assert.equal(format.maskedDestination('EMAIL', 'alexandr@example.org'), 'a•••@example.org');
  assert.equal(format.maskedDestination('PUSH', 'https://push.invalid/private-token'), 'Устройство клиента');
  assert.equal(format.maskedDestination('NEW_CHANNEL', 'arbitrary_private_destination'), 'Адрес получателя');
  assert.equal(format.maskedDestination('SMS', '+7 000 111-22-33'), '••• 2233');
  assert.equal(format.deliveryReason('CHANNEL_NOT_ALLOWED', null, 'skipped'), 'Отправка по этому каналу не разрешена');
  assert.equal(format.deliveryReason(null, 'raw SMTP token=value', 'failed'), 'Канал вернул ошибку отправки');
  assert.equal(format.deliveryReason(null, null, 'sent'), '');
});

test('pagination cursor round trips without accepting malformed or SQL-like input', () => {
  const date = new Date('2026-12-21T11:24:00.321Z');
  assert.deepEqual(format.decodeDeliveryCursor(format.encodeDeliveryCursor(date, 'd:test-row')), {date, id:'d:test-row'});
  assert.equal(format.decodeDeliveryCursor('invalid!'), null);
  const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  assert.equal(format.decodeDeliveryCursor(encode(['bad-date', 'not-an-id'])), null);
  assert.equal(format.decodeDeliveryCursor(encode([date.toISOString(), "' OR 1=1"])), null);
});

test('delivery log resolves actual tenant membership before reading and projects safe facts', async () => {
  const sourceText = (await source('notification-delivery-log.service.ts'))
    .replace(/^import[\s\S]*?from ['"]\.\/notification-delivery-log-format['"];\r?\n/, '')
    .replace(/^@Injectable\(\)\r?\n/m, '')
    .replace('constructor(private readonly prisma: PrismaService) {}', 'constructor(prisma: unknown) { this.prisma = prisma; }')
    .replace('export class NotificationDeliveryLogService {', 'class NotificationDeliveryLogService { prisma: any;');
  const Ctor = new Function(
    'BadRequestException', 'ForbiddenException', 'NOTIFICATION_EVENT_CATALOG', 'Prisma',
    'decodeDeliveryCursor', 'deliveryReason', 'deliveryStatus', 'encodeDeliveryCursor', 'maskedDestination',
    stripTypeScriptTypes(sourceText) + '\nreturn NotificationDeliveryLogService;',
  )(Error, Error, [{type:'booking.reminder',title:'Напоминание о записи'}], {sql:x=>x.join('')},
    format.decodeDeliveryCursor, format.deliveryReason, format.deliveryStatus, format.encodeDeliveryCursor, format.maskedDestination);
  let queries = 0, allow = false;
  const date = new Date('2026-12-21T11:24:00.123Z');
  const service = new Ctor({
    membership: { findUnique: async ({where}) => {
      assert.deepEqual(where.tenantId_platformAccountId,{tenantId:'tenant-a',platformAccountId:'owner-a'});
      return {role:allow ? 'OWNER' : 'MEMBER'};
    }},
    $queryRaw: async (segments, ...values) => {
      queries++;
      assert.match(segments.join('?'), /n\."tenantId" = d\."tenantId"/);
      assert.match(segments.join('?'), /a\."tenantId" = \?/);
      assert.ok(values.includes('tenant-a'));
      assert.ok(values.includes('вера'));
      const row = {id:'n:one',attemptId:'d:one',attemptCreatedAt:date,eventType:'booking.reminder',title:'Напоминание',recipientName:'Вера',phone:'',channel:'PUSH',address:'https://push.invalid/token',status:'sent',createdAt:date,sentAt:date,deliveredAt:null,readAt:null,failedAt:null,reasonCode:null,rawError:'do not expose'};
      return [{id:'n:one',createdAt:date,attempts:[row,{...row,attemptId:'d:one-email',channel:'EMAIL',address:'vera@example.org'}]}, {id:'n:two',createdAt:date,attempts:[{...row,id:'n:two',attemptId:'d:two'}]}];
    },
  });
  await assert.rejects(() => service.list('tenant-a','owner-a',{}), /доступен владельцу/);
  assert.equal(queries,0);
  allow=true;
  const report = await service.list('tenant-a','owner-a',{q:'Вера',limit:1});
  assert.equal(report.items.length,1);
  assert.equal(report.items[0].status,'sent');
  assert.equal(report.items[0].deliveredAt,null);
  assert.equal(report.items[0].deliveries.find(d=>d.channel==='PUSH').destination,'Устройство клиента');
  assert.equal(report.items[0].deliveries.length,2);
  assert.equal(report.items[0].recipientContact,'vera@example.org');
  assert.equal(format.decodeDeliveryCursor(report.nextCursor).id,'n:one');
  assert.doesNotMatch(JSON.stringify(report), /push\.invalid|do not expose/);
});
