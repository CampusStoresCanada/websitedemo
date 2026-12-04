import type { MeetingSlotInput, ScheduleAssignment, SchedulingPolicy } from "./types";
import {
  scoreSchedule,
  DEFAULT_PREFERENCE_WEIGHT,
  type ObjectiveInput,
  type ObjectiveResult,
} from "./objective";
import { breakTie, seededRandom } from "./tiebreak";
import { DEFAULT_BOOTH_FLOOR_PCT, measureBoothFloor } from "./constraints";

/**
 * Local search over legal schedules, maximizing the objective in ./objective.ts.
 *
 *     Σ over exhibitors:  matchTotal(e) × occupancy(e)
 *
 * The greedy in ./generate.ts produces the seed. This improves it by applying
 * moves that raise the objective and rejecting everything else — hill climbing,
 * deterministic, bounded.
 *
 * ⛔ LEGALITY IS A FILTER ON MOVES, NEVER A TERM IN THE SCORE. A move that would
 * double-book a person, repeat an org pairing, break group bounds, put an
 * exhibitor in a room they do not hold, or pair a refused org is not a worse
 * move — it is not a move. Nothing here trades a constraint against a score, and
 * a refusal is applied before any score is consulted.
 *
 * WHY THESE MOVES. The measured gap is room-TIME, not pairings: the greedy
 * delivered 122 of a possible 130 pairings while occupying 11.2% of suite-slots.
 * So the moves that matter are the ones that convert the same pairings into more
 * occupied slots (split) or use a dead slot at all (fill). A move that merely
 * relocates a meeting is deliberately absent — occupancy counts slots used, not
 * which ones, so relocation cannot change the objective and would only burn
 * iterations. RETIME is not that: it moves one buyer between meetings that
 * already exist, and only because the colleague favour makes who sits with
 * whom worth something.
 *
 * ⚠️ Ties are pervasive — 39% of scored pairs share one value — so every
 * candidate ordering runs through breakTie(seed, …). Without it two runs of the
 * same input disagree on the ~40% of comparisons that are exactly equal, which
 * reads as instability to anyone diffing them.
 */

export type OptimizeContext = {
  meetingSlots: MeetingSlotInput[];
  policy: Pick<SchedulingPolicy, "meetingGroupMin" | "meetingGroupMax">;
  /** Exhibitor seat → their org and the suite they hold. */
  exhibitorSeats: ReadonlyMap<string, { orgId: string; suiteId: string }>;
  /** Delegate seat → their org and contact. */
  delegateSeats: ReadonlyMap<string, { orgId: string; contactId: string | null }>;
  /** Legality, decided outside: may these two ever meet? */
  mayMeet: (delegateSeatId: string, exhibitorSeatId: string) => boolean;
  objective: Omit<ObjectiveInput, "assignments" | "meetingSlots">;
  seed: number;
  /** Hard stop so a run is predictable. Each pass is O(meetings × slots). */
  maxPasses?: number;
  /**
   * How many delegate-pair swaps to examine per pass.
   *
   * ⚠️ Not merely a budget. The swap neighbourhood is every pair of meetings ×
   * every pair of their delegates, which is far too large to enumerate; the cap
   * plus SEED-ORDERED scanning is what gives each restart a different slice of
   * it to explore, and therefore a different local optimum. Raising it deepens
   * one draw; raising restarts widens the sample. They are different levers.
   */
  maxSwapTrials?: number;
  /**
   * Which moves may run. Defaults to all four — this exists for ONE caller.
   *
   * ⛔ THE SCHEDULE FREEZES 18 JANUARY AND THE CONFERENCE IS 2 FEBRUARY. After
   * the freeze people have been told where to be, and a late registrant must
   * not cost anyone else a change. Re-running the full search would produce a
   * better schedule and a worse outcome: every delegate whose day moved would
   * have been moved for somebody else's convenience, after being told it was
   * final.
   *
   * A late add runs the two additive moves only:
   *
   *   split   moves an exhibitor's own delegates between their own slots  DISTURBS
   *   swap    trades two delegates between two meetings                   DISTURBS
   *   rescue  BUMPS a seated delegate to cover someone at zero            DISTURBS
   *   join    adds one delegate to an under-full existing meeting         additive
   *   fill    puts a new meeting in an empty slot, displacing nobody      additive
   *   retime  moves a buyer to a colleague's meeting, trading their times DISTURBS
   *
   * ⛔ JOIN DEFAULTS OFF, unlike the other four. It is not part of the
   * pre-freeze search: the patience default and every measured convergence
   * number come from a search without it, and switching a move on by default
   * would invalidate all of them. Turn it on deliberately, as lateAdd does.
   *
   * ⛔ JOIN IS THE ONE STEVE ASKED FOR, and it is better than FILL for a lone
   * arrival. Group minimum is 2, so FILL cannot seat one person — it must
   * invent a second, dragging in somebody already registered who then has a
   * meeting they were not told about. JOIN instead makes a two into a three:
   * same slot, same exhibitor, same people, plus one. Steve: "they still don't
   * meet solo. They become a three or wait for another solo add."
   *
   * ⚠️ `rescue` is the one that looks safe and is not. It exists to stop
   * anybody leaving with zero meetings, which is the rule Steve was clearest
   * about — but it achieves it by removing a seated delegate from a meeting
   * they have already been told about. Before the freeze that is the right
   * trade; after it, it breaks the promise for the person bumped.
   *
   * ⚠️ FILL-only cannot guarantee a latecomer gets meetings. It seats them
   * where there is spare room and reports honestly when there is none — see
   * lateAdd(). A latecomer with no seats is a conversation, not a bug.
   */
  moves?: {
    split?: boolean;
    fill?: boolean;
    swap?: boolean;
    rescue?: boolean;
    join?: boolean;
    /** The booth floor. DISTURBS, like rescue: it moves seated buyers. */
    floor?: boolean;
    /** Colleagues into one meeting. DISTURBS: it changes when a buyer meets whom. */
    retime?: boolean;
    /**
     * Full booths first: open a meeting in an empty booth time, taking buyers
     * from groups of 3 or 4 at that minute. DISTURBS. On by default since
     * 2026-12-04; off in late adds. See OPEN below.
     */
    open?: boolean;
    /**
     * The final fill: after the search, seat buyers in any open chair at a
     * minute they are free. Changes who is in a meeting, so off in late adds.
     * See fillOpenChairs.
     */
    finalFill?: boolean;
  };
  /**
   * Share of the median booth's buyers every booth is owed. Defaults to
   * DEFAULT_BOOTH_FLOOR_PCT; 0 switches the floor off. See measureBoothFloor.
   */
  boothFloorPct?: number;
};

export type OptimizeResult = {
  assignments: ScheduleAssignment[];
  before: ObjectiveResult;
  after: ObjectiveResult;
  /**
   * `rescue` is not an improvement — it is the floor being enforced. A non-zero
   * count means the objective's best schedule left somebody with no meetings at
   * all and we took score back off the table to fix it.
   */
  movesApplied: {
    split: number;
    fill: number;
    swap: number;
    rescue: number;
    join: number;
    /** Buyers given to a booth below its floor. Like rescue, not an improvement. */
    floor: number;
    /** Buyers moved into a colleague's meeting with the same company. */
    retime: number;
    /** Meetings opened in an empty booth time. Like floor, not an improvement. */
    open: number;
    /** Buyers seated in an open chair by the final fill. */
    finalFill: number;
  };
  passes: number;
};

type Slot = MeetingSlotInput;

/** Concurrent slots share (day, slotNumber) — slot N is the same minute in every suite. */
const timeKey = (slot: Slot) => `${slot.dayNumber}:${slot.slotNumber}`;

function cloneAssignments(assignments: ScheduleAssignment[]): ScheduleAssignment[] {
  return assignments.map((a) => ({ ...a, delegateSeatIds: [...a.delegateSeatIds] }));
}

/** When each delegate is already committed, and which orgs they have already met. */
function indexSchedule(assignments: ScheduleAssignment[], slotById: Map<string, Slot>) {
  const busyAt = new Map<string, Set<string>>();
  const metOrgs = new Map<string, Set<string>>();
  const usedSlotIds = new Set<string>();

  for (const assignment of assignments) {
    const slot = slotById.get(assignment.meetingSlotId);
    if (slot) usedSlotIds.add(slot.id);
    for (const delegateSeatId of assignment.delegateSeatIds) {
      if (slot) {
        const busy = busyAt.get(delegateSeatId) ?? new Set<string>();
        busy.add(timeKey(slot));
        busyAt.set(delegateSeatId, busy);
      }
      const met = metOrgs.get(delegateSeatId) ?? new Set<string>();
      met.add(assignment.exhibitorOrganizationId);
      metOrgs.set(delegateSeatId, met);
    }
  }
  return { busyAt, metOrgs, usedSlotIds };
}

/**
 * Disturb a schedule without regard to whether it gets better.
 *
 * ⛔ THE POINT IS TO MOVE, NOT TO IMPROVE. Hill climbing stops at the top of
 * whatever hill it started on; the only way off is to be pushed. Every move in
 * `optimizeSchedule` is accepted solely when it raises the objective, so on its
 * own it can never leave a local optimum — which is why random restarts existed
 * at all.
 *
 * ⚠️ But a restart throws the good answer away. Measured on a converged run: 51
 * of 54 draws started cold, spent ~92 seconds each, and finished worse than a
 * schedule already in hand. Perturbing the incumbent instead spends that time
 * NEAR the good answer.
 *
 * Legality is still absolute — a perturbation may not create a pairing the
 * blackout filter forbids, double-book a person, repeat an exhibitor org for
 * someone, or break group bounds. Swapping two delegates between meetings
 * preserves group sizes by construction, so bounds cannot be violated here.
 */
export function perturbSchedule(
  assignments: ScheduleAssignment[],
  context: OptimizeContext,
  seed: number,
  /** How many random legal swaps to apply. Larger = further from the incumbent. */
  strength: number
): ScheduleAssignment[] {
  const slotById = new Map(context.meetingSlots.map((slot) => [slot.id, slot] as const));
  let current = cloneAssignments(assignments);
  const random = seededRandom(seed);

  let applied = 0;
  // Bounded so a schedule with no legal swap left cannot spin forever.
  for (let attempt = 0; attempt < strength * 40 && applied < strength; attempt += 1) {
    if (current.length < 2) break;
    const a = Math.floor(random() * current.length);
    const b = Math.floor(random() * current.length);
    if (a === b) continue;

    const left = current[a];
    const right = current[b];
    if (left.exhibitorSeatId === right.exhibitorSeatId) continue;
    const leftSlot = slotById.get(left.meetingSlotId);
    const rightSlot = slotById.get(right.meetingSlotId);
    if (!leftSlot || !rightSlot) continue;
    if (left.delegateSeatIds.length === 0 || right.delegateSeatIds.length === 0) continue;

    const leftDelegate =
      left.delegateSeatIds[Math.floor(random() * left.delegateSeatIds.length)];
    const rightDelegate =
      right.delegateSeatIds[Math.floor(random() * right.delegateSeatIds.length)];
    if (leftDelegate === rightDelegate) continue;

    const { busyAt, metOrgs } = indexSchedule(current, slotById);
    const canMove = (
      mover: string,
      from: ScheduleAssignment,
      to: ScheduleAssignment,
      toSlot: MeetingSlotInput
    ): boolean => {
      if (!context.mayMeet(mover, to.exhibitorSeatId)) return false;
      if (metOrgs.get(mover)?.has(to.exhibitorOrganizationId)) return false;
      const fromSlot = slotById.get(from.meetingSlotId);
      const busy = busyAt.get(mover);
      if (!busy) return true;
      return !busy.has(timeKey(toSlot)) || timeKey(toSlot) === timeKey(fromSlot!);
    };
    if (!canMove(leftDelegate, left, right, rightSlot)) continue;
    if (!canMove(rightDelegate, right, left, leftSlot)) continue;

    const next = cloneAssignments(current);
    next[a].delegateSeatIds = left.delegateSeatIds
      .filter((id) => id !== leftDelegate)
      .concat(rightDelegate);
    next[b].delegateSeatIds = right.delegateSeatIds
      .filter((id) => id !== rightDelegate)
      .concat(leftDelegate);
    current = next;
    applied += 1;
  }

  return current;
}

export function optimizeSchedule(
  seedAssignments: ScheduleAssignment[],
  context: OptimizeContext
): OptimizeResult {
  const slotById = new Map(context.meetingSlots.map((s) => [s.id, s] as const));

  // Every move on unless a caller says otherwise, so the pre-freeze search is
  // untouched by the existence of late-add mode.
  const allow = {
    split: context.moves?.split ?? true,
    fill: context.moves?.fill ?? true,
    swap: context.moves?.swap ?? true,
    rescue: context.moves?.rescue ?? true,
    floor: context.moves?.floor ?? true,
    retime: context.moves?.retime ?? true,
    // OFF unless asked for — see the note on `moves`.
    join: context.moves?.join ?? false,
    // Full booths first (Steve, 2026-12-04: "Booths full is primary").
    open: context.moves?.open ?? true,
    finalFill: context.moves?.finalFill ?? true,
  };

  /**
   * What seating this delegate with this exhibitor is worth, for RANKING only.
   *
   * Hoisted out of FILL so JOIN ranks candidates the same way. The accept-check
   * is still the real objective in both places — this decides who is CONSIDERED,
   * which is what a slice or a first-match makes final. Deliberately not a second
   * scorer: the org term is counted per delegate here, where the true objective
   * counts it once per org in the room.
   */
  const pairValue = (delegateSeatId: string, exhibitorOrgId: string): number => {
    const seat = context.delegateSeats.get(delegateSeatId);
    if (!seat) return 0;
    const obj = context.objective;
    const weight = obj.preferenceWeight ?? DEFAULT_PREFERENCE_WEIGHT;
    let value = obj.orgTotalFor(seat.orgId, exhibitorOrgId);
    if (obj.personTotalFor && seat.contactId) {
      value += obj.personTotalFor(seat.contactId, exhibitorOrgId);
    }
    // Both directions: an exhibitor asking for this store counts as much as the
    // store asking for them. Mutual therefore sorts above one-way.
    if (obj.orgPreferredFor?.(seat.orgId, exhibitorOrgId)) value += weight;
    if (obj.orgPreferredFor?.(exhibitorOrgId, seat.orgId)) value += weight;
    if (seat.contactId && obj.personPreferredFor?.(seat.contactId, exhibitorOrgId)) {
      value += weight;
    }
    return value;
  };

  const slotsBySuite = new Map<string, Slot[]>();
  for (const slot of context.meetingSlots) {
    const list = slotsBySuite.get(slot.suiteId) ?? [];
    list.push(slot);
    slotsBySuite.set(slot.suiteId, list);
  }
  for (const list of slotsBySuite.values()) {
    list.sort((a, b) => a.dayNumber - b.dayNumber || a.slotNumber - b.slotNumber);
  }

  const measure = (assignments: ScheduleAssignment[]) =>
    scoreSchedule({ ...context.objective, assignments, meetingSlots: context.meetingSlots });

  const before = measure(seedAssignments);
  let current = cloneAssignments(seedAssignments);
  let currentValue = before.value;

  const movesApplied = {
    split: 0, fill: 0, swap: 0, rescue: 0, join: 0, floor: 0, retime: 0, open: 0, finalFill: 0,
  };
  /**
   * ⛔ A BACKSTOP, NOT A BUDGET — and it was 12, which made it the operative rule.
   *
   * Each pass applies exactly ONE improving move and then restarts, so a cap of
   * 12 meant the optimizer performed at most twelve moves however many were
   * available. Measured at 65 delegates: 270 groups were legally splittable and
   * it split twelve of them, then stopped. FILL never ran once. SWAP never ran
   * once. Occupancy sat at 44% while the same people, re-spread, reach 70%.
   *
   *   maxPasses 12  → 12 moves,  44% occupancy, objective 34,687
   *   maxPasses 250 → 208 moves, 70% occupancy, objective 59,437
   *
   * The loop already stops on its own when no move improves, and it converges at
   * 208 moves here, so a high ceiling costs nothing — it exits early either way.
   *
   * ⚠️ This also invalidated every measurement taken before it was found: the
   * swap move looked worthless and restarts looked weak because every draw was
   * throttled identically, twelve moves in and done. Third time today a number
   * that read as a safety limit turned out to be the thing deciding the answer
   * (see DELEGATE_TARGET's impossible 24, and the 41.8 preference weight).
   */
  const maxPasses = context.maxPasses ?? 5000;
  let passes = 0;

  for (; passes < maxPasses; passes += 1) {
    let improvedThisPass = false;

    // ── JOIN ─────────────────────────────────────────────────────────────────
    /**
     * Make a two into a three. Same slot, same exhibitor, same people, plus one.
     *
     * ⛔ The only move that seats somebody while changing nothing anyone has
     * already been told. FILL is additive about MEETINGS but not about PEOPLE:
     * a new meeting needs meetingGroupMin bodies, so seating one latecomer
     * forces a second delegate into a meeting they were never promised. JOIN
     * has no such floor — an existing meeting already satisfies the minimum, so
     * one person can be added alone.
     *
     * Runs before SPLIT and FILL so joining an existing room is preferred over
     * inventing one. Off by default; see `moves`.
     */
    const joinTargets = !allow.join
      ? []
      : current
          .map((assignment, index) => ({ assignment, index }))
          .filter(
            ({ assignment }) =>
              assignment.delegateSeatIds.length < context.policy.meetingGroupMax
          )
          .sort((left, right) =>
            breakTie(
              context.seed,
              `${left.assignment.meetingSlotId}:${left.assignment.exhibitorSeatId}`,
              `${right.assignment.meetingSlotId}:${right.assignment.exhibitorSeatId}`
            )
          );

    for (const { assignment, index } of joinTargets) {
      const slot = slotById.get(assignment.meetingSlotId);
      if (!slot) continue;
      const { busyAt, metOrgs } = indexSchedule(current, slotById);
      const seated = new Set(assignment.delegateSeatIds);

      const eligible = [...context.delegateSeats.keys()]
        .filter((delegateSeatId) => {
          if (seated.has(delegateSeatId)) return false;
          if (!context.mayMeet(delegateSeatId, assignment.exhibitorSeatId)) return false;
          if (metOrgs.get(delegateSeatId)?.has(assignment.exhibitorOrganizationId)) return false;
          if (busyAt.get(delegateSeatId)?.has(timeKey(slot))) return false;
          return true;
        })
        // Same lexicographic rule as FILL: nobody leaves with zero while there
        // is room, then value, then the seed.
        .sort(
          (left, right) =>
            Number((metOrgs.get(right)?.size ?? 0) === 0) -
              Number((metOrgs.get(left)?.size ?? 0) === 0) ||
            pairValue(right, assignment.exhibitorOrganizationId) -
              pairValue(left, assignment.exhibitorOrganizationId) ||
            breakTie(context.seed, left, right)
        );

      const candidate = eligible[0];
      if (!candidate) continue;

      const next = cloneAssignments(current);
      next[index].delegateSeatIds.push(candidate);

      const nextValue = measure(next).value;
      if (nextValue > currentValue) {
        current = next;
        currentValue = nextValue;
        movesApplied.join += 1;
        improvedThisPass = true;
        break;
      }
    }

    if (improvedThisPass) continue;

    // ── SPLIT ────────────────────────────────────────────────────────────────
    // The money move. Same pairings, more occupied slots: a group of four in one
    // slot becomes two groups of two in two slots, and occupancy doubles for the
    // exhibitor while matchTotal is unchanged. This is the mechanism behind
    // "delegate time is the binding constraint" — it converts spare seats into
    // room-time rather than spending delegate-slots on redundant company.
    // Disabled wholesale in late-add mode: SPLIT moves an exhibitor's own
    // delegates between their own slots, which changes a day already sent out.
    const splitCandidates = !allow.split ? [] : [...current]
      .map((assignment, index) => ({ assignment, index }))
      .filter(({ assignment }) => assignment.delegateSeatIds.length >= context.policy.meetingGroupMin * 2)
      .sort((left, right) =>
        right.assignment.delegateSeatIds.length - left.assignment.delegateSeatIds.length ||
        breakTie(context.seed, left.assignment.meetingSlotId, right.assignment.meetingSlotId)
      );

    for (const { assignment, index } of splitCandidates) {
      const exhibitor = context.exhibitorSeats.get(assignment.exhibitorSeatId);
      if (!exhibitor) continue;

      const { busyAt } = indexSchedule(current, slotById);
      const suiteSlots = slotsBySuite.get(exhibitor.suiteId) ?? [];
      const occupiedByThisSuite = new Set(
        current
          .filter((a) => a.exhibitorSeatId === assignment.exhibitorSeatId)
          .map((a) => a.meetingSlotId)
      );

      // Move the tail of the group; keep both halves at or above the minimum.
      const keep = Math.max(
        context.policy.meetingGroupMin,
        Math.floor(assignment.delegateSeatIds.length / 2)
      );
      const moving = assignment.delegateSeatIds.slice(keep);
      if (moving.length < context.policy.meetingGroupMin) continue;

      const target = suiteSlots.find((slot) => {
        if (occupiedByThisSuite.has(slot.id)) return false;
        // Everyone moving has to be free at that minute — in ANY suite.
        return moving.every((delegateSeatId) => !busyAt.get(delegateSeatId)?.has(timeKey(slot)));
      });
      if (!target) continue;

      const next = cloneAssignments(current);
      next[index].delegateSeatIds = assignment.delegateSeatIds.slice(0, keep);
      next.push({
        meetingSlotId: target.id,
        exhibitorSeatId: assignment.exhibitorSeatId,
        exhibitorOrganizationId: assignment.exhibitorOrganizationId,
        delegateSeatIds: moving,
        matchScoreKeys: [],
      });

      const nextValue = measure(next).value;
      if (nextValue > currentValue) {
        current = next;
        currentValue = nextValue;
        movesApplied.split += 1;
        improvedThisPass = true;
        break; // re-index before trying the next move
      }
    }
    if (improvedThisPass) continue;

    // ── FILL ─────────────────────────────────────────────────────────────────
    // Use a dead slot at all: an exhibitor sitting idle, and delegates who have
    // not met that org and are free at that minute.
    const exhibitorOrder = !allow.fill ? [] : [...context.exhibitorSeats.entries()].sort(([left], [right]) =>
      breakTie(context.seed, left, right)
    );

    fill: for (const [exhibitorSeatId, exhibitor] of exhibitorOrder) {
      const { busyAt, metOrgs } = indexSchedule(current, slotById);
      const suiteSlots = slotsBySuite.get(exhibitor.suiteId) ?? [];
      const occupied = new Set(
        current.filter((a) => a.exhibitorSeatId === exhibitorSeatId).map((a) => a.meetingSlotId)
      );

      /**
       * ⛔ EVERY EMPTY SLOT, NOT THE FIRST ONE.
       *
       * This was `suiteSlots.find(empty)`: the earliest empty slot, and only it.
       * When that one slot could not seat a group (fewer than meetingGroupMin
       * people free at that minute), FILL moved on to the next EXHIBITOR, so a
       * booth whose first gap was unfillable could never be filled anywhere.
       *
       * Measured on the first real-data dry run, 2026-12-03: Lago Apparel's
       * first empty slot (09:30) had ONE eligible buyer, so its other eight empty
       * slots, with 3 to 19 eligible buyers each, were never tried. Lago ended on
       * 30 buyers while the median booth saw 59. Kotmo, Randmar and Ambassador
       * were stuck behind the same 09:30 gap. Same family as the blind FILL
       * found 2026-09-03: a choice made before the objective could see it.
       */
      const emptySlots = suiteSlots.filter((slot) => !occupied.has(slot.id));
      for (const emptySlot of emptySlots) {
        /**
         * ⛔ RANK BY WHAT THE MOVE IS WORTH, then break ties on the seed.
         *
         * This sorted on `breakTie` ALONE and then sliced to meetingGroupMax —
         * so when more delegates were eligible than would fit, WHO got the seat
         * was decided by a hash and nothing else. The objective was consulted
         * only afterwards, to accept or reject the finished move, by which point
         * the choice of people had already been made blind.
         *
         * Two consequences, both measured:
         *   - a delegate who stated a top choice was seated no more often than
         *     anyone else. Four delegates, two seats, one asker: 5 of 8 seeds left
         *     the asker out. That is the base rate — the preference term was in
         *     the objective and unable to reach the decision.
         *   - match quality was ignored in exactly the same way, which is the
         *     larger version of the same bug: the one score source did not reach
         *     the fill decision either.
         *
         * The accept-check below is still the real objective; this only decides
         * who is CONSIDERED first, which is what the slice makes final. The org
         * term is included per delegate as an approximation — the true objective
         * counts it once per org in the room — so this is a ranking heuristic and
         * deliberately not a second scorer. `breakTie` stays as the tiebreaker,
         * because the score is coarse and ties are common.
         */
        const fillValue = (delegateSeatId: string): number =>
          pairValue(delegateSeatId, exhibitor.orgId);

        /**
         * ⛔ NOBODY LEAVES WITH ZERO WHILE A SEAT IS FREE.
         *
         * Steve: "if that means one person ends up with 0 meetings I am going to
         * get skewered by the board no matter how mathematically elegant that is."
         * That is the floor, and it is not a tunable percentage — it is one, and
         * it is categorical. He could not name a number ABOVE one, and correctly
         * refused to guess; above one, the objective maximizes and that is fine.
         *
         * So this is a LEXICOGRAPHIC first key, not a weight added to the score: a
         * delegate with no meetings at all outranks every delegate who already has
         * one, however good the second pairing looks. Expressing it as a bonus
         * would make it tunable, and a big enough score difference would quietly
         * buy someone's entire conference.
         *
         * ⚠️ This gets us to non-zero WHERE THERE IS ROOM. It cannot rescue anyone
         * once every slot is full, because FILL only fills empty slots and there is
         * no move that displaces a seated delegate — see the missing relocate.
         * PERSON_COVERAGE still reports whoever is left at zero.
         */
        const hasNoMeetings = (delegateSeatId: string): boolean =>
          (metOrgs.get(delegateSeatId)?.size ?? 0) === 0;

        const eligible = [...context.delegateSeats.keys()]
          .filter((delegateSeatId) => {
            if (!context.mayMeet(delegateSeatId, exhibitorSeatId)) return false;
            if (metOrgs.get(delegateSeatId)?.has(exhibitor.orgId)) return false;
            if (busyAt.get(delegateSeatId)?.has(timeKey(emptySlot))) return false;
            return true;
          })
          .sort(
            (left, right) =>
              Number(hasNoMeetings(right)) - Number(hasNoMeetings(left)) ||
              fillValue(right) - fillValue(left) ||
              breakTie(context.seed, left, right)
          )
          .slice(0, context.policy.meetingGroupMax);

        if (eligible.length < context.policy.meetingGroupMin) continue;

        const next = cloneAssignments(current);
        next.push({
          meetingSlotId: emptySlot.id,
          exhibitorSeatId,
          exhibitorOrganizationId: exhibitor.orgId,
          delegateSeatIds: eligible,
          matchScoreKeys: [],
        });

        const nextValue = measure(next).value;
        if (nextValue > currentValue) {
          current = next;
          currentValue = nextValue;
          movesApplied.fill += 1;
          improvedThisPass = true;
          break fill;
        }
      }
    }

    if (improvedThisPass) continue;

    // ── SWAP ─────────────────────────────────────────────────────────────────
    /**
     * TRADE TWO DELEGATES BETWEEN TWO MEETINGS. The move that makes this a
     * search rather than a dice roll.
     *
     * ⛔ WITHOUT IT, RESTARTS ARE THEATRE. SPLIT redistributes one exhibitor's
     * own group across their own slots; FILL uses an empty slot. Neither can
     * change WHICH delegate sits with WHICH exhibitor once the grid is full — so
     * every reseed funnelled into the same assignment and more draws bought
     * nothing. Measured before this existed: at 12 suites and 100% occupancy the
     * objective was identical (29,240) at 1, 10, 50 and 200 restarts. Steve:
     * "instead of exploring an improvement we're just rolling the dice."
     *
     * ⚠️ The neighbourhood is enormous — every pair of meetings × every pair of
     * their delegates — so it is scanned in SEED ORDER and capped per pass.
     * That cap is not just a budget: it is what makes restarts meaningful again,
     * because a different seed examines a different slice of the neighbourhood
     * and therefore reaches a different local optimum.
     *
     * Legality is re-checked for BOTH delegates in their new rooms — a swap is
     * only a move if both halves are legal. Group sizes are preserved by
     * construction, so bounds cannot be violated.
     */
    const swapOrder = current
      .map((assignment, index) => ({ assignment, index }))
      .sort((left, right) =>
        breakTie(context.seed, left.assignment.meetingSlotId, right.assignment.meetingSlotId)
      );

    // Zero trials is how SWAP is switched off — the loops are already bounded
    // by it, so no separate branch can drift out of step with them.
    const maxSwapTrials = allow.swap ? (context.maxSwapTrials ?? 4000) : 0;
    let trials = 0;
    let swapped = false;
    /**
     * ⛔ ONCE PER SCAN, NOT PER PAIR. This was rebuilt inside the pair loop, for
     * every pair of meetings examined, though `current` cannot change until a
     * swap is accepted and the scan ends. Measured 2026-12-04 on the real
     * roster, one draw: SWAP took 203 of 220 seconds and only ~5 of them were
     * scoring. RETIME made it visible: each colleague it seats comes after a
     * full SWAP scan that found nothing, ~100 extra scans a draw.
     */
    const { busyAt, metOrgs } = indexSchedule(current, slotById);

    outer: for (let a = 0; a < swapOrder.length && trials < maxSwapTrials; a += 1) {
      for (let b = a + 1; b < swapOrder.length && trials < maxSwapTrials; b += 1) {
        const left = swapOrder[a];
        const right = swapOrder[b];
        if (left.assignment.exhibitorSeatId === right.assignment.exhibitorSeatId) continue;

        const leftSlot = slotById.get(left.assignment.meetingSlotId);
        const rightSlot = slotById.get(right.assignment.meetingSlotId);
        if (!leftSlot || !rightSlot) continue;

        for (const leftDelegate of left.assignment.delegateSeatIds) {
          for (const rightDelegate of right.assignment.delegateSeatIds) {
            trials += 1;
            if (trials > maxSwapTrials) break outer;
            if (leftDelegate === rightDelegate) continue;

            // Each must be allowed in the OTHER room, not already have met that
            // org, and be free at that minute once their own meeting is vacated.
            const legal = (
              mover: string,
              from: (typeof left)["assignment"],
              to: (typeof right)["assignment"],
              toSlot: MeetingSlotInput
            ): boolean => {
              if (!context.mayMeet(mover, to.exhibitorSeatId)) return false;
              const met = metOrgs.get(mover);
              if (met?.has(to.exhibitorOrganizationId)) return false;
              const fromSlot = slotById.get(from.meetingSlotId);
              const busy = busyAt.get(mover);
              if (!busy) return true;
              // Their own slot is being vacated, so it does not block them.
              return !busy.has(timeKey(toSlot)) || timeKey(toSlot) === timeKey(fromSlot!);
            };

            if (!legal(leftDelegate, left.assignment, right.assignment, rightSlot)) continue;
            if (!legal(rightDelegate, right.assignment, left.assignment, leftSlot)) continue;

            const next = cloneAssignments(current);
            next[left.index].delegateSeatIds = left.assignment.delegateSeatIds
              .filter((id) => id !== leftDelegate)
              .concat(rightDelegate);
            next[right.index].delegateSeatIds = right.assignment.delegateSeatIds
              .filter((id) => id !== rightDelegate)
              .concat(leftDelegate);

            const nextValue = measure(next).value;
            if (nextValue > currentValue) {
              current = next;
              currentValue = nextValue;
              movesApplied.swap += 1;
              swapped = true;
              break outer;
            }
          }
        }
      }
    }
    if (swapped) continue;

    // ── RETIME ───────────────────────────────────────────────────────────────
    /**
     * PUT COLLEAGUES IN ONE MEETING: move a buyer into the meeting where a
     * colleague from their own store already sits with the same company.
     *
     * Steve, 2026-12-04: "let's try to fit more people from one institution
     * into the same meeting" should get favour. The objective has that favour
     * (colleagueWeight in ./objective.ts), but no move could act on it. The
     * buyer already meets that company, at another time, so SWAP refuses them
     * (no org twice) and nothing else changes WHEN a buyer meets whom. Measured
     * 2026-12-04 with the favour on and no such move: 289 store-company splits
     * before, 288 after.
     *
     * The move, for buyer Y and company V:
     *
     *   Y meets V at 2:00 (FROM); colleague X meets V at 9:30 (TO).
     *   Y joins X at 9:30 and leaves the 2:00 meeting.
     *   If Y was busy at 9:30 with company U, that seat moves to a meeting U
     *   already holds at 2:00, the minute Y just freed.
     *
     * Y still meets exactly the same companies, once each, and the same number
     * of times; only the minutes change. So no pick, no booth's buyer count and
     * no buyer's meeting count can move. What changes is which meetings exist
     * at what size and who sits with whom, and the objective judges that.
     *
     * ⛔ LEGALITY FIRST, as everywhere here: both rooms Y joins must have a seat
     * (below meetingGroupMax) and pass mayMeet, and both rooms Y leaves must keep
     * meetingGroupMin. A meeting is never created or dissolved, so a booth's
     * occupied minutes stay as they were.
     *
     * ⚠️ It only joins meetings that exist. A buyer busy at 9:30 whose company
     * has no meeting at 2:00 stays where they are; inventing one would need a
     * second buyer (group minimum 2), and that is FILL's job, not this move's.
     */
    let retimed = false;
    if (allow.retime) {
      const { meetingGroupMin, meetingGroupMax } = context.policy;
      const timeOf = new Map<number, string>();
      /** Where each buyer sits at each minute, as an index into `current`. */
      const seatedAt = new Map<string, Map<string, number>>();
      /** Meetings by company and minute: where a displaced seat can land. */
      const byCompanyAt = new Map<string, number[]>();
      /** Meetings by company and store: two or more is a store met separately. */
      const byCompanyStore = new Map<string, { storeOrgId: string; meetings: number[] }>();

      current.forEach((assignment, index) => {
        const slot = slotById.get(assignment.meetingSlotId);
        if (!slot) return;
        const when = timeKey(slot);
        timeOf.set(index, when);
        const atKey = `${assignment.exhibitorOrganizationId}|${when}`;
        byCompanyAt.set(atKey, [...(byCompanyAt.get(atKey) ?? []), index]);
        const stores = new Set<string>();
        for (const delegateSeatId of assignment.delegateSeatIds) {
          const at = seatedAt.get(delegateSeatId) ?? new Map<string, number>();
          at.set(when, index);
          seatedAt.set(delegateSeatId, at);
          const storeOrgId = context.delegateSeats.get(delegateSeatId)?.orgId;
          if (storeOrgId) stores.add(storeOrgId);
        }
        for (const storeOrgId of stores) {
          const key = `${assignment.exhibitorOrganizationId}|${storeOrgId}`;
          const entry = byCompanyStore.get(key) ?? { storeOrgId, meetings: [] };
          entry.meetings.push(index);
          byCompanyStore.set(key, entry);
        }
      });

      const candidates: Array<{ from: number; to: number; delegateSeatId: string; key: string }> = [];
      for (const { storeOrgId, meetings } of byCompanyStore.values()) {
        if (meetings.length < 2) continue;
        for (const from of meetings) {
          for (const to of meetings) {
            if (from === to) continue;
            for (const delegateSeatId of current[from].delegateSeatIds) {
              if (context.delegateSeats.get(delegateSeatId)?.orgId !== storeOrgId) continue;
              candidates.push({
                from,
                to,
                delegateSeatId,
                key: `${delegateSeatId}:${current[to].meetingSlotId}:${current[to].exhibitorSeatId}`,
              });
            }
          }
        }
      }
      candidates.sort((left, right) => breakTie(context.seed, left.key, right.key));

      retime: for (const { from, to, delegateSeatId } of candidates) {
        const leaving = current[from];
        const joining = current[to];
        if (joining.delegateSeatIds.length >= meetingGroupMax) continue;
        if (leaving.delegateSeatIds.length - 1 < meetingGroupMin) continue;
        if (joining.delegateSeatIds.includes(delegateSeatId)) continue;
        if (!context.mayMeet(delegateSeatId, joining.exhibitorSeatId)) continue;

        const fromTime = timeOf.get(from);
        const toTime = timeOf.get(to);
        if (!fromTime || !toTime) continue;

        // What the buyer already has at the minute they move to. Nothing, or
        // the same minute in the company's other suite, means a plain move.
        const clash = fromTime === toTime ? undefined : seatedAt.get(delegateSeatId)?.get(toTime);
        const landings: Array<number | null> = [];
        if (clash === undefined) {
          landings.push(null);
        } else {
          const displaced = current[clash];
          if (displaced.exhibitorOrganizationId === joining.exhibitorOrganizationId) continue;
          if (displaced.delegateSeatIds.length - 1 < meetingGroupMin) continue;
          const options = (byCompanyAt.get(`${displaced.exhibitorOrganizationId}|${fromTime}`) ?? [])
            .filter(
              (index) =>
                current[index].delegateSeatIds.length < meetingGroupMax &&
                context.mayMeet(delegateSeatId, current[index].exhibitorSeatId)
            )
            .sort((left, right) =>
              breakTie(context.seed, current[left].exhibitorSeatId, current[right].exhibitorSeatId)
            );
          landings.push(...options);
        }

        for (const landing of landings) {
          const next = cloneAssignments(current);
          next[from].delegateSeatIds = next[from].delegateSeatIds.filter((id) => id !== delegateSeatId);
          next[to].delegateSeatIds.push(delegateSeatId);
          if (landing !== null && clash !== undefined) {
            next[clash].delegateSeatIds = next[clash].delegateSeatIds.filter(
              (id) => id !== delegateSeatId
            );
            next[landing].delegateSeatIds.push(delegateSeatId);
          }

          const nextValue = measure(next).value;
          if (nextValue > currentValue) {
            current = next;
            currentValue = nextValue;
            movesApplied.retime += 1;
            retimed = true;
            break retime;
          }
        }
      }
    }
    if (retimed) continue;

    // ── OPEN ─────────────────────────────────────────────────────────────────
    /**
     * FULL BOOTHS FIRST: put a meeting in an empty booth time, even when the
     * score would refuse it. On by default; off in late adds (moves.open).
     *
     * Steve, 2026-12-04: "Booths full is primary, people want to be there next,
     * everything else? Nice to have." The sold-out dry run (31 booths, 71
     * buyers) left 115 of 713 booth times empty while buyers were 99% booked.
     * Measured on that schedule: for 102 of the 115, two buyers at that same
     * minute sat in a group of 3 or 4, had not met the company and had not said
     * no to it. No move could seat them: FILL needs buyers FREE at that minute,
     * SWAP keeps group sizes, SPLIT stays inside one booth.
     *
     * The move, for an empty booth time of company V at minute t:
     *   - every buyer FREE at t who may meet V joins (they gain a meeting);
     *   - then, only to reach meetingGroupMin, buyers sitting at t in another
     *     company's meeting that stays at or above meetingGroupMin move to V.
     *     Biggest groups first, then the buyer who loses least (pairValue, so
     *     a granted pick is the last thing given up), then the seed.
     * A moved buyer keeps the same number of meetings; only which company they
     * sit with at t changes.
     *
     * ⛔ ENFORCED, NOT SCORED, like the booth floor: the point is to make a
     * move the objective may refuse. Then the climb carries on, so SWAP and
     * RETIME can repair fit around the new meeting. No move dissolves a meeting,
     * so the count of filled booth times only rises and the loop ends.
     *
     * Thinnest company first (fewest distinct buyers), so opening a booth time
     * also evens the spread between partners.
     *
     * ✅ MEASURED, sold-out dry run 2026-12-04 (31 booths, 71 buyers, today's
     * picks, one converged search each), then made the default:
     *
     *                           without     with OPEN
     *   booth times filled      597 (84%)   698 (98%)
     *   score                   55,478      63,787
     *   picks granted           113         111
     *   seated with colleague   160         140
     *   groups of 2 / 3 / 4     324/126/147 506/167/25
     *
     * The SCORE ROSE by 15%: the climb after each opened meeting finds better
     * fits than the search could reach without it, which was stuck. The 15
     * still empty are the second booth of a two-booth company, which runs out
     * of buyers who have not met it.
     */
    if (allow.open) {
      const { meetingGroupMin, meetingGroupMax } = context.policy;
      const { metOrgs } = indexSchedule(current, slotById);
      const seatedAt = new Map<string, Map<string, number>>();
      const occupiedSlotIds = new Set<string>();
      const buyersByOrg = new Map<string, Set<string>>();
      current.forEach((assignment, index) => {
        occupiedSlotIds.add(assignment.meetingSlotId);
        const slot = slotById.get(assignment.meetingSlotId);
        const met = buyersByOrg.get(assignment.exhibitorOrganizationId) ?? new Set<string>();
        for (const delegateSeatId of assignment.delegateSeatIds) {
          met.add(delegateSeatId);
          if (!slot) continue;
          const at = seatedAt.get(delegateSeatId) ?? new Map<string, number>();
          at.set(timeKey(slot), index);
          seatedAt.set(delegateSeatId, at);
        }
        buyersByOrg.set(assignment.exhibitorOrganizationId, met);
      });
      const load = (id: string) => metOrgs.get(id)?.size ?? 0;
      const booths = [...context.exhibitorSeats.entries()].sort(
        ([leftSeat, left], [rightSeat, right]) =>
          (buyersByOrg.get(left.orgId)?.size ?? 0) - (buyersByOrg.get(right.orgId)?.size ?? 0) ||
          breakTie(context.seed, leftSeat, rightSeat)
      );

      let opened = false;
      open: for (const [exhibitorSeatId, booth] of booths) {
        for (const slot of slotsBySuite.get(booth.suiteId) ?? []) {
          if (occupiedSlotIds.has(slot.id)) continue;
          const when = timeKey(slot);

          const free: string[] = [];
          const movers: Array<{ delegateSeatId: string; from: number; size: number; gain: number }> = [];
          for (const delegateSeatId of context.delegateSeats.keys()) {
            if (!context.mayMeet(delegateSeatId, exhibitorSeatId)) continue;
            if (metOrgs.get(delegateSeatId)?.has(booth.orgId)) continue;
            const from = seatedAt.get(delegateSeatId)?.get(when);
            if (from === undefined) {
              free.push(delegateSeatId);
              continue;
            }
            const size = current[from].delegateSeatIds.length;
            if (size - 1 < meetingGroupMin) continue;
            movers.push({
              delegateSeatId,
              from,
              size,
              gain:
                pairValue(delegateSeatId, booth.orgId) -
                pairValue(delegateSeatId, current[from].exhibitorOrganizationId),
            });
          }
          free.sort(
            (l, r) =>
              load(l) - load(r) ||
              pairValue(r, booth.orgId) - pairValue(l, booth.orgId) ||
              breakTie(context.seed, l, r)
          );
          movers.sort(
            (l, r) =>
              r.size - l.size ||
              r.gain - l.gain ||
              breakTie(context.seed, l.delegateSeatId, r.delegateSeatId)
          );

          const joining = free.slice(0, meetingGroupMax);
          const pulled: typeof movers = [];
          const remaining = new Map<number, number>();
          for (const mover of movers) {
            if (joining.length + pulled.length >= meetingGroupMin) break;
            const left = remaining.get(mover.from) ?? mover.size;
            if (left - 1 < meetingGroupMin) continue;
            remaining.set(mover.from, left - 1);
            pulled.push(mover);
          }
          if (joining.length + pulled.length < meetingGroupMin) continue;

          const next = cloneAssignments(current);
          for (const mover of pulled) {
            next[mover.from].delegateSeatIds = next[mover.from].delegateSeatIds.filter(
              (id) => id !== mover.delegateSeatId
            );
          }
          next.push({
            meetingSlotId: slot.id,
            exhibitorSeatId,
            exhibitorOrganizationId: booth.orgId,
            delegateSeatIds: [...joining, ...pulled.map((m) => m.delegateSeatId)],
            matchScoreKeys: [],
          });
          current = next;
          currentValue = measure(current).value;
          movesApplied.open += 1;
          opened = true;
          break open;
        }
      }
      if (opened) continue;
    }

    if (!improvedThisPass) break;
  }

  /**
   * ── RESCUE ────────────────────────────────────────────────────────────────
   * NOBODY LEAVES WITH ZERO. Runs after the improvement loop, and is NOT an
   * improvement move.
   *
   * ⛔ IT DELIBERATELY LOWERS THE OBJECTIVE. FILL prefers uncovered delegates,
   * but that only helps while an empty slot exists; once every slot is full a
   * delegate the greedy skipped can never get in, because no other move
   * displaces a seated person. This is that move — and the swap it makes is
   * usually worse on score, which is exactly why it cannot live inside the
   * objective. Steve: "if that means one person ends up with 0 meetings I am
   * going to get skewered by the board no matter how mathematically elegant
   * that is." A floor is a constraint, not a term, for the same reason a
   * blackout is a filter and not a number.
   *
   * ⚠️ It only ever displaces someone who KEEPS at least one meeting, so it can
   * never create the problem it is fixing. Delegates are rescued in a
   * deterministic order and the richest seated delegate is the one bumped, so a
   * schedule stays reproducible.
   */
  const rescueUncovered = () => {
    for (let guard = 0; guard < context.delegateSeats.size; guard += 1) {
      const { busyAt, metOrgs } = indexSchedule(current, slotById);

      const uncovered = [...context.delegateSeats.keys()]
        .filter((id) => (metOrgs.get(id)?.size ?? 0) === 0)
        .sort((left, right) => breakTie(context.seed, left, right));
      if (uncovered.length === 0) return;

      let repaired = false;
      for (const delegateSeatId of uncovered) {
        for (let index = 0; index < current.length; index += 1) {
          const assignment = current[index];
          const slot = slotById.get(assignment.meetingSlotId);
          if (!slot) continue;
          if (!context.mayMeet(delegateSeatId, assignment.exhibitorSeatId)) continue;
          if (busyAt.get(delegateSeatId)?.has(timeKey(slot))) continue;
          if (metOrgs.get(delegateSeatId)?.has(assignment.exhibitorOrganizationId)) continue;

          // Room to simply join? Then this is not a displacement at all.
          if (assignment.delegateSeatIds.length < context.policy.meetingGroupMax) {
            const next = cloneAssignments(current);
            next[index].delegateSeatIds = [...assignment.delegateSeatIds, delegateSeatId];
            current = next;
            currentValue = measure(current).value;
            repaired = true;
            break;
          }

          // Otherwise bump whoever has the most meetings and would still have one.
          const bumpable = assignment.delegateSeatIds
            .filter((seated) => (metOrgs.get(seated)?.size ?? 0) > 1)
            .sort(
              (left, right) =>
                (metOrgs.get(right)?.size ?? 0) - (metOrgs.get(left)?.size ?? 0) ||
                breakTie(context.seed, left, right)
            );
          const bumped = bumpable[0];
          if (!bumped) continue;

          const next = cloneAssignments(current);
          next[index].delegateSeatIds = assignment.delegateSeatIds
            .filter((seated) => seated !== bumped)
            .concat(delegateSeatId);
          current = next;
          currentValue = measure(current).value;
          movesApplied.rescue += 1;
          repaired = true;
          break;
        }
        if (repaired) break;
      }
      // Nobody could be helped without breaking something — stop rather than spin.
      if (!repaired) return;
    }
  };

  /**
   * ── BOOTH FLOOR ───────────────────────────────────────────────────────────
   * NO BOOTH IS STARVED. The booth-side twin of RESCUE, and like it NOT an
   * improvement move: it runs after the search and may lower the objective.
   *
   * The objective maximizes fit, so a booth whose match scores are weak loses
   * buyers to booths whose scores are strong, and nothing pushed back. Measured
   * on the first real-data dry run (2026-12-03): Lago Apparel met 30 buyers, the
   * median booth 59, on the same package. Steve: "Yes, add a floor." What the
   * floor IS lives in measureBoothFloor; this is only how it is reached.
   *
   * Moves, least disruptive first:
   *   - seat a buyer who is FREE at that minute: in an under-full meeting of the
   *     thin booth, or several of them in one of its empty slots. Nobody loses
   *     anything; the buyer gains a meeting.
   *   - MOVE a buyer who is busy at that minute in another company's meeting.
   *     Their own count does not change, only which company they sit with. The
   *     richest donor first, and only one with at least TWO more buyers than the
   *     thin booth, out of a meeting that stays at or above meetingGroupMin.
   *
   * ⛔ WHY "TWO MORE", not "above the median". The median rule was the first
   * draft and it cannot lift anything when the other booths sit AT the median:
   * at 8, 8 and 0 buyers nobody is above 8, so the empty booth stays empty. A
   * move from a company with at least two more buyers than the receiver always
   * narrows the gap between them, so the spread strictly shrinks with every move
   * and the pass cannot cycle. 8/8/0 settles at 5/6/5.
   *
   * ⚠️ The floor is RE-MEASURED after every move, median included, so the pass
   * stops on exactly the test EXHIBITOR_FLOOR applies to the saved schedule. A
   * median held from before the first move would let the two disagree.
   *
   * ⚠️ Ranking is a heuristic (pairValue), not the objective: the floor decides
   * WHO goes WHERE among legal options, the way FILL ranks before it measures.
   * There is no accept-check because the point is to make a move the objective
   * would refuse.
   */
  const liftThinBooths = () => {
    const pct = context.boothFloorPct ?? DEFAULT_BOOTH_FLOOR_PCT;
    if (!(pct > 0)) return;

    const seatsByOrg = new Map<string, Array<{ seatId: string; suiteId: string }>>();
    for (const [seatId, seat] of context.exhibitorSeats) {
      const list = seatsByOrg.get(seat.orgId) ?? [];
      list.push({ seatId, suiteId: seat.suiteId });
      seatsByOrg.set(seat.orgId, list);
    }
    const orgIds = [...seatsByOrg.keys()].sort((l, r) => breakTie(context.seed, l, r));
    const delegateIds = [...context.delegateSeats.keys()];
    const mayMeetOrg = (delegateSeatId: string, orgId: string) =>
      (seatsByOrg.get(orgId) ?? []).some(({ seatId }) => context.mayMeet(delegateSeatId, seatId));
    const floorOf = () =>
      measureBoothFloor({
        assignments: current,
        exhibitorOrgIds: orgIds,
        delegateSeatIds: delegateIds,
        mayMeetOrg,
        pct,
      });

    const { meetingGroupMin, meetingGroupMax } = context.policy;

    // Each applied move seats at least one more buyer with a thin company, and
    // a company can gain at most one per buyer, so this bounds the loop.
    for (let guard = 0; guard < delegateIds.length * orgIds.length; guard += 1) {
      const state = floorOf();
      if (state.below.length === 0) return;

      const { metOrgs } = indexSchedule(current, slotById);
      /** Where each buyer sits at each minute, as an index into `current`. */
      const seatedAt = new Map<string, Map<string, number>>();
      current.forEach((assignment, index) => {
        const slot = slotById.get(assignment.meetingSlotId);
        if (!slot) return;
        for (const delegateSeatId of assignment.delegateSeatIds) {
          const at = seatedAt.get(delegateSeatId) ?? new Map<string, number>();
          at.set(timeKey(slot), index);
          seatedAt.set(delegateSeatId, at);
        }
      });

      const deficit = (orgId: string) => {
        const facts = state.byOrg.get(orgId);
        return facts ? facts.floor - facts.met : 0;
      };
      const thin = [...state.below].sort(
        (l, r) => deficit(r) - deficit(l) || breakTie(context.seed, l, r)
      );

      type Lift = {
        next: ScheduleAssignment[];
        displaced: number;
        seated: number;
        gain: number;
        key: string;
      };
      let applied = false;

      for (const orgId of thin) {
        const thinMet = state.byOrg.get(orgId)?.met ?? 0;
        let best: Lift | null = null;
        const better = (a: Lift, b: Lift | null) =>
          !b ||
          a.displaced < b.displaced ||
          (a.displaced === b.displaced &&
            (a.seated > b.seated ||
              (a.seated === b.seated &&
                (a.gain > b.gain ||
                  (a.gain === b.gain && breakTie(context.seed, a.key, b.key) < 0)))));

        for (const { seatId, suiteId } of seatsByOrg.get(orgId) ?? []) {
          for (const slot of slotsBySuite.get(suiteId) ?? []) {
            const when = timeKey(slot);
            const index = current.findIndex(
              (a) => a.exhibitorSeatId === seatId && a.meetingSlotId === slot.id
            );
            const size = index >= 0 ? current[index].delegateSeatIds.length : 0;
            const room = meetingGroupMax - size;
            if (room <= 0) continue;

            const free: string[] = [];
            const movers: Array<{
              delegateSeatId: string;
              from: number;
              donorMet: number;
              gain: number;
            }> = [];
            for (const delegateSeatId of delegateIds) {
              if (!context.mayMeet(delegateSeatId, seatId)) continue;
              if (metOrgs.get(delegateSeatId)?.has(orgId)) continue;
              const from = seatedAt.get(delegateSeatId)?.get(when);
              if (from === undefined) {
                free.push(delegateSeatId);
                continue;
              }
              const donor = current[from];
              if (donor.delegateSeatIds.length - 1 < meetingGroupMin) continue;
              const donorMet = state.byOrg.get(donor.exhibitorOrganizationId)?.met ?? 0;
              if (donorMet < thinMet + 2) continue;
              movers.push({
                delegateSeatId,
                from,
                donorMet,
                gain:
                  pairValue(delegateSeatId, orgId) -
                  pairValue(delegateSeatId, donor.exhibitorOrganizationId),
              });
            }
            // Lightest day first: a free buyer on 18 meetings, before one on 22
            // who would lose their last gap. Then fit, then the seed.
            const load = (id: string) => metOrgs.get(id)?.size ?? 0;
            free.sort(
              (l, r) =>
                load(l) - load(r) ||
                pairValue(r, orgId) - pairValue(l, orgId) ||
                breakTie(context.seed, l, r)
            );
            movers.sort(
              (l, r) =>
                r.donorMet - l.donorMet ||
                r.gain - l.gain ||
                breakTie(context.seed, l.delegateSeatId, r.delegateSeatId)
            );

            // Free buyers first, as many as fit; movers only to reach a legal
            // group, at most one out of any donor meeting.
            const joining = free.slice(0, room);
            const pulled: typeof movers = [];
            const needed = Math.max(0, (index >= 0 ? 1 : meetingGroupMin) - joining.length);
            const donorsUsed = new Set<number>();
            for (const mover of movers) {
              if (pulled.length >= Math.min(needed, room - joining.length)) break;
              if (donorsUsed.has(mover.from)) continue;
              donorsUsed.add(mover.from);
              pulled.push(mover);
            }
            if (joining.length + pulled.length < (index >= 0 ? 1 : meetingGroupMin)) continue;

            const next = cloneAssignments(current);
            for (const mover of pulled) {
              next[mover.from].delegateSeatIds = next[mover.from].delegateSeatIds.filter(
                (id) => id !== mover.delegateSeatId
              );
            }
            const arriving = [...joining, ...pulled.map((m) => m.delegateSeatId)];
            if (index >= 0) {
              next[index].delegateSeatIds = [...next[index].delegateSeatIds, ...arriving];
            } else {
              next.push({
                meetingSlotId: slot.id,
                exhibitorSeatId: seatId,
                exhibitorOrganizationId: orgId,
                delegateSeatIds: arriving,
                matchScoreKeys: [],
              });
            }
            const lift: Lift = {
              next,
              displaced: pulled.length,
              seated: arriving.length,
              gain:
                joining.reduce((sum, id) => sum + pairValue(id, orgId), 0) +
                pulled.reduce((sum, m) => sum + m.gain, 0),
              key: `${seatId}:${slot.id}`,
            };
            if (better(lift, best)) best = lift;
          }
        }

        if (best) {
          current = best.next;
          currentValue = measure(current).value;
          movesApplied.floor += best.seated;
          applied = true;
          break;
        }
      }
      // Every thin booth is as full as it can legally get — stop rather than
      // spin. EXHIBITOR_FLOOR reports whoever is still short.
      if (!applied) return;
    }
  };

  if (allow.floor) liftThinBooths();

  /**
   * ── FINAL FILL ────────────────────────────────────────────────────────────
   * EVERY OPEN CHAIR A FREE BUYER CAN TAKE, THEY GET. Runs after the search,
   * like the floor, and is not scored.
   *
   * JOIN does the same thing inside the search, but it is off there and only
   * ever accepts a seat that RAISES the score, so a chair whose fit is zero
   * stays empty while a buyer sits idle at that minute. Measured on the
   * sold-out dry run, 2026-12-04: this pass adds 14 to 15 seats and takes
   * buyers at 23 meetings from 58-61 to 69 of 71, every buyer with no "no" at
   * 23, and buyer time in meetings to 99.7%. The two left short are capped by
   * their own "no" lists, not by the schedule.
   *
   * A buyer only ever GAINS a meeting here: nobody is moved, nothing is
   * dissolved, and a meeting only grows to meetingGroupMax. Lightest day
   * first, then the best fit, then the seed.
   */
  const fillOpenChairs = () => {
    const { meetingGroupMax } = context.policy;
    // Each round seats one buyer in one chair, and chairs are finite.
    for (let guard = 0; guard < current.length * meetingGroupMax; guard += 1) {
      const { busyAt, metOrgs } = indexSchedule(current, slotById);
      const load = (id: string) => metOrgs.get(id)?.size ?? 0;
      const buyers = [...context.delegateSeats.keys()].sort(
        (l, r) => load(l) - load(r) || breakTie(context.seed, l, r)
      );

      let seated = false;
      for (const delegateSeatId of buyers) {
        let best: { index: number; value: number; key: string } | null = null;
        for (let index = 0; index < current.length; index += 1) {
          const assignment = current[index];
          if (assignment.delegateSeatIds.length >= meetingGroupMax) continue;
          const slot = slotById.get(assignment.meetingSlotId);
          if (!slot) continue;
          if (busyAt.get(delegateSeatId)?.has(timeKey(slot))) continue;
          if (metOrgs.get(delegateSeatId)?.has(assignment.exhibitorOrganizationId)) continue;
          if (!context.mayMeet(delegateSeatId, assignment.exhibitorSeatId)) continue;
          const value = pairValue(delegateSeatId, assignment.exhibitorOrganizationId);
          const key = `${assignment.meetingSlotId}:${assignment.exhibitorSeatId}`;
          if (
            !best ||
            value > best.value ||
            (value === best.value && breakTie(context.seed, key, best.key) < 0)
          ) {
            best = { index, value, key };
          }
        }
        if (!best) continue;
        const next = cloneAssignments(current);
        next[best.index].delegateSeatIds.push(delegateSeatId);
        current = next;
        movesApplied.finalFill += 1;
        seated = true;
        break;
      }
      if (!seated) break;
    }
    currentValue = measure(current).value;
  };

  if (allow.finalFill) fillOpenChairs();

  // ⛔ Skipped in late-add mode: rescue reaches zero-meeting delegates by
  // BUMPING a seated one, and after the freeze that breaks the promise made
  // to whoever gets bumped.
  if (allow.rescue) rescueUncovered();

  return {
    assignments: current,
    before,
    after: measure(current),
    movesApplied,
    passes,
  };
}
