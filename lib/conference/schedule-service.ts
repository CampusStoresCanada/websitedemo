/* eslint-disable @typescript-eslint/no-explicit-any */

import { createAdminClient } from "@/lib/supabase/admin";
import { loadSeatHoldings } from "./seats";
import { buildEntityGraph, ENTITY_SELECT } from "@/lib/conference/entity-rows";
import { deriveAgenda } from "@/lib/conference/agenda";
import { effectiveAttributes } from "@/lib/conference/entity-graph";
import { isNotPublic } from "@/lib/conference/entity-kinds";
import { meetingsInBlock, resolveMeetingGeometryFromEntities } from "@/lib/conference/meeting-geometry";
import { zonedWallTimeToUtcIso } from "@/lib/conference/tz";

export type ConferenceScheduleViewerRole =
  | "admin"
  | "delegate"
  | "observer"
  | "exhibitor"
  | "staff";

export interface ConferenceMeetingAssignment {
  scheduleId: string;
  schedulerRunId: string;
  meetingSlotId: string;
  exhibitorSeatId: string;
  exhibitorOrganizationId: string | null;
  exhibitorName: string;
  delegateSeatIds: string[];
  dayNumber: number;
  slotNumber: number;
  suiteId: string;
  suiteNumber: number | null;
  startTime: string;
  endTime: string;
}

export interface ConferenceScheduleItem {
  id: string;
  conferenceId: string;
  source: "program" | "meeting_assignment";
  /**
   * The catalog `kind` for program items ("session", "meal", "event", …) or
   * "meeting" for assignments. Drives the type label + colour. (Was the legacy
   * `ConferenceScheduleItemType`; now carries the real kind.)
   */
  itemType: string;
  /** Alias of itemType — the raw catalog kind. */
  kind: string;
  title: string;
  description: string | null;
  /** Short teaser text, for list views that expand to the full description on demand. */
  summary: string | null;
  startsAt: string;
  endsAt: string;
  startsAtLocal: string;
  endsAtLocal: string;
  dayKeyLocal: string;
  locationLabel: string | null;
  audienceMode: "all_attendees" | "target_roles" | "manual_curated";
  targetRoles: string[];
  isRequired: boolean;
  displayOrder: number;
  createdAt: string | null;
  updatedAt: string | null;
  meetingAssignment: ConferenceMeetingAssignment | null;
  /** Agenda nesting: the row this nests under, or null at the top level. */
  parentId: string | null;
  /** 0 at the top level, +1 per nesting level. */
  depth: number;
  /** `who` audience names carried for admin lenses (not a visibility gate). */
  audienceNames: string[];
  /**
   * For a meeting block on a meeting day: how many back-to-back meetings it
   * holds and the spacing between them (meeting + buffer), so a 75-minute block reads as 5 short
   * meetings rather than one long one. Null for everything else.
   */
  meetingSlots?: { count: number; minutes: number } | null;
}

export interface ConferenceScheduleTimeline {
  conferenceId: string;
  timeZone: string;
  generatedAt: string;
  viewerRole: ConferenceScheduleViewerRole;
  activeRunId: string | null;
  programItems: ConferenceScheduleItem[];
  meetingAssignmentItems: ConferenceScheduleItem[];
  items: ConferenceScheduleItem[];
}

export interface ConferenceAttendeeMeetingRow {
  scheduleId: string;
  meetingSlotId: string;
  exhibitorSeatId: string;
  exhibitorOrganizationId: string;
  exhibitorName: string;
  dayNumber: number;
  slotNumber: number;
  startTime: string;
  endTime: string;
  suiteNumber: number | null;
}

function formatLocalDateTime(iso: string, timeZone: string): string {
  const date = new Date(iso);
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function formatDayOnly(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat(undefined, {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(iso));
}

function sortScheduleItems(a: ConferenceScheduleItem, b: ConferenceScheduleItem): number {
  const byStart = new Date(a.startsAt).valueOf() - new Date(b.startsAt).valueOf();
  if (byStart !== 0) return byStart;
  const byDisplayOrder = a.displayOrder - b.displayOrder;
  if (byDisplayOrder !== 0) return byDisplayOrder;
  return a.title.localeCompare(b.title);
}

export async function getConferenceScheduleTimeline(
  conferenceId: string,
  options: {
    viewerRole: ConferenceScheduleViewerRole;
    viewerSeatId?: string | null;
    viewerMeetingRole?: "delegate" | "exhibitor";
  }
): Promise<ConferenceScheduleTimeline> {
  const adminClient = createAdminClient();
  const viewerMeetingRole = options.viewerMeetingRole ?? "delegate";

  const ac = adminClient as any;
  const { data: conference } = (await ac
    .from("conference_instances")
    .select("id, timezone")
    .eq("id", conferenceId)
    .maybeSingle()) as { data: any };

  const timeZone =
    typeof conference?.timezone === "string" && conference.timezone.trim().length > 0
      ? conference.timezone
      : "America/Toronto";

  const { data: activeRun } = (await ac
    .from("scheduler_runs")
    .select("id")
    .eq("conference_id", conferenceId)
    .eq("run_mode", "active")
    .eq("status", "completed")
    .maybeSingle()) as { data: any };

  // Program/agenda items are derived live from the v3 catalog (entity graph) —
  // every "thing" that lands on a Day with a time. The legacy
  // conference_program_items table is retired; the catalog is the single source.
  const [{ data: entityRows }, { data: refRows }] = (await Promise.all([
    ac.from("conference_entities").select(ENTITY_SELECT).eq("conference_id", conferenceId),
    ac
      .from("conference_entity_refs")
      .select("from_entity_id, to_entity_id, role, quantity")
      .eq("conference_id", conferenceId),
  ])) as [{ data: any[] | null }, { data: any[] | null }];

  const entities = buildEntityGraph(entityRows ?? [], refRows ?? []);

  // Meeting days for assignment placement = Day things carrying a meeting
  // cadence, ordered by date (mirrors loadConferenceMeetingGeometry's ordering).
  const meetingDays = entities
    .filter((e) => e.kind === "day")
    .map((e) => ({
      date: typeof e.attributes.date === "string" ? e.attributes.date : "",
      hasCadence:
        typeof e.attributes.meeting_start_time === "string" &&
        e.attributes.meeting_start_time.trim().length > 0,
    }))
    .filter((d) => d.date && d.hasCadence)
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => d.date);

  // The agenda is visible to everyone (admin sees all regardless). `who`
  // audiences ride along as metadata for admin lenses, not as a row-level gate.
  // The one exception is "Not public": the public view (observer) leaves it out,
  // and so anything nested inside it. Each person's own page still filters the
  // full list by what they hold (person-agenda.ts).
  const byId = new Map(entities.map((e) => [e.id, e] as const));
  const hidden = new Set<string>();
  const agenda = deriveAgenda(entities, timeZone).filter((a) => {
    const entity = byId.get(a.id);
    const notPublic =
      options.viewerRole === "observer" &&
      ((entity && isNotPublic(effectiveAttributes(entity, byId))) || (a.parentId != null && hidden.has(a.parentId)));
    if (notPublic) hidden.add(a.id);
    return !notPublic;
  });
  const meetingCadenceByDate = new Map(
    resolveMeetingGeometryFromEntities(
      entities
        .filter((e) => e.kind === "day" && typeof e.attributes.date === "string")
        .map((e) => ({ date: e.attributes.date as string, attributes: e.attributes })),
      []
    ).dayConfigs.map((d) => [d.date, d])
  );
  const programItems: ConferenceScheduleItem[] = agenda.map((a, idx) => {
    const timed = a.startTime != null;
    const cadence = a.kind === "meeting" ? meetingCadenceByDate.get(a.dayKey) : undefined;
    const slotCount =
      cadence && a.startTime && a.endTime ? meetingsInBlock(cadence, a.startTime, a.endTime) : 0;
    return {
      id: a.id,
      conferenceId,
      source: "program" as const,
      itemType: a.kind,
      kind: a.kind,
      title: a.title,
      description: a.description,
      summary: a.summary,
      startsAt: a.startsAtUtc,
      endsAt: a.endsAtUtc,
      startsAtLocal: timed
        ? formatLocalDateTime(a.startsAtUtc, timeZone)
        : formatDayOnly(a.startsAtUtc, timeZone),
      endsAtLocal: timed && a.endTime != null ? formatLocalDateTime(a.endsAtUtc, timeZone) : "",
      dayKeyLocal: a.dayKey,
      locationLabel: a.locationLabel,
      audienceMode: "all_attendees" as const,
      targetRoles: [],
      isRequired: false,
      displayOrder: idx,
      createdAt: null,
      updatedAt: null,
      meetingAssignment: null,
      parentId: a.parentId,
      depth: a.depth,
      audienceNames: a.audienceNames,
      meetingSlots:
        // Minutes = meeting + buffer, i.e. how often a new meeting starts
        // (12 + 3 reads as "15-min meetings"), per Steve 2026-11-16.
        cadence && slotCount > 0
          ? { count: slotCount, minutes: cadence.slotDurationMinutes + cadence.bufferMinutes }
          : null,
    };
  });

  const meetingAssignmentItems: ConferenceScheduleItem[] = [];

  if (activeRun?.id) {
    let scheduleQuery = ac
      .from("schedules")
      .select(
        "id, scheduler_run_id, meeting_slot_id, exhibitor_seat_id, delegate_seat_ids, status"
      )
      .eq("conference_id", conferenceId)
      .eq("scheduler_run_id", activeRun.id)
      .neq("status", "canceled");

    if (options.viewerRole !== "admin" && options.viewerSeatId) {
      if (viewerMeetingRole === "delegate") {
        scheduleQuery = scheduleQuery.contains("delegate_seat_ids", [options.viewerSeatId]);
      } else {
        scheduleQuery = scheduleQuery.eq("exhibitor_seat_id", options.viewerSeatId);
      }
    } else if (options.viewerRole !== "admin" && !options.viewerSeatId) {
      scheduleQuery = scheduleQuery.limit(0);
    }

    const { data: scheduleRows } = (await scheduleQuery) as { data: any[] | null };
    const rows = scheduleRows ?? [];
    const meetingSlotIds = [...new Set(rows.map((row) => row.meeting_slot_id).filter(Boolean))];
    const exhibitorRegIds = [
      ...new Set(rows.map((row) => row.exhibitor_seat_id).filter(Boolean)),
    ];

    const [{ data: meetingSlots }, { data: exhibitorRegs }] = (await Promise.all([
      meetingSlotIds.length > 0
        ? ac
            .from("meeting_slots")
            .select("id, day_number, slot_number, start_time, end_time, suite_id")
            .in("id", meetingSlotIds)
        : Promise.resolve({ data: [] }),
      /**
       * Seat → org. The seat is the fact; conference_registrations has no
       * writer. Through loadSeatHoldings rather than a direct read — a direct
       * one is what the eslint gate exists to stop, and writing one here while
       * porting AWAY from a duplicated store would be the same mistake twice.
       */
      exhibitorRegIds.length > 0
        ? loadSeatHoldings(ac, { conferenceId }).then(({ seats }) => ({
            data: seats
              .filter((seat) => exhibitorRegIds.includes(seat.seatId))
              .map((seat) => ({ id: seat.seatId, organization_id: seat.organizationId })),
          }))
        : Promise.resolve({ data: [] }),
    ])) as [{ data: any[] | null }, { data: any[] | null }];

    const suiteIds = [...new Set((meetingSlots ?? []).map((slot) => slot.suite_id).filter(Boolean))];
    const organizationIds = [
      ...new Set((exhibitorRegs ?? []).map((row) => row.organization_id).filter(Boolean)),
    ];

    const [{ data: suites }, { data: organizations }] = (await Promise.all([
      suiteIds.length > 0
        ? ac.from("conference_suites").select("id, suite_number").in("id", suiteIds)
        : Promise.resolve({ data: [] }),
      organizationIds.length > 0
        ? ac.from("organizations").select("id, name").in("id", organizationIds)
        : Promise.resolve({ data: [] }),
    ])) as [{ data: any[] | null }, { data: any[] | null }];

    const slotById = new Map((meetingSlots ?? []).map((slot) => [slot.id, slot] as const));
    const exhibitorByRegId = new Map((exhibitorRegs ?? []).map((row) => [row.id, row] as const));
    const suiteById = new Map((suites ?? []).map((row) => [row.id, row] as const));
    const orgById = new Map((organizations ?? []).map((row) => [row.id, row] as const));

    for (const row of rows) {
      const slot = slotById.get(row.meeting_slot_id);
      const exhibitorReg = exhibitorByRegId.get(row.exhibitor_seat_id);
      if (!slot || !exhibitorReg) continue;

      const exhibitorOrg = exhibitorReg.organization_id
        ? orgById.get(exhibitorReg.organization_id)
        : null;
      const suite = suiteById.get(slot.suite_id);

      /**
       * `meeting_slots.start_time` is `time without time zone` — a Toronto wall
       * clock, not an instant. It used to be stamped with Date.UTC() and then
       * rendered in the conference zone, which moved every meeting by the whole
       * UTC offset: a 09:30 meeting displayed as 04:30. Nothing caught it
       * because no schedule row had ever reached this branch.
       *
       * Same converter the programme uses, so the two cannot drift apart again.
       */
      const meetingDate = meetingDays[Math.max(0, Number(slot.day_number ?? 1) - 1)] ?? null;
      if (!meetingDate) continue; // no cadence day to hang it on — placing it would invent a date
      const startsAt = zonedWallTimeToUtcIso(meetingDate, slot.start_time, timeZone);
      const endsAt = zonedWallTimeToUtcIso(meetingDate, slot.end_time, timeZone);

      const assignment: ConferenceMeetingAssignment = {
        scheduleId: row.id,
        schedulerRunId: row.scheduler_run_id,
        meetingSlotId: row.meeting_slot_id,
        exhibitorSeatId: row.exhibitor_seat_id,
        exhibitorOrganizationId: exhibitorReg.organization_id ?? null,
        exhibitorName: exhibitorOrg?.name ?? "Unknown exhibitor",
        delegateSeatIds: Array.isArray(row.delegate_seat_ids)
          ? row.delegate_seat_ids
          : [],
        dayNumber: Number(slot.day_number ?? 0),
        slotNumber: Number(slot.slot_number ?? 0),
        suiteId: slot.suite_id,
        suiteNumber: suite?.suite_number ?? null,
        startTime: slot.start_time,
        endTime: slot.end_time,
      };

      meetingAssignmentItems.push({
        id: `meeting-assignment-${row.id}`,
        conferenceId,
        source: "meeting_assignment",
        itemType: "meeting",
        kind: "meeting",
        /**
         * Not the exhibitor's name — every renderer already prints "with
         * {exhibitorName}" beside this, so carrying it here said the org twice
         * and never said what the row was.
         */
        title: "Meeting",
        description: null,
        summary: null,
        startsAt,
        endsAt,
        /**
         * A meeting belongs to the calendar day it happens on. It used to get a
         * synthetic `day-1` key, which put it in a bucket of its own — rendered
         * as a stray "DAY-1" heading after the last real day instead of sitting
         * among that morning's sessions.
         */
        startsAtLocal: formatLocalDateTime(startsAt, timeZone),
        endsAtLocal: formatLocalDateTime(endsAt, timeZone),
        dayKeyLocal: meetingDate,
        // A suite is the meeting use of the booth with the same number, and
        // the meeting happens at that booth. Members are never told "suite".
        locationLabel: assignment.suiteNumber ? `Booth ${assignment.suiteNumber}` : null,
        audienceMode: "target_roles",
        targetRoles: ["delegate", "exhibitor"],
        isRequired: false,
        displayOrder: assignment.slotNumber,
        createdAt: null,
        updatedAt: null,
        meetingAssignment: assignment,
        parentId: null,
        depth: 0,
        audienceNames: [],
      });
    }
  }

  const items = [...programItems, ...meetingAssignmentItems].sort(sortScheduleItems);

  return {
    conferenceId,
    timeZone,
    generatedAt: new Date().toISOString(),
    viewerRole: options.viewerRole,
    activeRunId: activeRun?.id ?? null,
    programItems: [...programItems].sort(sortScheduleItems),
    meetingAssignmentItems: [...meetingAssignmentItems].sort(sortScheduleItems),
    items,
  };
}

export function buildAttendeeMeetingRows(
  timeline: ConferenceScheduleTimeline
): ConferenceAttendeeMeetingRow[] {
  return timeline.meetingAssignmentItems
    .map((item) => item.meetingAssignment)
    .filter((item): item is ConferenceMeetingAssignment => Boolean(item))
    .map((assignment) => ({
      scheduleId: assignment.scheduleId,
      meetingSlotId: assignment.meetingSlotId,
      exhibitorSeatId: assignment.exhibitorSeatId,
      exhibitorOrganizationId: assignment.exhibitorOrganizationId ?? "",
      exhibitorName: assignment.exhibitorName,
      dayNumber: assignment.dayNumber,
      slotNumber: assignment.slotNumber,
      startTime: assignment.startTime,
      endTime: assignment.endTime,
      suiteNumber: assignment.suiteNumber,
    }))
    .sort((a, b) => {
      if (a.dayNumber !== b.dayNumber) return a.dayNumber - b.dayNumber;
      if (a.slotNumber !== b.slotNumber) return a.slotNumber - b.slotNumber;
      return a.exhibitorName.localeCompare(b.exhibitorName);
    });
}
