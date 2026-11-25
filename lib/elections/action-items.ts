/**
 * Handing the election's work to the people who actually do it.
 *
 * An election is a sequence of obligations with dates and named owners, and the
 * by-law names most of them: the board appoints the Nominating Committee
 * (Part V S1), the committee submits the slate and issues the call (S2(a),(b)),
 * the President appoints a scrutineer (S3(b)), the committee's Chair announces
 * the result at the AGM (S3(d)). None of that should arrive as a reminder in
 * somebody's personal notes — it belongs in the board's own action-item system,
 * assigned, dated, and visible at the meeting where it can still be acted on.
 *
 * Two design points worth stating:
 *
 *  - Each item is parented to the last board meeting BEFORE its deadline, not
 *    the meeting after. An action item that first appears at the meeting after
 *    its due date is an autopsy, not a task.
 *  - Owners are resolved from `governance_role_assignments`, so "the President"
 *    means whoever holds the office when the items are minted, and next year's
 *    President inherits the work without anyone editing code. Where an office is
 *    vacant the item is still created and reported as unassigned, because a
 *    missing owner is a fact the board needs rather than a reason to skip a
 *    constitutional step.
 */

import { createAdminClient } from "@/lib/supabase/admin";
import { resolveNoticeWindow } from "./agm-notice";
import type { Election, ScheduledElection } from "./service";
import { meetingReportMarker, type MeetingReportType } from "@/lib/board/meeting-reports";

/**
 * When notice of the AGM should GO OUT — the first day in the window on which
 * anyone will read it, not the last day it may legally be sent.
 *
 * Those are different dates for a January meeting, and dating the task to the
 * legal deadline is how a notice ends up correctly given into an empty building.
 */
function noticeShouldGoOut(election: ScheduledElection): string {
  const w = resolveNoticeWindow(election.schedule.agmDate);
  return w.recommendedOn ?? w.closesOn;
}

/** By-Law Part VII S7(b) — the proxy form deadline. */
function proxyFormDue(election: ScheduledElection): string {
  return resolveNoticeWindow(election.schedule.agmDate).proxyDueOn;
}

/** Offices the election process depends on. */
export type ElectionRoleKey =
  | "executive_director"
  | "president"
  | "treasurer"
  | "past_president"
  | "nominating_committee_chair";

export interface ElectionTaskTemplate {
  key: string;
  title: string;
  description: string;
  /** Which phase date this hangs off. */
  dueOn: (election: ScheduledElection) => string;
  /** Preferred owner first; later entries are fallbacks if the office is vacant. */
  owners: ElectionRoleKey[];
  /**
   * The report this item collects. Its own link then takes the file, and
   * attaching it is what completes the item (lib/board/meeting-reports.ts).
   */
  report?: MeetingReportType;
}

/**
 * When the meeting's papers are wanted: two weeks ahead, so they are in the
 * members' package while there is still time to read them.
 */
function papersDue(election: ScheduledElection): string {
  const [y, m, d] = election.schedule.agmDate.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d - 14)).toISOString().slice(0, 10);
}

/**
 * The election's obligations, in order.
 *
 * The Past-President leads the nominating process at CSC in practice, with the
 * President standing in when they are unavailable — so most nomination-side work
 * lists past_president first and falls back to president, then to the Executive
 * Director who runs the mechanics either way.
 */
export const ELECTION_TASKS: ElectionTaskTemplate[] = [
  {
    key: "appoint_nominating_committee",
    title: "Appoint the Nominating Committee for the {year} election",
    description:
      "By-Law Part V S1: the board appoints a Nominating Committee annually, and sets its size and duties in terms of reference. Recent practice has been for the Executive Director to fill it, which is a divergence from the by-law worth resolving one way or the other — either bring the appointment back to the board, or amend the by-law to match what the association actually does.\n\nWhile the committee is being appointed, agree what happens if two candidates tie for the last seat. By-Law No. 1 prescribes nothing. Two readings are defensible: the members elect at the AGM (Part V S3(e)), so the tie goes to the floor; or the motion is defeated (Part VII S8), the seat is vacant, and the board appoints (Part IV S3). The software will stop and ask rather than break a tie, so the answer has to exist before December.\n\nHOW: the appointment itself is a board decision and happens in the room, not in the software. To give the committee access to the review screens afterwards, grant them the Nominating Committee role under Admin → Pages & Permissions; the election screens read that role, so nothing else needs doing.",
    dueOn: (e) => e.schedule.nominationsOpenAt,
    owners: ["past_president", "president", "executive_director"],
  },
  {
    key: "submit_slate",
    title: "Submit the continuing directors and the Nominating Committee's slate for {year}",
    description:
      "By-Law Part V S2(a): no fewer than 120 days before the AGM, the Nominating Committee submits the list of continuing directors and a slate of nominees for the vacant positions.\n\nThe slate must contain exactly the number of seats being filled. More than that and the acclamation branch is incoherent — you cannot acclaim five people into four seats.\n\nHOW: the cycle has to exist before anything else can happen. Admin → Elections → \"Open a cycle\", check the seat count against the term register, and open it. That creates the election, publishes the members-only AGM event, and puts these obligations on the board's list. Committee nominations are then entered on the election screen; a nomination the committee puts forward does not need co-signatures, unlike one from a member.",
    dueOn: (e) => e.schedule.nominationsOpenAt,
    owners: ["past_president", "president", "executive_director"],
  },
  {
    key: "issue_call",
    title: "Send the call for nominations to the membership for {year}",
    description:
      "By-Law Part V S2(b): the call goes to every member institution no fewer than 120 days before the AGM, and must include the slate and a nomination form.\n\nHOW: Admin → Elections → the cycle → \"Send the call for nominations\" on the timeline. It emails every administrator at each currently eligible institution, and the same press is what OPENS nominations — the nomination form turns members away until it has gone out. It records that it was sent and refuses to send a second time.\n\nCheck the electorate figure on that screen before pressing it. Institutions that have not completed their renewal cannot nominate, co-sign or vote and are not in the count, so sending before the renewal cycle has landed reaches far fewer stores than the membership list suggests. Members nominate at /elections/<cycle>/nominate, which the email links to.",
    dueOn: (e) => e.schedule.nominationsOpenAt,
    owners: ["executive_director"],
  },
  {
    key: "chase_incomplete",
    title: "Chase incomplete {year} nominations before they lapse",
    description:
      "A nomination reaches the ballot only when the nominee has accepted, their institution has granted permission for them to serve (Part V S2(d)), and the required co-signatures are in. Anything short of that on the closing date does not go forward.\n\nHOW: the cycle's review screen lists every nomination with exactly what it is still missing, and \"Chase incomplete nominations\" emails those nominees. That button only appears while something is actually outstanding.\n\nSome gaps cannot be closed by the nominee: the store's permission has to come from a colleague at the same institution, and co-signatures from administrators at two other member stores. Those are worth a phone call rather than a second email. If the committee wants to ask someone to stand down, \"Ask on their nomination page\" puts the question on the nominee's own page — it sends nothing, so tell them directly as well.",
    dueOn: (e) => e.schedule.nominationsCloseAt,
    owners: ["executive_director"],
  },
  {
    key: "close_nominations",
    title: "Close {year} nominations and confirm whether a ballot is needed",
    description:
      "By-Law Part V S2(c): additional nominations may be submitted up to 90 days before the AGM. After that the field is fixed.\n\nIf more nominees stand than there are seats, a ballot goes out. If not, the nominees are acclaimed and there is no vote. HOW: on the cycle's timeline, \"Close nominations\" takes you down to the panel that does it, where a confirmation has to be ticked before the button will work. It refuses before the published closing date — the window was announced to members and cannot be shortened after the fact — but it will let you close late.\n\nClosing writes the field down: after this the ballot cannot change, which is the whole point, since a member who votes early must be looking at the same ballot as one who votes late. The screen states whether the outcome is a ballot or an acclamation before you commit.",
    dueOn: (e) => e.schedule.nominationsCloseAt,
    owners: ["past_president", "president", "executive_director"],
  },
  {
    key: "appoint_scrutineer",
    title: "Appoint a scrutineer to receive and count the {year} ballots",
    description:
      "By-Law Part V S3(b): the President appoints a scrutineer to receive and count the ballots.\n\nThis is the audit role. The scrutineer can see which institutions returned a ballot and the totals per candidate, and can confirm the two reconcile — but not how any institution voted. That link is destroyed when the ballots are sealed, deliberately and irreversibly.\n\nHOW: the appointment is the President's and happens in the room. It is recorded on the cycle's \"Ballots & audit\" screen at the moment of certification, where the scrutineer is chosen from a list of member-store administrators. Their working view is that same screen: the roll of institutions that voted, the totals, and whether the two reconcile.",
    dueOn: (e) => e.schedule.ballotsOpenAt,
    owners: ["president", "past_president"],
  },
  {
    key: "circulate_ballots",
    title: "Circulate {year} ballots to the membership",
    description:
      "By-Law Part V S3(a): if additional nominations were received, ballots are circulated no less than 60 days before the AGM, listing candidates alphabetically and stating how many directors are to be elected.\n\nHOW: on the cycle's timeline, \"Tell members voting is open\". It emails every eligible institution a link to /elections/<cycle>/ballot.\n\nEach institution gets ONE ballot however many administrators it has, and any of them can open it and change it until voting closes. Pressing the button again later does not repeat the announcement — it becomes a reminder, and it skips every institution that has already voted.",
    dueOn: (e) => e.schedule.ballotsOpenAt,
    owners: ["executive_director"],
  },
  {
    key: "chase_turnout",
    title: "Chase institutions that have not returned a {year} ballot",
    description:
      "Ballots are due back no less than 30 days before the AGM (Part V S3(c)).\n\nTurnout is measured from ballots actually returned, not from whether anyone opened an email — delivery tracking is not currently recording anything, so the returned count is the only figure worth acting on. HOW: \"Remind those who have not voted\" on the cycle's timeline. It goes only to institutions with no ballot returned. The reminder schedule itself is configurable further down that screen — labelled steps, each with its own audience and how many days before close it fires, and it moves off weekends and holidays rather than landing on them.\n\nTurnout is measured from ballots actually returned, not from whether anyone opened an email — delivery tracking records nothing at present, so the returned count is the only figure worth acting on. Every director is also an administrator of their own institution; if turnout is limited to them, the board has effectively re-elected itself, and that is worth a round of phone calls.",
    dueOn: (e) => e.schedule.ballotsCloseAt,
    owners: ["executive_director"],
  },
  {
    key: "agm_notice",
    title: "Give notice of the {year} annual general meeting",
    description:
      "By-Law Part VII S4(b): notice of the time and place must reach every member entitled to vote, by electronic means, during a period of 21 to 35 days before the meeting.\n\nThis is a WINDOW, not a deadline — too early is as defective as too late. Miss the 21-day floor and notice was not given as the by-laws require, which leaves the meeting improperly called and everything decided at it open to challenge, including the election of directors.\n\nThe due date on this item is the day the window OPENS, not the day it closes, and that is deliberate. Campus stores close from the third Friday of December until the new year, so for a January meeting almost the whole window falls into a period when notice is legally given and read by nobody. Send it on the opening day — which is this board meeting — and the membership actually sees it.\n\nUnlike the ballot dates, this window cannot be moved earlier: it is fixed relative to the meeting. HOW: \"Give notice of the meeting\" on the cycle's timeline. It needs the meeting's TIME — Part VII S4 requires the time and place, so it refuses without one — and it will not send while the meeting's event page is still a draft, because the link in the notice would show members nothing. Publish the event first under Admin → Events.\n\nThe screen shows how many usable days remain and refuses on the wrong side of the window. It also reports any institution with no administrator to give notice TO: that is a compliance problem rather than a delivery failure, and it has to be fixed before the window closes, not after.\n\nSending this also sends the proxy form where the dates allow, discharging both obligations in one press.",
    dueOn: (e) => noticeShouldGoOut(e),
    owners: ["executive_director"],
  },
  {
    key: "agm_proxy_form",
    title: "Send the proxy form for the {year} annual general meeting",
    description:
      "By-Law Part VII S7(b): members eligible to vote must be provided with the proxy form 30 days before the meeting.\n\nA proxyholder must be an employee of the member's own store or the primary contact of another member store, and a proxy is valid only for the meeting it was given for.\n\nHOW: \"Send the proxy form\" on the cycle's timeline, if it did not already go with the notice — the screen says \"Sent\" and the date when it has. It links members to /elections/<cycle>/proxy, where they appoint someone directly; appointments appear on the cycle's \"Proxy register\" screen, which is also where a paper or faxed form gets entered.\n\nUnlike the notice, a late proxy form is still worth sending: it leaves a member worse off but does not invalidate the meeting, and it goes out with a note saying so.",
    dueOn: (e) => proxyFormDue(e),
    owners: ["executive_director"],
  },
  {
    key: "agm_financial_statements",
    title: "Get the reviewed financial statements in for the {year} annual general meeting",
    description:
      "The meeting receives and approves the reviewed statements, so members have to be able to read them beforehand. They come from the public accountant, and nothing here can produce them.\n\nThey are the one paper the members' package is held incomplete for. It can still be sent without them, but members are then told the statements are still to come.\n\nHOW: send the reviewed statements to the Executive Director, who attaches them on the meeting under Admin \u2192 AGM & Members' Meetings. Mark this item complete once they have gone.",
    dueOn: (e) => papersDue(e),
    owners: ["treasurer", "executive_director"],
  },
  {
    key: "president_report",
    title: "Send in the President's report for the {year} annual general meeting",
    description:
      "The President's report is given at the meeting. A written copy sent ahead goes into the members' package beside the agenda and the statements, and the minutes can then quote it instead of reconstructing it from the recording.\n\nHOW: open this item's link and attach the report as a PDF or a Word document. Attaching it is what completes the item. It shows in the members' package straight away, and sending a newer copy replaces it.\n\nThe package does not wait for it. If the report is not in when the package goes out, the package goes without it and the report appears on the same page when it arrives.",
    dueOn: (e) => papersDue(e),
    owners: ["president"],
    report: "president_report",
  },
  {
    key: "treasurer_report",
    title: "Send in the Treasurer's report for the {year} annual general meeting",
    description:
      "The Treasurer's report is given at the meeting, alongside the reviewed statements. A written copy sent ahead goes into the members' package, and the minutes can then quote it instead of reconstructing it from the recording.\n\nHOW: open this item's link and attach the report as a PDF or a Word document. Attaching it is what completes the item. It shows in the members' package straight away, and sending a newer copy replaces it.\n\nThe package does not wait for it. If the report is not in when the package goes out, the package goes without it and the report appears on the same page when it arrives.",
    dueOn: (e) => papersDue(e),
    owners: ["treasurer"],
    report: "treasurer_report",
  },
  {
    key: "certify_result",
    title: "Seal the {year} ballots, count, and certify the result",
    description:
      "Sealing removes the link between every ballot and the institution that cast it. It is irreversible, and afterwards a disputed ballot cannot be traced back — that is the point of it, but it should be done knowingly.\n\nHOW: both happen on the cycle's \"Ballots & audit\" screen. Sealing asks you to type SEAL, because it cannot be undone. Certifying is the button beneath it, and that is where the scrutineer is recorded.\n\nIf two candidates tie for the last seat the count stops and names them rather than picking one, and certification stays blocked until someone records how the tie was resolved and on what authority — that text becomes the association's precedent, so write it as something a future board would be content to be bound by.",
    dueOn: (e) => e.schedule.ballotsCloseAt,
    owners: ["president", "past_president", "executive_director"],
  },
  {
    key: "announce_result",
    title: "Announce the result at the {year} annual general meeting",
    description:
      "By-Law Part V S3(d): the Chair of the Nominating Committee announces the ballot results, or the acclaimed candidates where no additional nominations were received. Under S3(e) the members then elect the directors who had the most votes.\n\nHOW: the certified result and a written announcement are on the cycle's \"Ballots & audit\" screen, in the past tense of a meeting that has happened — it names who was elected and the turnout, never the vote counts, and it cannot go out before the meeting.\n\nIf a tie went to the floor, this is where it is settled.",
    dueOn: (e) => e.schedule.agmDate,
    owners: ["nominating_committee_chair", "past_president", "president"],
  },
  {
    key: "elect_officers",
    title: "Elect the board's officers for {year}",
    description:
      "By-Law Part VI S1: the officers are appointed annually, and the board elects them at its first meeting after the annual general meeting. Until it does, the board HAS no officers \u2014 the previous year's titles lapse at the meeting and are not carried over.\n\nThat matters beyond tidiness. The public board page at /about takes its titles from the register, so between the AGM and this election it will show the directors with no offices against their names, which is the truthful state. It is also the window in which nothing can be signed by the Treasurer, because nobody is.\n\nHOW: Admin \u2192 Board Portal \u2192 Register. Each director has a Set an office control; choose the office, the date the board elected them, and the date it runs to \u2014 which defaults to the next annual general meeting, because that is when it lapses. Recording an office ends whoever held it before, so there is never more than one Treasurer. Record the minute that elected them in the note.\n\n\u26a0\ufe0f Officers are not appointable capabilities and never appear in the appointment panel \u2014 an office is not a permission you grant, it is one the board confers.",
    // The board cannot elect officers before it exists. Due at the meeting
    // where the new board first sits, which is the AGM itself at the earliest.
    dueOn: (e) => e.schedule.agmDate,
    owners: ["executive_director", "past_president"],
  },
];

export interface MintedTask {
  key: string;
  title: string;
  dueDate: string;
  meetingDate: string | null;
  assignedTo: { role: ElectionRoleKey; name: string } | null;
  /** Set when no holder of any listed office could be found. */
  unassignedReason?: string;
  created: boolean;
}

/**
 * Current holder of an office, if there is one.
 *
 * "Current" is the register's own test (holdsOn in lib/governance/register.ts):
 * the term has started and its end, which is EXCLUSIVE, has not been reached.
 * This used to ask for a term with no end date at all. Offices are now recorded
 * as running to the next annual general meeting, so that found nobody but the
 * Executive Director, and every item meant for the President or the Treasurer
 * was raised with no owner.
 */
async function resolveRoleHolder(
  bodyId: string,
  roleKey: ElectionRoleKey
): Promise<{ profileId: string; name: string } | null> {
  const db = createAdminClient();
  const today = new Date().toISOString().slice(0, 10);
  const { data } = await db
    .from("governance_role_assignments")
    .select("person_profile_id, profiles:person_profile_id(display_name)")
    .eq("body_id", bodyId)
    .eq("role_key", roleKey)
    .lte("term_start", today)
    .or(`term_end.is.null,term_end.gt.${today}`)
    .limit(1);

  const row = data?.[0];
  if (!row?.person_profile_id) return null;
  return {
    profileId: row.person_profile_id as string,
    name: (row.profiles as { display_name: string } | null)?.display_name ?? "Unnamed",
  };
}

/**
 * The last board meeting on or before a date.
 *
 * Deliberately BEFORE: an action item that first surfaces at the meeting after
 * its due date is a post-mortem. Returns null when nothing precedes it, which
 * happens when the deadline falls before the next scheduled meeting — reported
 * rather than silently attached to the wrong one.
 */
async function meetingBefore(date: string): Promise<{ id: string; date: string } | null> {
  const db = createAdminClient();
  const { data } = await db
    .from("board_meetings")
    .select("id, meeting_date")
    .lte("meeting_date", date)
    .order("meeting_date", { ascending: false })
    .limit(1);

  const row = data?.[0];
  return row ? { id: row.id as string, date: row.meeting_date as string } : null;
}

/**
 * Create the election's action items, assigned to whoever currently holds each
 * office. Idempotent — re-running adds only what is missing, matched on the
 * title, so a second press does not double the board's list.
 */
export async function mintElectionActionItems(
  election: ScheduledElection,
  options: { dryRun?: boolean } = {}
): Promise<MintedTask[]> {
  const db = createAdminClient();
  const results: MintedTask[] = [];

  for (const task of ELECTION_TASKS) {
    const dueDate = task.dueOn(election);
    const title = task.title.replace("{year}", String(election.cycleYear));

    let holder: { profileId: string; name: string } | null = null;
    let usedRole: ElectionRoleKey | null = null;
    for (const role of task.owners) {
      holder = await resolveRoleHolder(election.bodyId, role);
      if (holder) {
        usedRole = role;
        break;
      }
    }

    const meeting = await meetingBefore(dueDate);

    // Deduped by title across EVERY action item, with no election or year
    // scoping — which is why every title above must carry {year}. Nine of them
    // did not, and the effect was silent: opening a second cycle while the
    // previous one's items still existed matched those rows and skipped nine of
    // the twelve obligations, so the board was simply never told to send the
    // call, close nominations, or circulate ballots for that cycle. Nothing
    // errored; the tasks just were not there.
    const { data: existing } = await db
      .from("board_action_items")
      .select("id, status")
      .eq("title", title)
      .limit(1);

    const alreadyThere = (existing?.length ?? 0) > 0;
    let created = false;

    // "Create or REFRESH" — and refresh used to mean nothing. An item that
    // already existed was skipped entirely, so its description was frozen at
    // whatever the software could do on the day it was first raised. These
    // descriptions carry the instructions for actually doing the job, and they
    // go stale every time the tooling changes; an officer following a
    // year-old one would be told to look for buttons that have moved.
    //
    // Only the description, and only while the item is still open: due dates
    // may have been moved to suit a meeting and assignees reassigned by a
    // person, and a completed item is a record of what was done under the
    // guidance of the day. Neither is ours to rewrite.
    if (alreadyThere && !options.dryRun && existing?.[0]?.status === "open") {
      await db
        .from("board_action_items")
        .update({ description: task.description })
        .eq("id", existing[0].id as string);
    }

    // A report is filed against the members' meeting itself, so without one
    // there is nowhere for the item's link to put the file.
    const marker = task.report && election.meetingId ? meetingReportMarker(election.meetingId, task.report) : null;
    const nowhereToFile = Boolean(task.report) && !marker;

    if (!alreadyThere && !options.dryRun && meeting && !nowhereToFile) {
      const { data: last } = await db
        .from("board_action_items")
        .select("sort_order")
        .eq("meeting_id", meeting.id)
        .order("sort_order", { ascending: false })
        .limit(1)
        .maybeSingle();

      const { error } = await db.from("board_action_items").insert({
        meeting_id: meeting.id,
        title,
        description: task.description,
        assignees: holder ? [holder.profileId] : [],
        due_date: dueDate,
        sort_order: ((last?.sort_order as number) ?? -1) + 1,
        source: "manual",
        ...(marker ? { source_excerpt: marker } : {}),
      });
      created = !error;
    }

    results.push({
      key: task.key,
      title,
      dueDate,
      meetingDate: meeting?.date ?? null,
      assignedTo: holder && usedRole ? { role: usedRole, name: holder.name } : null,
      unassignedReason: nowhereToFile
        ? "This election is not connected to a members' meeting, so there is nowhere to file the report. Connect the meeting and raise the items again."
        : holder
        ? undefined
        : `No current holder of: ${task.owners.join(", ")}. The item is still on the board's list, unassigned.`,
      created: created || (alreadyThere ? false : created),
    });
  }

  return results;
}
