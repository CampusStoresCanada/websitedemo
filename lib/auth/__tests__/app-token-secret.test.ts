import { afterEach, describe, expect, it, vi } from "vitest";
import { appTokenSecret } from "../app-token-secret";
import { deriveBadgeToken } from "@/lib/conference/badges/tokens";
import { generateEventActionToken, verifyEventActionToken } from "@/lib/email/eventActionTokens";

/**
 * Badge codes are paper, so the secret behind them has to outlive the Supabase
 * service key. The expected code below was computed outside this app with a bare
 * createHmac, so it pins the derivation itself rather than agreeing with it.
 */
const LEGACY_KEY = "pinned-legacy-service-key";
const NEW_KEY = "sb_secret_replacement";
const CONFERENCE = "11111111-1111-4111-8111-111111111111";
const ROW = "22222222-2222-4222-8222-222222222222";
const PINNED_CODE = "9L9rJ-daNlXCR3qu";

function setKeys(serviceKey: string | undefined, tokenSecret: string | undefined) {
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", serviceKey);
  vi.stubEnv("APP_TOKEN_SECRET", tokenSecret);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("before the split: APP_TOKEN_SECRET unset", () => {
  it("derives exactly the code it always has, from the service key", () => {
    setKeys(LEGACY_KEY, undefined);
    expect(deriveBadgeToken(CONFERENCE, ROW)).toBe(PINNED_CODE);
  });

  it("treats a blank value as unset", () => {
    setKeys(LEGACY_KEY, "  ");
    expect(deriveBadgeToken(CONFERENCE, ROW)).toBe(PINNED_CODE);
  });
});

describe("after the split: APP_TOKEN_SECRET holds the previous service key", () => {
  it("keeps every badge code identical when the service key is replaced", () => {
    setKeys(NEW_KEY, LEGACY_KEY);
    expect(deriveBadgeToken(CONFERENCE, ROW)).toBe(PINNED_CODE);
  });

  it("survives a trailing newline from a paste", () => {
    setKeys(NEW_KEY, `${LEGACY_KEY}\n`);
    expect(deriveBadgeToken(CONFERENCE, ROW)).toBe(PINNED_CODE);
  });

  it("still honours an event link emailed before the swap", () => {
    setKeys(LEGACY_KEY, undefined);
    const emailed = generateEventActionToken("event-1", "approve");
    setKeys(NEW_KEY, LEGACY_KEY);
    expect(verifyEventActionToken(emailed)).toEqual({ eventId: "event-1", action: "approve" });
  });
});

describe("the wrong order: key swapped first", () => {
  it("refuses to derive a badge code rather than mint one nobody can scan", () => {
    setKeys(NEW_KEY, undefined);
    expect(() => deriveBadgeToken(CONFERENCE, ROW)).toThrow(/APP_TOKEN_SECRET is not set/);
  });

  it("refuses to sign an event link", () => {
    setKeys(NEW_KEY, undefined);
    expect(() => generateEventActionToken("event-1", "approve")).toThrow(
      /APP_TOKEN_SECRET is not set/
    );
  });

  it("throws when nothing is configured", () => {
    setKeys(undefined, undefined);
    expect(() => appTokenSecret()).toThrow(/APP_TOKEN_SECRET is not set/);
  });
});
