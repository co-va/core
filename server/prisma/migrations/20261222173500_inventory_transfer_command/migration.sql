-- Keep exact idempotent transfer command identity separate from user notes and money.
ALTER TABLE "InventoryMovement" ADD COLUMN "transferCommandSignature" TEXT;
