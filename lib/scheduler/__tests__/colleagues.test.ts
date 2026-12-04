import { describe, expect, it } from "vitest";
import { DEFAULT_COLLEAGUE_PCT, scoreSchedule } from "../objective";
import type { MeetingSlotInput, ScheduleAssignment } from "../types";

/**
 * Colleagues together (Steve, 2026-12-04): "let's try to fit more people from
 * one institution into the same meeting" should get favour.
 *
 * One company, two slots, four buyers: x and y work at store A, z at B, q at C.
 * Both schedules below use both slots and seat all four buyers once, so
 * occupancy and headcount are identical. The only difference is who sits with
 * whom.
 */
const SLOTS: MeetingSlotInput[] = [
  { id: "s1", dayNumber: 1, slotNumber: 1, suiteId: "suite-v" },
  { id: "s2", dayNumber: 1, slotNumber: 2, suiteId: "suite-v" },
];
const EXHIBITORS = new Map([["ex-v", { orgId: "vendor", suiteId: "suite-v" }]]);
const SEATS = new Map([
  ["x", { orgId: "store-a", contactId: null }],
  ["y", { orgId: "store-a", contactId: null }],
  ["z", { orgId: "store-b", contactId: null }],
  ["q", { orgId: "store-c", contactId: null }],
]);
const FLAT = () => 10;
/** A pick weight, as describeTotals would compute it from a run. */
const W = 20;

function meeting(slotId: string, delegates: string[]): ScheduleAssignment {
  return {
    meetingSlotId: slotId,
    exhibitorSeatId: "ex-v",
    exhibitorOrganizationId: "vendor",
    delegateSeatIds: delegates,
    matchScoreKeys: [],
  };
}

const APART = [meeting("s1", ["x", "z"]), meeting("s2", ["y", "q"])];
const TOGETHER = [meeting("s1", ["x", "y"]), meeting("s2", ["z", "q"])];

function score(assignments: ScheduleAssignment[], colleagueWeight?: number) {
  return scoreSchedule({
    assignments,
    meetingSlots: SLOTS,
    delegateSeats: SEATS,
    exhibitorSeats: EXHIBITORS,
    orgTotalFor: FLAT,
    colleagueWeight,
  });
}

describe("colleagues together", () => {
  it("counts every person from a store beyond the first in each meeting", () => {
    expect(score(APART).colleaguesTogether).toBe(0);
    expect(score(TOGETHER).colleaguesTogether).toBe(1);
    // Three from one store in one room is two extra, not three.
    const three = new Map([...SEATS, ["z", { orgId: "store-a", contactId: null }]]);
    const result = scoreSchedule({
      assignments: [meeting("s1", ["x", "y", "z"])],
      meetingSlots: SLOTS,
      delegateSeats: three,
      exhibitorSeats: EXHIBITORS,
      orgTotalFor: FLAT,
    });
    expect(result.colleaguesTogether).toBe(2);
  });

  it("⛔ without the favour, the score SPLITS colleagues: the bias this exists to answer", () => {
    // Store A's fit counts once per meeting it is in: twice apart, once together.
    // Apart = (A + B) + (A + C) = 40; together = A + (B + C) = 30.
    expect(score(APART).value).toBe(40);
    expect(score(TOGETHER).value).toBe(30);
  });

  it("is worth nothing when switched off, so old runs score as they did", () => {
    expect(score(TOGETHER, 0).value).toBe(score(TOGETHER).value);
  });

  it("seats colleagues together once the favour outweighs the split", () => {
    // At a full pick (W = 20) together scores 30 + 20 = 50 against apart's 40.
    expect(score(TOGETHER, W).value).toBeGreaterThan(score(APART, W).value);
    // The favour is reported apart from fit, so its share of the score is visible.
    expect(score(TOGETHER, W).byExhibitor[0].colleagueValue).toBe(W);
  });

  it("defaults to 0.5 of a pick, the measured setting", () => {
    // ⛔ Measured on the live roster, 2026-12-04: see the table on
    // DEFAULT_COLLEAGUE_PCT. 1.0 cost a pick; 0.5 cost nothing measured.
    expect(DEFAULT_COLLEAGUE_PCT).toBe(0.5);
  });
});
