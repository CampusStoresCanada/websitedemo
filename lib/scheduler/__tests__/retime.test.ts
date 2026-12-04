import { describe, expect, it } from "vitest";
import { optimizeSchedule, type OptimizeContext } from "../optimize";
import { lateAdd } from "../late-add";
import type { MeetingSlotInput, ScheduleAssignment } from "../types";

/**
 * RETIME: colleagues into one meeting (Steve, 2026-12-04: "let's try to fit
 * more people from one institution into the same meeting").
 *
 * x and y both work at store A. Both meet company V, at different minutes, so
 * SWAP cannot seat them together: y already meets V, and no buyer meets a
 * company twice. The only way is to change y's day:
 *
 *            9:30 (t1)              2:00 (t2)
 *   V        x b1      ← y joins    y c1 c2   ← y leaves
 *   U        y b2 b3   ← y leaves   d1 d2     ← y joins
 *
 * y still meets V once and U once. Every other buyer is at a different store,
 * and every org scores a flat 10, so only who sits with whom can change the
 * value: apart = 100, together = 90 + the colleague favour.
 */
const SLOTS: MeetingSlotInput[] = [
  { id: "v1", dayNumber: 1, slotNumber: 1, suiteId: "suite-v" },
  { id: "v2", dayNumber: 1, slotNumber: 2, suiteId: "suite-v" },
  { id: "u1", dayNumber: 1, slotNumber: 1, suiteId: "suite-u" },
  { id: "u2", dayNumber: 1, slotNumber: 2, suiteId: "suite-u" },
  { id: "w2", dayNumber: 1, slotNumber: 2, suiteId: "suite-w" },
];
const EXHIBITORS = new Map([
  ["ex-v", { orgId: "vendor-v", suiteId: "suite-v" }],
  ["ex-u", { orgId: "vendor-u", suiteId: "suite-u" }],
]);
const STORE: Record<string, string> = {
  x: "store-a",
  y: "store-a",
  b1: "store-b",
  c1: "store-c",
  c2: "store-d",
  b2: "store-e",
  b3: "store-f",
  d1: "store-g",
  d2: "store-h",
};
const SEATS = new Map(
  Object.entries(STORE).map(([seat, orgId]) => [seat, { orgId, contactId: null }] as const)
);
const POLICY = { meetingGroupMin: 2, meetingGroupMax: 4 };
const FLAT = () => 10;
/** A pick weight. The favour is a share of it. */
const W = 20;

function meeting(slotId: string, exhibitorSeatId: string, delegates: string[]): ScheduleAssignment {
  const exhibitor = EXHIBITORS.get(exhibitorSeatId) ?? { orgId: "vendor-u", suiteId: "suite-w" };
  return {
    meetingSlotId: slotId,
    exhibitorSeatId,
    exhibitorOrganizationId: exhibitor.orgId,
    delegateSeatIds: delegates,
    matchScoreKeys: [],
  };
}

const APART: ScheduleAssignment[] = [
  meeting("v1", "ex-v", ["x", "b1"]),
  meeting("v2", "ex-v", ["y", "c1", "c2"]),
  meeting("u1", "ex-u", ["y", "b2", "b3"]),
  meeting("u2", "ex-u", ["d1", "d2"]),
];

/**
 * Blackouts that keep SWAP from reaching the same answer another way: without
 * them x could trade places with b2 and sit with y at U instead.
 */
const BLACKOUTS = new Set(["x|ex-u", "b2|ex-v", "b3|ex-v"]);

function context(overrides: Partial<OptimizeContext> & { colleagueWeight?: number } = {}): OptimizeContext {
  const { colleagueWeight = W, ...rest } = overrides;
  const exhibitorSeats = rest.exhibitorSeats ?? EXHIBITORS;
  return {
    meetingSlots: SLOTS,
    policy: POLICY,
    exhibitorSeats,
    delegateSeats: SEATS,
    mayMeet: (delegate, exhibitor) => !BLACKOUTS.has(`${delegate}|${exhibitor}`),
    objective: {
      delegateSeats: SEATS,
      exhibitorSeats,
      orgTotalFor: FLAT,
      colleagueWeight,
    },
    seed: 7,
    ...rest,
    // Full booths first and the final fill would reshape this tiny day on
    // their own; these tests are about RETIME alone.
    moves: { open: false, finalFill: false, ...rest.moves },
  };
}

const slotTime = new Map(SLOTS.map((s) => [s.id, `${s.dayNumber}:${s.slotNumber}`]));

/** Every rule the move must keep, checked on the finished schedule. */
function assertLegal(assignments: ScheduleAssignment[], ctx: OptimizeContext) {
  const busy = new Set<string>();
  const met = new Set<string>();
  for (const a of assignments) {
    expect(a.delegateSeatIds.length).toBeGreaterThanOrEqual(POLICY.meetingGroupMin);
    expect(a.delegateSeatIds.length).toBeLessThanOrEqual(POLICY.meetingGroupMax);
    for (const d of a.delegateSeatIds) {
      const at = `${d}@${slotTime.get(a.meetingSlotId)}`;
      expect(busy.has(at), `${d} double-booked`).toBe(false);
      busy.add(at);
      const pair = `${d}|${a.exhibitorOrganizationId}`;
      expect(met.has(pair), `${d} meets ${a.exhibitorOrganizationId} twice`).toBe(false);
      met.add(pair);
      expect(ctx.mayMeet(d, a.exhibitorSeatId), `${d} blacked out of ${a.exhibitorSeatId}`).toBe(true);
    }
  }
}

/** Which companies each buyer meets. The move must never change it. */
function companiesByBuyer(assignments: ScheduleAssignment[]) {
  const out = new Map<string, string[]>();
  for (const a of assignments) {
    for (const d of a.delegateSeatIds) {
      out.set(d, [...(out.get(d) ?? []), a.exhibitorOrganizationId].sort());
    }
  }
  return Object.fromEntries([...out].sort(([l], [r]) => l.localeCompare(r)));
}

const seatsOf = (assignments: ScheduleAssignment[], slotId: string, exhibitorSeatId: string) =>
  [...(assignments.find((a) => a.meetingSlotId === slotId && a.exhibitorSeatId === exhibitorSeatId)
    ?.delegateSeatIds ?? [])].sort();

describe("RETIME: colleagues into one meeting", () => {
  it("seats colleagues together by trading one buyer's two times", () => {
    const ctx = context();
    const result = optimizeSchedule(APART, ctx);

    expect(result.movesApplied.retime).toBe(1);
    expect(seatsOf(result.assignments, "v1", "ex-v")).toEqual(["b1", "x", "y"]);
    expect(seatsOf(result.assignments, "v2", "ex-v")).toEqual(["c1", "c2"]);
    expect(seatsOf(result.assignments, "u1", "ex-u")).toEqual(["b2", "b3"]);
    expect(seatsOf(result.assignments, "u2", "ex-u")).toEqual(["d1", "d2", "y"]);
    expect(result.after.colleaguesTogether).toBe(1);
    expect(result.after.value).toBe(90 + W);
    assertLegal(result.assignments, ctx);
  });

  it("⛔ changes WHEN a buyer meets a company, never WHICH companies or how many", () => {
    const result = optimizeSchedule(APART, context());
    expect(companiesByBuyer(result.assignments)).toEqual(companiesByBuyer(APART));
    expect(result.assignments).toHaveLength(APART.length);
  });

  it("SWAP alone cannot do it: the buyer already meets that company", () => {
    const result = optimizeSchedule(APART, context({ moves: { retime: false } }));
    expect(result.after.colleaguesTogether).toBe(0);
  });

  it("is judged by the objective: no favour, or a favour that only ties, moves nobody", () => {
    // Together scores 90 + favour against 100 apart.
    for (const colleagueWeight of [0, 10]) {
      const result = optimizeSchedule(APART, context({ colleagueWeight }));
      expect(result.movesApplied.retime).toBe(0);
      expect(result.after.colleaguesTogether).toBe(0);
    }
  });

  it("moves straight in when the buyer is free at that minute", () => {
    // y has nothing at 9:30, so no second meeting has to move.
    const free = [
      meeting("v1", "ex-v", ["x", "b1"]),
      meeting("v2", "ex-v", ["y", "c1", "c2"]),
    ];
    const ctx = context();
    const result = optimizeSchedule(free, { ...ctx, moves: { ...ctx.moves, split: false, fill: false } });
    expect(result.movesApplied.retime).toBe(1);
    expect(seatsOf(result.assignments, "v1", "ex-v")).toEqual(["b1", "x", "y"]);
    expect(seatsOf(result.assignments, "v2", "ex-v")).toEqual(["c1", "c2"]);
    assertLegal(result.assignments, ctx);
  });

  it("goes the other way when one meeting is full: x joins y instead", () => {
    const seats = new Map([
      ...SEATS,
      ["e1", { orgId: "store-i", contactId: null }],
      ["e2", { orgId: "store-j", contactId: null }],
    ]);
    const ctx: OptimizeContext = {
      ...context(),
      delegateSeats: seats,
      objective: { ...context().objective, delegateSeats: seats },
      mayMeet: (d, ex) => !BLACKOUTS.has(`${d}|${ex}`) && !(ex === "ex-u" && d.startsWith("e")),
      moves: { ...context().moves, split: false },
    };
    const result = optimizeSchedule(
      [
        meeting("v1", "ex-v", ["x", "b1", "e1", "e2"]),
        meeting("v2", "ex-v", ["y", "c1", "c2"]),
        meeting("u1", "ex-u", ["y", "b2", "b3"]),
        meeting("u2", "ex-u", ["d1", "d2"]),
      ],
      ctx
    );
    expect(result.movesApplied.retime).toBe(1);
    expect(seatsOf(result.assignments, "v2", "ex-v")).toEqual(["c1", "c2", "x", "y"]);
    assertLegal(result.assignments, ctx);
  });

  describe("⛔ refuses every illegal version", () => {
    const refuses = (seed: ScheduleAssignment[], ctx: OptimizeContext = context()) => {
      const result = optimizeSchedule(seed, ctx);
      expect(result.movesApplied.retime).toBe(0);
      expect(result.after.colleaguesTogether).toBe(0);
      assertLegal(result.assignments, ctx);
    };

    it("when the meeting the buyer leaves would fall below the group minimum", () => {
      refuses([
        meeting("v1", "ex-v", ["x", "b1"]),
        meeting("v2", "ex-v", ["y", "c1"]),
        meeting("u1", "ex-u", ["y", "b2", "b3"]),
        meeting("u2", "ex-u", ["d1", "d2"]),
      ]);
    });

    it("when the displaced meeting would fall below the group minimum", () => {
      refuses([
        meeting("v1", "ex-v", ["x", "b1"]),
        meeting("v2", "ex-v", ["y", "c1", "c2"]),
        meeting("u1", "ex-u", ["y", "b2"]),
        meeting("u2", "ex-u", ["d1", "d2"]),
      ]);
    });

    it("when both colleagues' meetings are full", () => {
      // With only x's meeting full, x moves into y's instead (next test).
      const seats = new Map([
        ...SEATS,
        ["e1", { orgId: "store-i", contactId: null }],
        ["e2", { orgId: "store-j", contactId: null }],
        ["e3", { orgId: "store-k", contactId: null }],
      ]);
      refuses(
        [
          meeting("v1", "ex-v", ["x", "b1", "e1", "e2"]),
          meeting("v2", "ex-v", ["y", "c1", "c2", "e3"]),
          meeting("u1", "ex-u", ["y", "b2", "b3"]),
          meeting("u2", "ex-u", ["d1", "d2"]),
        ],
        {
          ...context(),
          delegateSeats: seats,
          objective: { ...context().objective, delegateSeats: seats },
          // e1 and e2 may not meet U, so SWAP cannot open a seat in v1 for y.
          mayMeet: (d, ex) => !BLACKOUTS.has(`${d}|${ex}`) && !(ex === "ex-u" && d.startsWith("e")),
          moves: { split: false },
        }
      );
    });

    it("when the company has no meeting with room at the minute the buyer frees", () => {
      const seats = new Map([
        ...SEATS,
        ["e1", { orgId: "store-i", contactId: null }],
        ["e2", { orgId: "store-j", contactId: null }],
      ]);
      refuses(
        [
          meeting("v1", "ex-v", ["x", "b1"]),
          meeting("v2", "ex-v", ["y", "c1", "c2"]),
          meeting("u1", "ex-u", ["y", "b2", "b3"]),
          meeting("u2", "ex-u", ["d1", "d2", "e1", "e2"]),
        ],
        {
          ...context(),
          delegateSeats: seats,
          objective: { ...context().objective, delegateSeats: seats },
          mayMeet: (d, ex) => !BLACKOUTS.has(`${d}|${ex}`) && !(ex === "ex-v" && d.startsWith("e")),
          moves: { split: false },
        }
      );
    });

    it("when the buyer is blacked out of the company's other booth", () => {
      // U's 2:00 meeting is in its second booth, which y may not meet.
      const exhibitors = new Map([...EXHIBITORS, ["ex-u2", { orgId: "vendor-u", suiteId: "suite-w" }]]);
      refuses(
        [
          meeting("v1", "ex-v", ["x", "b1"]),
          meeting("v2", "ex-v", ["y", "c1", "c2"]),
          meeting("u1", "ex-u", ["y", "b2", "b3"]),
          meeting("w2", "ex-u2", ["d1", "d2"]),
        ],
        {
          ...context({ exhibitorSeats: exhibitors }),
          mayMeet: (d, ex) => !BLACKOUTS.has(`${d}|${ex}`) && !(d === "y" && ex === "ex-u2"),
          moves: { fill: false },
        }
      );
    });
  });

  it("⛔ never runs in a late add: people have been told where to be", () => {
    // lateAdd throws if any frozen meeting lost or changed a buyer.
    const result = lateAdd(APART, context());
    expect(result.objective.after.colleaguesTogether).toBe(0);
    expect(seatsOf(result.assignments, "v2", "ex-v")).toEqual(["c1", "c2", "y"]);
  });
});
