"use server";

/**
 * Staff: change a held registration to another one at the same price, such as
 * a Tuesday Day Pass to a Wednesday one (York University, 2026-11-09).
 *
 * The rule for what it may become is registrationChangeTargets; the change
 * itself is one database function (change_registration_offer). The person on
 * the seat stays on it. Afterwards their roster label follows the new
 * registration and they are seated in what it includes, exactly as naming
 * them to it would have done (allocateSeat). Then they get their registration
 * confirmation again, showing the new one, and the buyer on the order gets an
 * updated receipt (Steve, 2026-11-09).
 *
 * ⛔ Staff only. An org can buy the wrong thing; only CSC changes what it holds.
 */

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth/guards";
import { createAdminClient } from "@/lib/supabase/admin";
import { logAuditEventSafe } from "@/lib/ops/audit";
import { loadSeatHoldings, type SeatHolding } from "@/lib/conference/seats";
import { seatIncludedEvents } from "@/lib/conference/included-seats";
import { deriveRegistrationTier } from "@/lib/conference/registration-tier";
import {
  registrationChangeErrorMessage,
  registrationChangeTargets,
  type RegistrationChangeTarget,
} from "@/lib/conference/registration-change";
import { getProgramsConfig, resolveConferenceTier } from "@/lib/policy/engine";
import { loadRegistrationChanges } from "@/lib/conference/registration-changes";
import {
  triggerConferenceOrderUpdated,
  triggerConferenceRegistrationConfirmation,
} from "@/lib/comms/conference-triggers";

type Result<T> = { success: true; data: T } | { success: false; error: string };

export type RegistrationChangeRow = {
  seatId: string;
  organizationId: string;
  organizationName: string;
  holderName: string | null;
  currentEntityId: string;
  currentName: string;
  paidUnitCents: number;
  targets: RegistrationChangeTarget[];
};

type Db = ReturnType<typeof createAdminClient>;

// ⛔ PostgREST rejects an `.in()` much past 200 ids; read in slices.
async function inChunks<T>(ids: string[], read: (slice: string[]) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += 150) {
    const { data, error } = await read(ids.slice(i, i + 150));
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
  }
  return out;
}

/** Every held registration that could be changed, with what it could become. */
async function loadRows(db: Db, conferenceId: string, onlySeatId?: string): Promise<RegistrationChangeRow[]> {
  const { seats: allRegistrations, entitiesById } = await loadSeatHoldings(db, {
    conferenceId,
    entityKinds: ["registration"],
  });
  const soldByEntity = new Map<string, number>();
  for (const seat of allRegistrations) soldByEntity.set(seat.entityId, (soldByEntity.get(seat.entityId) ?? 0) + 1);

  const seats = onlySeatId ? allRegistrations.filter((s) => s.seatId === onlySeatId) : allRegistrations;
  const withBalance = seats.filter((s): s is SeatHolding & { balanceId: string } => Boolean(s.balanceId));
  if (withBalance.length === 0) return [];

  const balances = await inChunks(
    [...new Set(withBalance.map((s) => s.balanceId))],
    (slice) => db.from("entity_balances").select("id, purchase_id").in("id", slice)
  );
  const purchaseByBalance = new Map(balances.map((b) => [b.id as string, b.purchase_id as string | null]));
  const purchases = await inChunks(
    [...new Set([...purchaseByBalance.values()].filter((id): id is string => Boolean(id)))],
    (slice) => db.from("entity_purchases").select("id, price_cents").in("id", slice)
  );
  const priceByPurchase = new Map(purchases.map((p) => [p.id as string, (p.price_cents as number | null) ?? 0]));

  const orgs = await inChunks(
    [...new Set(withBalance.map((s) => s.organizationId).filter(Boolean))],
    (slice) => db.from("organizations").select("id, name, type").in("id", slice)
  );
  const programs = await getProgramsConfig();
  const orgById = new Map(
    orgs.map((o) => [o.id as string, { name: o.name as string, tier: resolveConferenceTier((o.type as string | null) ?? null, programs) }])
  );

  const rows: RegistrationChangeRow[] = [];
  for (const seat of withBalance) {
    const org = orgById.get(seat.organizationId);
    const purchaseId = purchaseByBalance.get(seat.balanceId);
    if (!org || !purchaseId) continue;
    const paidUnitCents = priceByPurchase.get(purchaseId) ?? 0;
    const targets = registrationChangeTargets({
      fromEntityId: seat.entityId,
      paidUnitCents,
      buyerTier: org.tier,
      byId: entitiesById,
      soldByEntity,
    });
    if (targets.length === 0) continue;
    rows.push({
      seatId: seat.seatId,
      organizationId: seat.organizationId,
      organizationName: org.name,
      holderName: seat.holderName,
      currentEntityId: seat.entityId,
      currentName: seat.entityName,
      paidUnitCents,
      targets,
    });
  }
  return rows.sort(
    (a, b) => a.organizationName.localeCompare(b.organizationName) || (a.holderName ?? "").localeCompare(b.holderName ?? "")
  );
}

/**
 * The order a purchase was paid on. A change's purchase has no order line of
 * its own, so a change of a change is followed back to the first purchase.
 */
type PaidLine = { order_id: string; quantity: number; unit_price_cents: number; tax_cents: number };

async function orderLineForPurchase(db: Db, purchaseId: string): Promise<PaidLine | null> {
  let current: string | null = purchaseId;
  for (let hop = 0; current && hop < 20; hop += 1) {
    const { data: purchase } = await db.from("entity_purchases").select("order_item_id").eq("id", current).maybeSingle();
    if (purchase?.order_item_id) {
      const { data: item } = await db
        .from("conference_order_items")
        .select("order_id, quantity, unit_price_cents, tax_cents")
        .eq("id", purchase.order_item_id)
        .maybeSingle();
      return (item as PaidLine | null) ?? null;
    }
    const [earlier] = await loadRegistrationChanges(db, { toPurchaseId: current });
    current = earlier?.from_purchase_id ?? null;
  }
  return null;
}

async function orderForPurchase(db: Db, purchaseId: string): Promise<string | null> {
  return (await orderLineForPurchase(db, purchaseId))?.order_id ?? null;
}

async function notifyRegistrationChange(
  db: Db,
  change: {
    conferenceId: string;
    changeId: string;
    holderId: string | null;
    organizationName: string;
    fromName: string;
    toEntityId: string;
    toName: string;
  }
): Promise<void> {
  try {
    let holderName: string | null = null;
    if (change.holderId) {
      const { data: person } = await db
        .from("conference_people")
        .select("display_name, contact_email")
        .eq("id", change.holderId)
        .maybeSingle();
      holderName = (person?.display_name as string | null) ?? null;
      const email = (person?.contact_email as string | null)?.trim();
      if (email) {
        const { data: entity } = await db
          .from("conference_entities")
          .select("kind, name, attributes")
          .eq("id", change.toEntityId)
          .single();
        await triggerConferenceRegistrationConfirmation({
          db,
          conferenceId: change.conferenceId,
          personId: change.holderId,
          attendeeName: holderName ?? email,
          attendeeEmail: email,
          orgName: change.organizationName,
          registrationRole: entity
            ? deriveRegistrationTier({ kind: entity.kind, name: entity.name, attributes: entity.attributes as Record<string, unknown> | null }).tierLabel
            : change.toName,
          triggerEventKey: `conference_registration_confirmation:${change.holderId}:change:${change.changeId}`,
        });
      }
    }

    const [row] = await loadRegistrationChanges(db, { id: change.changeId });
    const orderId = row?.from_purchase_id ? await orderForPurchase(db, row.from_purchase_id) : null;
    if (orderId) {
      await triggerConferenceOrderUpdated({
        db,
        orderId,
        changeId: change.changeId,
        changeSentence: `${holderName ?? "Your unassigned ticket"} is now on the ${change.toName} instead of the ${change.fromName}.`,
      });
    }
  } catch (error) {
    console.error("[registration-change] could not send the change emails:", error);
  }
}

/** Staff: the registrations that can be changed, and to what. */
export async function getRegistrationChangeRows(conferenceId: string): Promise<Result<RegistrationChangeRow[]>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  try {
    return { success: true, data: await loadRows(createAdminClient(), conferenceId) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Staff: change one held registration to another at the same price. */
export async function changeRegistration(params: {
  conferenceId: string;
  seatId: string;
  toEntityId: string;
}): Promise<Result<{ fromName: string; toName: string; holderName: string | null }>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const db = createAdminClient();
  let row: RegistrationChangeRow | undefined;
  try {
    row = (await loadRows(db, params.conferenceId, params.seatId))[0];
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
  const target = row?.targets.find((t) => t.id === params.toEntityId);
  if (!row || !target) {
    return { success: false, error: "That ticket can't be changed to that registration: it must be one they could buy, at the price they paid." };
  }

  // Not in the generated types yet; same narrow cast the other new RPCs use.
  const rpc = db.rpc as unknown as (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { message: string } | null }>;
  const { data, error } = await rpc.call(db, "change_registration_offer", {
    p_conference_id: params.conferenceId,
    p_seat_id: row.seatId,
    p_to_entity_id: target.id,
    p_actor_id: auth.ctx.userId,
    p_reason: "staff_registration_change",
  });
  if (error) return { success: false, error: registrationChangeErrorMessage(error.message) };

  const result = (data ?? {}) as { change_id?: string; holder_person_id?: string | null };
  const holderId = result.holder_person_id ?? null;
  if (holderId) {
    // What naming them to the new registration would have done (allocateSeat).
    const { data: entity } = await db
      .from("conference_entities")
      .select("kind, name, attributes")
      .eq("id", target.id)
      .single();
    if (entity) {
      const tier = deriveRegistrationTier({
        kind: entity.kind,
        name: entity.name,
        attributes: entity.attributes as Record<string, unknown> | null,
      });
      const { error: personError } = await db
        .from("conference_people")
        .update({ person_kind: tier.personKind, registration_tier: tier.tierLabel })
        .eq("id", holderId);
      if (personError) console.warn("[registration-change] roster label not updated:", personError.message);
    }
    await seatIncludedEvents(db, params.conferenceId, row.seatId, holderId);
  }

  // The person on the ticket gets their registration again, and whoever paid
  // gets the updated receipt. A failed email never undoes the change: both
  // are recorded in the comms log either way (triggerAutomation).
  if (result.change_id) {
    await notifyRegistrationChange(db, {
      conferenceId: params.conferenceId,
      changeId: result.change_id,
      holderId,
      organizationName: row.organizationName,
      fromName: row.currentName,
      toEntityId: target.id,
      toName: target.name,
    });
  }

  await logAuditEventSafe({
    action: "conference_registration_changed",
    entityType: "organization",
    entityId: row.organizationId,
    actorId: auth.ctx.userId,
    actorType: "user",
    details: {
      conferenceId: params.conferenceId,
      seatId: row.seatId,
      changeId: result.change_id ?? null,
      holderPersonId: holderId,
      from: row.currentName,
      to: target.name,
      priceCents: row.paidUnitCents,
    },
  });
  revalidatePath(`/admin/conference/${params.conferenceId}/registrations`);
  return { success: true, data: { fromName: row.currentName, toName: target.name, holderName: row.holderName } };
}

export type RegistrationCancelQuote = {
  holderName: string | null;
  organizationName: string;
  registrationName: string;
  /** What this one registration cost, tax included. 0 for a covered or comped one. */
  paidCents: number;
  /** The most that can go back: what it cost, less anything the order has already returned. */
  maxRefundCents: number;
  /** The order it was paid on, when there is one. */
  orderId: string | null;
  /** How many seats go: the registration and what came with it. */
  seats: number;
};

type CancelFacts = RegistrationCancelQuote & { organizationId: string; holderPersonId: string | null };

type Rpc = (fn: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { message: string } | null }>;

/** What cancelling this seat would return and remove, or why it cannot be cancelled. */
async function loadCancelFacts(db: Db, conferenceId: string, seatId: string): Promise<Result<CancelFacts>> {
  const { seats } = await loadSeatHoldings(db, { conferenceId, entityKinds: ["registration"] });
  const seat = seats.find((s) => s.seatId === seatId);
  if (!seat || !seat.balanceId) {
    return { success: false, error: "That registration could not be found. Refresh and try again." };
  }

  // Every refusal, before anything is asked of the person at the keyboard.
  const check = await (db.rpc as unknown as Rpc).call(db, "cancel_registration_seat", {
    p_conference_id: conferenceId,
    p_seat_id: seatId,
    p_actor_id: null,
    p_reason: "check",
    p_dry_run: true,
  });
  if (check.error) return { success: false, error: registrationChangeErrorMessage(check.error.message) };

  const [{ data: balance }, { data: org }] = await Promise.all([
    db.from("entity_balances").select("purchase_id").eq("id", seat.balanceId).maybeSingle(),
    db.from("organizations").select("name").eq("id", seat.organizationId).maybeSingle(),
  ]);
  const line = balance?.purchase_id ? await orderLineForPurchase(db, balance.purchase_id as string) : null;
  const paidCents = line
    ? line.unit_price_cents + Math.round((line.tax_cents ?? 0) / Math.max(1, line.quantity))
    : 0;
  let maxRefundCents = 0;
  if (line && paidCents > 0) {
    const { data: order } = await db
      .from("conference_orders")
      .select("status, total_cents, refund_amount_cents")
      .eq("id", line.order_id)
      .maybeSingle();
    if (order && ["paid", "partially_refunded"].includes(order.status as string)) {
      const left = (order.total_cents as number) - ((order.refund_amount_cents as number | null) ?? 0);
      maxRefundCents = Math.max(0, Math.min(paidCents, left));
    }
  }

  return {
    success: true,
    data: {
      holderName: seat.holderName,
      holderPersonId: seat.holderPersonId,
      organizationId: seat.organizationId,
      organizationName: (org?.name as string | undefined) ?? "Unknown organization",
      registrationName: seat.entityName,
      paidCents,
      maxRefundCents,
      orderId: line?.order_id ?? null,
      seats: ((check.data ?? {}) as { seats?: number }).seats ?? 1,
    },
  };
}

/** Staff: what cancelling one registration would return and remove. Changes nothing. */
export async function getRegistrationCancelQuote(params: {
  conferenceId: string;
  seatId: string;
}): Promise<Result<RegistrationCancelQuote>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  try {
    const facts = await loadCancelFacts(createAdminClient(), params.conferenceId, params.seatId);
    if (!facts.success) return facts;
    const { holderName, organizationName, registrationName, paidCents, maxRefundCents, orderId, seats } = facts.data;
    return {
      success: true,
      data: { holderName, organizationName, registrationName, paidCents, maxRefundCents, orderId, seats },
    };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Staff: cancel one held registration. A change with nothing in exchange, as
 * the booth cancellation is a move with no new booth.
 *
 * The refund is a decision, not arithmetic: anything from nothing to what the
 * registration cost, with the reason on the record. It goes back through the
 * order's own refund, first; then the seat, what came with it and the person
 * on it are released together (cancel_registration_seat).
 */
export async function cancelRegistration(params: {
  conferenceId: string;
  seatId: string;
  refundCents: number;
  reason: string;
}): Promise<Result<{ holderName: string | null; refundedCents: number }>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };
  const reason = params.reason.trim();
  if (!reason) return { success: false, error: "Say why this registration is being cancelled." };

  const db = createAdminClient();
  let facts: Result<CancelFacts>;
  try {
    facts = await loadCancelFacts(db, params.conferenceId, params.seatId);
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (!facts.success) return facts;
  const seat = facts.data;
  if (!Number.isInteger(params.refundCents) || params.refundCents < 0 || params.refundCents > seat.maxRefundCents) {
    return {
      success: false,
      error: `The refund has to be between $0.00 and $${(seat.maxRefundCents / 100).toFixed(2)}.`,
    };
  }

  // Who is leaving, read before they are gone: the record of it outlives them.
  const { data: person } = seat.holderPersonId
    ? await db
        .from("conference_people")
        .select("display_name, contact_email")
        .eq("id", seat.holderPersonId)
        .maybeSingle()
    : { data: null };

  let stripeRefundId: string | null = null;
  if (params.refundCents > 0) {
    if (!seat.orderId) {
      return { success: false, error: "This registration was not bought on an order, so there is nothing to refund." };
    }
    const { requestConferenceRefund } = await import("@/lib/actions/conference-commerce");
    const refund = await requestConferenceRefund(seat.orderId, params.refundCents, {
      overrideReason: `Registration cancelled: ${reason}`,
    });
    if (!refund.success) return { success: false, error: refund.error };
    stripeRefundId = refund.data.stripeRefundId;
  }

  const released = await (db.rpc as unknown as Rpc).call(db, "cancel_registration_seat", {
    p_conference_id: params.conferenceId,
    p_seat_id: params.seatId,
    p_actor_id: auth.ctx.userId,
    p_reason: reason,
    p_dry_run: false,
  });
  const result = (released.data ?? {}) as { seats?: number; person_removed?: boolean };

  await logAuditEventSafe({
    action: "conference_registration_cancelled",
    entityType: "organization",
    entityId: seat.organizationId,
    actorId: auth.ctx.userId,
    actorType: "user",
    details: {
      conferenceId: params.conferenceId,
      seatId: params.seatId,
      registration: seat.registrationName,
      holderPersonId: seat.holderPersonId,
      holderName: (person?.display_name as string | null) ?? seat.holderName,
      holderEmail: (person?.contact_email as string | null) ?? null,
      orderId: seat.orderId,
      paidCents: seat.paidCents,
      refundedCents: params.refundCents,
      stripeRefundId,
      reason,
      seatsRemoved: result.seats ?? null,
      personRemoved: result.person_removed ?? null,
      released: !released.error,
      releaseError: released.error?.message ?? null,
    },
  });

  if (released.error) {
    const why = registrationChangeErrorMessage(released.error.message);
    return {
      success: false,
      error: stripeRefundId
        ? `The refund went through (${stripeRefundId}) but the registration was not removed: ${why} Do not refund again.`
        : why,
    };
  }
  revalidatePath(`/admin/conference/${params.conferenceId}/registrations`);
  return { success: true, data: { holderName: seat.holderName, refundedCents: params.refundCents } };
}
