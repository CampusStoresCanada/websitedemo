import { describe, expect, it } from "vitest";
import {
  boundsOf, clampView, fitView, frameRect, isDrag, isFitted, MAX_ZOOM, panBy, previousMeetingBooths, walkBetween, zoomAt,
} from "../map-view";

const W = 1000, H = 700;

describe("clamping", () => {
  it("never lets the view grow past the floor", () => {
    // Zooming out past the plan leaves grey margins that read as a bug.
    const v = clampView({ x: -50, y: -50, w: 4000, h: 2800 }, W, H);
    expect(v).toEqual({ x: 0, y: 0, w: W, h: H });
  });

  it("stops at the deepest zoom", () => {
    const v = clampView({ x: 0, y: 0, w: 1, h: 1 }, W, H);
    expect(v.w).toBeCloseTo(W / MAX_ZOOM);
  });

  it("keeps the view inside the world when panned to a corner", () => {
    const v = clampView({ x: 999, y: 699, w: 500, h: 350 }, W, H);
    expect(v.x).toBe(W - 500);
    expect(v.y).toBe(H - 350);
  });

  it("holds the aspect ratio so the plan never distorts", () => {
    const v = clampView({ x: 0, y: 0, w: 500, h: 999 }, W, H);
    expect(v.h / v.w).toBeCloseTo(H / W);
  });
});

describe("zooming about a point", () => {
  it("keeps the anchor under the finger", () => {
    // The classic wrong version zooms about the centre, and whatever you were
    // pointing at slides away as you close in on it.
    const start = fitView(W, H);
    const [ax, ay] = [750, 200];
    const zoomed = zoomAt(start, 2, ax, ay, W, H);
    const fxBefore = (ax - start.x) / start.w;
    const fxAfter = (ax - zoomed.x) / zoomed.w;
    expect(fxAfter).toBeCloseTo(fxBefore, 5);
  });

  it("halves the view when zooming in by two", () => {
    expect(zoomAt(fitView(W, H), 2, 500, 350, W, H).w).toBeCloseTo(W / 2);
  });

  it("cannot be zoomed out past the floor", () => {
    expect(zoomAt(fitView(W, H), 0.1, 500, 350, W, H)).toEqual(fitView(W, H));
  });
});

describe("panning", () => {
  it("moves by the delta given", () => {
    const v = panBy({ x: 100, y: 100, w: 500, h: 350 }, 50, -25, W, H);
    expect([v.x, v.y]).toEqual([150, 75]);
  });

  it("refuses to walk off the edge", () => {
    const v = panBy({ x: 0, y: 0, w: 500, h: 350 }, -100, -100, W, H);
    expect([v.x, v.y]).toEqual([0, 0]);
  });
});

describe("framing something the reader picked", () => {
  it("leaves context around a small booth", () => {
    // A zoomed-in red box with nothing around it does not tell anyone where to
    // walk — the neighbours are the orientation.
    const booth = { x: 400, y: 300, w: 20, h: 15 };
    const v = frameRect(booth, W, H);
    expect(v.w).toBeGreaterThan(booth.w * 4);
    expect(v.x).toBeLessThan(booth.x);
    expect(v.x + v.w).toBeGreaterThan(booth.x + booth.w);
  });

  it("frames a booth in the corner without leaving the floor", () => {
    const v = frameRect({ x: 980, y: 685, w: 20, h: 15 }, W, H);
    expect(v.x + v.w).toBeLessThanOrEqual(W + 0.001);
    expect(v.y + v.h).toBeLessThanOrEqual(H + 0.001);
  });

  it("frames both booths a company holds", () => {
    const bounds = boundsOf([
      { x: 100, y: 100, w: 20, h: 20 },
      { x: 300, y: 140, w: 20, h: 20 },
    ]);
    expect(bounds).toEqual({ x: 100, y: 100, w: 220, h: 60 });
    const v = frameRect(bounds!, W, H);
    expect(v.x).toBeLessThanOrEqual(100);
    expect(v.x + v.w).toBeGreaterThanOrEqual(320);
  });

  it("has no bounds for nothing", () => {
    expect(boundsOf([])).toBeNull();
  });
});

describe("knowing when reset is pointless", () => {
  it("is fitted at full extent and not when zoomed", () => {
    expect(isFitted(fitView(W, H), W)).toBe(true);
    expect(isFitted({ x: 0, y: 0, w: 500, h: 350 }, W)).toBe(false);
  });
});

describe("a tap versus a drag", () => {
  it("is still a tap when the finger wobbles a pixel or two", () => {
    expect(isDrag({ x: 100, y: 100 }, { x: 102, y: 101 })).toBe(false);
  });

  it("is a drag once the finger has really slid", () => {
    expect(isDrag({ x: 100, y: 100 }, { x: 110, y: 100 })).toBe(true);
  });
});

describe("the walk between two meetings", () => {
  const box = (x: number, y: number, rotation = 0) => ({ x, y, w: 20, h: 10, rotation });

  it("runs from the edge of one booth to the edge of the next, never into either", () => {
    // Centres 100 apart on a row; each booth is 10 wide either side of centre.
    expect(walkBetween(box(0, 0), box(100, 0))).toEqual({ x1: 20, y1: 5, x2: 100, y2: 5 });
    // Across an aisle: leaves through the bottom edge, arrives through the top.
    expect(walkBetween(box(0, 0), box(0, 60))).toEqual({ x1: 10, y1: 10, x2: 10, y2: 60 });
  });

  it("measures a booth turned a quarter turn by its new shape", () => {
    // 20x10 turned 90° stands 10 wide and 20 tall, so it is left 5 from centre.
    const w = walkBetween(box(0, 0, 90), box(100, 0));
    expect(w?.x1).toBeCloseTo(15);
  });

  it("draws nothing between booths that touch, or a booth and itself", () => {
    expect(walkBetween(box(0, 0), box(20, 0))).toBeNull();
    expect(walkBetween(box(0, 0), box(0, 0))).toBeNull();
  });
});

describe("where each meeting's walk starts", () => {
  const meeting = (id: string, booth: number | null, day = "2027-02-02") => ({
    id, dayKeyLocal: day, meetingAssignment: { suiteNumber: booth },
  });
  const lunch = (id: string, day = "2027-02-02") => ({ id, dayKeyLocal: day, meetingAssignment: null });

  it("starts each walk at the meeting before, and the day's first meeting nowhere", () => {
    const from = previousMeetingBooths([meeting("a", 108), meeting("b", 202), meeting("c", 305)]);
    expect([...from]).toEqual([["b", 108], ["c", 202]]);
  });

  it("walks from the last meeting, not from lunch", () => {
    const from = previousMeetingBooths([meeting("a", 108), lunch("l"), meeting("b", 202)]);
    expect(from.get("b")).toBe(108);
    expect(from.has("l")).toBe(false);
  });

  it("starts fresh each day", () => {
    const from = previousMeetingBooths([meeting("a", 108), meeting("b", 202, "2027-02-03")]);
    expect(from.has("b")).toBe(false);
  });

  it("draws no walk for the exhibitor, whose meetings are all in their own booth", () => {
    expect(previousMeetingBooths([meeting("a", 200), meeting("b", 200)]).size).toBe(0);
  });
});
