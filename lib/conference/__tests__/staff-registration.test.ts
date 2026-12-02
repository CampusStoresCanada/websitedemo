import { describe, expect, it, vi } from "vitest";
import type { BuildEntity } from "@/lib/actions/conference-entities";

/**
 * Who is staff, and who is a delegate, on the Registrations page and the
 * admin widget.
 *
 * Steve, 2026-12-02: the widget said 77 delegates, the Registrations page 70,
 * and the roster held 69. Lorraine Hamilton (CANCOLL, on a Staff Registration)
 * was listed as a delegate because staff were told apart by organization type,
 * and only CSC's own organization is typed Staff. The widget counted a
 * "delegate" label that Big Ideas Day partner registrations also carry, and
 * never skipped test schools.
 */

const ref = (role: string, toEntityId: string) => ({ role, toEntityId, quantity: null });
const entity = (id: string, kind: string, refs: ReturnType<typeof ref>[] = [], attributes: Record<string, unknown> = {}) =>
  [id, { id, kind, name: id, attributes, refs }] as const;

const graph = new Map([
  entity("aud-staff", "audience", [], { source_role: "staff" }),
  entity("aud-member", "audience", [], { source_role: "member" }),
  entity("staff-reg", "registration", [ref("who", "aud-staff")]),
  entity("full-reg", "registration", [ref("who", "aud-member")]),
  entity("mixed-reg", "registration", [ref("who", "aud-staff"), ref("who", "aud-member")]),
  entity("open-reg", "registration"),
  entity("staff-social", "event", [ref("who", "aud-staff")]),
]) as unknown as Map<string, BuildEntity>;

describe("isStaffRegistration", () => {
  it("is a registration whose audience is Staff and nothing else", async () => {
    const { isStaffRegistration } = await import("../seats");
    expect(isStaffRegistration("staff-reg", graph)).toBe(true);
    expect(isStaffRegistration("full-reg", graph)).toBe(false);
    // Open to staff AND members is a member registration a staffer may also buy.
    expect(isStaffRegistration("mixed-reg", graph)).toBe(false);
    // No audience at all is open to anyone, not a staff type.
    expect(isStaffRegistration("open-reg", graph)).toBe(false);
    // Only registrations are badges.
    expect(isStaffRegistration("staff-social", graph)).toBe(false);
  });
});

vi.mock("@/lib/conference/registration-list", () => ({
  loadRegistrationList: async () => [
    { seatId: "s1", holderPersonId: "p-delegate", badge: "delegate" },
    { seatId: "s2", holderPersonId: "p-board", badge: "delegate" },
    // Lorraine: a Staff Registration from a partner organization.
    { seatId: "s3", holderPersonId: "p-cancoll-staff", badge: "staff" },
    // A Big Ideas Day partner registration, labelled "delegate" on the roster.
    { seatId: "s4", holderPersonId: "p-big-ideas", badge: "exhibitor" },
    // Bought, nobody named yet.
    { seatId: "s5", holderPersonId: null, badge: "delegate" },
  ],
}));

const PEOPLE = [
  { id: "p-delegate", organization_id: "o1", person_kind: "delegate", assignment_status: "assigned", created_at: "2026-11-02T10:00:00" },
  { id: "p-board", organization_id: "o2", person_kind: "delegate", assignment_status: "assigned", created_at: "2026-11-03T10:00:00" },
  { id: "p-cancoll-staff", organization_id: "o3", person_kind: "staff", assignment_status: "assigned", created_at: "2026-11-03T10:00:00" },
  { id: "p-big-ideas", organization_id: "o4", person_kind: "delegate", assignment_status: "assigned", created_at: "2026-11-04T10:00:00" },
  // A test school: the Registrations page never lists it.
  { id: "p-test", organization_id: "o-test", person_kind: "delegate", assignment_status: "assigned", created_at: "2026-11-04T10:00:00" },
];

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from(table: string) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b: any = {};
      for (const m of ["select", "not", "in", "order", "limit", "is", "eq"]) b[m] = () => b;
      const rows = (): unknown[] =>
        table === "conference_instances"
          ? [{ id: "conf", name: "Campus Stores Conference 2027", year: 2027, status: "registration_open" }]
          : table === "conference_people"
            ? PEOPLE
            : [];
      b.maybeSingle = () => Promise.resolve({ data: rows()[0] ?? null, error: null });
      b.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(resolve);
      return b;
    },
  }),
}));

describe("the admin widget's delegate count", () => {
  it("counts the people the Registrations page badges as delegates, and nobody else", async () => {
    const { getConferenceDashboardStats } = await import("../dashboard-stats");
    const stats = await getConferenceDashboardStats();
    const delegates = stats!.series.delegates;
    expect(delegates.total).toBe(2);
  });
});
