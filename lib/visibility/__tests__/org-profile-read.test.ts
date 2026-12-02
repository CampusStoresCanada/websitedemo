/**
 * The organization page under a slow database, through the real readers and a
 * stand-in for unstable_cache that keeps its two rules: it stores what a
 * function returns and never what it throws, and it never expires an answer,
 * only refreshes it behind the visitor who receives the old one.
 */
import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => {
  type Outcome = { data: unknown; error: { code?: string; message?: string } | null };
  const state = {
    tables: {} as Record<string, () => Outcome>,
    reads: [] as string[],
    cache: new Map<string, unknown>(),
    thrown: [] as unknown[],
  };
  const from = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "neq", "or", "in", "is", "order", "limit", "single", "maybeSingle", "abortSignal"])
      q[m] = () => q;
    q.then = (resolve: (r: Outcome) => unknown) => {
      state.reads.push(table);
      return resolve((state.tables[table] ?? (() => ({ data: [], error: null })))());
    };
    return q;
  };
  return { state, from };
});

vi.mock("next/cache", () => ({
  unstable_cache: (fn: (...a: unknown[]) => Promise<unknown>) =>
    async (...args: unknown[]) => {
      const key = JSON.stringify(args);
      if (h.state.cache.has(key)) return h.state.cache.get(key);
      const value = await fn(...args).catch((error) => {
        h.state.thrown.push(error);
        throw error;
      });
      h.state.cache.set(key, JSON.parse(JSON.stringify(value)));
      return value;
    },
}));
vi.mock("@/lib/supabase", () => ({ supabase: { from: h.from } }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: h.from }) }));
vi.mock("@/lib/benchmarking/release", () => ({ releasedFiscalYears: async () => [2025] }));
vi.mock("@/lib/benchmarking/org-page-visibility", async (importOriginal) => ({
  // The pure year and tier rules run as written; only what reads or decides is stood in for.
  ...(await importOriginal<typeof import("@/lib/benchmarking/org-page-visibility")>()),
  resolveOrgPageBenchmarking: () => ({ show: "none", reason: null }),
  loadViewerBenchmarkingStanding: async () => ({ filed: false, disclosureLevel: null, fiscalYear: null }),
  projectPeerRows: (rows: unknown) => rows,
  mayReceivePeerSet: () => false,
}));
vi.mock("../engine", () => ({
  loadVisibilityConfig: async () => ({}),
  applyFieldMask: (row: Record<string, unknown>) => row,
}));

import { getOrganizationForViewer } from "../data";
import { getOrganizations } from "@/lib/data";
import { ReadFailedError } from "@/lib/supabase/read";
import type { ViewerContext } from "../viewer";

const visitor: ViewerContext = {
  viewerLevel: "public",
  userId: null,
  userEmail: null,
  viewerOrgIds: [],
  viewerOrgAdminIds: [],
  viewerIsCancollMember: false,
  viewerIsMemberStore: false,
};

const org = { id: "o1", slug: "rafhy-apparel-inc", name: "Rafhy", type: "Vendor Partner", membership_status: "active" };
const ok = (data: unknown) => () => ({ data, error: null });
const failing = () => ({ data: null, error: { code: "57014", message: "statement timeout" } });
const open = () => getOrganizationForViewer("rafhy-apparel-inc", visitor);

beforeEach(() => {
  h.state.cache.clear();
  h.state.reads.length = 0;
  h.state.thrown.length = 0;
  h.state.tables = { organizations: ok(org), contacts: ok([{ id: "c1", name: "Ana" }]), brand_colors: ok([]), benchmarking: ok([]) };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("no such organization", () => {
  it("is still a 404", async () => {
    h.state.tables.organizations = ok(null);
    expect((await open()).organization).toBeNull();
  });

  it("⛔ is asked again live when the cache says so", async () => {
    // Somebody looked this address up before the organization existed.
    h.state.tables.organizations = ok(null);
    await open();
    expect(h.state.cache.size).toBe(1);

    h.state.tables.organizations = ok(org);
    expect((await open()).organization?.name).toBe("Rafhy");
  });
});

describe("the organization could not be read", () => {
  it("⛔ throws, so the page cannot call it a 404", async () => {
    h.state.tables.organizations = failing;
    await expect(open()).rejects.toBeInstanceOf(ReadFailedError);
  });

  it("⛔ stores nothing, so the next visitor is asked afresh", async () => {
    h.state.tables.organizations = failing;
    await open().catch(() => {});
    expect(h.state.cache.size).toBe(0);

    h.state.tables.organizations = ok(org);
    expect((await open()).organization?.name).toBe("Rafhy");
  });

  it("recovers within the visit when the second read works", async () => {
    let n = 0;
    h.state.tables.organizations = () => (++n === 1 ? failing() : { data: org, error: null });
    expect((await open()).organization?.name).toBe("Rafhy");
  });

  it("⛔ gets past a 404 already stored before this was fixed", async () => {
    h.state.cache.set(JSON.stringify(["rafhy-apparel-inc"]), { organization: null, contacts: [], brandColors: [] });
    expect((await open()).organization?.name).toBe("Rafhy");
  });
});

describe("part of the page could not be read", () => {
  it("⛔ throws when the contacts could not: an empty list says nobody works there", async () => {
    h.state.tables.contacts = failing;
    await expect(open()).rejects.toBeInstanceOf(ReadFailedError);
    expect(h.state.cache.size).toBe(0);
  });

  it("shows the page without benchmarking, and does not store it that way", async () => {
    h.state.tables.benchmarking = failing;
    const page = await open();
    expect(page.organization?.name).toBe("Rafhy");
    expect(page.contacts).toHaveLength(1);
    expect(h.state.cache.size).toBe(0);
  });

  it("⛔ keeps people out of the error Next logs on a background refresh", async () => {
    h.state.tables.benchmarking = failing;
    await open();
    expect(h.state.thrown).toHaveLength(1);
    expect(inspect(h.state.thrown[0], { depth: 8 })).not.toContain("Ana");
  });
});

describe("the organization picker (offers, cart, billing)", () => {
  it("lists organizations", async () => {
    h.state.tables.organizations = ok([org]);
    expect(await getOrganizations()).toHaveLength(1);
  });

  it("⛔ throws rather than offering an empty list", async () => {
    h.state.tables.organizations = failing;
    await expect(getOrganizations()).rejects.toBeInstanceOf(ReadFailedError);
  });
});
