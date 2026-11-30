/**
 * A read that failed is not a thing that is missing.
 *
 * 2026-11-30: one slow read of `organizations` made /org/rafhy-apparel-inc say
 * "404: This page could not be found" to everyone who opened it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ReadFailedError, ifReadable, readList, readOne } from "../read";

type Result = { data: unknown; error: { code?: string; message?: string } | null };

/** A supabase-js builder: sends on await, and remembers the signal it was given. */
function query(outcome: Result | "hang" | Error) {
  const sent = { signal: undefined as AbortSignal | undefined };
  const builder = {
    sent,
    abortSignal(signal: AbortSignal) {
      sent.signal = signal;
      return builder;
    },
    then(resolve: (r: Result) => unknown, reject: (e: unknown) => unknown) {
      if (outcome === "hang") return;
      if (outcome instanceof Error) return reject(outcome);
      return resolve(outcome);
    },
  };
  return builder as unknown as PromiseLike<Result> & { sent: typeof sent };
}

/** Plays the outcomes in order, the last one for ever. */
function database(...outcomes: Array<Result | "hang" | Error>) {
  const queries: ReturnType<typeof query>[] = [];
  const run = () => {
    const q = query(outcomes[Math.min(queries.length, outcomes.length - 1)]);
    queries.push(q);
    return q;
  };
  return { run, queries };
}

const found = { data: { id: "o1" }, error: null };
const nothing = { data: null, error: null };
const timedOut = { data: null, error: { code: "57014", message: "canceling statement due to statement timeout" } };

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a genuine miss", () => {
  it("is null, and asked once", async () => {
    const db = database(nothing);
    await expect(readOne("org", db.run)).resolves.toBeNull();
    expect(db.queries).toHaveLength(1);
  });

  it("is null for .single() finding no row", async () => {
    const db = database({ data: null, error: { code: "PGRST116", message: "0 rows" } });
    await expect(readOne("org", db.run)).resolves.toBeNull();
    expect(db.queries).toHaveLength(1);
  });

  it.each(["22P02", "22003", "22021"])("is null for an address that cannot name a row (%s)", async (code) => {
    const db = database({ data: null, error: { code, message: "invalid input syntax" } });
    await expect(readOne("delivery", db.run)).resolves.toBeNull();
    expect(db.queries).toHaveLength(1);
  });

  it("is an empty list when the list really is empty", async () => {
    await expect(readList("orgs", database({ data: [], error: null }).run)).resolves.toEqual([]);
  });
});

describe("a read that failed", () => {
  it("is tried once more, and the second answer stands", async () => {
    const db = database(timedOut, found);
    await expect(readOne("org", db.run)).resolves.toEqual({ id: "o1" });
    expect(db.queries).toHaveLength(2);
  });

  it("⛔ throws after the second failure: never null", async () => {
    const db = database(timedOut);
    await expect(readOne("org rafhy", db.run)).rejects.toBeInstanceOf(ReadFailedError);
    expect(db.queries).toHaveLength(2);
  });

  it("⛔ throws after the second failure: never an empty list", async () => {
    const db = database(timedOut);
    await expect(readList("orgs", db.run)).rejects.toBeInstanceOf(ReadFailedError);
    expect(db.queries).toHaveLength(2);
  });

  it("carries the database's reason without showing it", async () => {
    const error = await readOne("org rafhy", database(timedOut).run).catch((e) => e);
    expect(error.message).toBe("Could not read org rafhy");
    expect(error.cause).toEqual(timedOut.error);
  });

  it("covers a network failure supabase-js rejects with", async () => {
    const db = database(new TypeError("fetch failed"), found);
    await expect(readOne("org", db.run)).resolves.toEqual({ id: "o1" });
  });

  it("⛔ sends the second attempt with a signal, or React answers it from the first", async () => {
    // Measured: React dedupes an identical GET within a render and a signal is
    // the only opt-out, so a bare retry is handed the failure it is retrying.
    const db = database(timedOut);
    await readOne("org", db.run).catch(() => {});
    expect(db.queries[0].sent.signal).toBeUndefined();
    expect(db.queries[1].sent.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("a read with a deadline", () => {
  it("gives up, cancels, and tries again", async () => {
    vi.useFakeTimers();
    const db = database("hang", found);
    const read = readOne("org", db.run, { timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(read).resolves.toEqual({ id: "o1" });
    expect(db.queries[0].sent.signal?.aborted).toBe(true);
  });

  it("⛔ throws when both attempts run out of time", async () => {
    vi.useFakeTimers();
    const db = database("hang");
    const read = readOne("org", db.run, { timeoutMs: 5000 }).catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await read).toBeInstanceOf(ReadFailedError);
    expect(db.queries).toHaveLength(2);
  });
});

describe("ifReadable", () => {
  it("falls back when the read failed", async () => {
    await expect(ifReadable(readList("logos", database(timedOut).run), [])).resolves.toEqual([]);
  });

  it("⛔ does not hide anything else", async () => {
    // A bug, a redirect or Next's dynamic-render signal must still get out.
    await expect(ifReadable(Promise.reject(new Error("NEXT_REDIRECT")), null)).rejects.toThrow("NEXT_REDIRECT");
  });
});

/**
 * The shape that caused it, kept out of the pages members and partners open:
 *
 *   const { data: org } = await db…maybeSingle();
 *   if (!org) notFound();
 *
 * Staff pages are not held to it.
 */
describe("no page outside /admin calls a failed read a missing page", () => {
  const pages = (readdirSync("app", { recursive: true }) as string[])
    .filter((f) => /(^|\/)(page|layout)\.tsx$/.test(f))
    .filter((f) => !f.startsWith("admin/") && !f.startsWith("benchmarking/"))
    .map((f) => join("app", f));

  it("finds pages to check", () => {
    expect(pages.length).toBeGreaterThan(50);
  });

  it.each(pages)("%s", (file) => {
    const source = readFileSync(file, "utf8");
    const unchecked = [...source.matchAll(/const \{ data: (\w+) \} = await/g)].map((m) => m[1]);
    for (const name of unchecked) {
      const missing = new RegExp(`if \\(!${name}\\b[^{;]*\\)\\s*(\\{\\s*)?(return \\(\\s*<main[\\s\\S]{0,200}not found|notFound\\(\\))`, "i");
      expect(source, `"${name}" is read without its error, then treated as missing. Use readOne.`).not.toMatch(missing);
    }
  });
});
