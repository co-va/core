BEGIN;
-- Telegram Bot API message_id belongs to the chat. The old tenant/channel
-- index silently discarded messages in different chats with the same id.
-- Keep non-Telegram provider IDs under their existing uniqueness rule.
DROP INDEX IF EXISTS "CommunicationMessage_external_message_key";
CREATE UNIQUE INDEX "CommunicationMessage_telegram_message_key"
ON "CommunicationMessage"("tenantId","channel","externalThreadId","externalMessageId")
WHERE "channel"='TELEGRAM' AND "externalMessageId"<>'';
CREATE UNIQUE INDEX "CommunicationMessage_external_message_key"
ON "CommunicationMessage"("tenantId","channel","externalMessageId")
WHERE "channel"<>'TELEGRAM' AND "externalMessageId"<>'';
COMMIT;
