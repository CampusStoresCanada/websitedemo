import type { createAdminClient } from "@/lib/supabase/admin";
import { loadSeatHoldings, setSeatHolder, type SeatHolding } from "@/lib/conference/seats";

type AdminClient = ReturnType<typeof createAdminClient>;

/**
 * What can come along with a registration as a seat of its own: receptions and
 * the offsite, and a session given to particular people. Randmar's booth comes
 * with Big Ideas Day (Steve, 2026-11-30), which Connected booth staff don't
 * have, so its four passes each carry a Big Ideas Day seat.
 */
const INCLUDED_KINDS = ["event", "session"] as const;

/**
 * A registration carries everything it includes (Stephen, 2026-10-21: "delegate
 * tickets should just hold everything they're entitled to to whoever is
 * assigned it").
 *
 * Buying one Full Conference Registration mints, from the SAME purchase, one
 * Meet & Greet seat and one Wednesday Offsite seat (mint_v3_for_order expands
 * the `includes` graph). Those used to sit empty for the org to hand out, so a
 * delegate named to the registration was not on the reception list. Now
 * whoever holds the registration seat holds its included event seats, and
 * releasing it frees them.
 *
 * ⛔ The purchase is the link, never the entity name: the included seats are
 * the ones minted alongside THIS registration, so a second purchase's seats
 * (somebody else's registration) are never taken.
 */

/**
 * A registration switched to the CANCOLL-funded one sits on the $0 purchase
 * the switch made (convert_registration_to_funded), but its reception and
 * offsite seats stay on the purchase the school paid for. Without following
 * the switch back, naming a new delegate left both with the old one.
 */
async function convertedFromPurchaseIds(db: AdminClient, purchaseId: string): Promise<string[]> {
  const { data: conversion } = await db
    .from("conference_funded_conversions")
    .select("source_order_id, from_entity_id")
    .eq("funded_purchase_id", purchaseId)
    .maybeSingle();
  if (!conversion?.source_order_id) return [];
  const { data: items } = await db
    .from("conference_order_items")
    .select("id")
    .eq("order_id", conversion.source_order_id);
  const itemIds = (items ?? []).map((i) => i.id as string);
  if (itemIds.length === 0) return [];
  const { data: purchases } = await db
    .from("entity_purchases")
    .select("id")
    .in("order_item_id", itemIds)
    .eq("offer_entity_id", conversion.from_entity_id);
  return (purchases ?? []).map((p) => p.id as string);
}

async function siblingEventSeats(
  db: AdminClient,
  conferenceId: string,
  registrationSeatId: string
): Promise<SeatHolding[]> {
  const { seats: found } = await loadSeatHoldings(db, { conferenceId, seatIds: [registrationSeatId] });
  const registration = found[0];
  if (!registration?.balanceId) return [];
  const { data: balance } = await db
    .from("entity_balances")
    .select("purchase_id")
    .eq("id", registration.balanceId)
    .maybeSingle();
  if (!balance?.purchase_id) return [];
  const purchaseIds = [balance.purchase_id as string, ...(await convertedFromPurchaseIds(db, balance.purchase_id as string))];
  const { data: balances } = await db
    .from("entity_balances")
    .select("id")
    .in("purchase_id", purchaseIds);
  const balanceIds = (balances ?? []).map((b) => b.id as string);
  if (balanceIds.length === 0) return [];
  // Same org as the registration too: a comp purchase (the board's) spans
  // several orgs, and a director's reception seat is recorded against theirs.
  const { seats } = await loadSeatHoldings(db, {
    conferenceId,
    balanceIds,
    entityKinds: [...INCLUDED_KINDS],
    ...(registration.organizationId ? { organizationId: registration.organizationId } : {}),
  });
  return seats
    .filter((seat) => seat.entityId !== registration.entityId)
    .sort((a, b) => (a.seatIndex ?? 0) - (b.seatIndex ?? 0) || a.seatId.localeCompare(b.seatId));
}

/**
 * Of these balances, the ones a REGISTRATION's purchase minted for something
 * else: the Meet & Greet and Offsite that come with a Full Conference, CANCOLL,
 * Board or day-pass registration. Their seats follow the registration's holder
 * (seatIncludedEvents / freeIncludedEvents), so nobody names them separately.
 *
 * The purchase names the registration, not the event: the same test the org
 * seat list uses for `bundled`, narrowed to a registration. A booth's staff
 * registrations are bundled too, but nobody holds a booth, so they stay out.
 * A CANCOLL switch leaves the events on the paid purchase, which still names
 * the registration, so they are caught without following the conversion.
 */
export async function balancesThatRideOnARegistration(
  db: AdminClient,
  balanceIds: string[]
): Promise<Set<string>> {
  const riders = new Set<string>();
  if (balanceIds.length === 0) return riders;
  const { data: balances } = await db
    .from("entity_balances")
    .select("id, entity_id, purchase:entity_purchases(offer_entity_id)")
    .in("id", balanceIds);
  const offerByBalance = new Map<string, { entityId: string; offerId: string }>();
  for (const b of balances ?? []) {
    const offerId = (b.purchase as { offer_entity_id: string | null } | null)?.offer_entity_id ?? null;
    if (offerId && offerId !== b.entity_id) offerByBalance.set(b.id as string, { entityId: b.entity_id as string, offerId });
  }
  if (offerByBalance.size === 0) return riders;
  const { data: offers } = await db
    .from("conference_entities")
    .select("id, kind")
    .in("id", [...new Set([...offerByBalance.values()].map((o) => o.offerId))]);
  const registrations = new Set((offers ?? []).filter((o) => o.kind === "registration").map((o) => o.id as string));
  for (const [balanceId, { offerId }] of offerByBalance) {
    if (registrations.has(offerId)) riders.add(balanceId);
  }
  return riders;
}

/** Seat the registration's holder in one open seat of each event it includes. */
export async function seatIncludedEvents(
  db: AdminClient,
  conferenceId: string,
  registrationSeatId: string,
  personId: string
): Promise<void> {
  try {
    const siblings = await siblingEventSeats(db, conferenceId, registrationSeatId);
    if (siblings.length === 0) return;
    // Somebody already holding an event (from another seat) is not given a second.
    const { seats: held } = await loadSeatHoldings(db, { conferenceId, holderPersonId: personId });
    const alreadyHeld = new Set(held.map((seat) => seat.entityId));
    const byEntity = new Map<string, string>();
    for (const seat of siblings) {
      if (seat.holderPersonId || alreadyHeld.has(seat.entityId) || byEntity.has(seat.entityId)) continue;
      byEntity.set(seat.entityId, seat.seatId);
    }
    for (const seatId of byEntity.values()) {
      const result = await setSeatHolder(db, seatId, personId, { onlyIfEmpty: true });
      if (result.error) console.warn("[included-seats] could not seat an included event:", result.error);
    }
  } catch (error) {
    // The registration itself is seated; a missed event is not worth failing it.
    console.warn("[included-seats] could not seat included events:", error);
  }
}

/** Free the included event seats the registration's holder had from that purchase. */
export async function freeIncludedEvents(
  db: AdminClient,
  conferenceId: string,
  registrationSeatId: string,
  personId: string
): Promise<void> {
  try {
    const siblings = await siblingEventSeats(db, conferenceId, registrationSeatId);
    for (const seat of siblings) {
      if (seat.holderPersonId !== personId) continue;
      const result = await setSeatHolder(db, seat.seatId, null, { onlyIfHeldBy: personId });
      if (result.error) console.warn("[included-seats] could not free an included event:", result.error);
    }
  } catch (error) {
    console.warn("[included-seats] could not free included events:", error);
  }
}
