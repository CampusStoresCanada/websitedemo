"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { isGlobalAdmin, requireAdmin, requireAuthenticated } from "@/lib/auth/guards";
import { revalidatePath } from "next/cache";
import { logAuditEventSafe } from "@/lib/ops/audit";
import { zonedWallTimeToUtcIso } from "@/lib/conference/tz";
import {
  PRESENTATION_OFFER_NAME,
  clock,
  hhmm,
  loadBigIdeasDay,
  presentationSlotStarts,
  toMinutes,
  wallMinutesInZone,
} from "@/lib/conference/big-ideas-day";

/**
 * Big Ideas Day topics — proposing them, and members choosing between them.
 *
 * One object for both sources. A member proposing a table conversation and a
 * partner proposing a presentation produce the same chip, and members pick
 * between them under the same rules. What differs is the money: a partner must
 * already hold a Big Ideas Presentations slot ($250, refunded if not selected)
 * before they can put one in.
 */

type Result<T> = { success: true; data: T } | { success: false; error: string };

export type TopicChip = {
  id: string;
  title: string;
  body: string | null;
  /** The proposing organisation, shown so a reader can see who wants to talk about it. */
  orgName: string;
  orgType: string | null;
  /** How many members picked it. Visible to everyone; it is not a secret ballot. */
  votes: number;
  /** Did THIS viewer pick it? */
  chosen: boolean;
  /** Staff have placed it: it is running. */
  running: boolean;
  /** "9:20" once a running pitch has a time, in the conference's own zone. */
  startsAt: string | null;
  /** The table staff gave a running table conversation. */
  tableLabel: string | null;
  /**
   * Submitted and not yet looked at by staff. Only ever true for the viewer's
   * OWN organisation's pitches: nobody else is shown one until it is approved.
   */
  awaitingReview: boolean;
};

/** The viewer's standing with the topic area, so the page can render one state. */
export type TopicBoardView = {
  topics: TopicChip[];
  /** Null when they have never voted. A ballot with zero picks is "none of these". */
  hasBallot: boolean;
  /** Members vote. Partners propose but do not choose between themselves. */
  canVote: boolean;
  canPropose: boolean;
  /** Set when a partner has not bought a slot, so the page can say why. */
  proposeBlockedReason: string | null;
  /**
   * The viewer is signed in for a partner. The deposit, its deadline and the
   * refund are a partner's business: nobody else is shown them.
   */
  viewerIsPartner: boolean;
};

/** A partner's pitch is a presentation; anyone else's is a table conversation. */
const isPresentation = (orgType: string | null | undefined) => orgType === "Vendor Partner";

async function conferenceTimeZone(db: ReturnType<typeof createAdminClient>, conferenceId: string) {
  const { data } = await db.from("conference_instances").select("timezone").eq("id", conferenceId).maybeSingle();
  return data?.timezone ?? "America/Toronto";
}

/**
 * Everything the topic board needs for one viewer, in one call.
 *
 * Deliberately one function rather than a list + a separate "did I vote" query:
 * the two answers are read together on every render, and splitting them is how
 * a page ends up showing a vote count that disagrees with the ticked boxes.
 */
export async function loadTopicBoard(
  conferenceId: string,
  organizationId: string | null,
  options: { fixtures?: boolean } = {}
): Promise<Result<TopicBoardView>> {
  const db = createAdminClient();
  const auth = await requireAuthenticated();
  const userId = auth.ok ? auth.ctx.userId : null;
  // Staff can look at the test organisations' pitches in place of the real
  // ones, to see what a placed pitch looks like without placing a real one.
  const fixtures = Boolean(options.fixtures && auth.ok && isGlobalAdmin(auth.ctx.globalRole));

  const { data: topicRows, error } = await db
    .from("conference_topics")
    .select("id, title, body, status, scheduled_at, table_label, organization_id, organizations!inner(name, type, is_test)")
    .eq("conference_id", conferenceId)
    // 'submitted' rows come back so the proposer can see theirs is waiting;
    // everyone else's are dropped just below.
    .in("status", ["submitted", "proposed", "scheduled"])
    // ⛔ Test orgs do not put topics in front of real members. Caught by
    // testing: a seeded persona's topic rendered on the board as "Proposed by
    // Test Org (BI Member)", which is what every other audience query in this
    // codebase already guards against with this same flag.
    .eq("organizations.is_test", fixtures)
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) return { success: false, error: error.message };

  /*
    ⛔ THE MODERATION GATE. A pitch nobody on staff has approved is shown to the
    organisation that submitted it and to no one else. Filtered here, on the
    server, so an unapproved pitch never reaches another reader's browser.
  */
  const visibleRows = (topicRows ?? []).filter(
    (t) => t.status !== "submitted" || (organizationId !== null && t.organization_id === organizationId)
  );
  const topicIds = visibleRows.map((t) => t.id);
  const timeZone = await conferenceTimeZone(db, conferenceId);

  // Counts for every topic in one pass, rather than a query per chip.
  const { data: selectionRows } = topicIds.length
    ? await db.from("conference_topic_ballot_selections").select("topic_id, ballot_id").in("topic_id", topicIds)
    : { data: [] };

  const { data: myBallot } = userId
    ? await db
        .from("conference_topic_ballots")
        .select("id")
        .eq("conference_id", conferenceId)
        .eq("user_id", userId)
        .maybeSingle()
    : { data: null };

  const myPicks = new Set(
    (selectionRows ?? []).filter((s) => myBallot && s.ballot_id === myBallot.id).map((s) => s.topic_id)
  );
  const countByTopic = new Map<string, number>();
  for (const s of selectionRows ?? []) {
    countByTopic.set(s.topic_id, (countByTopic.get(s.topic_id) ?? 0) + 1);
  }

  const { data: org } = organizationId
    ? await db.from("organizations").select("type").eq("id", organizationId).maybeSingle()
    : { data: null };
  const isMember = org?.type === "Member";
  const isPartner = org?.type === "Vendor Partner";

  // A partner proposes only once they hold a slot. Members pay nothing.
  let proposeBlockedReason: string | null = null;
  let canPropose = Boolean(userId && organizationId && (isMember || isPartner));
  if (isPartner && organizationId) {
    const { data: slot } = await db
      .from("conference_entities")
      .select("id")
      .eq("conference_id", conferenceId)
      .eq("name", PRESENTATION_OFFER_NAME)
      .maybeSingle();
    const { count } = slot
      ? await db
          .from("entity_balances")
          .select("entity_id", { count: "exact", head: true })
          .eq("conference_id", conferenceId)
          .eq("organization_id", organizationId)
          .eq("entity_id", slot.id)
      : { count: 0 };
    if (!count) {
      canPropose = false;
      proposeBlockedReason =
        "Presentation slots run on a proposal with a deposit, refunded if yours is not selected. Add one to your cart to put a topic forward.";
    }
  }

  return {
    success: true,
    data: {
      topics: visibleRows.map((t) => {
        const o = Array.isArray(t.organizations) ? t.organizations[0] : t.organizations;
        return {
          id: t.id,
          title: t.title,
          body: t.body,
          orgName: (o as { name?: string } | null)?.name ?? "",
          orgType: (o as { type?: string } | null)?.type ?? null,
          votes: countByTopic.get(t.id) ?? 0,
          chosen: myPicks.has(t.id),
          running: t.status === "scheduled",
          startsAt: t.scheduled_at ? clock(wallMinutesInZone(t.scheduled_at, timeZone)) : null,
          tableLabel: t.table_label,
          awaitingReview: t.status === "submitted",
        };
      }),
      hasBallot: Boolean(myBallot),
      canVote: Boolean(userId && isMember),
      canPropose,
      proposeBlockedReason,
      viewerIsPartner: Boolean(userId && isPartner),
    },
  };
}

/** Put a topic forward. */
export async function proposeTopic(params: {
  conferenceId: string;
  organizationId: string;
  title: string;
  body: string;
}): Promise<Result<{ id: string }>> {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { success: false, error: auth.error };
  if (!auth.ctx.activeOrgIds.includes(params.organizationId)) {
    return { success: false, error: "Not authorized for this organization." };
  }

  const title = params.title.trim();
  if (!title) return { success: false, error: "Give the topic a title." };

  const db = createAdminClient();

  // Re-check the deposit server-side. The page hides the form without one, but
  // a hidden form is a presentation choice, not a gate.
  const { data: org } = await db
    .from("organizations")
    .select("type")
    .eq("id", params.organizationId)
    .maybeSingle();
  // The deposit this pitch rides on. The column existed from the start "so the
  // refund has something to point at in December" and nothing ever filled it.
  let depositPurchaseId: string | null = null;
  if (org?.type === "Vendor Partner") {
    const { data: slot } = await db
      .from("conference_entities")
      .select("id")
      .eq("conference_id", params.conferenceId)
      .eq("name", PRESENTATION_OFFER_NAME)
      .maybeSingle();
    const { data: held } = slot
      ? await db
          .from("entity_balances")
          .select("purchase_id")
          .eq("conference_id", params.conferenceId)
          .eq("organization_id", params.organizationId)
          .eq("entity_id", slot.id)
          .limit(1)
      : { data: [] };
    if (!held?.length) return { success: false, error: "A presentation slot is required before proposing a topic." };
    depositPurchaseId = held[0].purchase_id ?? null;
  }

  const { data, error } = await db
    .from("conference_topics")
    .insert({
      conference_id: params.conferenceId,
      organization_id: params.organizationId,
      submitted_by_user_id: auth.ctx.userId,
      title,
      body: params.body.trim() || null,
      deposit_purchase_id: depositPurchaseId,
      // Not on the board until staff approve it (the panel on the admin
      // Schedule page). The column default is still 'proposed'; this is the
      // one writer of 'submitted'.
      status: "submitted",
    })
    .select("id")
    .single();
  if (error || !data) return { success: false, error: error?.message ?? "Could not save that topic." };

  revalidatePath("/big-ideas-day");
  return { success: true, data: { id: data.id } };
}

/**
 * Record this member's picks, replacing whatever they had.
 *
 * ⛔ An EMPTY array is a real answer — "none of these" — not an empty call.
 * That is why the ballot and its selections are separate rows: no ballot means
 * they never came, a ballot with no selections means they read the list and
 * none of it appealed.
 *
 * ⛔ Which also makes this the most destructive write on the page. Call it from
 * a click, NEVER from an effect watching state: React double-invokes effects in
 * development, and the second pass writing an initial empty array would silently
 * convert "has not voted" into "voted for none". MeetingPreferencesEditor
 * carries the same warning because it already destroyed a real saved choice
 * that way.
 */
export async function saveTopicBallot(params: {
  conferenceId: string;
  organizationId: string;
  topicIds: string[];
}): Promise<Result<null>> {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { success: false, error: auth.error };
  if (!auth.ctx.activeOrgIds.includes(params.organizationId)) {
    return { success: false, error: "Not authorized for this organization." };
  }

  const db = createAdminClient();

  // Members choose; partners are the ones being chosen between.
  const { data: org } = await db
    .from("organizations")
    .select("type")
    .eq("id", params.organizationId)
    .maybeSingle();
  if (org?.type !== "Member") {
    return { success: false, error: "Only member stores can RSVP to presentations or pick table conversations." };
  }

  const { data: ballot, error: ballotError } = await db
    .from("conference_topic_ballots")
    .upsert(
      {
        conference_id: params.conferenceId,
        organization_id: params.organizationId,
        user_id: auth.ctx.userId,
        submitted_at: new Date().toISOString(),
      },
      { onConflict: "conference_id,user_id" }
    )
    .select("id")
    .single();
  if (ballotError || !ballot) {
    return { success: false, error: ballotError?.message ?? "Could not record your choices." };
  }

  const { error: clearError } = await db
    .from("conference_topic_ballot_selections")
    .delete()
    .eq("ballot_id", ballot.id);
  if (clearError) return { success: false, error: clearError.message };

  if (params.topicIds.length > 0) {
    // Only what is on the board can be chosen. A hidden form is not a gate.
    const { data: choosable } = await db
      .from("conference_topics")
      .select("id")
      .eq("conference_id", params.conferenceId)
      .in("status", ["proposed", "scheduled"])
      .in("id", params.topicIds);
    if ((choosable ?? []).length !== params.topicIds.length) {
      return { success: false, error: "One of those topics is no longer on the list. Reload and try again." };
    }
    const { error: insertError } = await db
      .from("conference_topic_ballot_selections")
      .insert(params.topicIds.map((topic_id) => ({ ballot_id: ballot.id, topic_id })));
    if (insertError) return { success: false, error: insertError.message };
  }

  revalidatePath("/big-ideas-day");
  return { success: true, data: null };
}

// ─────────────────────────────────────────────────────────────────
// Staff: read the tallies, place what runs
// ─────────────────────────────────────────────────────────────────

export type StaffTopic = {
  id: string;
  title: string;
  body: string | null;
  orgName: string;
  /** Presentation (a partner's, in the presentation room) or table conversation. */
  presentation: boolean;
  /** 'submitted' = awaiting review: not on the public board yet. */
  status: "submitted" | "proposed" | "scheduled" | "declined" | "withdrawn";
  /** How many members chose it. */
  votes: number;
  /** "09:20" when placed, the same form the slot picker offers. */
  startTime: string | null;
  tableLabel: string | null;
  /** A partner's $250 deposit is on record for this pitch. */
  hasDeposit: boolean;
  /** What refunding that deposit sends back, tax included. Null when it is not held on a paid order. */
  depositRefundCents: number | null;
};

export type StaffTopicBoard = {
  dayLabel: string | null;
  tablesRoom: string | null;
  talksRoom: string | null;
  /** How many members have cast a ballot at all, including "none of these". */
  ballots: number;
  /** Every start a presentation can take, from the schedule's own windows. */
  slots: Array<{ value: string; label: string }>;
  topics: StaffTopic[];
};

/**
 * Every pitch with its tally, for the admin Schedule page.
 *
 * `fixtures` swaps the real pitches for the test organisations' ones, so the
 * buttons can be tried without placing a real partner's presentation on the
 * live page (local and production share one database). Never both at once: a
 * mixed list is how a fixture gets mistaken for a pitch.
 */
export async function listTopicsForStaff(
  conferenceId: string,
  options: { fixtures?: boolean } = {}
): Promise<Result<StaffTopicBoard>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const db = createAdminClient();
  const [day, timeZone] = await Promise.all([loadBigIdeasDay(db, conferenceId), conferenceTimeZone(db, conferenceId)]);

  const { data: rows, error } = await db
    .from("conference_topics")
    .select(
      "id, title, body, status, scheduled_at, table_label, deposit_purchase_id, organizations!inner(name, type, is_test)"
    )
    .eq("conference_id", conferenceId)
    .eq("organizations.is_test", Boolean(options.fixtures))
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  if (error) return { success: false, error: error.message };

  /*
    ⛔ Count only the ballots of the kind being shown. A test member's pick on a
    real pitch is not a vote, and it was being counted as one: the first look
    at this panel said "1 member has chosen" when no real member had.
  */
  const { data: ballotRows } = await db
    .from("conference_topic_ballots")
    .select("id, organizations!inner(is_test)")
    .eq("conference_id", conferenceId)
    .eq("organizations.is_test", Boolean(options.fixtures));
  const ballotIds = new Set((ballotRows ?? []).map((b) => b.id));
  const ballots = ballotIds.size;

  const ids = (rows ?? []).map((r) => r.id);
  const { data: selections } = ids.length
    ? await db.from("conference_topic_ballot_selections").select("topic_id, ballot_id").in("topic_id", ids)
    : { data: [] };
  const votes = new Map<string, number>();
  for (const sel of selections ?? []) {
    if (ballotIds.has(sel.ballot_id)) votes.set(sel.topic_id, (votes.get(sel.topic_id) ?? 0) + 1);
  }

  // What each deposit cost, tax included: the order line it was bought on.
  const purchaseIds = [...new Set((rows ?? []).map((r) => r.deposit_purchase_id).filter((id): id is string => Boolean(id)))];
  const { data: purchases } = purchaseIds.length
    ? await db.from("entity_purchases").select("id, order_item_id").in("id", purchaseIds)
    : { data: [] };
  const itemIds = (purchases ?? []).map((p) => p.order_item_id).filter((id): id is string => Boolean(id));
  const { data: depositItems } = itemIds.length
    ? await db.from("conference_order_items").select("id, total_cents").in("id", itemIds)
    : { data: [] };
  const itemTotal = new Map((depositItems ?? []).map((i) => [i.id, i.total_cents]));
  const depositCents = new Map(
    (purchases ?? []).map((p) => [p.id, p.order_item_id ? (itemTotal.get(p.order_item_id) ?? null) : null])
  );

  return {
    success: true,
    data: {
      dayLabel: day?.dayLabel ?? null,
      tablesRoom: day?.tablesRoom ?? null,
      talksRoom: day?.talksRoom ?? null,
      ballots,
      slots: presentationSlotStarts(day?.talkWindows ?? []).map((m) => ({ value: hhmm(m), label: clock(m) })),
      topics: (rows ?? []).map((r) => {
        const o = Array.isArray(r.organizations) ? r.organizations[0] : r.organizations;
        return {
          id: r.id,
          title: r.title,
          body: r.body,
          orgName: (o as { name?: string } | null)?.name ?? "",
          presentation: isPresentation((o as { type?: string } | null)?.type),
          status: r.status as StaffTopic["status"],
          votes: votes.get(r.id) ?? 0,
          startTime: r.scheduled_at ? hhmm(wallMinutesInZone(r.scheduled_at, timeZone)) : null,
          tableLabel: r.table_label,
          hasDeposit: Boolean(r.deposit_purchase_id),
          depositRefundCents: r.deposit_purchase_id ? (depositCents.get(r.deposit_purchase_id) ?? null) : null,
        };
      }),
    },
  };
}

/**
 * Staff decide what runs: "informed by the votes but not bound to them".
 *
 * ⛔ Running is the placement, not a press after it. A presentation runs by
 * being given one of the day's slots; a table conversation runs by being given
 * a table. There is no "approve" that leaves either without a place, because
 * the public page would then announce something with nowhere to be.
 *
 * Moderation rides the same verb: a new pitch waits as 'submitted', and
 * approving it is the move to 'proposed', where members can see and choose it.
 * Giving a waiting pitch a time or a table approves it too; there is no state
 * in which something is running but was never approved.
 *
 * ⛔ Declining moves no money. A partner's deposit is refunded from the order
 * screen, by a person, not as a side effect of this button.
 */
export async function placeTopic(params: {
  topicId: string;
  /** "approve" puts an awaiting-review pitch on the board; "undecide" returns any pitch to it. */
  decision: "approve" | "run" | "decline" | "undecide";
  /** "09:20". Required to run a presentation; optional for a table. */
  startTime?: string | null;
  /** Required to run a table conversation. */
  tableLabel?: string | null;
}): Promise<Result<null>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const db = createAdminClient();
  const { data: topic } = await db
    .from("conference_topics")
    .select("id, conference_id, status, scheduled_at, table_label, organizations!inner(type, is_test)")
    .eq("id", params.topicId)
    .maybeSingle();
  if (!topic) return { success: false, error: "That pitch no longer exists." };
  const o = Array.isArray(topic.organizations) ? topic.organizations[0] : topic.organizations;
  const presentation = isPresentation((o as { type?: string } | null)?.type);

  let patch: { status: string; scheduled_at: string | null; table_label: string | null };

  if (params.decision === "run") {
    const [day, timeZone] = await Promise.all([
      loadBigIdeasDay(db, topic.conference_id),
      conferenceTimeZone(db, topic.conference_id),
    ]);
    if (!day?.dayIso) return { success: false, error: "Big Ideas Day has no day on the schedule yet." };
    const startTime = params.startTime?.trim() || null;
    if (startTime && !/^\d{2}:\d{2}$/.test(startTime)) return { success: false, error: "That is not a time." };

    if (presentation) {
      if (!startTime) return { success: false, error: "Pick a time for this presentation." };
      const allowed = presentationSlotStarts(day.talkWindows).map(hhmm);
      if (!allowed.includes(startTime)) {
        return { success: false, error: "That time is outside the presentation windows on the schedule." };
      }
      // One room, one presenter at a time.
      const { data: others } = await db
        .from("conference_topics")
        .select("id, title, scheduled_at, organizations!inner(type)")
        .eq("conference_id", topic.conference_id)
        .eq("status", "scheduled")
        .eq("organizations.type", "Vendor Partner")
        // A fixture's slot never blocks a real presentation, nor the reverse.
        .eq("organizations.is_test", Boolean((o as { is_test?: boolean } | null)?.is_test))
        .neq("id", topic.id);
      const clash = (others ?? []).find(
        (x) => x.scheduled_at && hhmm(wallMinutesInZone(x.scheduled_at, timeZone)) === startTime
      );
      if (clash) return { success: false, error: `"${clash.title}" already has ${clock(toMinutes(startTime))}.` };
    } else if (!params.tableLabel?.trim()) {
      return { success: false, error: "Give this conversation a table." };
    }

    patch = {
      status: "scheduled",
      scheduled_at: startTime ? zonedWallTimeToUtcIso(day.dayIso, startTime, timeZone) : null,
      table_label: presentation ? null : (params.tableLabel?.trim() ?? null),
    };
  } else {
    patch = {
      status: params.decision === "decline" ? "declined" : "proposed",
      scheduled_at: null,
      table_label: null,
    };
  }

  const { error } = await db
    .from("conference_topics")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", topic.id);
  if (error) return { success: false, error: error.message };

  await logAuditEventSafe({
    action: "conference_topic_placed",
    entityType: "conference_topic",
    entityId: topic.id,
    actorId: auth.ctx.userId,
    actorType: "user",
    details: {
      conferenceId: topic.conference_id,
      from: { status: topic.status, scheduledAt: topic.scheduled_at, tableLabel: topic.table_label },
      to: patch,
    },
  });

  revalidatePath("/big-ideas-day");
  revalidatePath(`/admin/conference/${topic.conference_id}/schedule`);
  return { success: true, data: null };
}

/**
 * Send a declined presenter's deposit back, and take the slot it bought.
 *
 * Two things that already exist, in the order the booth cancellation does
 * them: the order's own refund (requestConferenceRefund, for exactly what the
 * deposit line cost with its tax), then the release of what was bought (the
 * purchase row, whose holding goes with it). The pitch then reads "no deposit
 * on record", because that is true.
 *
 * ⛔ A press of its own, never a side effect of declining: declining is
 * reversible and a refund is not.
 */
export async function refundPresentationDeposit(topicId: string): Promise<Result<{ refundedCents: number }>> {
  const auth = await requireAdmin();
  if (!auth.ok) return { success: false, error: auth.error };

  const db = createAdminClient();
  const { data: topic } = await db
    .from("conference_topics")
    .select("id, conference_id, organization_id, status, deposit_purchase_id")
    .eq("id", topicId)
    .maybeSingle();
  if (!topic) return { success: false, error: "That pitch no longer exists." };
  if (!topic.deposit_purchase_id) return { success: false, error: "No deposit is on record for this pitch." };
  if (topic.status !== "declined") {
    return { success: false, error: "Decline the pitch first. A deposit is refunded only when the presentation is not running." };
  }

  // One deposit can carry more than one pitch. It stays while any of them might run.
  const { data: siblings } = await db
    .from("conference_topics")
    .select("title, status")
    .eq("deposit_purchase_id", topic.deposit_purchase_id)
    .neq("id", topic.id)
    .in("status", ["submitted", "proposed", "scheduled"]);
  if (siblings?.length) {
    return {
      success: false,
      error: `This deposit also covers "${siblings[0].title}", which has not been declined.`,
    };
  }

  const { data: purchase } = await db
    .from("entity_purchases")
    .select("id, order_item_id")
    .eq("id", topic.deposit_purchase_id)
    .maybeSingle();
  const { data: item } = purchase?.order_item_id
    ? await db
        .from("conference_order_items")
        .select("id, order_id, total_cents")
        .eq("id", purchase.order_item_id)
        .maybeSingle()
    : { data: null };
  if (!purchase || !item) {
    return { success: false, error: "This deposit was not bought on an order, so there is nothing to refund from here." };
  }

  const { requestConferenceRefund } = await import("@/lib/actions/conference-commerce");
  const refund = await requestConferenceRefund(item.order_id, item.total_cents, {
    overrideReason: "Big Ideas Day presentation deposit, pitch not selected",
  });
  if (!refund.success) return { success: false, error: refund.error };

  const { error: releaseError } = await db.from("entity_purchases").delete().eq("id", purchase.id);
  await logAuditEventSafe({
    action: "big_ideas.deposit_refunded",
    entityType: "conference_topic",
    entityId: topic.id,
    actorId: auth.ctx.userId,
    actorType: "user",
    details: {
      orderId: item.order_id,
      refundedCents: item.total_cents,
      stripeRefundId: refund.data.stripeRefundId,
      purchaseId: purchase.id,
      released: !releaseError,
    },
  });
  if (releaseError) {
    return {
      success: false,
      error: `The refund went through (${refund.data.stripeRefundId}) but the presentation slot was not released: ${releaseError.message}. Do not refund again.`,
    };
  }

  revalidatePath("/big-ideas-day");
  revalidatePath(`/admin/conference/${topic.conference_id}/schedule`);
  return { success: true, data: { refundedCents: item.total_cents } };
}
