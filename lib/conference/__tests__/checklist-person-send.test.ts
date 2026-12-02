import { describe, expect, it, vi, beforeEach } from "vitest";

/**
 * Attendee reminders, and which lists may write to whom.
 *
 * 2026-12-02: Craig Bauer (University of Manitoba, not attending) was emailed
 * four times in nine days. The lists that opened the door had nothing for him:
 * a payment he had made, a CANCOLL consent and a hotel booking that were his
 * attendee's, and "Badge package", which is CSC's own print job. What they
 * carried was his attendee's agreements and meeting picks.
 *
 * The rules pinned here:
 *  · a list wakes company admins only if it has a company task, attendees only
 *    if it has a personal one, and a staff-only list wakes nobody;
 *  · an attendee gets everything THEY still owe, in one email, logged per
 *    (list, checkpoint, person);
 *  · only the latest due checkpoint opens the door; an older one never sent
 *    is superseded, not owed.
 */

const CONFERENCE = "conf-1";
const ORG = "org-store";
const DAY = 86_400_000;
const iso = (offsetDays: number) => new Date(Date.now() + offsetDays * DAY).toISOString();

type Checklist = { id: string; name: string; deadline_at: string };
type Task = { id: string; checklist_id: string; audience: string; check_type: string; check_entity_id?: string | null; name: string; description: string; deadline_at: string | null; hardens_because: string | null; subject_lines: string[] | null };
type LogRow = { checkpoint_id: string; organization_id: string | null; person_id: string | null };

const state = {
  checklists: [] as Checklist[],
  tasks: [] as Task[],
  checkpoints: {} as Record<string, { id: string; days_before_deadline: number }[]>,
  log: [] as LogRow[],
  /** taskId → personIds still outstanding on it, as loadPersonTaskStatus reports. */
  outstanding: {} as Record<string, string[]>,
  people: [] as Record<string, unknown>[],
};

const captured = {
  campaigns: [] as { name: string; recipients: { email: string; variableOverrides: Record<string, string> }[] }[],
  logInserts: [] as LogRow[][],
};

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from(table: string) {
      const eq: Record<string, unknown> = {};
      const is: Record<string, unknown> = {};
      const notIs: Record<string, unknown> = {};
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {};
      b.select = () => b;
      b.order = () => b;
      b.limit = () => b;
      b.in = () => b;
      b.eq = (col: string, val: unknown) => ((eq[col] = val), b);
      b.is = (col: string, val: unknown) => ((is[col] = val), b);
      b.not = (col: string, _op: string, val: unknown) => ((notIs[col] = val), b);

      const rows = (): unknown[] => {
        switch (table) {
          case "conference_checklists":
            return state.checklists.map((c) => ({
              ...c, conference_id: CONFERENCE, scope_entity_id: null, scope_entity_kind: null,
              publication_id: null, publication: null, conference: { year: 2027, edition_code: "csc2027" },
            }));
          case "conference_checklist_checkpoints":
            return state.checkpoints[String(eq.checklist_id)] ?? [];
          case "conference_checklist_tasks":
            return eq.checklist_id === undefined
              ? state.tasks
              : state.tasks.filter((t) => t.checklist_id === eq.checklist_id && (eq.audience === undefined || t.audience === eq.audience));
          case "entity_balances":
            return [{ organization_id: ORG }];
          case "conference_checklist_reminder_log":
            return state.log.filter(
              (r) =>
                (eq.checkpoint_id === undefined || r.checkpoint_id === eq.checkpoint_id) &&
                (!("person_id" in is) || r.person_id === null) &&
                (!("person_id" in notIs) || r.person_id !== null)
            );
          case "conference_people":
            return state.people;
          case "contacts":
            return [{ id: "contact-sandy", first_name: "Sandy" }];
          case "organizations":
            return [{ name: "University of Manitoba", slug: "university-of-manitoba" }];
          default:
            return [];
        }
      };
      b.single = () => Promise.resolve({ data: rows()[0] ?? null, error: null });
      b.maybeSingle = () => Promise.resolve({ data: rows()[0] ?? null, error: null });
      b.insert = (r: LogRow[]) => {
        if (table === "conference_checklist_reminder_log") captured.logInserts.push(r);
        return Promise.resolve({ error: null });
      };
      b.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: rows(), error: null, count: rows().length }).then(resolve);
      return b;
    },
  }),
}));

vi.mock("@/lib/comms/audience", () => ({
  resolveAudience: () => Promise.resolve([{ email: "craig@store.test", name: "Craig" }]),
}));

vi.mock("@/lib/comms/send", () => ({
  createCampaign: (input: { name: string; audience: { filters: { recipients: never[] } } }) => {
    captured.campaigns.push({ name: input.name, recipients: input.audience.filters.recipients });
    return Promise.resolve({ success: true, campaignId: `camp-${captured.campaigns.length}` });
  },
  executeCampaignSend: () => Promise.resolve({ success: true }),
}));

// The Registrations page's badges: staff by organization (CSC) or by a Staff Registration.
vi.mock("../registration-list", () => ({
  loadRegistrationList: async () =>
    state.people.map((p) => ({
      holderPersonId: p.id,
      badge: (p.organization as { type?: string } | null)?.type === "Staff" || p.staffRegistration ? "staff" : "delegate",
    })),
}));

vi.mock("@/lib/supabase/user-lookup", () => ({
  lookupUserEmailsByIds: async (_db: unknown, ids: string[]) =>
    Object.fromEntries(ids.map((id) => [id, `${id}@login.test`])),
}));

// Every company task is still outstanding.
vi.mock("../checklist-checks", () => ({
  CHECKS: new Proxy({}, { get: () => () => Promise.resolve(false) }),
  evaluateChecklistTaskCheck: () => Promise.resolve(false),
  PERSON_CHECKS_BULK: {},
}));

vi.mock("../checklist-status", () => ({
  loadPersonTaskStatus: async () => ({
    population: state.people.length,
    inactiveTasks: [],
    tasks: Object.entries(state.outstanding).map(([taskId, personIds]) => ({
      taskId,
      name: taskId,
      description: "",
      deadline: null,
      checklistName: "",
      done: 0,
      notApplicable: 0,
      pending: personIds.length,
      derived: 0,
      outstanding: personIds.map((personId) => ({ personId, name: personId, organizationName: "" })),
    })),
  }),
}));

const task = (id: string, checklist_id: string, audience: string, check_type = "self_reported"): Task => ({
  id, checklist_id, audience, check_type, name: `Task ${id}`, description: "d",
  deadline_at: null, hardens_because: null, subject_lines: [`Subject for ${id}`],
});

const sandy = {
  id: "person-sandy", user_id: "user-sandy", contact_email: "sandy@store.test", display_name: "Sandy Nemeth",
  organization_id: ORG, contact_id: null, canonical_person_id: "contact-sandy", assignment_status: "assigned",
  organization: { name: "University of Manitoba", type: "Member", is_test: false },
};

beforeEach(() => {
  captured.campaigns = [];
  captured.logInserts = [];
  // Deadlines 10 days out, checkpoint 46 days before: due, and saved.
  state.checklists = [
    { id: "cl-hotel", name: "Hotel", deadline_at: iso(10) },
    { id: "cl-meet", name: "Meeting preferences", deadline_at: iso(12) },
    { id: "cl-print", name: "Badge package", deadline_at: iso(10) },
  ];
  state.tasks = [
    task("t-hotel", "cl-hotel", "person"),
    task("t-meet", "cl-meet", "person", "top_choices_declared"),
    task("t-print", "cl-print", "staff", "badge_package_current"),
  ];
  state.checkpoints = {
    "cl-hotel": [{ id: "cp-hotel-46", days_before_deadline: 46 }],
    "cl-meet": [{ id: "cp-meet-46", days_before_deadline: 46 }],
    "cl-print": [{ id: "cp-print-46", days_before_deadline: 46 }],
  };
  state.log = [];
  state.outstanding = { "t-hotel": ["person-sandy"], "t-meet": ["person-sandy"] };
  state.people = [sandy];
});

async function run(options: { dryRun?: boolean } = {}) {
  const { runChecklistReminders } = await import("../checklist-engine");
  return runChecklistReminders(options);
}

describe("which lists may write to whom", () => {
  it("lists with only personal or staff tasks never email the company admin", async () => {
    const result = await run();
    expect(result.orgsReminded).toBe(0);
    expect(captured.campaigns.flatMap((c) => c.recipients).map((r) => r.email)).not.toContain("craig@store.test");
  });

  it("a personal list's checkpoint does not pull a company's other open items into an email", async () => {
    // Craig's case: the company has something open on another list, but that
    // list's own mark has already been sent. A personal list coming due must
    // not become the excuse to write to the admin again.
    state.checklists.push({ id: "cl-agree", name: "Badges & agreements", deadline_at: iso(40) });
    state.tasks.push(task("t-agree", "cl-agree", "org", "legal_document_accepted"));
    state.checkpoints["cl-agree"] = [{ id: "cp-agree-46", days_before_deadline: 46 }];
    state.log = [{ checkpoint_id: "cp-agree-46", organization_id: ORG, person_id: null }];
    const result = await run();
    expect(result.orgsReminded).toBe(0);
    expect(captured.campaigns.flatMap((c) => c.recipients).map((r) => r.email)).not.toContain("craig@store.test");
  });

  it("a company is not suppressed by its attendee having been reminded at the same mark", async () => {
    state.tasks.push(task("t-pay", "cl-hotel", "org", "payment_complete"));
    state.log = [{ checkpoint_id: "cp-hotel-46", organization_id: ORG, person_id: "person-sandy" }];
    const result = await run();
    expect(result.orgsReminded).toBe(1);
  });

  it("a list with a company task still emails the company admin", async () => {
    state.tasks.push(task("t-pay", "cl-hotel", "org", "payment_complete"));
    const result = await run();
    expect(result.orgsReminded).toBe(1);
    expect(captured.campaigns.flatMap((c) => c.recipients).map((r) => r.email)).toContain("craig@store.test");
  });
});

describe("an attendee's own reminder", () => {
  it("goes to the attendee's login, once, carrying everything they owe", async () => {
    const result = await run();
    const attendeeMail = captured.campaigns.find((c) => c.name.includes("attendee"));
    expect(attendeeMail?.recipients).toHaveLength(1);
    const [mail] = attendeeMail!.recipients;
    expect(mail.email).toBe("user-sandy@login.test");
    expect(mail.variableOverrides.contact_name).toBe("Sandy");
    expect(mail.variableOverrides.open_items_html).toContain("Task t-hotel");
    expect(mail.variableOverrides.open_items_html).toContain("Task t-meet");
    // Their own page, never the company's.
    expect(mail.variableOverrides.open_items_html).toContain("/me#my_top_choices");
    expect(mail.variableOverrides.open_items_html).not.toContain("/org/");
    expect(mail.variableOverrides.intro_line).toMatch(/^You have a few things to finish/);
    expect(result.peopleReminded).toBe(1);
  });

  it("never tells an attendee an item is closed once its date has passed", async () => {
    // The CANCOLL consent's stated date was 30 November; it is still open on
    // the attendee's page and still accepted, so the card stops naming a date.
    state.checklists[0].deadline_at = iso(-2);
    await run();
    const [mail] = captured.campaigns.find((c) => c.name.includes("attendee"))!.recipients;
    expect(mail.variableOverrides.open_items_html).toContain("Task t-hotel");
    expect(mail.variableOverrides.open_items_html).not.toMatch(/Closed \d+ day/);
  });

  it("sends the conference agreements to the welcome page, and a single named document to their own page", async () => {
    state.tasks.push(
      { ...task("t-agree", "cl-hotel", "person", "legal_document_accepted"), check_entity_id: null },
      { ...task("t-cancoll", "cl-hotel", "person", "legal_document_accepted"), check_entity_id: "policy-cancoll" }
    );
    state.outstanding["t-agree"] = ["person-sandy"];
    state.outstanding["t-cancoll"] = ["person-sandy"];
    await run();
    const [mail] = captured.campaigns.find((c) => c.name.includes("attendee"))!.recipients;
    const html = mail.variableOverrides.open_items_html;
    const cardFor = (name: string) => html.slice(html.indexOf(name), html.indexOf("</div>", html.indexOf(name)));
    expect(cardFor("Task t-agree")).toContain("/conference/2027/csc2027/welcome");
    expect(cardFor("Task t-cancoll")).toContain("/me#conference_checklist");
    expect(cardFor("Task t-cancoll")).not.toContain("/welcome");
  });

  it("logs one row per list that was due, each naming the person", async () => {
    await run();
    const rows = captured.logInserts.flat();
    expect(rows.map((r) => r.checkpoint_id).sort()).toEqual(["cp-hotel-46", "cp-meet-46"]);
    expect(rows.every((r) => r.person_id === "person-sandy" && r.organization_id === ORG)).toBe(true);
  });

  it("is not woken by a list they have finished", async () => {
    state.outstanding = { "t-meet": ["person-sandy"] };
    state.log = [{ checkpoint_id: "cp-meet-46", organization_id: ORG, person_id: "person-sandy" }];
    await run();
    // Hotel is done and meeting picks were already sent at this mark: nothing new.
    expect(captured.campaigns).toHaveLength(0);
  });

  it("is not suppressed by their SCHOOL having been reminded at the same mark", async () => {
    state.log = [
      { checkpoint_id: "cp-hotel-46", organization_id: ORG, person_id: null },
      { checkpoint_id: "cp-meet-46", organization_id: ORG, person_id: null },
    ];
    await run();
    expect(captured.campaigns.find((c) => c.name.includes("attendee"))?.recipients).toHaveLength(1);
  });

  it("skips CSC's own staff, test schools, and seats nobody has activated", async () => {
    state.people = [
      { ...sandy, organization: { name: "Campus Stores Canada", type: "Staff", is_test: false } },
    ];
    await run();
    expect(captured.campaigns).toHaveLength(0);

    // CANCOLL's staff member: a Staff Registration from a partner organization.
    state.people = [
      { ...sandy, staffRegistration: true, organization: { name: "CANCOLL", type: "Vendor Partner", is_test: false } },
    ];
    await run();
    expect(captured.campaigns).toHaveLength(0);

    state.people = [{ ...sandy, organization: { name: "Test U", type: "Member", is_test: true } }];
    await run();
    expect(captured.campaigns).toHaveLength(0);

    state.people = [{ ...sandy, user_id: null, assignment_status: "pending_user_activation" }];
    await run();
    expect(captured.campaigns).toHaveLength(0);
  });

  it("a dry run lists the attendee by name and sends and logs nothing", async () => {
    const result = await run({ dryRun: true });
    expect(captured.campaigns).toHaveLength(0);
    expect(captured.logInserts).toHaveLength(0);
    expect(result.preview).toEqual([
      expect.objectContaining({ personId: "person-sandy", person: "Sandy Nemeth", recipients: ["user-sandy@login.test"] }),
    ]);
    expect(result.peopleReminded).toBe(1);
  });
});

describe("only the latest due checkpoint opens the door", () => {
  it("an older mark never sent does not fire once the latest one has", async () => {
    // Deadline passed: 3, 7 and 10 day marks are all due. 3 is the latest.
    state.checklists = [{ id: "cl-hotel", name: "Hotel", deadline_at: iso(-2) }];
    state.tasks = [task("t-hotel", "cl-hotel", "person")];
    state.outstanding = { "t-hotel": ["person-sandy"] };
    state.checkpoints = {
      "cl-hotel": [
        { id: "cp-3", days_before_deadline: 3 },
        { id: "cp-7", days_before_deadline: 7 },
        { id: "cp-10", days_before_deadline: 10 },
      ],
    };
    state.log = [{ checkpoint_id: "cp-3", organization_id: ORG, person_id: "person-sandy" }];
    await run();
    expect(captured.campaigns).toHaveLength(0);
  });

  it("the latest mark fires when it has not been sent", async () => {
    state.checklists = [{ id: "cl-hotel", name: "Hotel", deadline_at: iso(-2) }];
    state.tasks = [task("t-hotel", "cl-hotel", "person")];
    state.outstanding = { "t-hotel": ["person-sandy"] };
    state.checkpoints = {
      "cl-hotel": [
        { id: "cp-3", days_before_deadline: 3 },
        { id: "cp-7", days_before_deadline: 7 },
      ],
    };
    state.log = [{ checkpoint_id: "cp-7", organization_id: ORG, person_id: "person-sandy" }];
    await run();
    expect(captured.logInserts.flat().map((r) => r.checkpoint_id)).toEqual(["cp-3"]);
  });
});
