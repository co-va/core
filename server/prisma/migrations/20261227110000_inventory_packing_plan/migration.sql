-- New E: owner/testers through the existing readiness policy, not a live/paid offer.
INSERT INTO "Capability"
  ("id","key","groupKey","name","description","valueType","defaultEnabled","defaultLimit","position","isActive","createdAt","updatedAt")
VALUES ('cap_inventory_packing_access','inventory.packing.access','inventory','Склад · Комплектация','Планирование расходников для работы и поездок','BOOLEAN',false,NULL,207,true,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "AdminToolReadiness" ("key","status","enforced","updatedAt")
VALUES ('cabinet.inventory.packing','TESTING',true,CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

CREATE TABLE "InventoryPackingPlan" (
  "tenantId" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "workplaceId" TEXT,
  "storageLocationId" TEXT,
  "from" TEXT,
  "to" TEXT,
  "clients" JSONB NOT NULL,
  "extras" JSONB NOT NULL,
  "packed" JSONB NOT NULL,
  "demoOrigin" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "InventoryPackingPlan_pkey" PRIMARY KEY ("tenantId","id"),
  CONSTRAINT "InventoryPackingPlan_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "InventoryPackingPlan_tenantId_updatedAt_idx" ON "InventoryPackingPlan"("tenantId","updatedAt");
