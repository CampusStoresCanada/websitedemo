import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};
const removed: string[][] = [];

function from(table: string) {
  let rows = tables[table] ?? [];
  let patch: Row | null = null;
  const result = () => {
    if (patch) rows.forEach((r) => Object.assign(r, patch));
    return { data: rows, error: null };
  };
  const q = {
    select: () => q,
    update: (p: Row) => { patch = p; return q; },
    eq: (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return q; },
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    then: (done: (r: { data: Row[]; error: null }) => unknown) => done(result()),
  };
  return q;
}
const storage = {
  from: () => ({
    upload: async () => ({ error: null }),
    remove: async (paths: string[]) => { removed.push(paths); return { error: null }; },
    getPublicUrl: (path: string) => ({ data: { publicUrl: `https://files.test/public/event-content/${path}` } }),
  }),
};
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from, storage }) }));
vi.mock("@/lib/auth/guards", () => ({ requireAdmin: async () => ({ ok: true }) }));

import { removeFloorPlanImage, uploadFloorPlanImage } from "../conference-floor-plan";

const HALL_URL = "https://files.test/public/event-content/floor-plans/conf/hall.svg";
const ERIN_URL = "https://files.test/public/event-content/floor-plans/conf/erin-mills/room.svg";
const surface = (id: string) => tables.conference_entities.find((e) => e.id === id)!;
const url = (id: string) => (surface(id).attributes as Row).image_url;
const upload = (surfaceId?: string) =>
  uploadFloorPlanImage({ conferenceId: "conf", surfaceId, fileData: "data:image/png;base64,aGk=", fileName: "new.png", contentType: "image/png" });

beforeEach(() => {
  removed.length = 0;
  tables.conference_instances = [{ id: "conf", floor_plan_url: HALL_URL }];
  tables.conference_entities = [
    { id: "hall", conference_id: "conf", kind: "floorplan", attributes: { level: 0, image_url: HALL_URL } },
    { id: "erin", conference_id: "conf", kind: "floorplan", attributes: { level: 1, image_url: ERIN_URL } },
  ];
});

describe("a floor plan picture belongs to one room", () => {
  it("replacing the second room's picture leaves the trade show hall alone", async () => {
    expect((await upload("erin")).success).toBe(true);
    expect(url("erin")).toContain("floor_plan_");
    expect((surface("erin").attributes as Row).level).toBe(1);
    expect(url("hall")).toBe(HALL_URL);
    expect(tables.conference_instances[0].floor_plan_url).toBe(HALL_URL);
  });

  it("replacing the hall's picture changes it everywhere it is read", async () => {
    await upload("hall");
    expect(url("hall")).toContain("floor_plan_");
    expect(tables.conference_instances[0].floor_plan_url).toBe(url("hall"));
    expect(url("erin")).toBe(ERIN_URL);
  });

  it("removing the second room's picture takes only its own file", async () => {
    expect((await removeFloorPlanImage("conf", "erin")).success).toBe(true);
    expect(url("erin")).toBeUndefined();
    expect(removed).toEqual([["floor-plans/conf/erin-mills/room.svg"]]);
    expect(url("hall")).toBe(HALL_URL);
    expect(tables.conference_instances[0].floor_plan_url).toBe(HALL_URL);
  });

  it("refuses a room from another conference, and changes nothing", async () => {
    expect((await upload("elsewhere")).success).toBe(false);
    expect(tables.conference_instances[0].floor_plan_url).toBe(HALL_URL);
  });

  it("still works for a conference with no rooms of its own", async () => {
    tables.conference_entities = [];
    await upload();
    expect(tables.conference_instances[0].floor_plan_url).toContain("floor_plan_");
  });

  it("a lone room with no picture of its own still follows the conference's", async () => {
    tables.conference_entities = [{ id: "hall", conference_id: "conf", kind: "floorplan", attributes: {} }];
    await upload("hall");
    expect(tables.conference_instances[0].floor_plan_url).toBe(url("hall"));
  });
});
