import { describe, expect, it } from "vitest";
import { callerIsAllowed, databaseKey } from "@/supabase/functions/embed-partner/access";

describe("embed-partner caller check", () => {
  it("lets the cron in with the right secret", async () => {
    expect(await callerIsAllowed("s3cret", "s3cret")).toBe(true);
  });

  it("tolerates a trailing newline in the stored secret", async () => {
    expect(await callerIsAllowed("s3cret", "s3cret\n")).toBe(true);
  });

  it.each([
    ["no header", null, "s3cret"],
    ["an empty header", "", "s3cret"],
    ["the wrong secret", "nope", "s3cret"],
    ["a prefix of the secret", "s3c", "s3cret"],
    ["a longer value", "s3cret-and-more", "s3cret"],
  ])("refuses %s", async (_label, presented, expected) => {
    expect(await callerIsAllowed(presented, expected)).toBe(false);
  });

  // Fails closed: an unset secret must not turn into "everyone matches".
  it.each([undefined, "", "   "])("refuses everyone when the secret is %j", async (expected) => {
    expect(await callerIsAllowed("", expected)).toBe(false);
    expect(await callerIsAllowed("anything", expected)).toBe(false);
    expect(await callerIsAllowed("   ", expected)).toBe(false);
  });
});

describe("embed-partner database key", () => {
  it("prefers the new default secret key", () => {
    expect(databaseKey('{"default":"sb_secret_new"}', "legacy")).toBe("sb_secret_new");
  });

  it.each([undefined, "", "{}", "null", "not json", '{"default":""}', '{"default":5}', '{"other":"x"}'])(
    "falls back to the legacy key when SUPABASE_SECRET_KEYS is %j",
    (json) => {
      expect(databaseKey(json, "legacy")).toBe("legacy");
    }
  );

  it("throws when neither key is available", () => {
    expect(() => databaseKey(undefined, undefined)).toThrow(/No Supabase secret key/);
  });
});
