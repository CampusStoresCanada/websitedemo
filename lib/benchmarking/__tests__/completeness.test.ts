import { describe, expect, it } from "vitest";
import { submitErrorResolved } from "../completeness";

/**
 * A complaint at submit goes away when it stops being true, and not before.
 *
 * Every one of them used to be cleared the moment no required answer was
 * missing, which is the state a store is in when the server refuses its
 * submission or it has no sales. It pressed Submit and saw nothing happen.
 */
describe("when a submit error may be cleared", () => {
  const nothingMissing = { answersOutstanding: false, hasSales: false };

  it("clears a missing-answer complaint once the answers are in", () => {
    expect(submitErrorResolved("answers", { ...nothingMissing, answersOutstanding: true })).toBe(false);
    expect(submitErrorResolved("answers", nothingMissing)).toBe(true);
  });

  it("keeps the no-sales complaint until there are sales", () => {
    expect(submitErrorResolved("sales", nothingMissing)).toBe(false);
    expect(submitErrorResolved("sales", { ...nothingMissing, hasSales: true })).toBe(true);
  });

  it("keeps a refusal from the server whatever the answers look like", () => {
    expect(submitErrorResolved("request", nothingMissing)).toBe(false);
    expect(submitErrorResolved("request", { answersOutstanding: false, hasSales: true })).toBe(false);
  });
});
