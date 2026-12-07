"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { proposeTopic, saveTopicBallot, type TopicChip } from "@/lib/actions/conference-topics";
import GreyBlur from "@/components/ui/GreyBlur";
import { roomPhrase } from "@/lib/conference/big-ideas-day";

/**
 * The Big Ideas Day topic board: everything proposed, and what this member
 * picked out of it.
 *
 * Two headed lists over ONE board. A partner's pitch is a formal presentation
 * in one room; a member's is an informal table conversation in another (Steve,
 * 2026-11-20). Under one heading the page told members to "sit at" a talk.
 *
 * ⛔ The split is a heading, not a second system. Both lists are the same
 * chips, the same picks and the same ballot, so the choice is still open
 * across all of it. What decides the list is who proposed it, which is the
 * line the deposit already draws: partners pay to pitch a presentation,
 * members pay nothing to put a table forward.
 */
export default function TopicBoard({
  conferenceId,
  organizationId,
  topics,
  hasBallot,
  canVote,
  canPropose,
  proposeBlockedReason,
  viewerIsPartner,
  deadlineLabel,
  tablesRoom,
  talksRoom,
  presentationMinutes,
  signedOut,
  openPropose = false,
}: {
  conferenceId: string;
  organizationId: string | null;
  topics: TopicChip[];
  hasBallot: boolean;
  canVote: boolean;
  canPropose: boolean;
  proposeBlockedReason: string | null;
  /**
   * ⛔ The $250 deposit is shown to a signed-in PARTNER and to nobody else.
   * It sat in the presentations description and in a box directly above the
   * member's "Put a topic forward" button, and read as the price of having an
   * idea (Kari and Sean, 2026-11-26: "It makes it look like people giving
   * ideas need to pay"). A member store has no use for it anywhere.
   */
  viewerIsPartner: boolean;
  /** e.g. "Friday, December 4" — the date pitches have to be in by. */
  deadlineLabel: string | null;
  /** Room names off the schedule. Null until the build workspace names one. */
  tablesRoom: string | null;
  talksRoom: string | null;
  presentationMinutes: number;
  /**
   * A signed-out reader sees each list, then that list's own way in, greyed
   * out behind a sign-in. The site's one greyed-out pattern (GreyBlur), over
   * the real form rather than a drawing of one.
   */
  signedOut: boolean;
  /**
   * Arrived on the "suggest a topic" link (/big-ideas-day?suggest=1, the one
   * posted in Circle): the form is already open and in view.
   */
  openPropose?: boolean;
}) {
  // Running pitches lead each list, presentations in the order they run.
  const runningFirst = (a: TopicChip, z: TopicChip) =>
    Number(z.running) - Number(a.running) || (a.startsAt ?? "").localeCompare(z.startsAt ?? "", undefined, { numeric: true });
  const presentations = topics.filter((t) => t.orgType === "Vendor Partner").sort(runningFirst);
  const tables = topics.filter((t) => t.orgType !== "Vendor Partner").sort(runningFirst);
  const groups = [
    {
      key: "presentations",
      heading: "Presentations",
      // What it is, then what THIS reader does about it. A member RSVPs; a
      // partner pitches (and only the partner hears about the deposit).
      about:
        `A partner presents for ${presentationMinutes} minutes in ${roomPhrase("talks", talksRoom)}, ` +
        `then stays in the room for questions. ` +
        // The deposit is not here. A partner gets it once, in the note beside
        // their own Pitch button; nobody else gets it at all.
        (canVote ? `RSVP to the ones you plan to attend.` : `Member stores RSVP to the ones they plan to attend.`),
      // Whose list this is to add to.
      proposer: "partner" as const,
      empty: "No presentations pitched yet.",
      signInMessage: "Sign in to pitch a presentation or RSVP to one.",
      topics: presentations,
    },
    {
      key: "tables",
      heading: "Table conversations",
      about:
        `An informal conversation around a table in ${roomPhrase("tables", tablesRoom)}. ` +
        `No slides and no presenter. Any member can put one forward, and it costs nothing. ` +
        (canVote ? `Pick the ones you'd sit at.` : `Member stores pick the ones they'd sit at.`),
      proposer: "member" as const,
      empty: "No table conversations put forward yet.",
      signInMessage: "Sign in to put a topic forward for discussion.",
      topics: tables,
    },
  ];
  const [chosen, setChosen] = useState<string[]>(topics.filter((t) => t.chosen).map((t) => t.id));
  const [voted, setVoted] = useState(hasBallot);
  const [status, setStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);

  /**
   * ⛔ THE SAVE BELONGS TO THE CLICK, NEVER TO AN EFFECT WATCHING `chosen`.
   *
   * React double-invokes effects in development, so a save-on-change effect
   * would fire on mount with the initial value. For MeetingPreferencesEditor
   * that destroyed a saved choice. Here it would be worse: an empty array is
   * the real answer "none of these", so a stray mount write would silently
   * convert "has not voted" into "read them all and wanted none".
   *
   * Debounced from the handler instead. Mounting writes nothing at all.
   */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<string[] | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);

  function queueSave(next: string[]) {
    if (!organizationId) return;
    pending.current = next;
    setStatus("saving");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      const attempt = pending.current;
      if (!attempt) return;
      const result = await saveTopicBallot({ conferenceId, organizationId, topicIds: attempt });
      if (pending.current !== attempt) return; // superseded
      if (!result.success) {
        setError(result.error);
        setStatus("idle");
        return;
      }
      setError(null);
      setVoted(true);
      setStatus("saved");
    }, 500);
  }

  function toggle(topicId: string) {
    setChosen((current) => {
      const next = current.includes(topicId)
        ? current.filter((id) => id !== topicId)
        : [...current, topicId];
      queueSave(next);
      return next;
    });
  }

  return (
    <section className="mt-10">
      {/*
        Copy owned by the page-writing session: see
        planning/town-hall-followup/05-big-ideas-day-page-copy.md. Changes to
        wording go through there, so the page and the five invitation emails
        stay in step.

        ⛔ Two verbs, one per list. Members RSVP to presentations and PICK
        table conversations. Nobody VOTES on anything on this board.

        The board decided this 2026-12-07 (Board Stuff, "Approval Needed: Big
        Ideas Day Post"): partners paid for their slots, so members do not vote
        on them; the board screens pitches and staff schedule them, and an
        RSVP only says "I plan to be in the room". It replaced "Vote on
        presentations" (Steve, 2026-11-20). Same chips, same ballot, same
        store: only the words changed. A table pick is still a signal, not a
        count that wins, and a table can take every pick and still not run.
      */}
      <h2 className="text-lg font-semibold text-gray-900">What gets talked about is up to you</h2>
      {canVote ? (
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-gray-600">
          {/* The longer explanation lives under "How it works" at the foot of the page. */}
          RSVP to the presentations you plan to attend and pick the table conversations
          you&apos;d want to sit at. Choose as many as you like, and if something&apos;s
          missing, add it.
        </p>
      ) : (
        <p className="mt-1 max-w-2xl text-sm text-gray-600">
          The topics below come from members and from partners. Partners pitch
          presentations and members put forward table conversations. Member stores RSVP
          to the presentations they plan to attend and pick the table conversations they
          want to sit at.
        </p>
      )}

      {
        groups.map((group) => (
        <div key={group.key} className="mt-6">
          <h3 className="text-sm font-semibold text-gray-900">{group.heading}</h3>
          <p className="mt-1 max-w-2xl text-sm leading-relaxed text-gray-600">{group.about}</p>
          {group.topics.length === 0 ? (
            <p className="mt-2 text-sm text-gray-500">{group.empty}</p>
          ) : null}
        <ul className="mt-2 space-y-2">
          {group.topics.map((topic) => {
            const picked = chosen.includes(topic.id);
            // Your own pitch, waiting for staff: shown to you, not yet choosable.
            const votable = canVote && !topic.awaitingReview;
            const Chip = votable ? "button" : "div";
            return (
              <li key={topic.id}>
                <Chip
                  {...(votable ? { type: "button" as const, onClick: () => toggle(topic.id) } : {})}
                  aria-pressed={votable ? picked : undefined}
                  className={`block w-full rounded-xl border p-4 text-left transition ${
                    picked
                      ? "border-[#EE2A2E] bg-[#fff1f1]"
                      : topic.awaitingReview
                        ? "border-dashed border-gray-300 bg-gray-50"
                        : "border-gray-200 bg-white" + (votable ? " hover:border-gray-400" : "")
                  }`}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-gray-900">{topic.title}</p>
                      {topic.body ? (
                        <p className="mt-1 text-sm leading-relaxed text-gray-600">{topic.body}</p>
                      ) : null}
                      <p className="mt-2 text-xs text-gray-400">Proposed by {topic.orgName}</p>
                      {topic.awaitingReview ? (
                        <p className="mt-2 inline-block rounded-full bg-amber-50 px-2.5 py-0.5 text-xs font-medium text-amber-800">
                          Waiting for review. Only your organisation can see this until it is approved.
                        </p>
                      ) : null}
                      {/* Staff have placed it: say when and where. */}
                      {topic.running ? (
                        <p className="mt-2 inline-block rounded-full bg-green-50 px-2.5 py-0.5 text-xs font-medium text-green-800">
                          {["Running", topic.startsAt ? `at ${topic.startsAt}` : null, topic.tableLabel ? `at table ${topic.tableLabel}` : null]
                            .filter(Boolean)
                            .join(" ")}
                        </p>
                      ) : null}
                    </div>
                    {/*
                      ⛔ No count rendered, deliberately. "No count shown, no
                      deadline on picking, no limit, no sense of a thing you can
                      get wrong — it's a signal, not a poll." A visible tally
                      turns picking into a leaderboard and quietly promises that
                      the top one runs, which is the promise we cannot keep.
                      `topic.votes` still comes back for staff, who do need it.
                    */}
                    {/* Says what the click meant: an RSVP on a talk, a pick on a table. */}
                    {picked ? (
                      <span className="shrink-0 rounded-full bg-[#EE2A2E] px-2.5 py-0.5 text-xs font-medium text-white">
                        {group.key === "presentations" ? "Going" : "Picked"}
                      </span>
                    ) : null}
                  </div>
                </Chip>
              </li>
            );
          })}
        </ul>
          {signedOut ? (
            <div className="mt-3 overflow-hidden rounded-xl">
              <GreyBlur
                requiredPermission="partner"
                unauthorizedMessage={group.signInMessage}
                ctaText="Sign In"
                ctaLink="/login"
              >
                <ProposeTopicForm conferenceId={conferenceId} organizationId={null} deadlineLabel={null} preview />
              </GreyBlur>
            </div>
          ) : null}
          {/*
            The way in sits under the list it adds to. It used to sit at the
            foot of the whole board, under the partners' deposit note, so a
            member reached "Put a topic forward" straight after reading about
            $250.
          */}
          {!signedOut && group.proposer === (viewerIsPartner ? "partner" : "member") ? (
            <>
              {group.proposer === "partner" && deadlineLabel ? (
                <p className="mt-3 rounded-lg border border-gray-200 bg-gray-50 p-4 text-sm leading-relaxed text-gray-700">
                  Pitch a presentation with a $250 deposit by <strong>{deadlineLabel}</strong>. The
                  board reviews each pitch, and we schedule the ones that go ahead and tell you your
                  time. Member stores RSVP to the talks they plan to attend. If your presentation
                  doesn&apos;t go ahead, your deposit comes back.
                </p>
              ) : null}
              {canPropose ? (
                <ProposeTopicForm
                  conferenceId={conferenceId}
                  organizationId={organizationId}
                  // ⛔ The date is the partners' $250 pitch deadline. Member
                  // table topics have no close date, and the member form was
                  // printing "Topics close Friday, December 4." under the very
                  // link the Circle post sends them to, days after it passed.
                  deadlineLabel={group.proposer === "partner" ? deadlineLabel : null}
                  startOpen={openPropose}
                  kind={group.proposer}
                />
              ) : proposeBlockedReason ? (
                <p
                  // The link lands here too, so a partner without a slot sees why.
                  ref={openPropose ? (el) => el?.scrollIntoView({ block: "center" }) : undefined}
                  className="mt-3 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900"
                >
                  {proposeBlockedReason}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
        ))
      }

      {canVote ? (
        <div className="mt-4 flex flex-wrap items-center gap-3 text-xs">
          {/*
            "None of these" is an explicit act, not the absence of one. Clicking
            it writes a ballot with zero selections, which is how a member who
            read the list and wanted none of it is told apart from a member who
            never opened the page.
          */}
          <button
            type="button"
            onClick={() => { setChosen([]); queueSave([]); }}
            className="rounded-md border border-gray-300 px-3 py-1.5 font-medium text-gray-700 hover:bg-gray-50"
          >
            Nothing here for me yet
          </button>
          {status === "saving" ? <span className="text-gray-500">Saving…</span> : null}
          {status === "saved" ? (
            <span className="text-green-700">
              {chosen.length === 0 ? "Noted: nothing here yet." : "Saved."}
            </span>
          ) : null}
          {status === "idle" && voted && chosen.length === 0 ? (
            <span className="text-gray-500">You haven&apos;t chosen any of these.</span>
          ) : null}
          {error ? <span className="text-red-700">{error}</span> : null}
        </div>
      ) : null}

    </section>
  );
}

function ProposeTopicForm({
  conferenceId,
  organizationId,
  deadlineLabel,
  preview = false,
  startOpen = false,
  kind = "member",
}: {
  conferenceId: string;
  /** Null only in preview, where nothing can be submitted. */
  organizationId: string | null;
  deadlineLabel: string | null;
  /** The form as a signed-out reader sees it behind GreyBlur: open, and inert. */
  preview?: boolean;
  /** Open, scrolled to and focused on arrival: the deep link's landing. */
  startOpen?: boolean;
  /** Which list it adds to, so the button says what it does. */
  kind?: "member" | "partner";
}) {
  const [open, setOpen] = useState(preview || startOpen);
  const formRef = useRef<HTMLFormElement | null>(null);
  useEffect(() => {
    if (!startOpen) return;
    formRef.current?.scrollIntoView({ block: "center" });
    formRef.current?.querySelector("input")?.focus({ preventScroll: true });
  }, [startOpen]);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [isPending, startTransition] = useTransition();

  if (done) {
    return (
      <p className="mt-6 rounded-lg border border-green-200 bg-green-50 p-4 text-sm text-green-900">
        Thanks, we have it. We take a quick look at each one before it goes on the list, and
        yours will appear there once that is done.
      </p>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-6 rounded-md bg-[#EE2A2E] px-4 py-2 text-sm font-medium text-white hover:bg-[#b50001]"
      >
        {kind === "partner" ? "Pitch a presentation" : "Don\u2019t see yours? Put a topic forward"}
      </button>
    );
  }

  const inputClass =
    "mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-1 focus:ring-[#EE2A2E]";

  return (
    <form
      ref={formRef}
      className="mt-6 space-y-3 rounded-xl border border-gray-200 bg-white p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (preview || !organizationId) return;
        setError(null);
        startTransition(async () => {
          const result = await proposeTopic({ conferenceId, organizationId, title, body });
          if (!result.success) return setError(result.error);
          setDone(true);
        });
      }}
    >
      <label className="block">
        <span className="text-sm font-medium text-gray-700">Topic</span>
        <input value={title} onChange={(e) => setTitle(e.target.value)} required disabled={preview} className={inputClass} />
      </label>
      <label className="block">
        <span className="text-sm font-medium text-gray-700">What would you want to get into?</span>
        <textarea value={body} onChange={(e) => setBody(e.target.value)} rows={3} disabled={preview} className={inputClass} />
      </label>
      {error ? <p className="text-sm text-red-600">{error}</p> : null}
      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={isPending || preview}
          className="rounded-md bg-[#EE2A2E] px-4 py-2 text-sm font-medium text-white hover:bg-[#b50001] disabled:opacity-50"
        >
          {isPending ? "Adding…" : "Add this topic"}
        </button>
        <button type="button" disabled={preview} onClick={() => setOpen(false)} className="text-sm text-gray-500 hover:underline">
          Cancel
        </button>
        {deadlineLabel ? (
          <span className="text-xs text-gray-500">Topics close {deadlineLabel}.</span>
        ) : null}
      </div>
    </form>
  );
}
