// ---------------------------------------------------------------------------
// Circle space rules: which private Circle spaces are kept in step with whom.
//
// One row per destination in `circle_space_rules`, edited at /admin/circle/spaces
// and applied hourly by lib/circle/conference-access.ts. A destination is a
// Circle space, a Google group, or an event's calendar invitations
// (lib/google/calendar-guests.ts). Kinds of "who belongs":
//
//   conference_passes  holders of a pass at a conference (null passes = every
//                      registration-kind pass)
//   survey_answer      everyone at a current-member school whose latest
//                      submitted benchmarking answer includes a value
// ---------------------------------------------------------------------------

import type { Json } from "@/lib/database.types";
import type { SeatHolding } from "@/lib/conference/seats";

/**
 * Benchmarking array columns a survey rule may read. The job selects the column
 * by name, so the name must come from this list, never from the row as-is.
 */
export const SURVEY_ARRAY_FIELDS = [
  { field: "pos_system", label: "POS system" },
  { field: "ebook_delivery_system", label: "eBook delivery system" },
  { field: "lms_system", label: "LMS" },
  { field: "student_info_system", label: "Student information system" },
  { field: "payment_options", label: "Payment options" },
  { field: "services_offered", label: "Services offered" },
  { field: "shopping_services", label: "Shopping services" },
  { field: "store_in_stores", label: "Store-in-stores" },
  { field: "social_media_platforms", label: "Social media platforms" },
  { field: "contributions_to_campus", label: "Contributions to campus" },
  { field: "physical_inventory_schedule", label: "Physical inventory schedule" },
] as const;

export type SurveyField = (typeof SURVEY_ARRAY_FIELDS)[number]["field"];

export function isSurveyField(v: unknown): v is SurveyField {
  return SURVEY_ARRAY_FIELDS.some((f) => f.field === v);
}

/** What the job saw on its last pass over a rule. */
export type RuleLastRun = {
  holders?: number;
  noCircleAccount?: number;
  inSpace?: number;
  queuedAdds?: number;
  /** Refused by Circle in the last day (usually an unaccepted invite). */
  waitingOnInvite?: number;
  queuedRemoves?: number;
  /**
   * Calendar invitations only: qualifying people not invited because there is
   * no address to use, it is a CSC address, the company is a test one, or mail
   * to it has hard-bounced.
   */
  leftOut?: number;
  /** Set when the rule could not be applied; the numbers are then absent. */
  error?: string;
};

type RuleBase = {
  id: string;
  /** Null on a rule whose destination is not a Circle space. */
  spaceId: number | null;
  /** The site event, on a rule whose destination is its calendar invitations. */
  eventId: string | null;
  label: string;
  lastRun: RuleLastRun | null;
  lastRunAt: string | null;
};

export type ConferencePassRule = RuleBase & {
  kind: "conference_passes";
  conferenceId: string;
  /** Null = every registration-kind pass. */
  passEntityIds: string[] | null;
};

export type SurveyAnswerRule = RuleBase & {
  kind: "survey_answer";
  field: SurveyField;
  value: string;
};

/**
 * Everyone holding a role on a governance body — the board, a committee.
 *
 * Added for board@campusstores.ca, which is the same question the other kinds
 * answer ("who belongs in this destination") against a different population
 * and a different store. A rule rather than a bespoke job so it reconciles on
 * the same hourly tick, reports the same telemetry, and self-corrects for a
 * mid-term appointment instead of only at an election.
 */
export type GovernanceRoleRule = RuleBase & {
  kind: "governance_role";
  bodyKey: string;
  roleKey: string;
};

export type SpaceRule = ConferencePassRule | SurveyAnswerRule | GovernanceRoleRule;

/** Which store a rule keeps in step. */
export type RuleDestination =
  | { kind: "circle_space"; spaceId: number }
  | { kind: "google_group"; groupEmail: string }
  | { kind: "calendar_event"; eventId: string };

export type SpaceRuleRow = {
  id: string;
  space_id: number | null;
  destination?: string | null;
  google_group_email?: string | null;
  event_id?: string | null;
  body_key?: string | null;
  role_key?: string | null;
  always_members?: string[] | null;
  label: string;
  kind: string;
  conference_id: string | null;
  pass_entity_ids: string[] | null;
  survey_field: string | null;
  survey_value: string | null;
  last_run: Json | null;
  last_run_at: string | null;
};

export const SPACE_RULE_COLUMNS =
  "id, space_id, destination, google_group_email, event_id, body_key, role_key, always_members, label, kind, conference_id, pass_entity_ids, survey_field, survey_value, last_run, last_run_at";

/**
 * Where a rule points. Defaults to a Circle space, because every rule written
 * before destinations existed is one and the column defaults the same way.
 */
export function ruleDestination(row: SpaceRuleRow): RuleDestination | string {
  if (row.destination === "calendar_event") {
    if (!row.event_id) return "no event set";
    return { kind: "calendar_event", eventId: row.event_id };
  }
  if ((row.destination ?? "circle_space") === "google_group") {
    if (!row.google_group_email) return "no Google group address set";
    return { kind: "google_group", groupEmail: row.google_group_email.toLowerCase() };
  }
  if (row.space_id === null) return "no Circle space set";
  return { kind: "circle_space", spaceId: Number(row.space_id) };
}

/**
 * Seats that qualify for a pass rule: assigned registration seats, on the
 * rule's passes (or any pass when it names none). One answer for both the
 * Circle space and the calendar invitations a rule can feed.
 */
export function qualifyingSeats(
  seats: SeatHolding[],
  rule: Pick<ConferencePassRule, "passEntityIds">
): SeatHolding[] {
  const allowed = rule.passEntityIds ? new Set(rule.passEntityIds) : null;
  return seats.filter(
    (s) => s.entityKind === "registration" && !!s.holderPersonId && (!allowed || allowed.has(s.entityId))
  );
}

/** A row the job can act on, or the reason it cannot. */
export function parseRuleRow(row: SpaceRuleRow): SpaceRule | string {
  const base: RuleBase = {
    id: row.id,
    spaceId: row.space_id === null ? null : Number(row.space_id),
    eventId: row.event_id ?? null,
    label: row.label,
    lastRun: row.last_run && typeof row.last_run === "object" ? (row.last_run as RuleLastRun) : null,
    lastRunAt: row.last_run_at,
  };
  if (row.kind === "conference_passes") {
    if (!row.conference_id) return "no conference set";
    return { ...base, kind: "conference_passes", conferenceId: row.conference_id, passEntityIds: row.pass_entity_ids };
  }
  if (row.kind === "survey_answer") {
    if (!isSurveyField(row.survey_field)) return `unknown survey field "${row.survey_field}"`;
    if (!row.survey_value) return "no survey answer set";
    return { ...base, kind: "survey_answer", field: row.survey_field, value: row.survey_value };
  }
  if (row.kind === "governance_role") {
    if (!row.body_key) return "no governance body set";
    if (!row.role_key) return "no role set";
    return { ...base, kind: "governance_role", bodyKey: row.body_key, roleKey: row.role_key };
  }
  return `unknown rule kind "${row.kind}"`;
}

/** Input from the admin form, checked before it is written. */
export type SpaceRuleInput = {
  /** Required for a circle_space rule; ignored for the other destinations. */
  spaceId: number | null;
  /** Required for a calendar_event rule. */
  eventId?: string | null;
  label: string;
  kind: string;
  destination?: string | null;
  googleGroupEmail?: string | null;
  bodyKey?: string | null;
  roleKey?: string | null;
  /** Addresses that belong in the destination whatever the roster says. */
  alwaysMembers?: string[] | null;
  conferenceId?: string | null;
  passEntityIds?: string[] | null;
  surveyField?: string | null;
  surveyValue?: string | null;
};

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * The declared always-on addresses, cleaned up: trimmed, lowercased, blanks
 * dropped, duplicates collapsed.
 *
 * ⛔ Empty comes back as null, not as an empty array. Every row written before
 * this column existed holds NULL and means "none declared"; a second way of
 * spelling the same thing is how a reader ends up with two branches and gets
 * one of them wrong.
 */
export function normalizeAlwaysMembers(
  input: string[] | null | undefined
): { ok: true; value: string[] | null } | { ok: false; error: string } {
  const seen: string[] = [];
  for (const raw of input ?? []) {
    const email = raw.trim().toLowerCase();
    if (!email) continue;
    if (!EMAIL.test(email)) return { ok: false, error: `"${raw.trim()}" does not look like an email address.` };
    if (!seen.includes(email)) seen.push(email);
  }
  return { ok: true, value: seen.length > 0 ? seen : null };
}

export function validateRuleInput(
  input: SpaceRuleInput
):
  | {
      ok: true;
      /**
       * ⚠️ `destination` is non-null here even though the read row has it
       * optional: the column is NOT NULL, so a write must always name one.
       * Deriving this shape straight from the read row had it offering
       * `destination: null` to that column.
       */
      row: Omit<SpaceRuleRow, "id" | "last_run" | "last_run_at" | "destination"> & {
        destination: string;
      };
    }
  | { ok: false; error: string } {
  const label = input.label.trim();
  if (!label) return { ok: false, error: "Give the rule a label." };

  const destination =
    input.destination === "google_group"
      ? "google_group"
      : input.destination === "calendar_event"
        ? "calendar_event"
        : "circle_space";

  // The destination decides which target is required, and the database says the
  // same thing in a CHECK — this is the message a person reads instead of it.
  if (destination === "circle_space") {
    if (!Number.isInteger(input.spaceId) || (input.spaceId ?? 0) <= 0)
      return { ok: false, error: "Pick a Circle space." };
  }

  const groupEmail = input.googleGroupEmail?.trim().toLowerCase() || null;
  if (destination === "google_group") {
    if (!groupEmail) return { ok: false, error: "Give the Google group's address." };
    if (!EMAIL.test(groupEmail))
      return { ok: false, error: "That does not look like an email address." };
  }

  const eventId = input.eventId?.trim() || null;
  if (destination === "calendar_event") {
    if (!eventId) return { ok: false, error: "Pick an event." };
    // An invitation goes to a person with a seat. A role or a survey answer
    // can be added when something needs it; until then refusing is clearer
    // than a rule the job silently skips.
    if (input.kind !== "conference_passes")
      return { ok: false, error: "Only conference pass holders can be sent calendar invitations." };
  }

  const target = {
    destination,
    space_id: destination === "circle_space" ? input.spaceId : null,
    google_group_email: destination === "google_group" ? groupEmail : null,
    event_id: destination === "calendar_event" ? eventId : null,
  };

  if (input.kind === "governance_role") {
    // ⛔ A role rule may now keep a CIRCLE SPACE in step as well as a Google
    // group. The database has allowed it since 20261027210000 — the kind check
    // lists governance_role and the destination check only asks for a space_id
    // when the destination is circle_space — and this line was the only thing
    // refusing it. Board membership is the same question ("who holds this role
    // as at this date") with a different store, which is the whole reason these
    // rules live in one table.
    const bodyKey = input.bodyKey?.trim();
    const roleKey = input.roleKey?.trim();
    // Refused rather than saved empty: a rule with no role matches nobody, and
    // reads as a broken job rather than an unfinished rule.
    if (!bodyKey) return { ok: false, error: "Pick a governance body." };
    if (!roleKey) return { ok: false, error: "Pick a role." };
    const always = normalizeAlwaysMembers(input.alwaysMembers);
    if (!always.ok) return { ok: false, error: always.error };
    return {
      ok: true,
      row: {
        ...target,
        label,
        kind: "governance_role",
        body_key: bodyKey,
        role_key: roleKey,
        always_members: always.value,
        conference_id: null,
        pass_entity_ids: null,
        survey_field: null,
        survey_value: null,
      },
    };
  }

  // A Google group is only ever fed by a role: a conference pass or a survey
  // answer has no business on a mailing list.
  if (destination === "google_group")
    return { ok: false, error: "Only a role rule can keep a Google group in step." };

  if (input.kind === "conference_passes") {
    if (!input.conferenceId) return { ok: false, error: "Pick a conference." };
    const passes = input.passEntityIds ?? null;
    if (passes && passes.length === 0) return { ok: false, error: "Pick at least one pass, or choose every pass." };
    return {
      ok: true,
      row: {
        ...target,
        body_key: null,
        role_key: null,
        always_members: null,
        label,
        kind: "conference_passes",
        conference_id: input.conferenceId,
        pass_entity_ids: passes,
        survey_field: null,
        survey_value: null,
      },
    };
  }
  if (input.kind === "survey_answer") {
    if (!isSurveyField(input.surveyField)) return { ok: false, error: "Pick a survey question." };
    const value = input.surveyValue?.trim();
    if (!value) return { ok: false, error: "Pick an answer." };
    return {
      ok: true,
      row: {
        ...target,
        body_key: null,
        role_key: null,
        always_members: null,
        label,
        kind: "survey_answer",
        conference_id: null,
        pass_entity_ids: null,
        survey_field: input.surveyField,
        survey_value: value,
      },
    };
  }
  return { ok: false, error: "Pick what qualifies someone for the space." };
}
