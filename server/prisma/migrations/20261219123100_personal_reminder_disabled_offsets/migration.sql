ALTER TABLE "AccountPersonalRecordReminder"
ADD COLUMN "disabledOffsetsMinutes" JSONB NOT NULL DEFAULT '[]'::jsonb;
