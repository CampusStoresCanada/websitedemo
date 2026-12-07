import { describe, expect, it } from "vitest";
import { cropMarkRects, renderBadgeHtml, renderScheduleLabel } from "../render-html";
import {
  DEFAULT_BADGE_TEMPLATE_CONFIG_V1,
  backClearLineIn,
  lanyardHoleRects,
  normalizeBadgeTemplateConfig,
  normalizeLanyardHoles,
  type BadgePersonRecord,
  type BadgeTemplateConfigV1,
} from "../template";
import type { AgendaItem } from "@/lib/conference/entity-commerce";

/**
 * What the holder printer (Martini Vispak) asked of the print file, 2026-12-04.
 *
 * 1. Trim marks OUTSIDE the trim. Their print department crossed out the old
 *    L-brackets, which sat on the trim corner and ran into the card.
 * 2. Nothing on the back above the lanyard slots. Hector's sheet: 0.5" × 0.1875"
 *    slots, 0.25" from the top and sides, 0.25" clear below, so the back's
 *    printing starts 0.6875" below the trim.
 */

// Hector's sheet, as stored on the CSC 2027 template.
const HOLES = { widthIn: 0.5, heightIn: 0.1875, fromTopIn: 0.25, fromSideIn: 0.25, clearanceIn: 0.25 };

const withHoles = (
  holes: unknown = HOLES,
  back: BadgeTemplateConfigV1["back"] = DEFAULT_BADGE_TEMPLATE_CONFIG_V1.back
): BadgeTemplateConfigV1 =>
  normalizeBadgeTemplateConfig({
    ...DEFAULT_BADGE_TEMPLATE_CONFIG_V1,
    canvas: { ...DEFAULT_BADGE_TEMPLATE_CONFIG_V1.canvas, lanyardHoles: holes },
    back,
  });

const item = (n: number, day: string, date: string, name = `Session ${n}`): AgendaItem => ({
  id: `item-${day}-${n}`,
  name,
  kind: "session",
  venueName: "Vista Salon",
  dayName: day,
  date,
  startTime: `${String(8 + (n % 10)).padStart(2, "0")}:00`,
  endTime: null,
});

const DELEGATE: BadgePersonRecord = {
  id: "person-1",
  variantKey: null,
  variantName: null,
  displayName: "Kelly Example",
  firstName: "Kelly",
  lastName: "Example",
  roleTitle: null,
  organizationName: "Example University",
  logoUrl: null,
  qrPayload: "https://example.test/scan/abc123",
  qrImageDataUri: "data:image/svg+xml;base64,WFla",
  organizationSlug: "example-university",
  orgQrImageDataUri: null,
  latitude: null,
  longitude: null,
  city: null,
  province: null,
  organizationType: "Member",
  access: null,
  agenda: [],
};

const back = (template: BadgeTemplateConfigV1, agenda: AgendaItem[]) =>
  renderBadgeHtml({
    template,
    person: { ...DELEGATE, agenda },
    side: "back",
    venueAddress: "5875 Airport Road",
    onsiteContact: { name: "Carolyn Potter", phone: "(416) 807-8700" },
  });

/** The flow column's top, in CSS px, as the renderer placed it. */
const columnTopPx = (html: string): number => {
  const m = /<div class="back-block" style="left:[\d.]+px;top:([\d.]+)px;[^"]*">(?:<div class="bb-group")/.exec(html);
  if (!m) throw new Error("no flow column in the back");
  return Number(m[1]);
};

describe("trim marks sit outside the trim", () => {
  const canvas = DEFAULT_BADGE_TEMPLATE_CONFIG_V1.canvas;
  const marks = cropMarkRects({
    pageWidthIn: canvas.widthIn,
    pageHeightIn: canvas.heightIn,
    bleedIn: canvas.bleedIn,
  });
  const trim = {
    left: canvas.bleedIn,
    top: canvas.bleedIn,
    right: canvas.widthIn - canvas.bleedIn,
    bottom: canvas.heightIn - canvas.bleedIn,
  };

  it("draws two ticks per corner", () => {
    expect(marks).toHaveLength(8);
  });

  it("puts no ink inside the trim", () => {
    for (const m of marks) {
      const inside =
        m.leftIn < trim.right - 1e-6 &&
        m.leftIn + m.widthIn > trim.left + 1e-6 &&
        m.topIn < trim.bottom - 1e-6 &&
        m.topIn + m.heightIn > trim.top + 1e-6;
      // A tick may straddle a trim LINE (it is centred on it), but its length
      // runs away from the card, so it never reaches into the card's face.
      const runsAlongTrimLine = m.widthIn < 0.01 || m.heightIn < 0.01;
      if (inside) expect(runsAlongTrimLine).toBe(true);
      const xs = [m.leftIn, m.leftIn + m.widthIn];
      const ys = [m.topIn, m.topIn + m.heightIn];
      const pastSide = xs.every((x) => x <= trim.left + 0.01) || xs.every((x) => x >= trim.right - 0.01);
      const pastEnd = ys.every((y) => y <= trim.top + 0.01) || ys.every((y) => y >= trim.bottom - 0.01);
      expect(pastSide || pastEnd).toBe(true);
    }
  });

  it("stays on the page, with a gap before each corner", () => {
    for (const m of marks) {
      expect(m.leftIn).toBeGreaterThanOrEqual(-1e-9);
      expect(m.topIn).toBeGreaterThanOrEqual(-1e-9);
      expect(m.leftIn + m.widthIn).toBeLessThanOrEqual(canvas.widthIn + 1e-9);
      expect(m.topIn + m.heightIn).toBeLessThanOrEqual(canvas.heightIn + 1e-9);
    }
    const topLeftHorizontal = marks.find((m) => m.widthIn > m.heightIn && m.leftIn < trim.left && m.topIn < trim.top + 0.01);
    expect(topLeftHorizontal).toBeDefined();
    // 1/16" gap between the tick's end and the trim corner on a 1/8" bleed.
    expect(trim.left - (topLeftHorizontal!.leftIn + topLeftHorizontal!.widthIn)).toBeCloseTo(0.0625, 4);
  });

  it("draws none when there is no bleed to draw them in", () => {
    expect(cropMarkRects({ pageWidthIn: 3, pageHeightIn: 5, bleedIn: 0 })).toEqual([]);
  });
});

describe("the lanyard slots", () => {
  it("put the back's printing 0.6875in below the trim, per Hector's sheet", () => {
    const template = withHoles();
    const lineIn = backClearLineIn(template.canvas);
    expect(lineIn).not.toBeNull();
    expect(lineIn! - template.canvas.bleedIn).toBeCloseTo(0.6875, 6);
  });

  it("sit 0.25in in from each side and 0.25in down from the top", () => {
    const template = withHoles();
    const [left, right] = lanyardHoleRects(template.canvas);
    const bleed = template.canvas.bleedIn;
    expect(left.leftIn - bleed).toBeCloseTo(0.25, 6);
    expect(left.topIn - bleed).toBeCloseTo(0.25, 6);
    expect(template.canvas.widthIn - bleed - (right.leftIn + right.widthIn)).toBeCloseTo(0.25, 6);
  });

  it("are absent, not guessed, when the sheet is incomplete", () => {
    expect(normalizeLanyardHoles(null)).toBeNull();
    expect(normalizeLanyardHoles({ ...HOLES, heightIn: undefined })).toBeNull();
    expect(normalizeLanyardHoles({ ...HOLES, widthIn: 0 })).toBeNull();
    expect(normalizeLanyardHoles({ ...HOLES, fromTopIn: -1 })).toBeNull();
    expect(backClearLineIn(DEFAULT_BADGE_TEMPLATE_CONFIG_V1.canvas)).toBeNull();
  });
});

describe("the back's schedule", () => {
  const short = [item(1, "Tue, Feb 2", "2027-02-02"), item(2, "Tue, Feb 2", "2027-02-02")];

  it("starts below the slot line, not where the template put it", () => {
    const template = withHoles();
    const anchor = template.back.blocks.find((b) => b.flow)!;
    const clearPx = backClearLineIn(template.canvas)! * 96;
    // The stored block sits up in the slot zone; the print must not.
    expect((anchor.y / template.canvas.dpi) * 96).toBeLessThan(clearPx);
    expect(columnTopPx(back(template, short))).toBeCloseTo(clearPx, 3);
  });

  it("keeps the template's own place when there are no slots", () => {
    const template = DEFAULT_BADGE_TEMPLATE_CONFIG_V1;
    const anchor = template.back.blocks.find((b) => b.flow)!;
    expect(columnTopPx(back(template, short))).toBeCloseTo((anchor.y / template.canvas.dpi) * 96, 3);
  });

  it("prints CSC 2027's fullest delegate schedule whole", () => {
    // The CSC 2027 back as stored for print: QR and its caption dropped to make
    // room under the slot line (template v3, 2026-12-07).
    const stock = DEFAULT_BADGE_TEMPLATE_CONFIG_V1.back;
    const csc = withHoles(HOLES, {
      ...stock,
      qr: { ...stock.qr, y: 1273 },
      blocks: stock.blocks.map((b) =>
        b.flow
          ? { ...b, maxLines: 48 }
          : b.source === "qr_caption"
            ? { ...b, y: 1277, sizePt: 6.5, width: 540 }
            : b.source === "venue"
              ? { ...b, y: 1356, sizePt: 6, width: 540 }
              : b
      ),
    });
    // The shape of the fullest delegate on the list (an FCR CANCOLL pass):
    // 1 + 14 + 8 + 6 events, one name long enough to wrap.
    const agenda = [
      item(1, "Mon, Feb 1", "2027-02-01", "Meet & Greet Reception"),
      ...Array.from({ length: 13 }, (_, i) => item(i, "Tue, Feb 2", "2027-02-02")),
      item(13, "Tue, Feb 2", "2027-02-02", "Tuesday Evening Trade Show at the Mississauga Ballroom A&D with every exhibitor"),
      ...Array.from({ length: 8 }, (_, i) => item(i, "Wed, Feb 3", "2027-02-03")),
      ...Array.from({ length: 6 }, (_, i) => item(i, "Thu, Feb 4", "2027-02-04")),
    ];
    const html = back(csc, agenda);
    expect(html).not.toContain("more — see the full programme");
    expect(html.match(/class="bb-item"/g)).toHaveLength(29);
  });

  it("cuts an overlong schedule at the first row that does not fit, and says so", () => {
    const agenda = Array.from({ length: 80 }, (_, i) => item(i, `Day ${Math.floor(i / 20)}`, `2027-02-0${Math.floor(i / 20) + 1}`));
    const html = back(withHoles(), agenda);
    const more = /\+ (\d+) more — see the full programme/.exec(html);
    expect(more).not.toBeNull();
    const shown = html.match(/class="bb-item"/g)?.length ?? 0;
    expect(shown + Number(more![1])).toBeGreaterThanOrEqual(80);
    // What prints is the HEAD of the schedule, in order, with no gaps.
    const ids = [...html.matchAll(/Session (\d+)/g)].map((m) => Number(m[1]));
    expect(ids).toEqual(agenda.slice(0, ids.length).map((a) => Number(a.name.split(" ")[1])));
  });
});

describe("the desk's schedule sticker", () => {
  it("is never sized into the lanyard slots", () => {
    const agenda = Array.from({ length: 40 }, (_, i) => item(i, `Day ${Math.floor(i / 10)}`, `2027-02-0${Math.floor(i / 10) + 1}`));
    const person = { ...DELEGATE, agenda };
    const free = renderScheduleLabel({ template: DEFAULT_BADGE_TEMPLATE_CONFIG_V1, person, widthMm: 62 });
    const punched = renderScheduleLabel({ template: withHoles(), person, widthMm: 62 });
    // Same schedule, less room on a punched card: the sticker must come out shorter.
    expect(punched.heightMm).toBeLessThan(free.heightMm);
    const template = withHoles();
    const anchor = template.back.blocks.find((b) => b.flow)!;
    const roomMm =
      ((template.back.qr.y - Math.max(anchor.y, backClearLineIn(template.canvas)! * template.canvas.dpi)) /
        template.canvas.dpi) *
      25.4;
    expect(punched.heightMm).toBeLessThanOrEqual(Math.ceil(roomMm));
  });
});
