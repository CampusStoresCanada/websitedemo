import { describe, expect, it } from "vitest";
import { optimizeSchedule } from "../optimize";
import { DEFAULT_BOOTH_FLOOR_PCT, measureBoothFloor, validateScheduleConstraints } from "../constraints";
import type {
  DelegateProfile,
  ExhibitorProfile,
  MeetingSlotInput,
  ScheduleAssignment,
  SchedulingPolicy,
} from "../types";

/**
 * The booth floor, and the FILL bug that starved the booth it was written for.
 *
 * First real-data dry run, 2026-12-03: Lago Apparel met 30 buyers while the
 * median booth met 59, on the same $6,000 package. Two causes, two fixes:
 * FILL only ever tried a booth's FIRST empty slot, and nothing stopped the
 * objective starving a booth whose match scores are weak. Steve: "Yes, add a
 * floor."
 *
 * ⚠️ Every case here is SCARCE on purpose. A grid where everyone fits passes
 * with or without either fix; only a full room can tell them apart.
 */

const POLICY = { meetingGroupMin: 2, meetingGroupMax: 4 };

const slot = (suite: string, n: number): MeetingSlotInput => ({
  id: `${suite}-t${n}`,
  dayNumber: 1,
  slotNumber: n,
  suiteId: suite,
});

const meeting = (
  suite: string,
  n: number,
  seat: string,
  orgId: string,
  delegateSeatIds: string[]
): ScheduleAssignment => ({
  meetingSlotId: `${suite}-t${n}`,
  exhibitorSeatId: seat,
  exhibitorOrganizationId: orgId,
  delegateSeatIds,
  matchScoreKeys: [],
});

const buyers = (n: number) =>
  new Map(
    Array.from({ length: n }, (_, i) => [`d${i + 1}`, { orgId: `m${i + 1}`, contactId: null }] as const)
  );

function context(params: {
  slots: MeetingSlotInput[];
  exhibitors: Map<string, { orgId: string; suiteId: string }>;
  delegates: Map<string, { orgId: string; contactId: string | null }>;
  scoreFor?: (partnerOrgId: string) => number;
  mayMeet?: (delegateSeatId: string, exhibitorSeatId: string) => boolean;
  boothFloorPct?: number;
}): Parameters<typeof optimizeSchedule>[1] {
  return {
    meetingSlots: params.slots,
    policy: POLICY,
    exhibitorSeats: params.exhibitors,
    delegateSeats: params.delegates,
    mayMeet: params.mayMeet ?? (() => true),
    objective: {
      delegateSeats: params.delegates,
      exhibitorSeats: params.exhibitors,
      orgTotalFor: (_member, partner) => (params.scoreFor ? params.scoreFor(partner) : 10),
    },
    seed: 7,
    boothFloorPct: params.boothFloorPct,
    // Full booths first would fill the thin booth on its own; these tests are
    // about the floor alone.
    moves: { open: false, finalFill: false },
  };
}

/** Distinct buyers each company met. */
function buyersByOrg(assignments: ScheduleAssignment[]): Map<string, number> {
  const sets = new Map<string, Set<string>>();
  for (const a of assignments) {
    const set = sets.get(a.exhibitorOrganizationId) ?? new Set<string>();
    a.delegateSeatIds.forEach((d) => set.add(d));
    sets.set(a.exhibitorOrganizationId, set);
  }
  return new Map([...sets].map(([org, set]) => [org, set.size]));
}

/** Legality, re-checked from scratch on whatever came out. */
function assertLegal(assignments: ScheduleAssignment[], slots: MeetingSlotInput[]) {
  const timeOf = new Map(slots.map((s) => [s.id, `${s.dayNumber}:${s.slotNumber}`]));
  const busy = new Set<string>();
  const met = new Set<string>();
  for (const a of assignments) {
    expect(a.delegateSeatIds.length).toBeGreaterThanOrEqual(POLICY.meetingGroupMin);
    expect(a.delegateSeatIds.length).toBeLessThanOrEqual(POLICY.meetingGroupMax);
    for (const d of a.delegateSeatIds) {
      const when = `${d}@${timeOf.get(a.meetingSlotId)}`;
      expect(busy.has(when), `${d} double-booked`).toBe(false);
      busy.add(when);
      const pair = `${d}>${a.exhibitorOrganizationId}`;
      expect(met.has(pair), `${d} met ${a.exhibitorOrganizationId} twice`).toBe(false);
      met.add(pair);
    }
  }
}

describe("FILL tries every empty slot, not just the first", () => {
  it("fills a booth whose first gap cannot seat a group", () => {
    /**
     * Booth X's first empty slot is t1, when three of the four buyers are already
     * in booth Y's meeting: one person free, below the group minimum of two. Its
     * t2 slot has all four free. Before the fix FILL gave up on X at t1 and never
     * looked at t2 — exactly Lago's 09:30.
     */
    const slots = [slot("x", 1), slot("x", 2), slot("y", 1), slot("y", 2)];
    const exhibitors = new Map([
      ["ex-x", { orgId: "X", suiteId: "x" }],
      ["ex-y", { orgId: "Y", suiteId: "y" }],
    ]);
    const start = [meeting("y", 1, "ex-y", "Y", ["d1", "d2", "d3"])];
    const result = optimizeSchedule(
      start,
      // Floor OFF: this case is about FILL alone, and the floor would mask it.
      context({ slots, exhibitors, delegates: buyers(4), boothFloorPct: 0 })
    );

    expect(result.movesApplied.fill).toBeGreaterThan(0);
    expect(result.assignments.some((a) => a.exhibitorSeatId === "ex-x")).toBe(true);
    assertLegal(result.assignments, slots);
  });
});

describe("the booth floor", () => {
  // Two strong booths have filled every buyer's day; the weak one has nobody.
  const slots = [slot("a", 1), slot("a", 2), slot("b", 1), slot("b", 2), slot("c", 1), slot("c", 2)];
  const exhibitors = new Map([
    ["ex-a", { orgId: "A", suiteId: "a" }],
    ["ex-b", { orgId: "B", suiteId: "b" }],
    ["ex-c", { orgId: "C", suiteId: "c" }],
  ]);
  const starved = [
    meeting("a", 1, "ex-a", "A", ["d1", "d2", "d3", "d4"]),
    meeting("a", 2, "ex-a", "A", ["d5", "d6", "d7", "d8"]),
    meeting("b", 1, "ex-b", "B", ["d5", "d6", "d7", "d8"]),
    meeting("b", 2, "ex-b", "B", ["d1", "d2", "d3", "d4"]),
  ];
  const strongAndWeak = (partner: string) => (partner === "C" ? 1 : 100);

  it("leaves the weak booth empty when it is off — the bug, reproduced", () => {
    const result = optimizeSchedule(
      starved,
      context({ slots, exhibitors, delegates: buyers(8), scoreFor: strongAndWeak, boothFloorPct: 0 })
    );
    expect(buyersByOrg(result.assignments).get("C") ?? 0).toBe(0);
  });

  it("lifts the weak booth to its floor, moving buyers only from richer booths", () => {
    const result = optimizeSchedule(
      starved,
      context({ slots, exhibitors, delegates: buyers(8), scoreFor: strongAndWeak })
    );
    const met = buyersByOrg(result.assignments);

    // 8 / 8 / 0 settles even: nobody ends more than one buyer apart.
    const counts = ["A", "B", "C"].map((org) => met.get(org) ?? 0);
    expect(Math.max(...counts) - Math.min(...counts)).toBeLessThanOrEqual(1);
    expect(result.movesApplied.floor).toBeGreaterThan(0);

    // Buyers were moved, never dropped: everyone still has both meetings.
    const perBuyer = new Map<string, number>();
    result.assignments.forEach((a) =>
      a.delegateSeatIds.forEach((d) => perBuyer.set(d, (perBuyer.get(d) ?? 0) + 1))
    );
    for (let i = 1; i <= 8; i += 1) expect(perBuyer.get(`d${i}`)).toBe(2);

    // The floor costs fit, on purpose: the objective would never have done this.
    expect(result.after.value).toBeLessThan(result.before.value);
    assertLegal(result.assignments, slots);

    // And the check agrees the floor is met.
    const floor = measureBoothFloor({
      assignments: result.assignments,
      exhibitorOrgIds: ["A", "B", "C"],
      delegateSeatIds: [...buyers(8).keys()],
      mayMeetOrg: () => true,
      pct: DEFAULT_BOOTH_FLOOR_PCT,
    });
    expect(floor.below).toEqual([]);
  });

  it("owes a booth only the buyers it may meet", () => {
    // Six of the eight buyers refused C: its floor is the two who did not.
    const refusedC = (d: string, seat: string) => seat !== "ex-c" || d === "d1" || d === "d5";
    const result = optimizeSchedule(
      starved,
      context({ slots, exhibitors, delegates: buyers(8), scoreFor: strongAndWeak, mayMeet: refusedC })
    );
    const cMeetings = result.assignments.filter((a) => a.exhibitorOrganizationId === "C");
    const cBuyers = new Set(cMeetings.flatMap((a) => a.delegateSeatIds));
    expect([...cBuyers].sort()).toEqual(["d1", "d5"]);
    assertLegal(result.assignments, slots);

    // Two of two is the whole of what C could have had: not flagged as starved.
    const floor = measureBoothFloor({
      assignments: result.assignments,
      exhibitorOrgIds: ["A", "B", "C"],
      delegateSeatIds: [...buyers(8).keys()],
      mayMeetOrg: (d, org) => org !== "C" || d === "d1" || d === "d5",
      pct: DEFAULT_BOOTH_FLOOR_PCT,
    });
    expect(floor.byOrg.get("C")).toMatchObject({ met: 2, reachable: 2, floor: 2 });
    expect(floor.below).toEqual([]);
  });

  it("is off in late-add mode, because it moves people who were already told", () => {
    const result = optimizeSchedule(
      starved,
      {
        ...context({ slots, exhibitors, delegates: buyers(8), scoreFor: strongAndWeak }),
        moves: {
          join: true,
          fill: true,
          split: false,
          swap: false,
          rescue: false,
          floor: false,
          retime: false,
          open: false,
          finalFill: false,
        },
      }
    );
    expect(result.movesApplied.floor).toBe(0);
    expect(buyersByOrg(result.assignments).get("C") ?? 0).toBe(0);
  });
});

describe("measureBoothFloor", () => {
  it("defaults to 0.9 of the median company, the measured setting", () => {
    // ⛔ Measured on the live roster, 2026-12-03: see the table on
    // DEFAULT_BOOTH_FLOOR_PCT. 1.0 filled 11 buyers' days with no break.
    // Change it only with a new measurement in that comment.
    expect(DEFAULT_BOOTH_FLOOR_PCT).toBe(0.9);
  });

  it("counts a company with two booths once, not each booth", () => {
    // Ookami's shape: two booths, one pool of buyers. Per booth each half looks
    // like 2; per company it met 4.
    const floor = measureBoothFloor({
      assignments: [
        meeting("o1", 1, "ex-o1", "O", ["d1", "d2"]),
        meeting("o2", 1, "ex-o2", "O", ["d3", "d4"]),
        meeting("p", 1, "ex-p", "P", ["d1", "d2", "d3", "d4"]),
      ],
      exhibitorOrgIds: ["O", "P"],
      delegateSeatIds: ["d1", "d2", "d3", "d4"],
      mayMeetOrg: () => true,
      pct: 0.9,
    });
    expect(floor.byOrg.get("O")?.met).toBe(4);
    expect(floor.below).toEqual([]);
  });
});

describe("EXHIBITOR_FLOOR", () => {
  const policy: SchedulingPolicy = {
    delegateCoveragePct: 0,
    meetingGroupMin: 2,
    meetingGroupMax: 4,
    orgCoveragePct: 0,
    tiebreakMode: "seeded",
    feasibilityRelaxation: false,
  };
  const delegate = (id: string): DelegateProfile => ({
    registrationId: id,
    organizationId: `m-${id}`,
    userId: `u-${id}`,
    categoryResponsibilities: [],
    buyingTimeline: [],
    topPriorities: [],
    meetingIntent: [],
    purchasingAuthority: null,
    top5Preferences: [],
    blackoutList: [],
  });
  const exhibitor = (seat: string, orgId: string): ExhibitorProfile => ({
    registrationId: seat,
    organizationId: orgId,
    userId: `u-${seat}`,
    blackoutList: [],
    primaryCategory: null,
    secondaryCategories: [],
    buyingCyclesTargeted: [],
    meetingOutcomeIntent: [],
    salesReadiness: null,
  });
  const slots = [slot("a", 1), slot("a", 2), slot("b", 1), slot("b", 2)];
  const delegates = ["d1", "d2", "d3", "d4"].map(delegate);
  const exhibitors = [exhibitor("ex-a", "A"), exhibitor("ex-b", "B")];

  it("stays quiet when every booth met its fair share — the old target never could", () => {
    const report = validateScheduleConstraints({
      assignments: [
        meeting("a", 1, "ex-a", "A", ["d1", "d2"]),
        meeting("a", 2, "ex-a", "A", ["d3", "d4"]),
        meeting("b", 1, "ex-b", "B", ["d3", "d4"]),
        meeting("b", 2, "ex-b", "B", ["d1", "d2"]),
      ],
      meetingSlots: slots,
      delegates,
      exhibitors,
      delegateTargetMeetings: 0,
      policy,
    });
    expect(report.violations.map((v) => v.code)).not.toContain("EXHIBITOR_FLOOR");
    expect(report.exhibitorsBelowFloor).toEqual([]);
  });

  it("names the starved booth", () => {
    const report = validateScheduleConstraints({
      assignments: [
        meeting("a", 1, "ex-a", "A", ["d1", "d2", "d3", "d4"]),
        meeting("b", 1, "ex-b", "B", ["d1", "d2"]),
      ],
      meetingSlots: slots,
      delegates,
      exhibitors,
      delegateTargetMeetings: 0,
      policy,
    });
    // Median of 4 and 2 is 3; 90% of 3 rounds up to 3; B met 2.
    const floor = report.violations.find((v) => v.code === "EXHIBITOR_FLOOR");
    expect(floor?.severity).toBe("soft");
    expect(report.exhibitorsBelowFloor).toEqual(["ex-b"]);
  });
});
