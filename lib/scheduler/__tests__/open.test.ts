import { describe, expect, it } from "vitest";
import { optimizeSchedule, type OptimizeContext } from "../optimize";
import type { MeetingSlotInput, ScheduleAssignment } from "../types";

/**
 * OPEN: full booths first (Steve, 2026-12-04: "Booths full is primary").
 *
 * One minute, two booths. U holds a group of four; V sits empty. Nobody is
 * free, so FILL cannot seat V, and every org scores a flat 10, so moving two
 * buyers from U to V leaves the score exactly where it was: the improving
 * moves never take it. Only the enforced OPEN fills V.
 */
const SLOTS: MeetingSlotInput[] = [
  { id: "v1", dayNumber: 1, slotNumber: 1, suiteId: "suite-v" },
  { id: "u1", dayNumber: 1, slotNumber: 1, suiteId: "suite-u" },
];
const EXHIBITORS = new Map([
  ["ex-v", { orgId: "vendor-v", suiteId: "suite-v" }],
  ["ex-u", { orgId: "vendor-u", suiteId: "suite-u" }],
]);
const seats = (ids: string[]) =>
  new Map(ids.map((id) => [id, { orgId: `store-${id}`, contactId: null }] as const));
const SEATS = seats(["a", "b", "c", "d"]);
/** e is free at that minute: no meeting anywhere. */
const SEATS_WITH_FREE = seats(["a", "b", "c", "e"]);
const POLICY = { meetingGroupMin: 2, meetingGroupMax: 4 };

function meeting(slotId: string, exhibitorSeatId: string, delegates: string[]): ScheduleAssignment {
  const exhibitor = EXHIBITORS.get(exhibitorSeatId)!;
  return {
    meetingSlotId: slotId,
    exhibitorSeatId,
    exhibitorOrganizationId: exhibitor.orgId,
    delegateSeatIds: delegates,
    matchScoreKeys: [],
  };
}

function context(
  options: {
    open?: boolean;
    blackouts?: string[];
    delegateSeats?: typeof SEATS;
    orgTotalFor?: (store: string, vendor: string) => number;
  } = {}
): OptimizeContext {
  const blackouts = new Set(options.blackouts ?? []);
  const delegateSeats = options.delegateSeats ?? SEATS;
  return {
    meetingSlots: SLOTS,
    policy: POLICY,
    exhibitorSeats: EXHIBITORS,
    delegateSeats,
    mayMeet: (delegate, exhibitor) => !blackouts.has(`${delegate}|${exhibitor}`),
    objective: { delegateSeats, exhibitorSeats: EXHIBITORS, orgTotalFor: () => 10 },
    seed: 1,
    boothFloorPct: 0,
    moves: options.open === undefined ? undefined : { open: options.open },
    ...(options.orgTotalFor ? { objective: { delegateSeats, exhibitorSeats: EXHIBITORS, orgTotalFor: options.orgTotalFor } } : {}),
  };
}

const at = (assignments: ScheduleAssignment[], slotId: string) =>
  assignments.find((a) => a.meetingSlotId === slotId)?.delegateSeatIds ?? [];

describe("OPEN: full booths first", () => {
  const FOUR = [meeting("u1", "ex-u", ["a", "b", "c", "d"])];

  it("is on by default", () => {
    const result = optimizeSchedule(FOUR, context());
    expect(at(result.assignments, "v1")).toHaveLength(2);
  });

  it("switched off, the empty booth stays empty: the score alone never fills it", () => {
    const result = optimizeSchedule(FOUR, context({ open: false }));
    expect(at(result.assignments, "v1")).toEqual([]);
    expect(result.movesApplied.open).toBe(0);
  });

  it("opens the empty booth with two buyers from the group of four", () => {
    const result = optimizeSchedule(FOUR, context({ open: true }));
    expect(at(result.assignments, "v1")).toHaveLength(2);
    expect(at(result.assignments, "u1")).toHaveLength(2);
    expect(result.movesApplied.open).toBe(1);
    // Everyone still has exactly one meeting at that minute.
    const seated = [...at(result.assignments, "v1"), ...at(result.assignments, "u1")].sort();
    expect(seated).toEqual(["a", "b", "c", "d"]);
  });

  it("never moves a buyer to a company they said no to", () => {
    const result = optimizeSchedule(
      FOUR,
      context({ open: true, blackouts: ["a|ex-v", "b|ex-v"] })
    );
    expect(at(result.assignments, "v1").sort()).toEqual(["c", "d"]);
  });

  it("leaves it empty when taking buyers would shrink a group below two", () => {
    const THREE = [meeting("u1", "ex-u", ["a", "b", "c"])];
    const result = optimizeSchedule(
      THREE,
      context({ open: true, delegateSeats: seats(["a", "b", "c"]) })
    );
    expect(at(result.assignments, "v1")).toEqual([]);
    expect(at(result.assignments, "u1")).toHaveLength(3);
  });

  it("seats a free buyer first, and moves only as many as the minimum needs", () => {
    const THREE = [meeting("u1", "ex-u", ["a", "b", "c"])];
    // e is free at that minute but said no to U, so only V can seat them.
    const withFree = optimizeSchedule(
      THREE,
      context({ open: true, delegateSeats: SEATS_WITH_FREE, blackouts: ["e|ex-u"] })
    );
    const v = at(withFree.assignments, "v1");
    expect(v).toContain("e");
    expect(v).toHaveLength(2);
    expect(at(withFree.assignments, "u1")).toHaveLength(2);
  });
});

describe("FINAL FILL: every open chair a free buyer can take", () => {
  // One minute. U meets a and b; c is free. V cannot open (c alone is not a
  // group, and taking from a pair would leave one), so only a chair at U is left.
  const PAIR = [meeting("u1", "ex-u", ["a", "b"])];
  const ABC = seats(["a", "b", "c"]);

  it("seats the free buyer even when the fit is zero", () => {
    const result = optimizeSchedule(
      PAIR,
      context({ delegateSeats: ABC, orgTotalFor: (store) => (store === "store-c" ? 0 : 10) })
    );
    expect(at(result.assignments, "u1").sort()).toEqual(["a", "b", "c"]);
    expect(result.movesApplied.finalFill).toBe(1);
  });

  it("never seats a buyer with a company they said no to", () => {
    const result = optimizeSchedule(
      PAIR,
      context({ delegateSeats: ABC, blackouts: ["c|ex-u"], orgTotalFor: () => 0 })
    );
    expect(at(result.assignments, "u1").sort()).toEqual(["a", "b"]);
  });

  it("is off when asked, so a late add never reshapes a day already sent", () => {
    const result = optimizeSchedule(PAIR, {
      ...context({ delegateSeats: ABC, orgTotalFor: () => 0 }),
      // Rescue would seat c anyway: c has no meeting at all.
      moves: { finalFill: false, rescue: false },
    });
    expect(at(result.assignments, "u1").sort()).toEqual(["a", "b"]);
  });
});
