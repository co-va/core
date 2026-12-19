import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const dsn = new URL(process.env.DATABASE_URL || 'postgresql://invalid@invalid/invalid');
assert.equal(dsn.hostname, '127.0.0.1', 'Run only against the isolated CI PostgreSQL container');
assert.equal(dsn.port, '54329');
assert.equal(dsn.pathname, '/book_staging');

const require = createRequire(import.meta.url);
const { PrismaClient } = require('@prisma/client');
const { PersonalReminderService } = require('../dist/notification/personal-reminder.service');
const { AccountRecordReminderWorker } = require('../dist/account-contacts/account-record-reminder.worker');
const { AccountContactsService } = require('../dist/account-contacts/account-contacts.service');
const { AccountUnreadService } = require('../dist/account-unread/account-unread.service');
const { RecordService } = require('../dist/record/record.service');
const { NotificationReminderService } = require('../dist/notification/notification-reminder.service');
const { NotificationService } = require('../dist/notification/notification.service');
const { NotificationEventService } = require('../dist/notification/notification-event.service');

const db = new PrismaClient();
const fakePush = {
  pushes: [],
  async dispatchPersonalReminder(accountId, payload) { this.pushes.push({ accountId, ...payload }); },
  async listAccountEndpoints() { return []; },
  async dispatchNotification() { throw new Error('Remote dispatch is forbidden in this test'); },
};
const recordAuthority = { projectLifecycle: RecordService.prototype.projectLifecycle };
const reminderClock = new Date('2040-12-19T13:00:00Z');
const at = new Date('2039-01-01T00:00:00Z');
const writeRecord = (tenantId, account, recordId, extra = {}) => db.record.create({
  data: { tenantId, recordId, createdAt: at, data: {
    id: recordId, date: '2040-12-19', from: '17:00', to: '18:00', workplaceId: 'w',
    person: { accountId: account.id, phone: account.phone }, ...extra,
  } },
});

try {
  const tenant = await db.tenant.create({ data: { name: 'Isolated reminder fixture' } });
  const owner = await db.platformAccount.create({ data: { email: 'owner@reminder.invalid', passwordHash: 'fixture' } });
  const profile = await db.profile.create({ data: {
    tenantId: tenant.id, platformAccountId: owner.id, name: 'Fixture',
    phones: [], telegrams: [], emails: [], customProfessions: [],
  } });
  await db.workplace.create({ data: {
    tenantId: tenant.id, profileId: profile.id, key: 'w', name: 'Studio', timeZone: 'Europe/Moscow', links: [],
  } });
  const account = await db.account.create({ data: {
    email: 'client@reminder.invalid', phone: '+79990000001', passwordHash: 'fixture',
  } });
  const outsider = await db.account.create({ data: {
    email: 'other@reminder.invalid', phone: '+79990000002', passwordHash: 'fixture',
  } });
  await db.accountTenantLink.create({ data: { accountId: account.id, tenantId: tenant.id } });
  const ownEvent = { ownerType: 'account', ownerId: account.id, date: '2040-12-19', from: '17:00', to: '18:00', title: 'Private event' };
  await db.event.create({ data: { ...ownEvent, id: 'my-event' } });
  await db.event.create({ data: { ...ownEvent, id: 'disabled-event', context: { reminder: { enabled: false } } } });
  await db.event.create({ data: { ...ownEvent, id: 'professional-event', tenantId: tenant.id, ownerType: 'tenant', ownerId: tenant.id } });
  await db.note.create({ data: {
    id: 'annual-note', ownerType: 'account', ownerId: account.id, date: '', title: 'Birthday',
    context: { reminder: { enabled: true, annual: true, date: '2039-12-19', time: '16:00', timeZone: 'Europe/Moscow', offsetsMinutes: [0] } },
  } });
  await db.note.create({ data: {
    id: 'disabled-note', ownerType: 'account', ownerId: account.id, date: '2040-12-19', from: '16:00', title: 'Do not remind',
  } });

  const calendar = new PersonalReminderService(db, fakePush);
  await calendar.scan(reminderClock);
  await calendar.scan(reminderClock);
  assert.deepEqual(fakePush.pushes.map(item => item.entityId).sort(), ['annual-note', 'my-event']);
  assert.ok(fakePush.pushes.every(item => item.accountId === account.id));

  const unread = new AccountUnreadService(db);
  const own = await unread.personalReminders(account.id);
  assert.equal(own.unreadCount, 2);
  assert.equal((await unread.personalReminders(outsider.id)).items.length, 0);
  await unread.markPersonalRemindersSeen(outsider.id, own.items.map(item => item.id));
  assert.equal((await unread.personalReminders(account.id)).unreadCount, 2);
  await unread.markPersonalRemindersSeen(account.id, own.items.map(item => item.id));
  assert.equal((await unread.personalReminders(account.id)).unreadCount, 0);

  const contacts = new AccountContactsService(db, {}, {}, {}, recordAuthority);
  await writeRecord(tenant.id, account, 'visit');
  const removed = await writeRecord(tenant.id, account, 'canceled-visit');
  const moved = await writeRecord(tenant.id, account, 'moved-visit');
  const optedOut = await writeRecord(tenant.id, account, 'row-off-visit');
  const defaults = await contacts.personalRecordReminder(account.id, tenant.id, 'visit');
  assert.equal(defaults.reminder.enabled, false);
  assert.deepEqual(defaults.reminder.offsetsMinutes, [1440, 180, 60]);
  await assert.rejects(contacts.updatePersonalRecordReminder(outsider.id, tenant.id, 'visit', { enabled: true, offsetsMinutes: [60] }));
  for (const id of ['visit', removed.recordId, moved.recordId, optedOut.recordId]) {
    const saved = await contacts.updatePersonalRecordReminder(account.id, tenant.id, id, {
      enabled: true, offsetsMinutes: [180, 60], ...(id === optedOut.recordId ? { disabledOffsetsMinutes: [60] } : {}),
    });
    assert.equal(saved.reminder.enabled, true);
  }
  await db.recordEvent.create({ data: {
    tenantId: tenant.id, eventId: 'cancel-marker', recordId: removed.recordId,
    data: { type: 'cancelled', at: at.toISOString() },
  } });
  await db.record.update({ where: { id: moved.id }, data: { data: { ...moved.data, from: '20:00', to: '21:00' } } });

  const visits = new AccountRecordReminderWorker(db, contacts, fakePush);
  await visits.scan(reminderClock);
  await visits.scan(reminderClock);
  assert.deepEqual(fakePush.pushes.filter(item => item.entityType === 'record').map(item => [item.entityId, item.tenantId, item.accountId]),
    [['visit', tenant.id, account.id]]);
  const visitNotice = (await unread.personalReminders(account.id)).items.find(item => item.entityType === 'record');
  assert.deepEqual([visitNotice.entityId, visitNotice.tenantId], ['visit', tenant.id]);

  // A separate Professional schedule uses the normal routing table and dedupe.
  // Leave external channels absent; fakePush does not have any subscribers.
  const professionalService = new NotificationService(db, {}, fakePush);
  const professionalEvents = new NotificationEventService(db, professionalService, {});
  const config = await professionalEvents.savePolicy(tenant.id, 'booking.reminder', { enabled: true, reminderMinutes: [60, 180] });
  assert.deepEqual(config.reminderMinutes, [180, 60]);
  await writeRecord(tenant.id, account, 'professional-visit');
  // Give only the dedicated fixture a due time at the two-minute clocks below.
  await db.record.updateMany({ where: { tenantId: tenant.id, recordId: { not: 'professional-visit' } }, data: { data: { status: 'cancelled' } } });
  const professional = new NotificationReminderService(db, professionalEvents);
  assert.equal((await professional.scan(new Date('2040-12-19T11:00:00Z'))).sent, 1);
  assert.equal((await professional.scan(new Date('2040-12-19T11:00:00Z'))).sent, 0);
  assert.equal((await professional.scan(reminderClock)).sent, 1);
  await professionalEvents.savePolicy(tenant.id, 'booking.reminder', { enabled: false });
  await writeRecord(tenant.id, account, 'professional-disabled');
  assert.equal((await professional.scan(reminderClock)).sent, 0);
  const records = await db.$queryRaw`
    SELECT "reminderKey" FROM "Notification" WHERE "tenantId" = ${tenant.id} AND "entityId" = 'professional-visit' ORDER BY "reminderKey"
  `;
  assert.equal(records.length, 2);
  assert.equal(fakePush.pushes.length, 3, 'No additional or outbound push delivery');
  console.log('PASS isolated PostgreSQL: private event, annual note, owner visit scheduling and Professional schedules; read isolation and occurrence dedupe.');
} finally {
  await db.$disconnect();
}
