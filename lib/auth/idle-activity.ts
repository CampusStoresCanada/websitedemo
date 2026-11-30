/**
 * When this person was last active, in ANY tab of this browser.
 *
 * ⛔ The idle clock used to live in each tab, while signing out ends the
 * session for every tab. So a tab nobody was looking at would reach 25 minutes
 * on its own and sign the person out of the tab they were typing in. On
 * 2026-11-30 a forgotten /login tab signed someone out of the benchmarking
 * survey four minutes after a save; every answer after that came back
 * "Not authenticated".
 *
 * The session is shared by the browser, so the clock has to be too. Only when
 * every tab has been quiet for the whole limit is the person actually idle.
 */

const STORAGE_KEY = "csc:last-activity-at";

/** mousemove fires constantly; other tabs do not need to know that precisely. */
const WRITE_EVERY_MS = 5_000;

type ActivityStorage = Pick<Storage, "getItem" | "setItem">;

export interface IdleActivity {
  /** Something happened in this tab. */
  touch: (now: number) => void;
  /** The most recent activity in this tab or any other. */
  lastActiveAt: (now: number) => number;
}

export function createIdleActivity(
  getStorage: () => ActivityStorage | null,
): IdleActivity {
  let ownAt = 0;
  let writtenAt = 0;

  // Storage can be absent or blocked. Then this is a per-tab clock, as before.
  const readShared = (): number => {
    try {
      const value = Number(getStorage()?.getItem(STORAGE_KEY) ?? 0);
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  };

  return {
    touch(now) {
      ownAt = now;
      if (now - writtenAt < WRITE_EVERY_MS) return;
      writtenAt = now;
      try {
        getStorage()?.setItem(STORAGE_KEY, String(now));
      } catch {
        // Blocked or full; this tab still has its own clock.
      }
    },
    lastActiveAt(now) {
      const shared = readShared();
      // A time in the future (the computer's clock was moved back) would hold
      // the session open until that time came round again.
      return shared > now ? ownAt : Math.max(ownAt, shared);
    },
  };
}
