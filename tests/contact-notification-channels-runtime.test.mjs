import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { AccountContactsService } = await import('../server/dist/account-contacts/account-contacts.service.js');
const { NotificationService } = await import('../server/dist/notification/notification.service.js');
const key = ({ tenantId, accountId, channel }) => [tenantId, accountId, channel].join('/');
const entries = new Map();
const prisma = { contactNotificationOptOut: {
  findMany: async ({ where }) => [...entries.values()].filter(row => row.tenantId === where.tenantId && row.accountId === where.accountId),
  findUnique: async ({ where }) => entries.get(key(where.tenantId_accountId_channel)) || null,
  createMany: async ({ data }) => { for (const row of data) entries.set(key(row), row); },
  deleteMany: async ({ where }) => entries.delete(key(where)),
} };
const contacts = new AccountContactsService(prisma);
contacts.contactContext = async (_accountId, tenantId) => {
  if (!['a','b'].includes(tenantId)) throw Error('Not a contact');
  return { tenantId };
};
const notifications = new NotificationService(prisma, {
  canSendMarketing: async () => false,
});
const identity = { accountId:'user-a', email:'fixture@example.com', telegramId:'fixture' };
const allowed = (tenantId, channel, subject = identity) =>
  notifications.externalAllowed(tenantId, subject, channel, 'TRANSACTIONAL');

assert.deepEqual(await contacts.notificationChannels('user-a','a'), { push:true, email:true });
assert.deepEqual(await contacts.setNotificationChannel('user-a','a','PUSH',false), { enabled:false });
assert.deepEqual(await contacts.notificationChannels('user-a','a'), { push:false, email:true });
assert.equal(await allowed('a','PUSH'), false);
assert.equal(await allowed('a','EMAIL'), true);
assert.equal(await allowed('b','PUSH'), true);
assert.equal(await allowed('a','PUSH',{ ...identity, accountId:'user-b' }), true);

await contacts.setNotificationChannel('user-a','a','EMAIL',false);
await contacts.setNotificationChannel('user-a','a','PUSH',true);
assert.deepEqual(await contacts.notificationChannels('user-a','a'), { push:true, email:false });
assert.equal(await allowed('a','EMAIL'), false);
assert.equal(await allowed('a','PUSH'), true);
assert.equal(await allowed('b','EMAIL'), true);
assert.equal(await allowed('a','TELEGRAM'), true);
assert.equal(await notifications.externalAllowed('b',identity,'EMAIL','MARKETING'),false);
await assert.rejects(contacts.setNotificationChannel('user-a','a','PUSH','false'), /укажите/i);
await assert.rejects(contacts.setNotificationChannel('user-a','a','TELEGRAM',false), /укажите/i);
await assert.rejects(contacts.setNotificationChannel('user-a','other','EMAIL',false), /Not a contact/);
assert.equal(entries.size,1);

const webPush = readFileSync(new URL('../server/src/notification/web-push.service.ts', import.meta.url),'utf8');
assert.match(webPush, /dispatchNotification[\s\S]*?NOT EXISTS \([\s\S]*?ContactNotificationOptOut[\s\S]*?o\."tenantId" = d\."tenantId" AND o\."accountId" = s\."accountId" AND o\."channel" = 'PUSH'/);
console.log('Scoped notification channels: separate Push/Email, account and contact isolation, independent consent: PASS');
