import { isBlackedOut } from "./blackout";
import type {
  MeetingSlotInput,
  ConstraintViolation,
  DelegateProfile,
  ExhibitorProfile,
  ScheduleAssignment,
  SchedulerDiagnosticReport,
  SchedulingPolicy,
} from "./types";

interface ConstraintInput {
  assignments: ScheduleAssignment[];
  /** Needed to tell concurrent slots apart — slot N is the same time in every suite. */
  meetingSlots: MeetingSlotInput[];
  delegates: DelegateProfile[];
  exhibitors: ExhibitorProfile[];
  delegateTargetMeetings: number;
  /** Share of the median booth's buyers every booth is owed. See measureBoothFloor. */
  boothFloorPct?: number;
  policy: SchedulingPolicy;
}

function pct(value: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((value / total) * 10000) / 100;
}

/**
 * ⛔ THE BOOTH FLOOR: every Connected booth meets at least this share of the
 * buyers the MEDIAN booth meets, or every buyer it is allowed to meet if that is
 * fewer.
 *
 * Steve, 2026-12-03, after the first real-data dry run showed Lago Apparel
 * seeing 30 buyers while the median booth saw 59 and Cesium saw 70, all on the
 * same Connected package: "Yes, add a floor." Buyers already had theirs
 * (nobody leaves with zero, `rescueUncovered`); booths had none, and the
 * objective maximizes FIT, so a booth with weak match scores was starved by
 * design.
 *
 * Why these choices:
 *
 *  - BUYERS, not meetings. A booth's day is worth the people who came to it: 23
 *    meetings of two is 46 buyers, 23 of four is 92. The old EXHIBITOR_TARGET
 *    counted meetings, and asked for 28 of a possible 23, so it fired on every
 *    booth on every run and told nobody anything.
 *
 *  - Counted per COMPANY, never per booth. Ookami holds two booths, and a buyer
 *    meets a company once (DUPLICATE_EXHIBITOR_ORG), so its two booths share one
 *    pool of buyers. Per booth, each half looks thin forever; per company it met
 *    67 of 71. A fact about an org counts once per org.
 *
 *  - RELATIVE to the median, not a fixed number of buyers. The fair share moves
 *    with how many buyers and booths there are: 71 buyers across 25 booths is a
 *    different conference from 120 across 31. A fixed count would be impossible
 *    at one size and meaningless at the other, which is how the old target died.
 *
 *  - Capped by REACHABLE buyers, the ones neither side refused. A booth that
 *    refused half the room is owed half the room, not a share of everyone; the
 *    same rule DELEGATE_SELF_EXCLUDED applies to buyers.
 *
 * ⚠️ The enforcing pass (optimize.ts, liftThinBooths) calls THIS function after
 * every move and stops when it reports nobody below, so the move and the check
 * cannot disagree about what the floor is.
 *
 * ⛔ 0.9, MEASURED on the live CSC 2027 roster, 2026-12-03 (71 buyers, 25
 * Connected companies, 713 slots, converged search, patience 150). Most of
 * Lago's 30 was not the floor's job: FILL only tried each booth's FIRST empty
 * slot, and fixing that alone took the weakest company from 30 to 52. What the
 * floor then does, one converged run each:
 *
 *   floor  companies min / median / max  objective  picks  buyers at 23 of 23
 *   off    52 / 60.5 / 70                48,416     57/59  2
 *   0.8    identical to off: it never binds
 *   0.9    54 / 59.5 / 70                48,253     58/59  2
 *   1.0    58 / 62   / 70                47,627     58/59  11
 *
 * 0.9 lifts the bottom two companies for 0.3% of fit (one run each, so some of
 * that gap may be the search's path, not the floor). 1.0 costs five times that
 * and does it by filling buyers' days:
 * 11 people with a meeting in every slot and no break. A floor that holds booths
 * up by wearing buyers out is not fair, it moves the unfairness, so 1.0 is out.
 * 0.8 would still catch a Lago (30 is half the median) but sits idle on this
 * roster. Re-measure when the roster changes shape (more booths, fewer buyers).
 */
export const DEFAULT_BOOTH_FLOOR_PCT = 0.9;

export type BoothFloor = {
  pct: number;
  /** Median distinct buyers met per exhibiting company. */
  median: number;
  byOrg: Map<string, { met: number; reachable: number; floor: number }>;
  /** Companies below their floor. */
  below: string[];
};

export function measureBoothFloor(params: {
  assignments: readonly ScheduleAssignment[];
  /** Every company running at least one booth, whether or not it has meetings. */
  exhibitorOrgIds: readonly string[];
  delegateSeatIds: readonly string[];
  mayMeetOrg: (delegateSeatId: string, exhibitorOrgId: string) => boolean;
  pct: number;
}): BoothFloor {
  const buyers = new Map<string, Set<string>>();
  for (const orgId of params.exhibitorOrgIds) buyers.set(orgId, new Set());
  for (const assignment of params.assignments) {
    const met = buyers.get(assignment.exhibitorOrganizationId);
    if (!met) continue;
    for (const delegateSeatId of assignment.delegateSeatIds) met.add(delegateSeatId);
  }

  const counts = [...buyers.values()].map((set) => set.size).sort((a, b) => a - b);
  const middle = Math.floor(counts.length / 2);
  const median =
    counts.length === 0
      ? 0
      : counts.length % 2 === 1
        ? counts[middle]
        : (counts[middle - 1] + counts[middle]) / 2;

  const byOrg = new Map<string, { met: number; reachable: number; floor: number }>();
  const below: string[] = [];
  for (const [orgId, met] of buyers) {
    const reachable = params.delegateSeatIds.filter((id) => params.mayMeetOrg(id, orgId)).length;
    const floor = params.pct > 0 ? Math.min(reachable, Math.ceil(params.pct * median)) : 0;
    byOrg.set(orgId, { met: met.size, reachable, floor });
    if (met.size < floor) below.push(orgId);
  }
  return { pct: params.pct, median, byOrg, below };
}

export function validateScheduleConstraints(input: ConstraintInput): SchedulerDiagnosticReport {
  /**
   * ⛔ HARD: nobody is in two rooms at once.
   *
   * Checked here as well as avoided in the generator, because the generator is
   * not the only writer — the repair pass, swaps and manual assignment all edit
   * assignments, and a schedule that puts a person in two suites at 09:30 is not
   * a soft preference to weigh, it is impossible. It went unnoticed until a
   * second exhibitor was named, at which point EVERY delegate was double-booked.
   */
  const slotTimeById = new Map(
    input.meetingSlots.map((slot) => [slot.id, `${slot.dayNumber}:${slot.slotNumber}`] as const)
  );
  const delegateSlotTimes = new Map<string, Set<string>>();
  const doubleBooked: Array<{ delegateId: string; when: string }> = [];
  for (const assignment of input.assignments) {
    const when = slotTimeById.get(assignment.meetingSlotId);
    if (!when) continue;
    for (const delegateId of assignment.delegateSeatIds) {
      const seen = delegateSlotTimes.get(delegateId) ?? new Set<string>();
      if (seen.has(when)) {
        doubleBooked.push({ delegateId, when });
      }
      seen.add(when);
      delegateSlotTimes.set(delegateId, seen);
    }
  }
  const doubleBookingViolations: ConstraintViolation[] = doubleBooked.map(({ delegateId, when }) => {
    const [dayNumber, slotNumber] = when.split(":");
    return {
      code: "DELEGATE_DOUBLE_BOOKED" as const,
      severity: "hard" as const,
      message: "A delegate is booked into two suites at the same time",
      details: { delegateSeatId: delegateId, dayNumber: Number(dayNumber), slotNumber: Number(slotNumber) },
    };
  });

  const delegateById = new Map(input.delegates.map((delegate) => [delegate.registrationId, delegate]));
  const exhibitorPartyByRegistration = new Map(
    input.exhibitors.map((exhibitor) => [
      exhibitor.registrationId,
      { organizationId: exhibitor.organizationId, blackoutList: exhibitor.blackoutList },
    ])
  );
  const delegateMeetingCount = new Map<string, number>();
  const delegateSeenOrg = new Map<string, Set<string>>();
  const coveredDelegateOrgs = new Set<string>();

  const violations: ConstraintViolation[] = [...doubleBookingViolations];

  for (const assignment of input.assignments) {
    if (
      assignment.delegateSeatIds.length < input.policy.meetingGroupMin ||
      assignment.delegateSeatIds.length > input.policy.meetingGroupMax
    ) {
      violations.push({
        code: "GROUP_BOUNDS",
        severity: "hard",
        message: "Meeting group size is outside policy bounds",
        details: {
          meetingSlotId: assignment.meetingSlotId,
          size: assignment.delegateSeatIds.length,
          min: input.policy.meetingGroupMin,
          max: input.policy.meetingGroupMax,
        },
      });
    }

    for (const delegateId of assignment.delegateSeatIds) {
      const delegate = delegateById.get(delegateId);
      if (!delegate) continue;

      delegateMeetingCount.set(delegateId, (delegateMeetingCount.get(delegateId) ?? 0) + 1);
      coveredDelegateOrgs.add(delegate.organizationId);

      // Two-way: either side declaring the other is a violation.
      const exhibitorParty = exhibitorPartyByRegistration.get(
        assignment.exhibitorSeatId
      ) ?? { organizationId: assignment.exhibitorOrganizationId, blackoutList: [] };
      if (isBlackedOut(delegate, exhibitorParty)) {
        violations.push({
          code: "BLACKOUT",
          severity: "hard",
          message: "Blackout violation detected",
          details: {
            delegateSeatId: delegateId,
            exhibitorOrganizationId: assignment.exhibitorOrganizationId,
            meetingSlotId: assignment.meetingSlotId,
            declaredBy: delegate.blackoutList.includes(assignment.exhibitorOrganizationId)
              ? "delegate"
              : "exhibitor",
          },
        });
      }

      const seen = delegateSeenOrg.get(delegateId) ?? new Set<string>();
      if (seen.has(assignment.exhibitorOrganizationId)) {
        violations.push({
          code: "DUPLICATE_EXHIBITOR_ORG",
          severity: "hard",
          message: "Delegate was assigned duplicate exhibitor organization",
          details: {
            delegateSeatId: delegateId,
            exhibitorOrganizationId: assignment.exhibitorOrganizationId,
          },
        });
      }
      seen.add(assignment.exhibitorOrganizationId);
      delegateSeenOrg.set(delegateId, seen);
    }
  }

  /**
   * ⛔ MEASURE AGAINST WHAT WAS ACHIEVABLE FOR THIS PERSON, not a flat target.
   *
   * Steve: "if we have someone blacklist all the partners and then come to the
   * conference... what are they doing?" Exactly the right question, and the flat
   * version could not answer it. Someone who refuses every exhibitor gets zero
   * meetings BY THEIR OWN CHOICE, and appeared in this list identical to a
   * delegate the solver simply never picked up. One is not a failure at all; the
   * other is the failure this check exists to catch. A metric that cannot tell
   * them apart reports the wrong number in both directions — and it drags the
   * headline down with people we did nothing wrong by.
   *
   * So a delegate's ceiling is the number of exhibitor ORGS they may actually
   * meet — distinct orgs (they meet each at most once, see DUPLICATE_EXHIBITOR_ORG)
   * minus anyone blacked out in either direction — capped by the target.
   */
  const exhibitorOrgs = [...new Set(input.exhibitors.map((e) => e.organizationId))];
  const reachableOrgCount = (delegate: (typeof input.delegates)[number]): number =>
    exhibitorOrgs.filter((orgId) => {
      const exhibitor = input.exhibitors.find((e) => e.organizationId === orgId);
      if (!exhibitor) return false;
      return !isBlackedOut(
        { organizationId: delegate.organizationId, blackoutList: delegate.blackoutList },
        { organizationId: orgId, blackoutList: exhibitor.blackoutList }
      );
    }).length;

  const delegatesBelowTarget: string[] = [];
  /** Zero meetings because they refused everyone — their call, not our miss. */
  const delegatesSelfExcluded: string[] = [];

  for (const delegate of input.delegates) {
    const achieved = delegateMeetingCount.get(delegate.registrationId) ?? 0;
    const reachable = reachableOrgCount(delegate);
    if (reachable === 0) {
      delegatesSelfExcluded.push(delegate.registrationId);
      continue;
    }
    // Never demand more than this person could possibly have had.
    if (achieved < Math.min(input.delegateTargetMeetings, reachable)) {
      delegatesBelowTarget.push(delegate.registrationId);
    }
  }

  if (delegatesBelowTarget.length > 0) {
    violations.push({
      code: "DELEGATE_TARGET",
      severity: "soft",
      message: "One or more delegates are below target meetings",
      details: {
        target: input.delegateTargetMeetings,
        delegateSeatIds: delegatesBelowTarget,
      },
    });
  }

  /**
   * Reported, never a violation. Someone attending while meeting nobody is not a
   * scheduling defect — but it IS worth a human knowing, because it says
   * something about why they come (sessions, peers, the AGM) that no other
   * signal says.
   */
  if (delegatesSelfExcluded.length > 0) {
    violations.push({
      code: "DELEGATE_SELF_EXCLUDED",
      severity: "info",
      message: "Delegates attending with no meetable exhibitors, by their own refusals",
      details: { delegateSeatIds: delegatesSelfExcluded },
    });
  }

  /**
   * ⛔ EXHIBITOR_FLOOR replaces EXHIBITOR_TARGET, which could never clear: it
   * divided EVERY slot in the grid by the number of booths (713 ÷ 25 = 28) and
   * asked each booth for that many meetings, but a booth only has its own 23
   * times. All 25 booths fired on every run, so every run read "completed with
   * warnings" and the one signal that should catch a starved booth said nothing
   * when Lago got half the median. A gate that never changes state carries no
   * information.
   */
  const exhibitorByOrg = new Map<string, (typeof input.exhibitors)[number]>();
  for (const exhibitor of input.exhibitors) {
    if (!exhibitorByOrg.has(exhibitor.organizationId)) {
      exhibitorByOrg.set(exhibitor.organizationId, exhibitor);
    }
  }
  const boothFloor = measureBoothFloor({
    assignments: input.assignments,
    exhibitorOrgIds: [...exhibitorByOrg.keys()],
    delegateSeatIds: input.delegates.map((d) => d.registrationId),
    mayMeetOrg: (delegateSeatId, orgId) => {
      const delegate = delegateById.get(delegateSeatId);
      const exhibitor = exhibitorByOrg.get(orgId);
      if (!delegate || !exhibitor) return false;
      return !isBlackedOut(delegate, exhibitor);
    },
    pct: input.boothFloorPct ?? DEFAULT_BOOTH_FLOOR_PCT,
  });
  const thinOrgs = new Set(boothFloor.below);
  const exhibitorsBelowFloor = input.exhibitors
    .filter((exhibitor) => thinOrgs.has(exhibitor.organizationId))
    .map((exhibitor) => exhibitor.registrationId);

  if (boothFloor.below.length > 0) {
    violations.push({
      code: "EXHIBITOR_FLOOR",
      severity: "soft",
      message: "One or more booths met fewer buyers than their floor",
      details: {
        floorPct: boothFloor.pct,
        medianBuyers: boothFloor.median,
        booths: boothFloor.below.map((orgId) => ({
          organizationId: orgId,
          ...boothFloor.byOrg.get(orgId),
        })),
        exhibitorSeatIds: exhibitorsBelowFloor,
      },
    });
  }

  /**
   * PER-PERSON COVERAGE — did anyone fly here and meet nobody?
   *
   * ⛔ ORG COVERAGE CANNOT ANSWER THIS AND NEVER COULD. It asks what share of
   * member ORGS got at least one meeting, so a store sending four buyers is
   * "covered" when one of them meets somebody and the other three meet nobody.
   * The people who lose out are invisible at exactly the grain they are people.
   *
   * ⛔ AND IT IS NOT A PERCENTAGE. Every other coverage number here has a
   * tolerance, and a tolerance is right for "how full is the day". It is wrong
   * here: 97% coverage means 3% of the room flew to Toronto, sat through the
   * meeting block, and met no one. There is no share of that which is fine, so
   * the gate is any-at-all rather than a threshold somebody can tune down to
   * make a run look green.
   *
   * ⛔ Self-excluded delegates are OUT OF THE DENOMINATOR, not counted as
   * failures — they refused everyone, which is their call. Including them would
   * make the number unfixable by us and therefore ignorable.
   */
  const reachableDelegates = input.delegates.filter((d) => reachableOrgCount(d) > 0);
  const delegatesWithNoMeetings = reachableDelegates
    .filter((d) => (delegateMeetingCount.get(d.registrationId) ?? 0) === 0)
    .map((d) => d.registrationId);
  const personCoverage = pct(
    reachableDelegates.length - delegatesWithNoMeetings.length,
    reachableDelegates.length
  );

  if (delegatesWithNoMeetings.length > 0) {
    violations.push({
      code: "PERSON_COVERAGE",
      severity: "soft",
      message: "One or more delegates have no meetings at all",
      details: {
        delegateSeatIds: delegatesWithNoMeetings,
        achievedPct: personCoverage,
        /** Named so a reader does not confuse this with ORG_COVERAGE passing. */
        note: "These delegates could have met someone and were scheduled with nobody.",
      },
    });
  }

  const uniqueDelegateOrgs = new Set(input.delegates.map((delegate) => delegate.organizationId));
  const coverage = pct(coveredDelegateOrgs.size, uniqueDelegateOrgs.size);

  /**
   * ⛔ UNIT MISMATCH — `pct()` returns 0..100, the policy is stored 0..1.
   *
   * This read `coverage < input.policy.orgCoveragePct`, i.e. `50 < 0.7`, which
   * is false for every coverage above zero. ORG_COVERAGE therefore fired ONLY
   * when not a single delegate org was scheduled, and passed silently in every
   * case it was written to catch. The exact mirror of DELEGATE_TARGET, which
   * demanded 24 of a possible 23 and so fired always: one gate stuck green, one
   * stuck red, neither carrying information. Both found the same afternoon.
   */
  if (coverage < input.policy.orgCoveragePct * 100) {
    violations.push({
      code: "ORG_COVERAGE",
      severity: "soft",
      message: "Delegate organization coverage is below policy threshold",
      details: {
        requiredPct: input.policy.orgCoveragePct,
        achievedPct: coverage,
      },
    });
  }

  if (input.policy.feasibilityRelaxation) {
    violations.push({
      code: "POLICY_RELAXATION_DISABLED",
      severity: "soft",
      message: "Feasibility relaxation policy is set but scheduler enforces hard constraints only",
      details: {
        policyValue: input.policy.feasibilityRelaxation,
      },
    });
  }

  const hasHardViolation = violations.some((v) => v.severity === "hard");
  const hasSoftViolation = violations.some((v) => v.severity === "soft");

  const status = hasHardViolation
    ? "infeasible"
    : hasSoftViolation
      ? "completed_with_warnings"
      : "completed";

  return {
    status,
    violations,
    delegateTargetMeetings: input.delegateTargetMeetings,
    /** Share of delegates who could meet someone and did. See PERSON_COVERAGE. */
    personCoveragePctAchieved: personCoverage,
    totalAssignments: input.assignments.length,
    delegatesBelowTarget,
    exhibitorsBelowFloor,
    orgCoveragePctAchieved: coverage,
  };
}

export function buildScoreKey(delegateSeatId: string, exhibitorSeatId: string): string {
  return `${delegateSeatId}:${exhibitorSeatId}`;
}

export function isScoreKeyForExhibitor(scoreKey: string, exhibitorSeatId: string): boolean {
  return scoreKey.endsWith(`:${exhibitorSeatId}`);
}

export function exhibitorOrganizationByRegistration(
  exhibitors: ExhibitorProfile[]
): Map<string, string> {
  return new Map(exhibitors.map((exhibitor) => [exhibitor.registrationId, exhibitor.organizationId]));
}
