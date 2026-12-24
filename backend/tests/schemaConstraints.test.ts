import fs from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

const MIGRATION_PATH = path.resolve(
  import.meta.dirname,
  "../prisma/migrations/20261224000000_init/migration.sql"
);

describe("Prisma schema & migration constraints", () => {
  it("defines all required MVP models and SupportedLanguage enum", () => {
    const modelNames = Prisma.dmmf.datamodel.models.map((m) => m.name);
    expect(modelNames).toEqual(
      expect.arrayContaining([
        "Tenant",
        "Shipment",
        "Conversation",
        "Message",
        "Outcome",
        "WritebackOperation",
        "ShipmentEvent",
        "OptOut",
        "BrandConfig",
        "PollCheckpoint",
      ])
    );

    const langEnum = Prisma.dmmf.datamodel.enums.find((e) => e.name === "SupportedLanguage");
    expect(langEnum?.values.map((v) => v.name)).toEqual(["en", "hi", "hinglish", "ta"]);
  });

  it("enforces tenant-scoped composite unique keys and composite cross-tenant foreign keys", () => {
    const byModel = new Map(Prisma.dmmf.datamodel.models.map((m) => [m.name, m]));

    const shipment = byModel.get("Shipment");
    expect(shipment?.uniqueFields).toEqual(
      expect.arrayContaining([
        ["tenantId", "awb"],
        ["tenantId", "ndrId"],
        ["tenantId", "id"],
      ])
    );

    const conversation = byModel.get("Conversation");
    const shipmentRel = conversation?.fields.find((f) => f.name === "shipment");
    expect(shipmentRel?.relationFromFields).toEqual(["tenantId", "shipmentId"]);
    expect(shipmentRel?.relationToFields).toEqual(["tenantId", "id"]);

    const writeback = byModel.get("WritebackOperation");
    expect(writeback?.uniqueFields).toEqual(
      expect.arrayContaining([["tenantId", "idempotencyKey"]])
    );
    const wbShipmentRel = writeback?.fields.find((f) => f.name === "shipment");
    const wbOutcomeRel = writeback?.fields.find((f) => f.name === "outcome");
    expect(wbShipmentRel?.relationFromFields).toEqual(["tenantId", "shipmentId"]);
    expect(wbOutcomeRel?.relationFromFields).toEqual(["tenantId", "outcomeId"]);

    const brandConfig = byModel.get("BrandConfig");
    expect(brandConfig?.uniqueFields).toEqual(expect.arrayContaining([["tenantId", "brand"]]));

    const optOut = byModel.get("OptOut");
    expect(optOut?.uniqueFields).toEqual(expect.arrayContaining([["tenantId", "phoneHmac"]]));
  });

  it("includes custom PostgreSQL partial unique index for active conversations in migration SQL", () => {
    const sql = fs.readFileSync(MIGRATION_PATH, "utf8");

    expect(sql).toContain('CREATE UNIQUE INDEX "conversations_one_active_per_tenant_shipment_idx"');
    expect(sql).toContain('ON "conversations" ("tenant_id", "shipment_id")');
    expect(sql).toContain(
      "WHERE \"state\" NOT IN ('RESOLVED', 'OPTED_OUT', 'CLOSED_POLITELY', 'HUMAN_TAKEOVER', 'HANDED_TO_OPS');"
    );
  });
});
