import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
const failing = new Set<string>();
const audits: Row[] = [];
const alerts: Row[] = [];

// Just enough of supabase-js for the calls under test: filters narrow, update
// and delete apply to what is left, and a table can be told to fail.
function from(table: string) {
  let rows = tables[table] ?? [];
  let op: "select" | "update" | "delete" = "select";
  let patch: Row = {};
  const q = {
    select: () => q,
    update: (p: Row) => { op = "update"; patch = p; return q; },
    delete: () => { op = "delete"; return q; },
    eq: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return q; },
    not: (c: string, _op: string, list: string) => {
      const out = list.slice(1, -1).split(",");
      rows = rows.filter((r) => !out.includes(String(r[c])));
      return q;
    },
    in: (c: string, v: unknown[]) => { rows = rows.filter((r) => v.includes(r[c])); return q; },
    then: (done: (r: { data: Row[] | null; error: { message: string } | null }) => unknown) => {
      if (failing.has(table)) return done({ data: null, error: { message: `${table} is down` } });
      if (op === "update") rows.forEach((r) => Object.assign(r, patch));
      if (op === "delete") tables[table] = (tables[table] ?? []).filter((r) => !rows.includes(r));
      return done({ data: rows, error: null });
    },
  };
  return q;
}
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from }) }));
vi.mock("@/lib/ops/alerts", () => ({ raiseAlertIfNotOpen: async (a: Row) => { alerts.push(a); } }));
vi.mock("@/lib/ops/audit", () => ({ logAuditEventSafe: async (a: Row) => { audits.push(a); } }));

import { isSoldOut, loadWaitingToOpen, runScheduledSalesOpen } from "../sales-open";

const CONF = "conf";
const booth = (id: string, on = true) => ({ id, name: id, kind: "booth", conference_id: CONF, is_for_sale: on, sales_window: on ? "vendor" : null });
const ref = (from_entity_id: string, role: string, to_entity_id: string) =>
  ({ id: `${from_entity_id}-${role}`, conference_id: CONF, from_entity_id, role, to_entity_id });
const sell = (...ids: string[]) => ids.forEach((id) => tables.entity_balances.push({ entity_id: id }));
const onSale = (id: string) => tables.conference_entities.find((e) => e.id === id)!.is_for_sale;

beforeEach(() => {
  failing.clear();
  audits.length = 0;
  alerts.length = 0;
  // Booth 600 is the Connected type, 104 and 110 are instances of it. E01 and
  // E02 are standard booths waiting on all three.
  tables.conference_instances = [{ id: CONF, name: "CSC", registration_open_at: null, booth_sales_general_open_at: null }];
  tables.conference_entities = [booth("600"), booth("104"), booth("110"), booth("1"), booth("E01", false), booth("E02", false)];
  tables.conference_entity_refs = [
    ref("104", "instance_of", "600"), ref("110", "instance_of", "600"),
    ref("E01", "instance_of", "1"), ref("E02", "instance_of", "1"),
    ref("E01", "opens_after", "600"), ref("E02", "opens_after", "600"),
  ];
  tables.entity_balances = [];
  tables.prospective_booth_payments = [];
});

describe("opens after a sell-out", () => {
  it("stays shut while one Connected booth is left", async () => {
    sell("600", "104");
    expect((await runScheduledSalesOpen()).selloutOpened).toBe(0);
    expect(onSale("E01")).toBe(false);
    expect([...(await loadWaitingToOpen(CONF))].sort()).toEqual(["E01", "E02"]);
  });

  it("opens all of them, with an audit entry each, when the last one goes", async () => {
    sell("600", "104", "110");
    expect((await runScheduledSalesOpen()).selloutOpened).toBe(2);
    expect([onSale("E01"), onSale("E02")]).toEqual([true, true]);
    expect((await loadWaitingToOpen(CONF)).size).toBe(0);
    expect(audits.map((a) => a.entityId)).toEqual(["E01", "E02"]);
    expect(audits[0]).toMatchObject({ action: "conference_entity_opened_after_sellout", actorType: "cron" });
  });

  it("counts a booth paid for and waiting on the board, and not one that was refunded", async () => {
    sell("600", "104");
    tables.prospective_booth_payments = [{ booth_entity_id: "110", status: "refunded" }];
    expect((await runScheduledSalesOpen()).selloutOpened).toBe(0);
    tables.prospective_booth_payments = [{ booth_entity_id: "110", status: "linked" }];
    expect((await runScheduledSalesOpen()).selloutOpened).toBe(2);
  });

  it("opens once: a cancelled Connected booth does not shut them, and a hold afterwards sticks", async () => {
    sell("600", "104", "110");
    await runScheduledSalesOpen();
    tables.entity_balances = tables.entity_balances.filter((b) => b.entity_id !== "110");
    expect((await loadWaitingToOpen(CONF)).size).toBe(0);
    sell("110");
    tables.conference_entities.find((e) => e.id === "E01")!.is_for_sale = false;
    expect((await runScheduledSalesOpen()).selloutOpened).toBe(0);
    expect(onSale("E01")).toBe(false);
  });

  it.each(["entity_balances", "prospective_booth_payments", "conference_entity_refs"])(
    "never takes a failed read of %s for a sell-out",
    async (table) => {
      sell("600", "104", "110");
      failing.add(table);
      expect((await runScheduledSalesOpen()).selloutOpened).toBe(0);
      expect(onSale("E01")).toBe(false);
    }
  );

  it("is not opened by a sales window that is already open", async () => {
    tables.conference_instances[0].booth_sales_general_open_at = "2026-08-12T16:00:00Z";
    tables.conference_entities.find((e) => e.id === "E01")!.sales_window = "vendor";
    tables.conference_entities.push({ ...booth("402", false), sales_window: "vendor" });
    expect((await runScheduledSalesOpen()).vendorOpened).toBe(1);
    expect([onSale("E01"), onSale("402")]).toEqual([false, true]);
  });

  it("shows one sold privately while the rest still wait", async () => {
    sell("E01");
    expect([...(await loadWaitingToOpen(CONF))]).toEqual(["E02"]);
  });

  it("shows one put on sale early by hand", async () => {
    tables.conference_entities.find((e) => e.id === "E02")!.is_for_sale = true;
    expect([...(await loadWaitingToOpen(CONF))]).toEqual(["E01"]);
  });

  it("keeps a booth held by hand off the public pages, and never opens it", async () => {
    tables.conference_entities.push(booth("109", false));
    expect((await loadWaitingToOpen(CONF)).has("109")).toBe(true);
    sell("600", "104", "110");
    await runScheduledSalesOpen();
    expect(onSale("109")).toBe(false);
  });

  it("keeps a booth offered by name off the map until someone buys it", async () => {
    tables.conference_entities.push(booth("E03", false), booth("E04", false));
    expect((await loadWaitingToOpen(CONF)).has("E03")).toBe(true);
    sell("E03");
    const waiting = await loadWaitingToOpen(CONF);
    expect([waiting.has("E03"), waiting.has("E04")]).toEqual([false, true]);
  });

  it("does not hide a sold booth that is off sale", async () => {
    tables.conference_entities.push(booth("402", false));
    sell("402");
    expect((await loadWaitingToOpen(CONF)).has("402")).toBe(false);
  });

  it("leaves off-sale rooms and sessions alone: only booths are held", async () => {
    tables.conference_entities.push({ ...booth("Desk", false), kind: "registration" });
    expect((await loadWaitingToOpen(CONF)).has("Desk")).toBe(false);
  });

  it("shows held booths rather than guess when it cannot tell what is sold", async () => {
    tables.conference_entities.push(booth("402", false));
    sell("402");
    failing.add("entity_balances");
    const waiting = await loadWaitingToOpen(CONF);
    expect(waiting.has("402")).toBe(false);
    expect([...waiting].sort()).toEqual(["E01", "E02"]);
  });

  it("needs the type itself sold, not only its instances", () => {
    const refs = [ref("104", "instance_of", "600")];
    expect(isSoldOut("600", refs, new Set(["104"]))).toBe(false);
    expect(isSoldOut("600", refs, new Set(["104", "600"]))).toBe(true);
  });
});
