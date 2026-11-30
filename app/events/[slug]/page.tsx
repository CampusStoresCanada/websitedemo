import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import { getEventBySlugWithOrgContext, getPublicAttendees } from "@/lib/actions/events";
import { ifReadable } from "@/lib/supabase/read";
import { resolveTicketsForUser } from "@/lib/actions/event-tickets";
import { getOptionalAuthContext, isGlobalAdmin, isSuperAdmin } from "@/lib/auth/guards";
import { getMeetingFinancialReport } from "@/lib/quickbooks/reports";
import { getLastFullMonth } from "@/lib/quickbooks/fiscal";
import type { ComparativeReport } from "@/lib/quickbooks/types";
import EventRegistrationButton from "@/components/events/EventRegistrationButton";
import TicketSelector from "@/components/events/TicketSelector";
import EventDetailBanner from "@/components/events/EventDetailBanner";
import OrgMemberRegistrationPanel from "@/components/events/OrgMemberRegistrationPanel";
import BoardMeetingSection from "@/components/events/BoardMeetingSection";
import { getBoardRenewalReport } from "@/lib/renewal/board-report";
import { getRenewalSnapshot, getRenewalDelta } from "@/lib/renewal/snapshot";
import { getAssignableBoardMembers, getAssignmentsByOrg } from "@/lib/renewal/outreach";
import { getActiveConferenceBoothHolders } from "@/lib/conference/exhibitor-status";
import { getBoothGapRows } from "@/lib/renewal/board-report";
import type { AssignableMember } from "@/lib/renewal/outreach";
import type { RenewalSnapshot, RenewalDelta } from "@/lib/renewal/snapshot";
import type { BoardRenewalReport, BoothGapOrgRow } from "@/lib/renewal/board-report";
import { DateTimeRange } from "@/components/ui/LocalDate";
import SignInLink from "@/components/auth/SignInLink";

export const revalidate = 30;

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  // The page reads this for itself and answers for a failure; the title must
  // not fail the page on its own.
  const result = await ifReadable(getEventBySlugWithOrgContext(slug), null);
  if (!result?.success) return { title: "Event | Campus Stores Canada" };
  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "";
  return {
    title: `${result.data.title} | Events | Campus Stores Canada`,
    description: result.data.description ?? undefined,
    openGraph: {
      title: result.data.title,
      description: result.data.description ?? undefined,
      images: appUrl ? [`${appUrl}/api/og/events/${slug}`] : [],
    },
    twitter: {
      card: "summary_large_image",
      title: result.data.title,
      description: result.data.description ?? undefined,
      images: appUrl ? [`${appUrl}/api/og/events/${slug}`] : [],
    },
  };
}

export default async function EventDetailPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;

  const authCtx = await getOptionalAuthContext();
  const userId = authCtx?.userId;

  const result = await getEventBySlugWithOrgContext(slug, userId);
  if (!result.success) notFound();

  const event = result.data;
  const isAuthenticated = !!authCtx;

  // Org admin: fetch org name for the panel
  const orgAdminOrgId = authCtx?.orgAdminOrgIds?.[0] ?? null;
  let orgAdminOrgName: string | null = null;
  if (orgAdminOrgId) {
    const { createAdminClient } = await import("@/lib/supabase/admin");
    const adminClient = createAdminClient();
    const { data: org } = await adminClient
      .from("organizations")
      .select("name")
      .eq("id", orgAdminOrgId)
      .single();
    orgAdminOrgName = org?.name ?? null;
  }

  // Resolve ticket types for this user (empty = use legacy free registration flow)
  const [ticketsResult, attendeesResult] = await Promise.all([
    resolveTicketsForUser(event.id),
    getPublicAttendees(event.id),
  ]);
  const tickets = ticketsResult.success ? ticketsResult.data : null;
  const attendeeData = attendeesResult.success ? attendeesResult.data : null;
  const hasTickets = tickets && !tickets.noTicketsConfigured;
  const isCSC = event.creator_org_name === "Campus Stores Canada";

  // Determine if unauthenticated visitors can see this event's full content.
  // "public" events are fully open; everything else requires a login.
  const isPublic    = event.audience_mode === "public";
  const isBoardOnly = event.audience_mode === "board";
  const canViewFull = isPublic || isAuthenticated;

  // The business of a special meeting of the members, if this event is one's
  // page. One lookup by `board_meetings.event_id`, null for every ordinary
  // event — which is almost all of them.
  const { getMembersMeetingByEventId } = await import(
    "@/lib/governance/members-meetings-service"
  );
  const linkedMeeting = await getMembersMeetingByEventId(event.id);
  const membersMeetingPurpose =
    linkedMeeting?.meetingType === "special_members" ? linkedMeeting.purpose : null;
  // A completed event is readable but closed. Registration actions refuse
  // anything that is not 'published' (lib/actions/event-registration.ts:53,
  // :497), so showing the controls here would only offer a button that errors
  // — or, for cancellation, act on an event that has already happened.
  const isOpenForRegistration = event.status === "published";

  // Board meeting data — admin-only, fetched if this event has a linked board meeting
  const isBoardAdmin = authCtx ? isGlobalAdmin(authCtx.globalRole) : false;
  const isSA         = authCtx ? isSuperAdmin(authCtx.globalRole) : false;
  type BoardMeetingData = {
    meeting:        { id: string; meeting_date: string; meeting_type: string; status: string; notes: string | null; agenda_html: string | null; minutes_html: string | null; notion_page_url: string | null };
    prevMinutes:    { meeting_date: string; minutes_html: string | null } | null;
    actionItems:    { id: string; title: string; description: string | null; assignees: string[]; due_date: string | null; status: "open" | "in_progress" | "complete" | "deferred"; complete_token: string }[];
    docs:           { id: string; title: string; document_type: string; mime_type: string | null; file_size_bytes: number | null }[];
    profiles:       { id: string; display_name: string | null }[];
    financialReport: ComparativeReport | null;
    renewalReport:  BoardRenewalReport | null;
    renewalSnapshot: RenewalSnapshot | null;
    renewalDelta:   RenewalDelta | null;
    assignableMembers: AssignableMember[];
    assignmentsByOrg:  Record<string, string>;
    boothHolderOrgIds: string[] | null;
    boothGap: BoothGapOrgRow[];
    reportPeriod:   { start: string; end: string; label: string };
  };
  let boardMeetingData: BoardMeetingData | null = null;

  if (isBoardAdmin) {
    const { createAdminClient } = await import("@/lib/supabase/admin");
    const adminDb = createAdminClient();

    const { data: meeting } = await adminDb
      .from("board_meetings")
      .select("id, meeting_date, meeting_type, status, notes, agenda_html, minutes_html, notion_page_url")
      .eq("event_id", event.id)
      .maybeSingle();

    if (meeting) {
      const reportPeriod = getLastFullMonth(meeting.meeting_date);

      const [{ data: actionItems }, { data: docs }, { data: profiles }, financialReport, renewalReport, renewalSnapshot, assignableMembers, { data: prevMeetingRow }] = await Promise.all([
        adminDb
          .from("board_action_items")
          .select("id, title, description, assignees, due_date, status, sort_order, complete_token")
          .eq("meeting_id", meeting.id)
          .order("sort_order")
          .order("created_at"),
        adminDb
          .from("board_documents")
          .select("id, title, document_type, mime_type, file_size_bytes")
          .eq("meeting_id", meeting.id)
          .order("document_type")
          .order("title"),
        adminDb
          .from("profiles")
          .select("id, display_name")
          .in("global_role", ["admin", "super_admin"]),
        getMeetingFinancialReport(meeting.id),
        // Null outside the board renewal window — hides the Renewals tab entirely.
        getBoardRenewalReport(meeting.meeting_date),
        getRenewalSnapshot(meeting.id),
        getAssignableBoardMembers(adminDb),
        // Previous meeting (for Past Meeting subtab in Minutes)
        adminDb
          .from("board_meetings")
          .select("meeting_date, minutes_html")
          .lt("meeting_date", meeting.meeting_date)
          .order("meeting_date", { ascending: false })
          .limit(1)
          .maybeSingle(),
      ]);

      boardMeetingData = {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        meeting: meeting as any,
        prevMinutes:     prevMeetingRow ? { meeting_date: prevMeetingRow.meeting_date, minutes_html: prevMeetingRow.minutes_html } : null,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        actionItems:     (actionItems ?? []) as any,
        docs:            docs ?? [],
        profiles:        profiles ?? [],
        financialReport: financialReport ?? null,
        renewalReport:   renewalReport ?? null,
        renewalSnapshot: renewalSnapshot ?? null,
        assignableMembers: assignableMembers ?? [],
        // Live, never off the snapshot — see getAssignmentsByOrg.
        assignmentsByOrg: renewalReport
          ? await getAssignmentsByOrg(adminDb, renewalReport.renewalYear)
          : {},
        // Live for the same reason as the assignments above: booths keep
        // selling after the meeting. Null when nothing is open for
        // registration, which hides the cue rather than tagging everyone.
        boothHolderOrgIds: renewalReport ? (await getActiveConferenceBoothHolders())?.orgIds ?? null : null,
        boothGap: renewalReport ? await getBoothGapRows(renewalReport.renewalYear) : [],
        // Delta is computed against whichever figures are being shown — the
        // frozen ones if this meeting has a snapshot, otherwise live.
        renewalDelta:    renewalReport
          ? await getRenewalDelta({
              meetingId: meeting.id,
              meetingDate: meeting.meeting_date,
              renewalYear: (renewalSnapshot?.report ?? renewalReport).renewalYear,
              current: renewalSnapshot?.report ?? renewalReport,
            })
          : null,
        reportPeriod,
      };
    }
  }

  return (
    // Board meetings carry wide material (comparative financial tables, action-item
    // grids) that is unreadable in the 4xl content column sized for ordinary events.
    <div className={`${boardMeetingData ? "max-w-6xl" : "max-w-4xl"} mx-auto px-4 sm:px-6 py-12`}>
      <div className="mb-6">
        <Link
          href="/events"
          className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700 transition-colors"
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
          All Events
        </Link>
      </div>

      {/* Visual banner — Mapbox map + org colour tint */}
      <EventDetailBanner
        startsAt={event.starts_at}
        primaryColor={event.creator_primary_color}
        lat={event.creator_lat}
        lng={event.creator_lng}
        zoom={event.creator_zoom}
        creatorDisplayName={event.creator_display_name}
        orgName={event.creator_org_name}
        isCSC={isCSC}
      />

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        {/* Main content */}
        <div className="lg:col-span-2">
          {/*
            Cover image. Absent on every event made before 2026-11-30, and the
            page reads exactly as it did without one — no placeholder, no
            reserved space, because a grey box where a picture is not is worse
            than no picture.

            ⚠️ Plain <img>, not next/image: the URL is a Supabase public bucket
            whose host is not in the next.config remote patterns, and widening
            that list to render one banner is a bigger change than this is.
          */}
          {event.featured_image_url && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={event.featured_image_url}
              alt=""
              className="w-full rounded-lg mb-5 object-cover"
            />
          )}

          <div className="flex flex-wrap gap-2 mb-3">
            {isBoardOnly && (
              <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full bg-[#163D6D]/10 text-[#163D6D]">
                <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M5 9V7a5 5 0 0110 0v2a2 2 0 012 2v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5a2 2 0 012-2zm8-2v2H7V7a3 3 0 016 0z" clipRule="evenodd" />
                </svg>
                Board Only
              </span>
            )}
            {!isPublic && !isBoardOnly && (
              <span className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded-full bg-blue-50 text-blue-700">
                <svg className="w-3 h-3" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M5 9V7a5 5 0 0110 0v2a2 2 0 012 2v5a2 2 0 01-2 2H5a2 2 0 01-2-2v-5a2 2 0 012-2zm8-2v2H7V7a3 3 0 016 0z" clipRule="evenodd" />
                </svg>
                Members Only
              </span>
            )}
            {event.is_virtual && (
              <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-purple-50 text-purple-700">
                Virtual
              </span>
            )}
          </div>

          <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 mb-4">{event.title}</h1>

          {event.description && (
            <p className="text-gray-600 text-lg mb-6 leading-relaxed">{event.description}</p>
          )}

          {/* ⛔ The business of a special members' meeting, read from the
              MEETING — By-Law Part VII permits only what the notice states to
              be transacted, so members are entitled to see it here. Rendered
              from `board_meetings.purpose` rather than written into
              `body_html`: that body is editable in the Events form, so a
              derived copy would be clobbered by the next edit and two
              statements of the meeting's business could then disagree about
              what may lawfully be transacted.

              Above the body on purpose. It is the limit on the meeting, not
              colour for it. */}
          {canViewFull && membersMeetingPurpose && (
            <div className="mb-6 rounded-xl border border-gray-200 bg-gray-50 p-5">
              <h2 className="text-sm font-semibold text-gray-900">
                Business of this meeting
              </h2>
              <p className="mt-2 whitespace-pre-line text-gray-700">
                {membersMeetingPurpose}
              </p>
              <p className="mt-3 text-xs text-gray-500">
                Only this business may be transacted at the meeting (By-Law Part VII).
              </p>
            </div>
          )}

          {canViewFull && event.body_html ? (
            <div
              className="prose prose-gray max-w-none"
              dangerouslySetInnerHTML={{ __html: event.body_html }}
            />
          ) : !canViewFull ? (
            <div className="rounded-xl bg-blue-50 border border-blue-200 p-6 text-center">
              <p className="text-blue-800 font-medium mb-3">
                This is a members-only event. Sign in to view full details and register.
              </p>
              <SignInLink className="inline-block px-5 py-2.5 rounded-lg bg-[#EE2A2E] hover:bg-[#D92327] text-white font-semibold text-sm transition-colors">
                Sign In
              </SignInLink>
            </div>
          ) : null}

        </div>

        {/* Sidebar */}
        <div className="lg:col-span-1">
          <div className="rounded-xl border border-gray-200 p-5 space-y-5 sticky top-6">
            {/* Date & Time */}
            <div>
              <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-1">
                Date & Time
              </p>
              <DateTimeRange start={event.starts_at} end={event.ends_at} />
            </div>

            {/* Location — in-person only; virtual events use the Join button */}
            {!event.is_virtual && event.location && (
              <div>
                <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-1">
                  Location
                </p>
                <p className="text-sm text-gray-700 mb-1">{event.location}</p>
                <a
                  href={`https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(event.location)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[#EE2A2E] hover:underline"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17.657 16.657L13.414 20.9a1.998 1.998 0 01-2.827 0l-4.244-4.243a8 8 0 1111.314 0z" />
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 11a3 3 0 11-6 0 3 3 0 016 0z" />
                  </svg>
                  Get Directions ↗
                </a>
              </div>
            )}

            {/* Capacity */}
            {event.capacity !== null && (
              <div>
                <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-1">
                  Capacity
                </p>
                <p
                  className={`text-sm font-medium ${
                    event.spots_remaining === 0
                      ? "text-red-600"
                      : (event.spots_remaining ?? 99) <= 5
                      ? "text-amber-600"
                      : "text-gray-700"
                  }`}
                >
                  {event.spots_remaining === 0
                    ? "Full — waitlist available"
                    : `${event.spots_remaining} of ${event.capacity} spots remaining`}
                </p>
              </div>
            )}

            {/* Registration CTA */}
            {!isOpenForRegistration ? (
              <div className="rounded-lg bg-gray-100 px-4 py-3 text-center">
                <p className="text-sm font-medium text-gray-600">This event has finished</p>
                {event.user_registration_status === "registered" && (
                  <p className="text-xs text-gray-500 mt-0.5">You attended.</p>
                )}
              </div>
            ) : hasTickets && !event.user_registration_status ? (
              <TicketSelector
                eventId={event.id}
                available={tickets!.available}
                locked={tickets!.locked}
                isAuthenticated={isAuthenticated}
              />
            ) : (
              <EventRegistrationButton
                eventId={event.id}
                eventTitle={event.title}
                status={event.user_registration_status}
                spotsRemaining={event.spots_remaining}
                isAuthenticated={isAuthenticated}
                isMembersOnly={!isPublic}
                isVirtual={event.is_virtual}
                meetLink={event.virtual_link ?? event.google_meet_link}
              />
            )}

            {/* Org admin: register members from their org */}
            {isOpenForRegistration && orgAdminOrgId && orgAdminOrgName && (
              <OrgMemberRegistrationPanel
                eventId={event.id}
                orgId={orgAdminOrgId}
                orgName={orgAdminOrgName}
                availableTickets={
                  hasTickets
                    ? tickets!.available.map((t) => ({
                        id: t.ticket.id,
                        name: t.ticket.name,
                        price_cents: t.ticket.price_cents,
                        priceLabel: t.priceLabel,
                      }))
                    : undefined
                }
              />
            )}
          </div>
        </div>
      </div>

      {/* Board Meeting Materials — full page width, outside the 2-col grid.
          Financial tables and action-item grids need the room; admin-only. */}
      {boardMeetingData && (
        <BoardMeetingSection
          meeting={boardMeetingData.meeting}
          prevMinutes={boardMeetingData.prevMinutes}
          actionItems={boardMeetingData.actionItems}
          docs={boardMeetingData.docs}
          profiles={boardMeetingData.profiles}
          currentUserId={authCtx?.userId ?? null}
          financialReport={boardMeetingData.financialReport}
          renewalReport={boardMeetingData.renewalReport}
          renewalSnapshot={boardMeetingData.renewalSnapshot}
          renewalDelta={boardMeetingData.renewalDelta}
          assignableMembers={boardMeetingData.assignableMembers}
          assignmentsByOrg={boardMeetingData.assignmentsByOrg}
          boothHolderOrgIds={boardMeetingData.boothHolderOrgIds}
          boothGap={boardMeetingData.boothGap}
          eventSlug={slug}
          reportPeriod={boardMeetingData.reportPeriod}
          isSA={isSA}
        />
      )}

      {/* Who's Coming */}
      {attendeeData && attendeeData.total > 0 && (
        <div className="mt-10 pt-8 border-t border-gray-100">
          <h2 className="text-sm font-semibold text-gray-400 uppercase tracking-wider mb-4">
            Who&rsquo;s Coming
          </h2>
          {isAuthenticated ? (
            <div className="flex flex-wrap items-center gap-2">
              {attendeeData.attendees.slice(0, 20).map((a, i) =>
                a.profileUrl ? (
                  <a
                    key={i}
                    href={a.profileUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center px-3 py-1 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-700 hover:text-gray-900 text-sm font-medium transition-colors"
                  >
                    {a.name ?? "Member"}
                  </a>
                ) : (
                  <span
                    key={i}
                    className="inline-flex items-center px-3 py-1 rounded-full bg-gray-100 text-gray-700 text-sm font-medium"
                  >
                    {a.name ?? "Member"}
                  </span>
                )
              )}
              {attendeeData.total > 20 && (
                <span className="text-sm text-gray-400 font-medium">
                  +{attendeeData.total - 20} more
                </span>
              )}
            </div>
          ) : (
            <p className="text-sm text-gray-500">
              <strong className="text-gray-900">{attendeeData.total}</strong>{" "}
              {attendeeData.total === 1 ? "person is" : "people are"} coming.{" "}
              <SignInLink className="text-[#EE2A2E] hover:underline">Sign in</SignInLink> to see who.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
