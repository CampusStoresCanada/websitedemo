import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb, callsFor } from "@/lib/test/fake-supabase";

/**
 * ⛔ An email address is never a name. The nightly sweep copied Circle's name
 * over 13 people's real ones because their invite had named the Circle account
 * after their address.
 */

const mocks = vi.hoisted(() => ({ createAdminClient: vi.fn(), buildEmailMap: vi.fn() }));

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: mocks.createAdminClient }));
vi.mock("@/lib/policy/engine", () => ({ getIntegrationConfig: vi.fn() }));
vi.mock("../client", () => ({ getCircleClient: () => ({ buildEmailMap: mocks.buildEmailMap }) }));
vi.mock("../operations", () => ({ executeCircleSyncOperation: vi.fn() }));

import { nameFromCircle } from "../incoming-name";
import { sweepInboundFromCircle } from "../sync";

describe("nameFromCircle", () => {
  it("keeps a real name", () => expect(nameFromCircle("  Lisa Prkusic ")).toBe("Lisa Prkusic"));
  it("refuses an email address", () => expect(nameFromCircle("lprkusic@mhc.ab.ca")).toBeNull());
  it("refuses blanks and non-strings", () => {
    expect(nameFromCircle("   ")).toBeNull();
    expect(nameFromCircle(null)).toBeNull();
    expect(nameFromCircle(undefined)).toBeNull();
  });
});

describe("the nightly sweep", () => {
  const CONTACT = {
    id: "contact-lisa",
    email: "lprkusic@mhc.ab.ca",
    name: "Lisa Prkusic",
    updated_at: "2026-11-30T20:39:49Z",
    circle_properties: {},
  };

  function sweepWith(circleName: string) {
    const fake = makeFakeDb({ contacts: [{ data: [CONTACT] }, { data: null }] });
    mocks.createAdminClient.mockReturnValue(fake.db);
    mocks.buildEmailMap.mockResolvedValue(
      new Map([[CONTACT.email, { id: 1, email: CONTACT.email, name: circleName, updated_at: "2026-11-30T20:40:09Z" }]])
    );
    return fake;
  }

  beforeEach(() => vi.clearAllMocks());

  const updates = (fake: ReturnType<typeof makeFakeDb>) =>
    callsFor(fake.recorded, "contacts").filter((c) => c.method === "update");

  it("does not rename someone to their email address", async () => {
    const fake = sweepWith("lprkusic@mhc.ab.ca");
    await sweepInboundFromCircle();
    expect(updates(fake)).toEqual([]);
  });

  it("still takes a real name changed later in Circle", async () => {
    const fake = sweepWith("Lisa P. Prkusic");
    await sweepInboundFromCircle();
    expect(updates(fake)[0]?.args[0]).toMatchObject({ name: "Lisa P. Prkusic" });
  });
});
