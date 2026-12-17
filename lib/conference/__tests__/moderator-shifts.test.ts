import { describe, expect, it } from "vitest";
import { openWindows } from "@/lib/conference/big-ideas-day";
import { arrangeShifts, firstFreeSlot, sameInstant } from "@/lib/conference/moderator-shifts";

// Thursday, February 4 2027 as it stands on the schedule, 2026-12-17: the
// session runs 9:00 to 3:30, with the morning break, lunch and the afternoon
// break served in the same room. Breakfast ends as the day starts.
const THURSDAY = openWindows({ start: "09:00", end: "15:30" }, [
  { start: "08:00", end: "09:00" },
  { start: "10:30", end: "11:00" },
  { start: "12:00", end: "13:30" },
  { start: "14:30", end: "14:45" },
]);

const DIRECTOR_A = "00000000-0000-0000-0000-00000000000a";
const DIRECTOR_B = "00000000-0000-0000-0000-00000000000b";
const DIRECTOR_C = "00000000-0000-0000-0000-00000000000c";
const names = new Map([
  [DIRECTOR_A, "Director A"],
  [DIRECTOR_B, "Director B"],
  [DIRECTOR_C, "Director C"],
]);

const arrange = (rows: Array<{ starts_at: string; slot: number; profile_id: string }>, viewerId: string | null) =>
  arrangeShifts({ windows: THURSDAY, dayIso: "2027-02-04", timeZone: "America/Toronto", rows, names, viewerId });

describe("moderator shifts", () => {
  it("are the four stretches between meals", () => {
    const { shifts } = arrange([], null);
    expect(shifts.map((s) => s.label)).toEqual(["9:00 to 10:30", "11:00 to 12:00", "1:30 to 2:30", "2:45 to 3:30"]);
  });

  it("are keyed by their start in Toronto, as a UTC instant", () => {
    const { shifts } = arrange([], null);
    expect(shifts[0].startsAt).toBe("2027-02-04T14:00:00.000Z");
    expect(shifts[2].startsAt).toBe("2027-02-04T18:30:00.000Z");
  });

  it("match a sign-up written back with +00:00 instead of Z", () => {
    const { shifts, stranded } = arrange(
      [
        { starts_at: "2027-02-04T14:00:00+00:00", slot: 2, profile_id: DIRECTOR_B },
        { starts_at: "2027-02-04T14:00:00+00:00", slot: 1, profile_id: DIRECTOR_A },
      ],
      DIRECTOR_A
    );
    expect(stranded).toEqual([]);
    expect(shifts[0].moderators.map((m) => m.name)).toEqual(["Director A", "Director B"]);
    expect(shifts[0].mine).toBe(true);
    expect(shifts[0].full).toBe(true);
    expect(shifts[1].mine).toBe(false);
    expect(shifts[1].full).toBe(false);
  });

  it("show a sign-up the schedule moved away from, never drop it", () => {
    // Someone took 12:00 before lunch was set to run 12:00 to 1:30.
    const { shifts, stranded } = arrange(
      [{ starts_at: "2027-02-04T17:00:00+00:00", slot: 1, profile_id: DIRECTOR_C }],
      DIRECTOR_A
    );
    expect(shifts.every((s) => s.moderators.length === 0)).toBe(true);
    expect(stranded).toEqual([
      { startsAt: "2027-02-04T17:00:00+00:00", profileId: DIRECTOR_C, name: "Director C", label: "12:00" },
    ]);
  });
});

describe("firstFreeSlot", () => {
  it("fills the lowest open place, and says when a shift is full", () => {
    expect(firstFreeSlot([])).toBe(1);
    expect(firstFreeSlot([1])).toBe(2);
    expect(firstFreeSlot([2])).toBe(1);
    expect(firstFreeSlot([1, 2])).toBeNull();
  });
});

describe("sameInstant", () => {
  it("compares the instant, not the spelling", () => {
    expect(sameInstant("2027-02-04T14:00:00.000Z", "2027-02-04T14:00:00+00:00")).toBe(true);
    expect(sameInstant("2027-02-04T14:00:00Z", "2027-02-04T09:00:00-05:00")).toBe(true);
    expect(sameInstant("2027-02-04T14:00:00Z", "2027-02-04T14:30:00Z")).toBe(false);
  });
});
