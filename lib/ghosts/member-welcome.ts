/**
 * Welcoming a member store: which ones have arrived, and what the post says.
 *
 * Pure — no I/O — so both halves can be tested without a database or Circle.
 *
 * The rule here is the partner rule inverted. A partner who returns is not
 * announced (`fetchRecentFirstActivations` filters them out); a store that
 * returns is usually the whole story. What must never be announced is a store
 * that simply paid late, because it never left.
 *
 * VOICE — Stephen Thomas, not a ghost. The wording is his own Saint Mary's post
 * (Announcements, 2026-09-25). It is a starting point he edits and approves,
 * and it posts under his name.
 */

import { para, text, type PMNode } from "@/lib/ghosts/new-partner-post";

/**
 * Arrivals before this are not drafted. Saint Mary's (2026-09-25) was welcomed
 * by hand, and a welcome months after a store joined is worse than none.
 */
export const MEMBER_WELCOMES_SINCE = "2026-10-01T00:00:00Z";

export type ArrivalKind = "joined" | "back";

export interface MembershipLogRow {
  id: string;
  organization_id: string;
  from_status: string | null;
  to_status: string;
  triggered_by: string;
  created_at: string;
}

export interface MemberArrival {
  organizationId: string;
  /** The membership_state_log row that made the store active. */
  logId: string;
  kind: ArrivalKind;
  arrivedAt: string;
}

const ACTIVE = new Set(["active", "reactivated"]);

/**
 * Every time a store joined, or came back after being canceled, in log order.
 *
 * Reads each store's history forward, because the last hop alone cannot tell
 * these apart: a store revived from canceled pays its way `grace → active`,
 * which is exactly what a late renewal looks like. Only the earlier
 * `canceled → grace` says it had left.
 *
 *  - applied/approved → active            joined
 *  - canceled → grace → … → active        back (Revive & bill, then payment)
 *  - canceled → active, by Stripe         back
 *  - canceled → active, by an admin       neither: that is Restore, undoing a
 *                                         cancellation that should not have
 *                                         happened (Langara, 2026-09)
 *  - grace/locked → active/reactivated    neither: paid late, never left
 */
export function findMemberArrivals(rows: MembershipLogRow[]): MemberArrival[] {
  const byOrg = new Map<string, MembershipLogRow[]>();
  for (const row of rows) {
    const list = byOrg.get(row.organization_id) ?? [];
    list.push(row);
    byOrg.set(row.organization_id, list);
  }

  const arrivals: MemberArrival[] = [];

  for (const [organizationId, history] of byOrg) {
    history.sort((a, b) => a.created_at.localeCompare(b.created_at));

    let hasLeft = false;
    let pending: ArrivalKind | null = null;

    for (const row of history) {
      if (row.to_status === "canceled") {
        hasLeft = true;
        pending = null;
        continue;
      }

      if (row.from_status === "canceled") {
        hasLeft = true;
        const isRestore = ACTIVE.has(row.to_status) && row.triggered_by === "admin";
        pending = isRestore ? null : "back";
      } else if (row.to_status === "applied" || row.to_status === "approved") {
        pending = hasLeft ? "back" : "joined";
      } else if (row.from_status === "approved" && !pending) {
        // The log starts 2026-08-10, so an approval can predate it.
        pending = hasLeft ? "back" : "joined";
      }

      if (ACTIVE.has(row.to_status) && pending) {
        arrivals.push({
          organizationId,
          logId: row.id,
          kind: pending,
          arrivedAt: row.created_at,
        });
        pending = null;
      }
    }
  }

  return arrivals.sort((a, b) => a.arrivedAt.localeCompare(b.arrivedAt));
}

/** "A", "A and B", "A, B and C" — the way he wrote it. */
function joinNames(names: string[]): string {
  if (names.length < 2) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export interface MemberWelcomeInput {
  organizationName: string;
  kind: ArrivalKind;
  /** People to thank by name. May be empty. */
  people: string[];
}

/** The first draft of the title and the words. Both are editable. */
export function draftMemberWelcome(input: MemberWelcomeInput): { title: string; message: string } {
  const name = input.organizationName.trim();
  const isBack = input.kind === "back";

  const news = isBack ? `${name} is back in CSC!` : `${name} has joined CSC!`;
  const thanks = joinNames([...input.people, `all of ${name}`]);

  return {
    title: isBack ? `${name} is back!` : `${name} has joined CSC!`,
    message: [
      `Hey everyone, exciting news! ${news} Let’s give them a warm welcome!`,
      `Thanks so much to ${thanks} for joining the community!`,
    ].join("\n\n"),
  };
}

/** The words exactly as written, one paragraph per line. Nothing is added. */
export function buildMemberWelcomeBody(message: string): {
  body: { type: "doc"; content: PMNode[] };
} {
  const paragraphs = message
    .split(/\n+/)
    .map((line) => line.trim())
    .filter(Boolean);

  return { body: { type: "doc", content: paragraphs.map((line) => para(text(line))) } };
}
