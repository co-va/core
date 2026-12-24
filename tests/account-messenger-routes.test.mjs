import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const path='server/src/account-contacts/account-messenger.controller.ts';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
const source=read(path);
assert.match(source,/@Controller\('account\/contacts'\)/);
assert.match(source,/@Get\(':tenantId\/messenger\/conversations'\)/);
assert.match(source,/@Post\(':tenantId\/messenger\/direct'\)/);
const list=source.slice(source.indexOf('async conversations('),source.indexOf('async direct('));
assert.doesNotMatch(list,/ensureDirect\(/,'Listing must not create a conversation');
assert.match(source,/await this\.contacts\.messengerIdentity\(accountId, tenantId\)/);
assert.match(source,/await this\.business\.bookingIdentityForAccount\(tenantId, contact\.accountId\)/);
assert.match(source,/await this\.access\.assertRealOperationsAllowed\(tenantId\)/);
assert.match(read('server/src/account-contacts/account-contacts.service.ts'),/async messengerIdentity[\s\S]*?await this\.contactContext\(accountId, tenantId\)/);
assert.match(read('server/src/account-contacts/account-contacts.module.ts'),/controllers: \[AccountContactsController, AccountMessengerController\]/);
assert.doesNotMatch(read('server/src/online-booking/online-booking.module.ts'),/AccountMessengerController/);
console.log('PASS existing messenger API under canonical account contacts, explicit creation, same access and ownership');
if (process.env.CORE_CHAT_SOURCE_ONLY !== '1') {
  const { AccountMessengerController }=await import('../server/dist/account-contacts/account-messenger.controller.js');
  const { AccountContactsService }=await import('../server/dist/account-contacts/account-contacts.service.js');
  const calls=[];
  const request={accountAuth:{accountId:'user-a'}};
  const contacts=new AccountContactsService({});
  contacts.contactContext=async(accountId,tenantId)=>{
    assert.equal(accountId,'user-a');
    if(tenantId!=='tenant-a')throw Error('Unknown contact');
    return {account:{id:accountId,phone:'79999990001'},person:{uei:'0018'}};
  };
  const access={assertRealOperationsAllowed:async id=>calls.push(['access',id])};
  const messenger={
    conversations:async(t,actor,identity)=>{calls.push(['list',t,actor,identity.accountId]);return [];},
    ensureDirect:async(t,identity)=>{calls.push(['create',t,identity.accountId]);return {id:'dialog-a',type:'DIRECT',tenantId:t};},
    sendToConversation:async(t,d,actor,identity,body)=>{calls.push(['send',t,d,actor,identity.accountId,body.body]);return {id:'message-a'};}
  };
  const controller=new AccountMessengerController(contacts,access,{bookingIdentityForAccount:async()=>({uei:'0018'})},messenger,{});
  assert.deepEqual(await controller.conversations('tenant-a',request),[]);
  assert.equal(calls.filter(call=>call[0]==='create').length,0);
  assert.deepEqual(await controller.direct('tenant-a',request),{id:'dialog-a',type:'DIRECT',tenantId:'tenant-a'});
  await controller.send('tenant-a','dialog-a',request,{body:'test'});
  await assert.rejects(controller.direct('tenant-b',request),/Unknown contact/);
  assert.equal(calls.filter(call=>call[0]==='create').length,1);
  assert.deepEqual(calls.find(call=>call[0]==='send'),['send','tenant-a','dialog-a','person','user-a','test']);
  console.log('PASS compiled canonical messenger controller: list is read-only, explicit create/send, foreign contact denied');
}
