"use server";

import { revalidatePath } from "next/cache";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAuthenticated, isGlobalAdmin } from "@/lib/auth/guards";
import { opensBenchmarkingAdmin } from "@/lib/auth/capability-names";

/**
 * Who is reading a store's submission, and what they made of it.
 *
 * ⛔ One row per submission, so "who has it" and "what they decided" cannot
 * disagree. Both halves live here because a reviewer's note is only meaningful
 * beside their decision: the note explains the choice, and a note saved without
 * one is an unfinished sentence.
 *
 * ⛔ This is NOT benchmarking.verified_by and must never be made to stand in
 * for it. Verification is the committee signing a year off. This is one person
 * saying a store's figures read as reasonable, which happens earlier, is done
 * by somebody else, and can come back as "look at this again".
 *
 * Reads and writes both go through createAdminClient(): the table carries RLS
 * with no policies and no grants, exactly like every other benchmarking table,
 * so a session-client write would match zero rows and report success.
 * Authorisation is the capability check below, not the database.
 */

export type ReviewOutcome = "approved" | "second_look";

export interface SubmissionReview {
  benchmarkingId: string;
  assignedTo: string | null;
  assignedToName: string | null;
  assignedAt: string | null;
  note: string | null;
  outcome: ReviewOutcome | null;
  decidedByName: string | null;
  decidedAt: string | null;
}

type Row = {
  benchmarking_id: string;
  assigned_to: string | null;
  assigned_at: string | null;
  note: string | null;
  outcome: string | null;
  decided_by: string | null;
  decided_at: string | null;
};

/** The reviewer capabilities, or a global admin. Same set that opens the page. */
async function guard() {
  const auth = await requireAuthenticated();
  if (!auth.ok) return { ok: false as const, error: auth.error };
  const { userId, globalRole, capabilities } = auth.ctx;
  if (!opensBenchmarkingAdmin(capabilities) && !isGlobalAdmin(globalRole)) {
    return { ok: false as const, error: "You are not reviewing this cycle." };
  }
  return { ok: true as const, userId };
}

/**
 * Display names for the two people on a review.
 *
 * Two ids, one lookup. ⛔ Never chunk-free `.in()` on a list that grows: the
 * year-wide read below can carry one per store, and PostgREST starts refusing
 * `.in()` well before the list looks long.
 */
async function namesFor(
  db: ReturnType<typeof createAdminClient>,
  ids: (string | null)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((i): i is string => Boolean(i)))];
  const out = new Map<string, string>();
  for (let i = 0; i < unique.length; i += 150) {
    const { data } = await db
      .from("profiles")
      .select("id, display_name")
      .in("id", unique.slice(i, i + 150));
    for (const p of data ?? []) {
      out.set(p.id as string, (p.display_name as string | null) ?? "");
    }
  }
  return out;
}

function shape(row: Row, names: Map<string, string>): SubmissionReview {
  return {
    benchmarkingId: row.benchmarking_id,
    assignedTo: row.assigned_to,
    assignedToName: row.assigned_to ? (names.get(row.assigned_to) ?? null) : null,
    assignedAt: row.assigned_at,
    note: row.note,
    outcome: (row.outcome as ReviewOutcome | null) ?? null,
    decidedByName: row.decided_by ? (names.get(row.decided_by) ?? null) : null,
    decidedAt: row.decided_at,
  };
}

/** The review on one submission, or null when nobody has touched it. */
export async function loadSubmissionReview(
  benchmarkingId: string,
): Promise<SubmissionReview | null> {
  const g = await guard();
  if (!g.ok) return null;

  const db = createAdminClient();
  const { data } = await db
    .from("benchmarking_submission_reviews")
    .select("benchmarking_id, assigned_to, assigned_at, note, outcome, decided_by, decided_at")
    .eq("benchmarking_id", benchmarkingId)
    .maybeSingle();

  if (!data) return null;
  const row = data as unknown as Row;
  return shape(row, await namesFor(db, [row.assigned_to, row.decided_by]));
}

/**
 * Every review in a cycle, keyed by submission, for the Submissions list.
 *
 * Returned as entries rather than a Map because a server component hands this
 * to a client one, and a Map does not survive that boundary.
 */
export async function loadReviewsForYear(
  fiscalYear: number,
): Promise<[string, SubmissionReview][]> {
  const g = await guard();
  if (!g.ok) return [];

  const db = createAdminClient();
  const { data: subs } = await db
    .from("benchmarking")
    .select("id")
    .eq("fiscal_year", fiscalYear);
  const ids = (subs ?? []).map((s) => s.id as string);
  if (ids.length === 0) return [];

  const rows: Row[] = [];
  for (let i = 0; i < ids.length; i += 150) {
    const { data } = await db
      .from("benchmarking_submission_reviews")
      .select("benchmarking_id, assigned_to, assigned_at, note, outcome, decided_by, decided_at")
      .in("benchmarking_id", ids.slice(i, i + 150));
    rows.push(...((data ?? []) as unknown as Row[]));
  }

  const names = await namesFor(
    db,
    rows.flatMap((r) => [r.assigned_to, r.decided_by]),
  );
  return rows.map((r) => [r.benchmarking_id, shape(r, names)]);
}

/**
 * Everyone who could be handed a store to read.
 *
 * ⛔ Carries the email because a display name is not an identity. Two profiles
 * for one person is normal here and neither is wrong: Kathy Wood has
 * kathy.wood@kpu.ca, which she signs in with, and a dormant
 * kathryn.wood2@kpu.ca from the February import. Only one holds a benchmarking
 * capability today, so the list happens to be unambiguous — but a picker whose
 * options are display names alone would render two identical "Kathy Wood"
 * entries the day the second one is granted anything, and record whichever was
 * clicked without a trace of which person it meant.
 */
export async function loadReviewers(): Promise<
  { id: string; name: string; email: string | null }[]
> {
  const g = await guard();
  if (!g.ok) return [];

  const db = createAdminClient();
  /*
    capability_contributions is the one answer to who holds what, and it
    carries display_name itself, so this needs no second lookup.

    ⛔ Its person column is subject_id, not profile_id, and the dates are
    term_start / term_end with term_end EXCLUSIVE. is_active already encodes
    that boundary, so trust it rather than recomputing the comparison here and
    getting the last day wrong. Somebody appears twice when they hold both
    capabilities, hence the dedupe.
  */
  const { data } = await db
    .from("capability_contributions")
    .select("subject_id, display_name")
    .in("capability", ["benchmarking.qa_verify", "benchmarking.committee_lead"])
    .eq("is_active", true);

  const byId = new Map<string, string>();
  for (const r of data ?? []) {
    const id = r.subject_id as string | null;
    if (id && !byId.has(id)) byId.set(id, (r.display_name as string | null) || "(no name)");
  }

  /*
    The email is only in auth.users: profiles has no email column, and a
    contacts row is keyed (person, org) so a reviewer can own several. Same
    getUserById fan-out as lib/benchmarking/note-notifications.ts, and bounded
    by the capability list — six people hold one today.
  */
  const ids = [...byId.keys()];
  const emails = new Map<string, string | null>();
  await Promise.all(
    ids.map(async (id) => {
      const { data } = await db.auth.admin.getUserById(id);
      emails.set(id, data?.user?.email ?? null);
    }),
  );

  return [...byId.entries()]
    .map(([id, name]) => ({ id, name, email: emails.get(id) ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Hand a store to somebody. Passing null takes it back off them. */
export async function assignSubmission(input: {
  benchmarkingId: string;
  assignedTo: string | null;
}): Promise<{ success: boolean; error?: string }> {
  const g = await guard();
  if (!g.ok) return { success: false, error: g.error };

  const db = createAdminClient();
  const { error } = await db.from("benchmarking_submission_reviews").upsert(
    {
      benchmarking_id: input.benchmarkingId,
      assigned_to: input.assignedTo,
      assigned_by: input.assignedTo ? g.userId : null,
      assigned_at: input.assignedTo ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "benchmarking_id" },
  );

  if (error) {
    console.error("[benchmarking/review] assign failed:", error.message);
    return { success: false, error: "Could not assign that." };
  }
  revalidatePath("/benchmarking/admin", "layout");
  return { success: true };
}

/**
 * Record what the reviewer made of the whole submission.
 *
 * The note travels with the outcome because they are one act: "second look,
 * because their rent went up six times" is one sentence, and splitting the save
 * would let half of it be recorded.
 */
export async function recordSubmissionReview(input: {
  benchmarkingId: string;
  outcome: ReviewOutcome;
  note: string;
}): Promise<{ success: boolean; error?: string }> {
  const g = await guard();
  if (!g.ok) return { success: false, error: g.error };

  if (input.outcome !== "approved" && input.outcome !== "second_look") {
    return { success: false, error: "Unknown outcome." };
  }
  /*
    ⛔ A second look has to say why. Approving needs no words — the figures
    spoke for themselves — but "look at this again" with nothing attached is
    work handed on with the reason left behind.
  */
  if (input.outcome === "second_look" && !input.note.trim()) {
    return { success: false, error: "Say what needs another look." };
  }

  const db = createAdminClient();
  const { error } = await db.from("benchmarking_submission_reviews").upsert(
    {
      benchmarking_id: input.benchmarkingId,
      note: input.note.trim() || null,
      outcome: input.outcome,
      decided_by: g.userId,
      decided_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "benchmarking_id" },
  );

  if (error) {
    console.error("[benchmarking/review] decision failed:", error.message);
    return { success: false, error: "Could not record that." };
  }
  revalidatePath("/benchmarking/admin", "layout");
  return { success: true };
}
