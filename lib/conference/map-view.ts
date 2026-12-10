/**
 * The viewBox arithmetic behind panning and zooming the floor plan.
 *
 * Pure, so the parts that are easy to get wrong — clamping at the edges,
 * zooming about a point rather than the origin, framing a booth that sits in a
 * corner — are testable without a browser and a pair of thumbs.
 *
 * Everything is in viewBox units, not pixels. The component converts once, at
 * the boundary, using the rendered size.
 */

export type ViewBox = { x: number; y: number; w: number; h: number };

/** The whole floor, which is also the most zoomed-OUT state we allow. */
export function fitView(worldW: number, worldH: number): ViewBox {
  return { x: 0, y: 0, w: worldW, h: worldH };
}

/**
 * Deepest zoom, as a fraction of the world.
 *
 * 8× is enough to read a booth number on a phone without letting someone get
 * so far in that the surrounding booths — the reason they are looking at a map
 * rather than a list — leave the screen entirely.
 */
export const MAX_ZOOM = 8;

/**
 * Keep the view inside the world and within the zoom limits.
 *
 * Never lets the view be larger than the world: zooming out past the floor
 * plan leaves grey margins that look like a rendering fault, and there is
 * nothing out there to see.
 */
export function clampView(view: ViewBox, worldW: number, worldH: number): ViewBox {
  const minW = worldW / MAX_ZOOM;
  const w = Math.min(worldW, Math.max(minW, view.w));
  // Height follows width so the aspect ratio never distorts the plan.
  const h = w * (worldH / worldW);
  return {
    w,
    h,
    x: Math.min(Math.max(0, view.x), worldW - w),
    y: Math.min(Math.max(0, view.y), worldH - h),
  };
}

/**
 * Zoom by `factor` about a fixed point, in world units.
 *
 * The point under the cursor or between the fingers stays under it. Zooming
 * about the centre instead is the classic wrong version: the thing you were
 * pointing at slides away as you close in on it.
 */
export function zoomAt(
  view: ViewBox,
  factor: number,
  atX: number,
  atY: number,
  worldW: number,
  worldH: number
): ViewBox {
  const target = clampView({ ...view, w: view.w / factor, h: view.h / factor }, worldW, worldH);
  // Where the anchor sat proportionally, before and after.
  const fx = (atX - view.x) / view.w;
  const fy = (atY - view.y) / view.h;
  return clampView(
    { ...target, x: atX - fx * target.w, y: atY - fy * target.h },
    worldW,
    worldH
  );
}

/** Move the view by a world-unit delta. */
export function panBy(view: ViewBox, dx: number, dy: number, worldW: number, worldH: number): ViewBox {
  return clampView({ ...view, x: view.x + dx, y: view.y + dy }, worldW, worldH);
}

/**
 * Frame a rectangle — a booth, or a company's several booths — with room
 * around it.
 *
 * `padding` is a multiple of the rectangle's size, so a small booth gets
 * plenty of context and a large one is not pushed off screen. Without the
 * surroundings this would just be a zoomed-in red box, which tells the reader
 * nothing about where to walk.
 */
export function frameRect(
  rect: { x: number; y: number; w: number; h: number },
  worldW: number,
  worldH: number,
  padding = 6
): ViewBox {
  const wanted = Math.max(rect.w, rect.h * (worldW / worldH)) * padding;
  const w = Math.min(worldW, Math.max(worldW / MAX_ZOOM, wanted));
  const h = w * (worldH / worldW);
  return clampView(
    { x: rect.x + rect.w / 2 - w / 2, y: rect.y + rect.h / 2 - h / 2, w, h },
    worldW,
    worldH
  );
}

/** The bounding box of several rectangles — a company holding two booths. */
export function boundsOf(
  rects: Array<{ x: number; y: number; w: number; h: number }>
): { x: number; y: number; w: number; h: number } | null {
  if (rects.length === 0) return null;
  const x1 = Math.min(...rects.map((r) => r.x));
  const y1 = Math.min(...rects.map((r) => r.y));
  const x2 = Math.max(...rects.map((r) => r.x + r.w));
  const y2 = Math.max(...rects.map((r) => r.y + r.h));
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

type Placed = { x: number; y: number; w: number; h: number; rotation?: number | null };

/**
 * The walk between two meetings, as a straight line from booth to booth.
 *
 * Edge to edge, not centre to centre: a line ending at the centre puts the
 * arrowhead on top of the number it is pointing at. Null when there is no gap
 * to draw, two booths side by side, where the two highlights already say it.
 *
 * A rotated booth is measured by the box around it, which is exact for the
 * quarter turns a floor plan uses.
 */
export function walkBetween(
  from: Placed,
  to: Placed
): { x1: number; y1: number; x2: number; y2: number } | null {
  const fx = from.x + from.w / 2, fy = from.y + from.h / 2;
  const tx = to.x + to.w / 2, ty = to.y + to.h / 2;
  const dx = tx - fx, dy = ty - fy;
  const len = Math.hypot(dx, dy);
  if (len === 0) return null;
  const leave = centreToEdge(from, dx / len, dy / len);
  const arrive = centreToEdge(to, dx / len, dy / len);
  if (leave + arrive >= len) return null;
  return {
    x1: fx + (dx / len) * leave,
    y1: fy + (dy / len) * leave,
    x2: tx - (dx / len) * arrive,
    y2: ty - (dy / len) * arrive,
  };
}

/** How far from a booth's centre its edge is, heading along (ux, uy). */
function centreToEdge(r: Placed, ux: number, uy: number): number {
  const a = ((r.rotation ?? 0) * Math.PI) / 180;
  const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  const halfW = (c * r.w + s * r.h) / 2;
  const halfH = (s * r.w + c * r.h) / 2;
  return Math.min(
    ux === 0 ? Infinity : halfW / Math.abs(ux),
    uy === 0 ? Infinity : halfH / Math.abs(uy)
  );
}

/**
 * For each meeting, the booth of the meeting before it that day: where the
 * walk to it starts.
 *
 * Only meetings count. Lunch between two blocks is not where someone walks
 * from; their last meeting is. Absent for the first meeting of a day, and when
 * the meeting before was in the same booth, as every meeting is for the
 * exhibitor hosting them: there is no walk to draw.
 *
 * Expects the agenda's own order, by day and then by time.
 */
export function previousMeetingBooths(
  items: Array<{
    id: string;
    dayKeyLocal: string;
    meetingAssignment?: { suiteNumber: number | null } | null;
  }>
): Map<string, number> {
  const out = new Map<string, number>();
  let day: string | null = null;
  let last: number | null = null;
  for (const item of items) {
    if (item.dayKeyLocal !== day) {
      day = item.dayKeyLocal;
      last = null;
    }
    const booth = item.meetingAssignment?.suiteNumber ?? null;
    if (booth === null) continue;
    if (last !== null && last !== booth) out.set(item.id, last);
    last = booth;
  }
  return out;
}

/** True when the view is showing the whole floor — i.e. Reset would do nothing. */
export function isFitted(view: ViewBox, worldW: number): boolean {
  return view.w >= worldW - 0.5;
}

/**
 * How far, in screen pixels, a finger may slide and still be tapping.
 *
 * A finger never lands perfectly still; touch screens report a pixel or two
 * of movement on an ordinary tap. Treating any movement as a drag meant a tap
 * on a booth panned the map by a pixel and selected nothing.
 */
export const TAP_SLOP_PX = 6;

/** True once a press has moved far enough from where it started to be a drag. */
export function isDrag(from: { x: number; y: number }, to: { x: number; y: number }): boolean {
  return Math.hypot(to.x - from.x, to.y - from.y) > TAP_SLOP_PX;
}
