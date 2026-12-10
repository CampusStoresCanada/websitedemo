import Link from "next/link";
import MeetingSwapControl from "@/components/me/MeetingSwapControl";
import AgreeToDocument from "@/components/me/AgreeToDocument";
import type { PersonAgenda } from "@/lib/conference/person-agenda";
import type { SwapCapStatus } from "@/lib/scheduler/types";
import { describeUrgency, URGENCY_CLASS } from "@/lib/conference/deadline-urgency";
import { previousMeetingBooths } from "@/lib/conference/map-view";

/**
 * A person's days, in order.
 *
 * Grouped by day because that is how anyone at a conference thinks about it —
 * not by kind, not by what it cost. Times in the conference's own timezone,
 * never the reader's: someone in Vancouver looking at a Toronto agenda needs
 * to know when to be in the room, not when it is happening at home.
 */
export default function AgendaView({
  agenda,
  mapHref,
  conferenceId,
  swap,
}: {
  agenda: PersonAgenda;
  mapHref: string;
  conferenceId?: string;
  /** Null when this person holds no meeting seat, so nothing is swappable. */
  swap?: { capStatus: SwapCapStatus; frozen: boolean; freezeAt: string | null } | null;
}) {
  /**
   * ⛔ NO EARLY RETURN ON AN EMPTY SCHEDULE. This used to bail here, which threw
   * away the "Before you go" block with it — so a registered attendee whose
   * schedule had not been built yet was shown nothing they owed. At the point we
   * are asking for meeting preferences that is EVERY attendee, because the
   * schedule is built from the answers. The empty note now sits where the days
   * would be, below the deadlines, instead of replacing the whole view.
   */
  const conflicted = new Set(agenda.conflicts.flatMap((c) => [c.a, c.b]));
  // Where each meeting's walk starts, for the line on the map.
  const walkFrom = previousMeetingBooths(agenda.items);
  // One "today" for the whole render, so two rows cannot disagree about it.
  const todayISO = new Date().toISOString().slice(0, 10);

  return (
    <div className="space-y-4">
      {/* Said once, not on every meeting. A reader who wants to change something
          needs to know it is closed before they go hunting for the control. */}
      {swap?.frozen && (
        <p className="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 text-sm text-gray-600">
          The meeting schedule is final, so meetings can no longer be swapped. If something
          is genuinely wrong, conference staff can still help.
        </p>
      )}
      {agenda.deadlines.length > 0 && (
        // Before the days, because these are all due before the conference —
        // a timeline that starts now and ends when the doors open.
        <div className="rounded-lg border border-gray-200 bg-white p-3">
          <h3 className="text-sm font-semibold uppercase tracking-wider text-gray-500">
            Before you go
          </h3>
          <p className="mt-0.5 text-sm text-gray-500">
            Only you can answer these.
          </p>
          <ul className="mt-2 space-y-2">
            {agenda.deadlines.map((d) => (
              <li key={d.key} className="text-sm">
                <span className="font-medium text-gray-900">{d.label}</span>
                {d.dueOn ? (
                  <span className={URGENCY_CLASS[describeUrgency(d.dueOn, todayISO).tone]}>
                    {" "}— by {formatDayHeading(d.dueOn)}
                    {d.hardensBecause && (
                      // The consequence, not just the date. "By 11 January" is
                      // a fact; "after that, badges go to print and you collect
                      // yours at the desk" is a reason to act today.
                      <span className="block text-xs text-gray-500">
                        After that, {d.hardensBecause}.
                      </span>
                    )}
                    {/* Soft, and saying so matters: someone who reads a passed
                        date as a closed door stops telling us about an allergy,
                        which is the opposite of what the deadline is for. */}
                    {d.key === "dietary_restrictions" && (
                      <span className="text-gray-500">, or as soon as you can after</span>
                    )}
                  </span>
                ) : (
                  <span className="text-gray-500"> — needed {d.waitingOn}</span>
                )}
                {/*
                  A `go` item carries its OWN way in, because it is not answered
                  by the editor at the bottom of this block — it is answered by
                  using a control further down the page, and we can see whether
                  they did. Funnelling it into "Answer these" would send someone
                  to a modal that has no such control.
                */}
                {d.how === "go" && d.href && (
                  <Link
                    href={d.href}
                    className="ml-2 font-medium text-[#163D6D] hover:underline"
                  >
                    {d.ctaLabel ?? "Open"} &rarr;
                  </Link>
                )}
                {/* Agreed to right here: the editor at the bottom cannot do it. */}
                {d.how === "agree" && d.document && (
                  <AgreeToDocument
                    versionId={d.document.versionId}
                    title={d.document.title}
                    content={d.document.content}
                  />
                )}
              </li>
            ))}
          </ul>
          {/* One way in, for every kind of thing owed. Fields are typed and
              check-ins are ticked, but both are answered in the same place —
              a person should not have to learn which of their own details
              lives behind which control. */}
          {/*
            Only shown when something here is actually answered in the editor.
            A block holding one `go` item would otherwise offer "Answer it"
            pointing at a modal that cannot answer it.
          */}
          {agenda.deadlines.some((d) => d.how === "field" || d.how === "answer") && (
            <a
              href="#edit-conference"
              className="mt-3 inline-block rounded-md bg-[#163D6D] px-3 py-2 text-sm font-semibold text-white hover:bg-[#12325a]"
            >
              {agenda.deadlines.filter((d) => d.how === "field" || d.how === "answer").length === 1
                ? "Answer it"
                : "Answer these"}
            </a>
          )}
        </div>
      )}
      {agenda.conflicts.length > 0 && (
        // Flagged, never resolved for them. Two things at once is sometimes
        // deliberate — you leave the session early to get to your booth — and
        // silently dropping one would hide a decision that is theirs.
        <p className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          {agenda.conflicts.length === 1
            ? "Two things overlap on your agenda."
            : `${agenda.conflicts.length} pairs of things overlap on your agenda.`}{" "}
          They&rsquo;re marked below — you may well be doing both.
        </p>
      )}

      {agenda.items.length === 0 && (
        <p className="text-sm text-gray-600">
          Nothing on your agenda yet. It fills in as your registration and any extras
          are assigned to you.
        </p>
      )}

      {/*
        The agenda's own anchor, and it sits on the DAYS.
        `#conference_checklist` named this block when it was only a checklist.
        Placed above "Before you go" instead, a button that says "View My
        Schedule" landed the reader ~900px short of any meeting, on a list of
        deadlines — so the link kept its promise only if you scrolled.
      */}
      <div id="my_schedule" className="scroll-mt-20" />

      {agenda.dayKeys.map((dayKey) => {
        const dayItems = agenda.items.filter((i) => i.dayKeyLocal === dayKey);
        return (
          <section key={dayKey}>
            <h3 className="text-sm font-semibold uppercase tracking-wider text-gray-500">
              {formatDayHeading(dayKey)}
            </h3>
            <ul className="mt-2 divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
              {dayItems.map((item) => (
                <li key={item.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-3 py-2.5">
                  <span className="w-28 shrink-0 text-sm font-medium tabular-nums text-gray-900">
                    {timeRange(item.startsAt, item.endsAt, agenda.timeZone)}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="text-sm font-medium text-gray-900">{item.title}</span>
                    {item.reason === "meeting" && item.meetingAssignment && (
                      <span className="ml-2 text-sm text-gray-600">
                        with {item.meetingAssignment.exhibitorName}
                      </span>
                    )}
                    {item.locationLabel && (
                      <span className="ml-2 text-sm text-gray-500">{item.locationLabel}</span>
                    )}
                    {conflicted.has(item.id) && (
                      <span className="ml-2 text-xs font-semibold text-amber-700">overlaps</span>
                    )}
                    {/* "What's for dinner?" — the meal's menu, from Build. */}
                    {item.kind === "meal" && item.description?.startsWith("Menu: ") ? (
                      <span className="mt-0.5 block text-xs text-gray-600">{item.description}</span>
                    ) : null}
                    {/* Counted: the record bursary travellers look for. */}
                    {agenda.counted?.[item.id] ? (
                      <span className="ml-2 text-xs font-semibold text-emerald-700">
                        ✓ Counted
                        {item.meetingAssignment
                          ? agenda.counted[item.id].attendee && agenda.counted[item.id].exhibitor
                            ? " · both sides confirmed"
                            : agenda.counted[item.id].exhibitor
                              ? " · confirmed by the exhibitor"
                              : ""
                          : ""}
                      </span>
                    ) : null}
                  </span>
                  {(() => {
                    /**
                     * "Where is that" is the next question every single time —
                     * but only ask the map something it can answer.
                     *
                     * A MEETING is findable: it happens in a suite, a suite is
                     * the meeting use of a booth of the same number, and the
                     * map draws every booth. So link by the suite number, not
                     * by the venue.
                     *
                     * And carry the booth of the meeting before it, so the map
                     * draws the walk between them (Steve, 2026-12-10). By
                     * number, never by company: Ookami and Canadian Custom
                     * Apparel each hold two booths and meet a buyer at one.
                     *
                     * A VENUE is not. Vista Salon, Mississauga Ballroom A&D and
                     * the Trade Show Hall are rooms elsewhere in the property,
                     * and nothing is placed on a hotel floor plan because no
                     * such surface exists yet. Linking them sent people to a
                     * search that silently returned nothing, which is worse
                     * than not offering the link.
                     */
                    const suite = item.meetingAssignment?.suiteNumber;
                    if (suite == null) return null;
                    const params = new URLSearchParams({ at: String(suite) });
                    const from = walkFrom.get(item.id);
                    if (from != null) params.set("from", String(from));
                    return (
                      <Link
                        href={`${mapHref}?${params.toString()}`}
                        className="shrink-0 rounded-md border border-[#163D6D]/30 px-2 py-0.5 text-xs font-medium text-[#163D6D] hover:bg-[#163D6D]/5"
                      >
                        Show on map
                      </Link>
                    );
                  })()}
                  {/* Only under a meeting, and only while the schedule can
                      still move. After the freeze the button is not disabled,
                      it is absent, and the reason is stated once above. */}
                  {item.reason === "meeting" &&
                    item.meetingAssignment &&
                    conferenceId &&
                    agenda.meetingSeatId &&
                    swap &&
                    !swap.frozen && (
                      <MeetingSwapControl
                        conferenceId={conferenceId}
                        delegateSeatId={agenda.meetingSeatId}
                        scheduleId={item.meetingAssignment.scheduleId}
                        exhibitorName={item.meetingAssignment.exhibitorName}
                        remaining={swap.capStatus.remaining}
                      />
                    )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

/** "2027-02-03" → "Wednesday 3 February". Formatted from the digits, never
 *  parsed into an instant — a day key is a calendar date, not a moment. */
function formatDayHeading(dayKey: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey);
  if (!m) return dayKey;
  const [, y, mo, d] = m;
  const date = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  return date.toLocaleDateString("en-CA", {
    weekday: "long", day: "numeric", month: "long", timeZone: "UTC",
  });
}

/**
 * Formatted from the INSTANT, in the conference's timezone, 24-hour.
 *
 * The first version scraped the clock out of the already-formatted string the
 * schedule service produces — which uses `hour: "numeric"` and so carries a
 * meridiem. The regex took "5:30" out of "Feb 1, 5:30 PM" and dropped the PM,
 * rendering a 17:30 reception as 5:30. Someone would have shown up twelve
 * hours early.
 *
 * 24-hour on purpose: a schedule read at a glance in a corridor should not
 * depend on spotting two small letters.
 */
function timeRange(startsAt: string, endsAt: string, timeZone: string): string {
  const start = clockOf(startsAt, timeZone);
  if (!start) return "All day";
  const end = clockOf(endsAt, timeZone);
  return end ? `${start}–${end}` : start;
}

function clockOf(iso: string, timeZone: string): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("en-GB", {
    timeZone, hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(date);
}
