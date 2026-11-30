import { describe, it, expect } from "vitest";
import { createIdleActivity } from "../idle-activity";

const MINUTE = 60_000;
const LIMIT = 25 * MINUTE;
const START = Date.UTC(2026, 10, 30, 19, 24);

function browser() {
  const values = new Map<string, string>();
  const storage = {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => void values.set(k, v),
  };
  return { openTab: () => createIdleActivity(() => storage), storage };
}

const isIdle = (tab: ReturnType<typeof createIdleActivity>, now: number) =>
  now - tab.lastActiveAt(now) >= LIMIT;

describe("idle activity across tabs", () => {
  it("⛔ a parked tab does not time out while another tab is in use", () => {
    const { openTab } = browser();
    const parked = openTab();
    const survey = openTab();
    parked.touch(START);
    for (let m = 1; m <= 21; m++) survey.touch(START + m * MINUTE);

    expect(isIdle(parked, START + 25 * MINUTE)).toBe(false);
  });

  it("still times out once every tab has been quiet for the whole limit", () => {
    const { openTab } = browser();
    const parked = openTab();
    const survey = openTab();
    parked.touch(START);
    survey.touch(START + 21 * MINUTE);

    expect(isIdle(parked, START + 46 * MINUTE - 1)).toBe(false);
    expect(isIdle(parked, START + 46 * MINUTE)).toBe(true);
    expect(isIdle(survey, START + 46 * MINUTE)).toBe(true);
  });

  it("is a per-tab clock when storage is blocked", () => {
    const tab = createIdleActivity(() => {
      throw new Error("SecurityError");
    });
    tab.touch(START);

    expect(isIdle(tab, START + LIMIT - 1)).toBe(false);
    expect(isIdle(tab, START + LIMIT)).toBe(true);
  });

  it("ignores a stored time in the future, or one that is not a time", () => {
    const { openTab, storage } = browser();
    const tab = openTab();
    tab.touch(START);

    storage.setItem("csc:last-activity-at", String(START + 24 * 60 * MINUTE));
    expect(isIdle(tab, START + LIMIT)).toBe(true);

    storage.setItem("csc:last-activity-at", "not a time");
    expect(isIdle(tab, START + LIMIT)).toBe(true);
  });

  it("does not write to storage on every mouse move", () => {
    let writes = 0;
    const tab = createIdleActivity(() => ({
      getItem: () => null,
      setItem: () => void writes++,
    }));
    for (let i = 0; i < 1000; i++) tab.touch(START + i);

    expect(writes).toBe(1);
  });
});
