import { createAdminClient } from "@/lib/supabase/admin";
import { raiseAlertIfNotOpen } from "@/lib/ops/alerts";
import { logAuditEventSafe } from "@/lib/ops/audit";

export type SalesOpenRunResult = {
  conferencesChecked: number;
  memberOpened: number;
  vendorOpened: number;
  selloutOpened: number;
};

/**
 * "Opens after": this goes on sale once every one of the thing it points at is
 * taken. Pointed at a type booth, that means the type and all its instances.
 *
 * Until then it is waiting: not for sale, and left off every public page, so a
 * booth held in reserve is not counted as available or drawn on the map.
 */
export const OPENS_AFTER_ROLE = "opens_after";

type SelloutRef = { from_entity_id: string; to_entity_id: string; role: string };

/** Is this type, and everything that is an instance of it, taken? */
export function isSoldOut(typeId: string, refs: SelloutRef[], takenIds: Set<string>): boolean {
  if (!takenIds.has(typeId)) return false;
  return refs.every(
    (r) => r.role !== "instance_of" || r.to_entity_id !== typeId || takenIds.has(r.from_entity_id)
  );
}

/**
 * The things in a conference not open yet, for public pages to leave out:
 * anything waiting on a sell-out, and any booth that is neither on sale nor
 * taken. Anything on sale or taken (sold privately while the rest wait) shows
 * as usual.
 *
 * ⛔ A booth off sale and untaken is held back on purpose: kept by hand, or
 * offered by name to a few companies before everyone else. Drawing it gave the
 * whole site a room nobody could buy into. The Erin Mills booths, offered to
 * three waitlisted partners on 2026-12-10, put a fourth room tab on every map.
 */
export async function loadWaitingToOpen(conferenceId: string): Promise<Set<string>> {
  const db = createAdminClient();
  const [{ data: refs, error }, { data: offSale, error: offSaleError }] = await Promise.all([
    db
      .from("conference_entity_refs")
      .select("from_entity_id")
      .eq("conference_id", conferenceId)
      .eq("role", OPENS_AFTER_ROLE),
    db
      .from("conference_entities")
      .select("id")
      .eq("conference_id", conferenceId)
      .eq("kind", "booth")
      .eq("is_for_sale", false),
  ]);
  if (error) {
    console.error("[conference-sales-open] waiting read failed:", error.message);
    return new Set();
  }
  if (offSaleError) console.error("[conference-sales-open] held booth read failed:", offSaleError.message);
  const opensAfter = new Set((refs ?? []).map((r) => r.from_entity_id));
  const ids = [...new Set([...opensAfter, ...(offSale ?? []).map((e) => e.id)])];
  if (ids.length === 0) return new Set();

  const [onSale, taken] = await Promise.all([
    db.from("conference_entities").select("id").in("id", ids).eq("is_for_sale", true),
    loadTaken(ids),
  ]);
  if (taken.error) console.error("[conference-sales-open] taken read failed:", taken.error);
  const onSaleIds = new Set((onSale.data ?? []).map((e) => e.id));
  // Without knowing what is sold, hide only what waits on a sell-out: a held
  // booth guessed wrong would take a paying exhibitor off the map.
  return new Set(ids.filter((id) =>
    !onSaleIds.has(id) && !taken.ids.has(id) && (opensAfter.has(id) || !taken.error)
  ));
}

export type WaitingReason = { label: string; left: number; leftNames: string[] };

/** For an admin: what each waiting thing is waiting on, and what is left of it. */
export async function loadWaitingReasons(conferenceId: string): Promise<Map<string, WaitingReason>> {
  const reasons = new Map<string, WaitingReason>();
  const waiting = await loadWaitingToOpen(conferenceId);
  if (waiting.size === 0) return reasons;
  const db = createAdminClient();
  const { data: refs } = await db
    .from("conference_entity_refs")
    .select("from_entity_id, to_entity_id, role")
    .eq("conference_id", conferenceId)
    .in("role", [OPENS_AFTER_ROLE, "instance_of"]);
  for (const id of waiting) {
    const types = (refs ?? []).filter((r) => r.role === OPENS_AFTER_ROLE && r.from_entity_id === id).map((r) => r.to_entity_id);
    // Held by hand or by name: not waiting on anything the admin can count down.
    if (types.length === 0) continue;
    const members = [...new Set([
      ...types,
      ...(refs ?? []).filter((r) => r.role === "instance_of" && types.includes(r.to_entity_id)).map((r) => r.from_entity_id),
    ])];
    const [{ data: rows }, taken] = await Promise.all([
      db.from("conference_entities").select("id, name, kind, price_cents").in("id", members),
      loadTaken(members),
    ]);
    const type = (rows ?? []).find((r) => types.includes(r.id));
    const leftNames = (rows ?? []).filter((r) => !taken.ids.has(r.id)).map((r) => r.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    reasons.set(id, {
      label: type?.price_cents != null ? `$${(type.price_cents / 100).toLocaleString("en-CA")} ${type.kind}` : type?.name ?? "one",
      left: leftNames.length,
      leftNames,
    });
  }
  return reasons;
}

/**
 * Which of these are taken: held by an organization (sold or invoiced), or paid
 * for by a company the board has not approved yet. A cart is not a sale.
 */
async function loadTaken(ids: string[]): Promise<{ ids: Set<string>; error: string | null }> {
  const db = createAdminClient();
  const [held, paid] = await Promise.all([
    db.from("entity_balances").select("entity_id").in("entity_id", ids),
    db
      .from("prospective_booth_payments")
      .select("booth_entity_id")
      .in("booth_entity_id", ids)
      .in("status", ["paid", "linked"]),
  ]);
  return {
    ids: new Set([
      ...(held.data ?? []).map((r) => r.entity_id),
      ...(paid.data ?? []).map((r) => r.booth_entity_id),
    ].filter((id): id is string => Boolean(id))),
    error: held.error?.message ?? paid.error?.message ?? null,
  };
}

/**
 * Open whatever was waiting on a sell-out that has now happened.
 *
 * Opens once: the "opens after" link is spent when it fires, so a later
 * cancellation does not pull a booth back off the map, and a booth taken off
 * sale by hand afterwards stays off.
 */
async function openAfterSellout(): Promise<number> {
  const db = createAdminClient();
  const { data: waiting, error } = await db
    .from("conference_entity_refs")
    .select("id, conference_id, from_entity_id, to_entity_id")
    .eq("role", OPENS_AFTER_ROLE);
  if (error) {
    console.error("[conference-sales-open] sell-out read failed:", error.message);
    return 0;
  }
  if (!waiting || waiting.length === 0) return 0;

  const typeIds = [...new Set(waiting.map((r) => r.to_entity_id))];
  const { data: instanceRefs, error: instanceError } = await db
    .from("conference_entity_refs")
    .select("from_entity_id, to_entity_id, role")
    .eq("role", "instance_of")
    .in("to_entity_id", typeIds);
  const memberIds = [...new Set([...typeIds, ...(instanceRefs ?? []).map((r) => r.from_entity_id)])];
  const taken = await loadTaken(memberIds);
  const readError = instanceError?.message ?? taken.error;
  if (readError) {
    // A failed read must never look like a sell-out.
    console.error("[conference-sales-open] sell-out read failed:", readError);
    return 0;
  }

  const refsByEntity = new Map<string, typeof waiting>();
  for (const ref of waiting) {
    refsByEntity.set(ref.from_entity_id, [...(refsByEntity.get(ref.from_entity_id) ?? []), ref]);
  }

  let count = 0;
  for (const [entityId, refs] of refsByEntity) {
    if (!refs.every((r) => isSoldOut(r.to_entity_id, instanceRefs ?? [], taken.ids))) continue;

    const { data: opened, error: openError } = await db
      .from("conference_entities")
      .update({ is_for_sale: true })
      .eq("id", entityId)
      .eq("is_for_sale", false)
      .select("id, name");
    const { error: spendError } = openError
      ? { error: openError }
      : await db.from("conference_entity_refs").delete().in("id", refs.map((r) => r.id));
    if (spendError) {
      await raiseAlertIfNotOpen({
        ruleKey: `conference_sales_open_failed:sellout:${entityId}`,
        severity: "critical",
        message: `Opening after a sell-out failed: ${spendError.message}`,
        details: { conferenceId: refs[0].conference_id, entityId, error: spendError.message },
      });
      continue;
    }
    for (const row of opened ?? []) {
      count++;
      console.log(`[conference-sales-open] Opened "${row.name}" after a sell-out`);
      await logAuditEventSafe({
        action: "conference_entity_opened_after_sellout",
        entityType: "conference_entity",
        entityId: row.id,
        actorType: "cron",
        details: {
          conferenceId: refs[0].conference_id,
          name: row.name,
          soldOut: refs.map((r) => r.to_entity_id),
          isForSale: { from: false, to: true },
        },
      });
    }
  }
  return count;
}

/**
 * Cron entry point: flips is_for_sale=true for any conference_entities whose
 * scheduled open time has arrived. Two independent windows per conference —
 * entities tagged sales_window='member' gate on
 * conference_instances.registration_open_at, sales_window='vendor' entities
 * gate on booth_sales_general_open_at — so registration and booth sales can
 * go live on different days. Entities with no sales_window are untouched
 * (opt-in only; still toggled manually as before). Idempotent: only flips
 * entities still marked not-for-sale, so running every minute indefinitely
 * is always safe — a conference whose time has long passed is just a no-op
 * once everything in that window is already on.
 */
export async function runScheduledSalesOpen(): Promise<SalesOpenRunResult> {
  const db = createAdminClient();
  const now = new Date().toISOString();
  const result: SalesOpenRunResult = { conferencesChecked: 0, memberOpened: 0, vendorOpened: 0, selloutOpened: 0 };

  const { data: conferences, error } = await db
    .from("conference_instances")
    .select("id, name, registration_open_at, booth_sales_general_open_at");

  if (error) {
    console.error("[conference-sales-open] fetch failed:", error.message);
    return result;
  }

  // A date never opens something waiting on a sell-out, whatever window it was
  // given. If we cannot tell what is waiting, open nothing until we can.
  const { data: waitingRefs, error: waitingError } = await db
    .from("conference_entity_refs")
    .select("from_entity_id")
    .eq("role", OPENS_AFTER_ROLE);
  if (waitingError) {
    console.error("[conference-sales-open] waiting read failed:", waitingError.message);
    return result;
  }
  const waitingIds = [...new Set((waitingRefs ?? []).map((r) => r.from_entity_id))];

  for (const conf of conferences ?? []) {
    const windows: { key: "member" | "vendor"; openAt: string | null }[] = [
      { key: "member", openAt: conf.registration_open_at },
      { key: "vendor", openAt: conf.booth_sales_general_open_at },
    ];

    let touched = false;
    for (const { key, openAt } of windows) {
      if (!openAt || openAt > now) continue;
      touched = true;

      let flip = db
        .from("conference_entities")
        .update({ is_for_sale: true })
        .eq("conference_id", conf.id)
        .eq("sales_window", key)
        .eq("is_for_sale", false);
      if (waitingIds.length > 0) flip = flip.not("id", "in", `(${waitingIds.join(",")})`);
      const { data: opened, error: flipError } = await flip.select("id");

      if (flipError) {
        console.error(`[conference-sales-open] ${key} flip failed for ${conf.id}:`, flipError.message);
        await raiseAlertIfNotOpen({
          ruleKey: `conference_sales_open_failed:${key}:${conf.id}`,
          severity: "critical",
          message: `Scheduled ${key} sales open failed for "${conf.name}": ${flipError.message}`,
          details: { conferenceId: conf.id, window: key, error: flipError.message },
        });
        continue;
      }

      const count = opened?.length ?? 0;
      if (count > 0) {
        console.log(`[conference-sales-open] Opened ${count} ${key} entities for "${conf.name}"`);
      }
      if (key === "member") result.memberOpened += count;
      else result.vendorOpened += count;
    }

    if (touched) result.conferencesChecked++;
  }

  result.selloutOpened = await openAfterSellout();
  return result;
}
