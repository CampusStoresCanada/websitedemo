/**
 * The exhibitor checklist as people see it — both halves. — what each attendee answers for
 * themselves, as opposed to what an org admin answers for the company.
 *
 * Deliberately separate from `DataObligation` (lib/conference/grants.ts), which
 * means "you must supply this field because of a grant you hold" — an emergency
 * contact for an offsite seat, dietary restrictions for meal access. Those are
 * requirements.
 *
 * These are check-ins. A hotel booking is not owed to CSC: the attendee may
 * have booked already, or be staying somewhere else entirely, and both are
 * complete answers. Conflating the two would either nag people who are fine or
 * let a real requirement be dismissed.
 *
 * Hence three states — done, not applicable, not yet — carried by
 * `conference_task_acknowledgements` with `person_id` set. Where a real capture
 * already exists (a hotel confirmation code) it counts as done on its own, so
 * nobody is asked to tick a box about something they already told us.
 */

import { createAdminClient } from "@/lib/supabase/admin";
import {
  evaluateChecklistTaskCheck,
  evaluatePersonChecklistTaskCheck,
  STAFF_CHECKS,
  type StaffCheckResult,
} from "./checklist-checks";
import { isStaffCheckType, type CheckType } from "./checklist-check-types";
import { ORG_TYPE } from "@/lib/constants/org-types";
import { parseServiceDetails, type ServiceDetails } from "./service-details";
import { LEGAL_DOCUMENT_LABELS, type LegalDocumentType } from "../constants/conference";
import { loadSeatHoldings, picksOwnMeetings, type SeatHolding } from "./seats";
import type { BuildEntity } from "@/lib/actions/conference-entities";
import { loadBursaryDesignatedSeatIds } from "./bursary-access";

type AdminClient = ReturnType<typeof createAdminClient>;

export type PersonalTaskState = "done" | "not_applicable" | "pending";

/**
 * Whether the viewer can tick this off. `monitored` tasks are answered by the
 * site itself — payment, seat assignment, the directory listing — and show as
 * read-only state. Only `self_reported` ones get buttons.
 */
export type TaskSource = "self_reported" | "monitored";

export type PersonalTask = {
  taskId: string;
  name: string;
  description: string;
  state: PersonalTaskState;
  /** What they told us, when they told us something (a confirmation code). */
  evidence: string | null;
  /** True when the state came from real captured data, not a tick. */
  derived: boolean;
  /**
   * Which check answers this task. Exposed so a surface can drop tasks it
   * already owns a control for — the org conference page has sections for
   * payment, agreements and seating, and listing those tasks above the
   * buttons that do them is a table of contents written as prose.
   */
  checkType: string;
  /** The task names one particular document (the CANCOLL consent), not the agreements as a whole. */
  namesDocument?: boolean;
  /**
   * When this HARDENS — not when to start asking.
   *
   * Steve, 2026-08-27: "the due date isn't when we should start reminding
   * people... its when the results become a bigger pain in the ass to change.
   * We want that stuff to lead in, not be fall out."
   */
  deadline: string | null;
  /** What changes on that date, in the reader's terms. */
  hardensBecause: string | null;
  /** True once we are actively asking — drives ordering, not visibility. */
  askingNow: boolean;
  source: TaskSource;
  /**
   * Supplier facts for a task that is really "go and order this from someone
   * else" — deadlines, show code, the link. Null for every other task.
   */
  service: ServiceDetails | null;
  /**
   * The document a person agrees to in this task's own row, for a
   * `legal_document_accepted` task that names one. Absent everywhere else.
   */
  document?: { versionId: string; title: string; content: string } | null;
};

/** The columns that narrow who a person task is asked of. */
export type TaskScope = {
  scope_entity_id?: string | null;
  scope_entity_kind?: string | null;
  scope_designation?: string | null;
  check_type?: string | null;
};

/**
 * "Who do you want to meet" is asked only of people in the meetings, whatever
 * scope the task was given.
 *
 * The question is about the meetings, so the check type says who it is for. A
 * Wednesday-only pass is in no meeting (the NISPA rate, 2026-11, and every
 * other Wednesday or Thursday pass), so asking that person for choices invites
 * preferences the scheduler will never read. Nor is an exhibitor's staff: their
 * company picks once for the suite (picksOwnMeetings). Stated here rather than
 * as a scope an admin has to remember to set on every such task.
 */
function asksForMeetingChoices(scope: TaskScope): boolean {
  return scope.check_type === "top_choices_declared";
}

/** Is this task asked of fewer than everyone? Callers load seats only when it is. */
export function taskIsScoped(scope: TaskScope): boolean {
  return Boolean(
    scope.scope_entity_id || scope.scope_entity_kind || scope.scope_designation || asksForMeetingChoices(scope)
  );
}

/**
 * Which conference_people a scoped person task is asked of, or null when the
 * task names no scope (it is asked of everyone, as person tasks always were).
 *
 * The person-grain twin of filterTasksToOrgScope: same two columns, same AND,
 * but read from the SEATS a person holds rather than the balances a company
 * holds. The CANCOLL consent is the reason: one school buys several Full
 * Conference Registrations, and only the delegate holding the funded one may be
 * asked. Reassigning that seat moves the task with it, because the answer is
 * read from the seat every time rather than stored.
 *
 * Pure, over seats the caller loaded once through loadSeatHoldings, so a list of
 * tasks costs one seat read rather than one per task.
 */
export function personIdsInTaskScope(
  seats: ReadonlyArray<Pick<SeatHolding, "seatId" | "entityId" | "holderPersonId">>,
  entitiesById: Map<string, BuildEntity>,
  scope: TaskScope,
  /**
   * The seats travel bursary requests point at (loadBursaryDesignatedSeatIds).
   * Needed only for a `bursary_delegate` task; without it nobody is asked.
   */
  designatedSeatIds?: ReadonlySet<string>
): Set<string> | null {
  if (!taskIsScoped(scope)) return null;
  const meetingsOnly = asksForMeetingChoices(scope);
  const inScope = new Set<string>();
  for (const seat of seats) {
    if (!seat.holderPersonId) continue;
    if (meetingsOnly && !picksOwnMeetings(seat.entityId, entitiesById)) continue;
    if (scope.scope_entity_id && seat.entityId !== scope.scope_entity_id) continue;
    if (scope.scope_entity_kind && entitiesById.get(seat.entityId)?.kind !== scope.scope_entity_kind) continue;
    if (scope.scope_designation === "bursary_delegate") {
      /**
       * The holder of a school's supported registration (bursary-access.ts).
       * On the CANCOLL-funded registration too: only the person taking the
       * bursary can agree to its terms (Steve, 2026-11-05), and the CANCOLL
       * consent is a separate agreement on its own task.
       */
      if (!designatedSeatIds?.has(seat.seatId)) continue;
    }
    inScope.add(seat.holderPersonId);
  }
  return inScope;
}

/** The newest effective version of the document a policy entity stands for. */
async function loadTaskDocument(
  db: AdminClient,
  conferenceId: string,
  policyEntityId: string
): Promise<PersonalTask["document"]> {
  const { data } = await db
    .from("conference_legal_versions")
    .select("id, document_type, content")
    .eq("conference_id", conferenceId)
    .eq("policy_entity_id", policyEntityId)
    .lte("effective_at", new Date().toISOString())
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!data) return null;
  return {
    versionId: data.id,
    title: LEGAL_DOCUMENT_LABELS[data.document_type as LegalDocumentType] ?? data.document_type,
    content: data.content,
  };
}

/**
 * Fields on `conference_people` that already answer a task without anyone
 * ticking anything. Keyed by task name so the mapping is visible and editable
 * in one place rather than hidden behind a check-type switch.
 *
 * `hotel_confirmation_code` has existed on the table since before this feature
 * and was read by nothing — asking for it turns hotel from self-reported into
 * genuinely captured.
 */
export const DERIVED_FROM_FIELD: Record<string, string> = {
  "Book your hotel room": "hotel_confirmation_code",
};


/**
 * Write one answer, replacing any previous one.
 *
 * Explicit read-then-write rather than upsert: the uniqueness that makes an
 * answer singular lives in two PARTIAL indexes (person_id IS NULL / IS NOT
 * NULL), because Postgres treats NULLs as distinct and a plain unique index
 * would let an org stack duplicate company-level answers. A partial index can
 * only be an ON CONFLICT target together with its WHERE clause, which PostgREST
 * cannot express — an upsert here fails at runtime with 42P10 while
 * type-checking perfectly. Verified against the real table before writing this.
 */
async function writeAnswer(
  db: AdminClient,
  row: {
    conference_id: string; task_id: string; organization_id: string;
    person_id: string | null; state: string; evidence: string | null;
    acknowledged_by: string | null;
  }
): Promise<{ success: true } | { success: false; error: string }> {
  let existing = db
    .from("conference_task_acknowledgements")
    .select("id")
    .eq("task_id", row.task_id);
  existing = row.person_id
    ? existing.eq("person_id", row.person_id)
    : existing.eq("organization_id", row.organization_id).is("person_id", null);

  const { data: found } = await existing.maybeSingle();
  const now = new Date().toISOString();

  const { error } = found
    ? await db
        .from("conference_task_acknowledgements")
        .update({ state: row.state, evidence: row.evidence, acknowledged_by: row.acknowledged_by, acknowledged_at: now })
        .eq("id", found.id)
    : await db
        .from("conference_task_acknowledgements")
        .insert({ ...row, acknowledged_at: now });

  if (error) return { success: false, error: error.message };
  return { success: true };
}


/**
 * Are we asking for this yet?
 *
 * `ask_from` is deliberately separate from the deadline. Seating staff is
 * wanted NOW and merely hardens in January; treating the deadline as the cue
 * to start asking is what put "assign your booth staff" and "check your badge
 * details" on the same day, with 148 of 150 seats unnamed.
 */
function isAsking(task: { ask_from: string | null }): boolean {
  if (!task.ask_from) return true;
  return task.ask_from <= new Date().toISOString().slice(0, 10);
}

/**
 * Soonest deadline first, then the checklist's own order.
 *
 * Tasks come from several checklists at once — the directory closes in
 * November, exhibitor services in January — so ordering by `sort_order` alone
 * interleaves them into an order that looks arbitrary to a reader. What's due
 * next should be at the top. Undated tasks sink to the bottom rather than
 * jumping ahead of real deadlines.
 */
function byDeadlineThenOrder(
  a: { deadline: string | null; task: { sort_order: number } },
  b: { deadline: string | null; task: { sort_order: number } }
): number {
  const at = a.deadline ? Date.parse(a.deadline) : Number.POSITIVE_INFINITY;
  const bt = b.deadline ? Date.parse(b.deadline) : Number.POSITIVE_INFINITY;
  if (at !== bt) return at - bt;
  return a.task.sort_order - b.task.sort_order;
}

/** Tasks this person is being asked about, with their current state. */
export async function loadPersonalTasks(
  db: AdminClient,
  conferenceId: string,
  personId: string
): Promise<PersonalTask[]> {
  const [{ data: checklists }, { data: person }] = await Promise.all([
    db
      .from("conference_checklists")
      .select("id, deadline_at, conference_checklist_tasks(id, name, description, sort_order, active, audience, check_type, check_entity_id, scope_entity_id, scope_entity_kind, scope_designation, deadline_at, ask_from, hardens_because)")
      .eq("conference_id", conferenceId)
      .eq("active", true),
    db
      .from("conference_people")
      .select("hotel_confirmation_code, contact_id, canonical_person_id")
      .eq("id", personId)
      .maybeSingle(),
  ]);

  // contact_id first — canonical_person_id has no FK. Same precedence as
  // loadSeatHoldings and the badge pipeline.
  const contactId =
    ((person?.contact_id as string | null) || (person?.canonical_person_id as string | null)) ??
    null;

  type TaskRow = { id: string; name: string; description: string; sort_order: number; active: boolean; audience: string; check_type: string; check_entity_id: string | null; scope_entity_id: string | null; scope_entity_kind: string | null; scope_designation?: string | null; deadline_at: string | null; ask_from: string | null; hardens_because: string | null };
  const rows: { task: TaskRow; deadline: string | null }[] = [];
  const allTasks = (checklists ?? []).flatMap(
    (cl) => (cl as unknown as { conference_checklist_tasks: TaskRow[] }).conference_checklist_tasks ?? []
  );
  // This person's own seats, read once, and only when some task is scoped.
  const mySeats = allTasks.some((t) => t.audience === "person" && taskIsScoped(t))
    ? await loadSeatHoldings(db, { conferenceId, holderPersonId: personId })
    : null;
  const designated = allTasks.some((t) => t.audience === "person" && t.active && t.scope_designation)
    ? await loadBursaryDesignatedSeatIds(db, conferenceId)
    : undefined;
  for (const cl of checklists ?? []) {
    const tasks = (cl as unknown as { conference_checklist_tasks: TaskRow[] }).conference_checklist_tasks ?? [];
    for (const task of tasks) {
      if (!task.active || task.audience !== "person") continue;
      const inScope = mySeats ? personIdsInTaskScope(mySeats.seats, mySeats.entitiesById, task, designated) : null;
      if (inScope && !inScope.has(personId)) continue;
      // A task's own date beats the list's. Stronco's pre-show pricing ends 10
      // January and Encore's advance rate 18 January, on one list that said 11
      // January for both — the row header contradicted the supplier facts
      // printed directly beneath it.
      rows.push({
        task,
        deadline: task.deadline_at ?? (cl as { deadline_at: string | null }).deadline_at,
      });
    }
  }
  if (rows.length === 0) return [];

  const { data: acks } = await db
    .from("conference_task_acknowledgements")
    .select("task_id, state, evidence")
    .eq("person_id", personId)
    .in("task_id", rows.map((r) => r.task.id));
  const ackByTask = new Map((acks ?? []).map((a) => [a.task_id, a]));

  const personFields = (person ?? {}) as Record<string, unknown>;

  return Promise.all(
    rows
    .sort(byDeadlineThenOrder)
    .map(async ({ task, deadline }): Promise<PersonalTask> => {
      const derivedField = DERIVED_FROM_FIELD[task.name];
      const derivedValue = derivedField ? personFields[derivedField] : null;
      if (typeof derivedValue === "string" && derivedValue.trim().length > 0) {
        return { taskId: task.id, name: task.name, description: task.description,
                 state: "done", evidence: derivedValue, derived: true, deadline,
                 source: "self_reported", checkType: task.check_type, service: null,
                 hardensBecause: task.hardens_because, askingNow: isAsking(task) };
      }

      /**
       * DETECTABLE FOR THIS PERSON — answered by looking, not by asking.
       *
       * ⛔ Where we can see whether someone did a thing, we must not ask them
       * to tick that they did it: the tick can be ticked without doing it, so
       * the task reads complete when it is not, and it asks someone to confirm
       * something we already know. Every person task was a tick before this,
       * which is why the check had to come first.
       *
       * `monitored`, so the surface renders state and a way in rather than
       * Done / Doesn't apply buttons.
       */
      const detected = contactId
        ? await evaluatePersonChecklistTaskCheck(
            db,
            task.check_type as CheckType,
            conferenceId,
            contactId,
            task.check_entity_id
          )
        : null;
      if (detected !== null) {
        // A document they agree to here, in the row, rather than somewhere else.
        const document =
          task.check_type === "legal_document_accepted" && task.check_entity_id && !detected
            ? await loadTaskDocument(db, conferenceId, task.check_entity_id)
            : null;
        return {
          taskId: task.id, name: task.name, description: task.description,
          state: detected ? "done" : "pending",
          evidence: null, derived: true, deadline,
          source: "monitored", checkType: task.check_type, service: null,
          hardensBecause: task.hardens_because, askingNow: isAsking(task),
          document, namesDocument: Boolean(task.check_entity_id),
        };
      }

      const ack = ackByTask.get(task.id);
      return {
        taskId: task.id,
        name: task.name,
        description: task.description,
        state: ack ? (ack.state as PersonalTaskState) : "pending",
        evidence: ack?.evidence ?? null,
        derived: false,
        deadline,
        source: "self_reported", checkType: task.check_type, service: null,
        hardensBecause: task.hardens_because, askingNow: isAsking(task),
      };
    })
  );
}

/**
 * The company's tasks, as an org admin sees them.
 *
 * Monitored and self-reported items appear in ONE list. A partner shouldn't have
 * to know which of their obligations the site can see — they want the list of
 * what's outstanding. Monitored state is evaluated through the reminder engine's
 * own `evaluateChecklistTaskCheck`, so this page can never disagree with the
 * email they just received about the same task.
 */
export async function loadOrgTasks(
  db: AdminClient,
  conferenceId: string,
  organizationId: string,
  /** Narrow to one checklist — used by surfaces that own a single topic, like
   *  the listing proof showing only its own approval. */
  checklistId?: string
): Promise<PersonalTask[]> {
  let q = db
    .from("conference_checklists")
    .select("id, conference_id, deadline_at, scope_entity_id, scope_entity_kind, publication_id, conference_checklist_tasks(id, name, description, sort_order, active, audience, check_type, check_entity_id, scope_entity_kind, scope_entity_id, deadline_at, ask_from, hardens_because)")
    .eq("conference_id", conferenceId)
    .eq("active", true);
  if (checklistId) q = q.eq("id", checklistId);
  const { data: allChecklists } = await q;

  /**
   * Only the checklists this org is actually responsible for.
   *
   * This used to render every active checklist to every org, which is how a
   * member store ended up looking at "Order power and AV from Encore" and
   * "Place your Stronco order" — booth services, for a booth they do not have.
   *
   * Through the same resolver the reminder emails use, deliberately: the two
   * surfaces disagreeing is what produced the bug. If the scope is wrong it is
   * now wrong in one place, and fixing it fixes both.
   */
  const { resolveScopedOrgs } = await import("./checklist-engine");
  const checklists: NonNullable<typeof allChecklists> = [];
  for (const cl of allChecklists ?? []) {
    const scope = cl as unknown as {
      id: string; conference_id: string;
      scope_entity_id: string | null; scope_entity_kind: string | null;
      publication_id: string | null;
    };
    const scopedOrgIds = await resolveScopedOrgs(db, scope);
    if (scopedOrgIds.includes(organizationId)) checklists.push(cl);
  }

  type TaskRow = {
    id: string; name: string; description: string; sort_order: number;
    active: boolean; audience: string; check_type: string; check_entity_id: string | null;
    scope_entity_kind: string | null; scope_entity_id: string | null;
    deadline_at: string | null; ask_from: string | null; hardens_because: string | null;
  };
  let rows: { task: TaskRow; deadline: string | null }[] = [];
  for (const cl of checklists ?? []) {
    const tasks = (cl as unknown as { conference_checklist_tasks: TaskRow[] }).conference_checklist_tasks ?? [];
    for (const task of tasks) {
      if (!task.active || task.audience !== "org") continue;
      // A task's own date beats the list's. Stronco's pre-show pricing ends 10
      // January and Encore's advance rate 18 January, on one list that said 11
      // January for both — the row header contradicted the supplier facts
      // printed directly beneath it.
      rows.push({
        task,
        deadline: task.deadline_at ?? (cl as { deadline_at: string | null }).deadline_at,
      });
    }
  }
  if (rows.length === 0) return [];

  /**
   * And within a checklist, the tasks this org has any business being asked.
   *
   * The checklist reaches them; a particular task still may not. "Order power
   * and AV from Encore" is a self-report, so nothing about it can notice the
   * asker has no booth — unlike `seat_assigned`, which reports done when the
   * org holds nothing of that kind.
   */
  const { filterTasksToOrgScope } = await import("./checklist-engine");
  const scopedRows = await filterTasksToOrgScope(
    db, conferenceId, organizationId, rows.map((r) => r.task)
  );
  const keep = new Set(scopedRows.map((t) => t.id));
  rows = rows.filter((r) => keep.has(r.task.id));
  if (rows.length === 0) return [];

  // Supplier facts live on a `service`-kind entity the task points at.
  const serviceIds = [...new Set(rows.map((r) => r.task.check_entity_id).filter((id): id is string => !!id))];
  const serviceByEntity = new Map<string, ServiceDetails>();
  if (serviceIds.length > 0) {
    const { data: entities } = await db
      .from("conference_entities")
      .select("id, name, kind, attributes")
      .in("id", serviceIds)
      /*
        ⛔ Not only `service`-kind.

        "Go and do a thing somewhere else, here are the facts you need" is the
        shape, not "a show contractor". Conference in a Box is kind `item` and
        fits it exactly: a date that costs you if missed, an address, rules
        about what to send, and a page to go and read. Restricting to
        `service` meant the one task where the facts matter most rendered as a
        bare line of text, and I was about to bolt a second links mechanism
        onto the email instead of using this one.

        Safe to widen: parseServiceDetails returns null unless the entity
        actually carries these attributes, so an item with none is unchanged.
      */
      .in("kind", ["service", "item"]);
    const { getServiceDocumentUrl } = await import("@/lib/actions/get-conference-document-url");
    for (const e of entities ?? []) {
      const parsed = parseServiceDetails(e.name, e.attributes);
      if (!parsed) continue;
      // Signed here, on the server. ServiceFacts is reached through the client
      // TaskChecklist, so it cannot be async and cannot sign for itself.
      const documents: { label: string; href: string }[] = [];
      for (const src of parsed.documentSources) {
        if (src.url) { documents.push({ label: src.label, href: src.url }); continue; }
        if (!src.storagePath) continue;
        const signed = await getServiceDocumentUrl(src.storagePath);
        // A file we cannot sign is not shown — better a visible gap than a
        // button that 404s at the moment someone needs the form.
        if (signed.success) documents.push({ label: src.label, href: signed.url });
      }
      serviceByEntity.set(e.id, { ...parsed, documents });
    }
  }

  const { data: acks } = await db
    .from("conference_task_acknowledgements")
    .select("task_id, state, evidence")
    .eq("organization_id", organizationId)
    .is("person_id", null)
    .in("task_id", rows.map((r) => r.task.id));
  const ackByTask = new Map((acks ?? []).map((a) => [a.task_id, a]));

  return Promise.all(
    rows
      .sort(byDeadlineThenOrder)
      .map(async ({ task, deadline }): Promise<PersonalTask> => {
        const service = task.check_entity_id
          ? serviceByEntity.get(task.check_entity_id) ?? null
          : null;
        if (task.check_type === "self_reported") {
          const ack = ackByTask.get(task.id);
          return {
            taskId: task.id, name: task.name, description: task.description,
            state: ack ? (ack.state as PersonalTaskState) : "pending",
            evidence: ack?.evidence ?? null, derived: false, deadline,
            source: "self_reported", checkType: task.check_type, service,
            hardensBecause: task.hardens_because, askingNow: isAsking(task),
          };
        }
        const complete = await evaluateChecklistTaskCheck(
          db, task.check_type as CheckType, organizationId, conferenceId, task.check_entity_id, task.id
        );
        return {
          taskId: task.id, name: task.name, description: task.description,
          state: complete ? "done" : "pending",
          evidence: null, derived: true, deadline, source: "monitored",
          checkType: task.check_type, service,
          hardensBecause: task.hardens_because, askingNow: isAsking(task),
        };
      })
  );
}

/**
 * Take an answer back to "not yet".
 *
 * `pending` is the ABSENCE of an acknowledgement — the table's CHECK allows
 * only done and not_applicable — so un-answering is a delete, not a third
 * value. That is also the honest semantic: someone who says they have not
 * booked after all has withdrawn their answer, not given a new one.
 *
 * For a task backed by a real field, the field goes too. Keeping a hotel
 * confirmation code on someone who has just told us they have not booked would
 * leave the derived state contradicting them, and the checklist would silently
 * re-tick itself.
 */
async function clearAnswer(
  db: AdminClient,
  opts: { taskId: string; organizationId: string; personId: string | null }
): Promise<{ success: true } | { success: false; error: string }> {
  let q = db.from("conference_task_acknowledgements").delete().eq("task_id", opts.taskId);
  q = opts.personId
    ? q.eq("person_id", opts.personId)
    : q.eq("organization_id", opts.organizationId).is("person_id", null);
  const { error } = await q;
  if (error) return { success: false, error: error.message };

  if (opts.personId) {
    const { data: task } = await db
      .from("conference_checklist_tasks").select("name").eq("id", opts.taskId).maybeSingle();
    const field = task?.name ? DERIVED_FROM_FIELD[task.name] : undefined;
    if (field) {
      const { error: fieldError } = await db
        .from("conference_people").update({ [field]: null }).eq("id", opts.personId);
      if (fieldError) return { success: false, error: fieldError.message };
    }
  }
  return { success: true };
}

/** Record the company's answer to a self-reported task. */
export async function recordOrgTaskAnswer(
  db: AdminClient,
  input: {
    conferenceId: string; taskId: string; organizationId: string;
    state: "done" | "not_applicable" | "pending"; evidence?: string | null; userId?: string | null;
  }
): Promise<{ success: true } | { success: false; error: string }> {
  if (input.state === "pending") {
    return clearAnswer(db, { taskId: input.taskId, organizationId: input.organizationId, personId: null });
  }
  return writeAnswer(db, {
    conference_id: input.conferenceId,
    task_id: input.taskId,
    organization_id: input.organizationId,
    person_id: null,
    state: input.state,
    evidence: input.evidence?.trim() || null,
    acknowledged_by: input.userId ?? null,
  });
}

/**
 * Record one person's answer. Idempotent per (task, person) — answering again
 * replaces the previous answer rather than stacking, so "actually I did book
 * after all" works without an extra clear step.
 *
 * When the task maps to a real column and evidence is supplied, the column is
 * written too: a confirmation code belongs on the person, not buried in an
 * acknowledgement row.
 */
export async function recordPersonalTaskAnswer(
  db: AdminClient,
  input: {
    conferenceId: string;
    taskId: string;
    personId: string;
    organizationId: string;
    state: "done" | "not_applicable" | "pending";
    evidence?: string | null;
    userId?: string | null;
  }
): Promise<{ success: true } | { success: false; error: string }> {
  if (input.state === "pending") {
    return clearAnswer(db, {
      taskId: input.taskId,
      organizationId: input.organizationId,
      personId: input.personId,
    });
  }

  const { data: task } = await db
    .from("conference_checklist_tasks").select("name").eq("id", input.taskId).maybeSingle();

  const evidence = input.evidence?.trim() || null;
  const field = task?.name ? DERIVED_FROM_FIELD[task.name] : undefined;
  if (field && evidence && input.state === "done") {
    const { error } = await db
      .from("conference_people").update({ [field]: evidence }).eq("id", input.personId);
    if (error) return { success: false, error: error.message };
  }

  return writeAnswer(db, {
    conference_id: input.conferenceId,
    task_id: input.taskId,
    organization_id: input.organizationId,
    person_id: input.personId,
    state: input.state,
    evidence,
    acknowledged_by: input.userId ?? null,
  });
}

/**
 * What the War Room shows under a staff task: the live line, its buttons, and
 * the documents that belong to it (each with Open and Send to printer).
 */
export type StaffTaskExtra = Pick<StaffCheckResult, "detail" | "actions"> & {
  documents: { id: string; label: string; href: string }[];
};

export type StaffChecklist = {
  id: string;
  name: string;
  description: string | null;
  /** When the moment is — the checklist's own date. Orders the War Room. */
  deadline: string;
  tasks: PersonalTask[];
  extras: Record<string, StaffTaskExtra>;
};

/**
 * CSC's own organization: who a staff tick is filed under.
 *
 * A staff answer is an ordinary company-level acknowledgement — the company
 * being CSC — so it is written by `answerOrgTask` like any other, and no table
 * had to learn a new shape. Looked up by type, of which there is one.
 */
export async function loadStaffAnsweringOrgId(db: AdminClient): Promise<string | null> {
  const { data } = await db
    .from("organizations")
    .select("id")
    .eq("type", ORG_TYPE.staff)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  return (data?.id as string | undefined) ?? null;
}

/**
 * The checklists CSC staff answer for the conference itself — the War Room.
 *
 * The same checklists, tasks and acknowledgements as the org and person lists,
 * read for the third audience. Within a checklist the tasks keep the order they
 * were written in: a staff list is a run-sheet, not a pile sorted by urgency.
 */
export async function loadStaffChecklists(
  db: AdminClient,
  conferenceId: string,
  answeringOrgId: string | null
): Promise<StaffChecklist[]> {
  const { data: checklists, error } = await db
    .from("conference_checklists")
    .select("id, name, description, deadline_at, conference_checklist_tasks(id, name, description, sort_order, active, audience, check_type, deadline_at, hardens_because, document_ids)")
    .eq("conference_id", conferenceId)
    .eq("active", true)
    .order("deadline_at", { ascending: true });
  if (error) throw new Error(`Could not load the staff checklists: ${error.message}`);

  type TaskRow = {
    id: string; name: string; description: string; sort_order: number; active: boolean;
    audience: string; check_type: string; deadline_at: string | null; hardens_because: string | null;
    document_ids: string[] | null;
  };
  const staffLists = (checklists ?? [])
    .map((cl) => ({
      cl,
      tasks: ((cl as unknown as { conference_checklist_tasks: TaskRow[] }).conference_checklist_tasks ?? [])
        .filter((t) => t.active && t.audience === "staff")
        .sort((a, b) => a.sort_order - b.sort_order),
    }))
    .filter((entry) => entry.tasks.length > 0);
  if (staffLists.length === 0) return [];

  const taskIds = staffLists.flatMap((entry) => entry.tasks.map((t) => t.id));
  const { data: acks } = answeringOrgId
    ? await db
        .from("conference_task_acknowledgements")
        .select("task_id, state, evidence")
        .eq("organization_id", answeringOrgId)
        .is("person_id", null)
        .in("task_id", taskIds)
    : { data: [] };
  const ackByTask = new Map((acks ?? []).map((a) => [a.task_id, a]));

  // One check per type, however many tasks use it: two "door lists" tasks on
  // two lists must not disagree, and must not cost two roster walks.
  const types = [...new Set(staffLists.flatMap((e) => e.tasks.map((t) => t.check_type)))].filter(isStaffCheckType);
  const results = new Map<string, StaffCheckResult>(
    await Promise.all(
      types.map(async (type): Promise<[string, StaffCheckResult]> => {
        try {
          return [type, await STAFF_CHECKS[type]({ db, conferenceId })];
        } catch (err) {
          // One unreadable fact must not take the War Room down with it.
          const message = err instanceof Error ? err.message : String(err);
          return [type, { verdict: "not_done", detail: `Could not check this: ${message}`, actions: [] }];
        }
      })
    )
  );

  // The documents tasks carry live on the conference's Documents page; signed
  // here (stored files) so the War Room's Open works without another trip.
  const wantedDocs = new Set(staffLists.flatMap((e) => e.tasks.flatMap((t) => t.document_ids ?? [])));
  const docById = new Map<string, { id: string; label: string; href: string }>();
  if (wantedDocs.size > 0) {
    const { data: conference } = await db
      .from("conference_instances")
      .select("documents")
      .eq("id", conferenceId)
      .maybeSingle();
    const { parseConferenceDocuments } = await import("@/lib/conference-documents");
    const { resolveConferenceDocuments } = await import("@/lib/actions/get-conference-document-url");
    const resolved = await resolveConferenceDocuments(
      parseConferenceDocuments(conference?.documents).filter((d) => wantedDocs.has(d.id))
    );
    for (const doc of resolved) docById.set(doc.id, { id: doc.id, label: doc.label, href: doc.href });
  }

  return staffLists.map(({ cl, tasks }) => {
    const extras: Record<string, StaffTaskExtra> = {};
    const rendered = tasks.map((task): PersonalTask => {
      // The card carries the list's date; a task repeats it only when it has
      // its own.
      const deadline = task.deadline_at;
      const base = {
        taskId: task.id, name: task.name, description: task.description, deadline,
        checkType: task.check_type, service: null, hardensBecause: task.hardens_because, askingNow: true,
      };
      const ack = ackByTask.get(task.id);
      const result = isStaffCheckType(task.check_type) ? results.get(task.check_type) : undefined;
      // A document removed from the Documents page simply stops showing.
      const documents = (task.document_ids ?? [])
        .map((id) => docById.get(id))
        .filter((d): d is { id: string; label: string; href: string } => Boolean(d));
      if (result || documents.length > 0) {
        extras[task.id] = { detail: result?.detail ?? null, actions: result?.actions ?? [], documents };
      }

      // Read from data: a tick neither completes nor reopens it.
      if (result && result.verdict !== "tick") {
        return {
          ...base, state: result.verdict === "done" ? "done" : "pending",
          evidence: null, derived: true, source: "monitored",
        };
      }
      return {
        ...base, state: ack ? (ack.state as PersonalTaskState) : "pending",
        evidence: ack?.evidence ?? null, derived: false, source: "self_reported",
      };
    });
    return {
      id: cl.id as string,
      name: cl.name as string,
      description: (cl.description as string | null) ?? null,
      deadline: cl.deadline_at as string,
      tasks: rendered,
      extras,
    };
  });
}
