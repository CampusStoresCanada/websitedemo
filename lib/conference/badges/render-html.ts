import type { AccessSummary } from "@/lib/conference/entity-commerce";
import {
  type BadgeBackBlock,
  type BadgeFreeTextLayer,
  type BadgeImageLayer,
  type BadgeLogoBindingKey,
  type BadgePersonRecord,
  type BadgeShapeLayer,
  type BadgeSlotText,
  type BadgeTemplateConfigV1,
  type BadgeTextBindingKey,
  type LogoContentBox,
  backClearLineIn,
  resolveBadgeVariant,
} from "@/lib/conference/badges/template";
import {
  compactWhitespace,
  designPxFromPt,
  fitTextLayout,
  slotHeightDesignPx,
  type FittedTextLayout,
} from "@/lib/conference/badges/text-fit";

type RenderBadgeOptions = {
  template: BadgeTemplateConfigV1;
  /**
   * The registration type this badge is for — a `conference_entities.id`.
   * Optional: without it the badge falls back to the legacy role layout, which
   * is what every template did before layouts could vary by type.
   */
  variantKey?: string | null;
  person: BadgePersonRecord;
  side: "front" | "back";
  /** Conference-level, derived in resolveBadgeRun from the `venue` entities. */
  venueAddress?: string | null;
  /** Read from the designated contact's profile at print time, never baked in. */
  onsiteContact?: { name: string; phone: string } | null;
};

function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function mapboxStaticBackground(
  token: string | undefined,
  styleId: string,
  longitude: number | null,
  latitude: number | null,
  zoom: number,
  widthPx: number,
  heightPx: number
): string | null {
  if (!token) return null;
  const lng = longitude ?? -95;
  const lat = latitude ?? 56;
  const cleanedStyle = styleId.trim();
  const stylePath = cleanedStyle.startsWith("mapbox://styles/")
    ? cleanedStyle.replace("mapbox://styles/", "")
    : cleanedStyle
        .replace(/^https:\/\/api\.mapbox\.com\/styles\/v1\//, "")
        .replace(/\.html.*$/i, "")
        .replace(/\?.*$/, "");

  const maxSide = Math.max(widthPx, heightPx);
  const scale = maxSide > 1280 ? 1280 / maxSide : 1;
  const requestWidth = Math.max(320, Math.round(widthPx * scale));
  const requestHeight = Math.max(320, Math.round(heightPx * scale));

  // Mapbox burns its own credit line into the returned raster, bottom-right. On a
  // screen that is fine; on a 3.25x5.25in badge it lands INSIDE the trim area and
  // prints on the finished card. Suppressing it is supported by the Static Images
  // API, but Mapbox's terms only permit that when the attribution appears
  // elsewhere in the product -- so whoever turns this off owes an attribution
  // somewhere the attendee can see it (badge back, or the printed programme).
  return `https://api.mapbox.com/styles/v1/${stylePath}/static/${lng},${lat},${zoom},0/${requestWidth}x${requestHeight}?access_token=${encodeURIComponent(
    token
  )}&attribution=false&logo=false`;
}

function generatedFallbackBackground(tintHex: string): string {
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 976 1576'>
  <rect width='976' height='1576' fill='#faf7f7'/>
  <g opacity='0.12' fill='${tintHex}'>
    <circle cx='180' cy='280' r='140'/>
    <circle cx='760' cy='480' r='190'/>
    <circle cx='280' cy='980' r='170'/>
    <circle cx='700' cy='1220' r='150'/>
  </g>
  <g opacity='0.08' stroke='${tintHex}' stroke-width='10' fill='none'>
    <path d='M90 220 C230 120, 420 140, 560 230' />
    <path d='M240 880 C420 740, 640 760, 840 900' />
    <path d='M120 1340 C260 1220, 450 1240, 620 1360' />
  </g>
</svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function splitDisplayName(person: BadgePersonRecord): {
  firstName: string;
  lastName: string;
} {
  if (person.firstName || person.lastName) {
    return {
      firstName: person.firstName?.trim() || "",
      lastName: person.lastName?.trim() || "",
    };
  }
  const display = person.displayName?.trim() || "";
  // ⛔ Was `firstName: "ATTENDEE"`. Preflight (which splits the same name via
  // run.ts) returned "" and reported the badge clean, while this printed the
  // literal word ATTENDEE onto it — preflight validating a different answer
  // than the renderer produced, which is the whole bug class this pipeline was
  // supposed to have stopped having. An empty name is a preflight problem, not
  // something to paper over at render time.
  if (!display) return { firstName: "", lastName: "" };
  const parts = display.split(/\s+/);
  if (parts.length === 1) return { firstName: parts[0], lastName: "" };
  // Treat last token as surname and keep all remaining tokens in the first-name block
  // so compound given names can wrap when needed.
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

/**
 * ⛔ EXPORTED so the reprint label splits an organisation name the same way the
 * badge does. It did not, and printed "McMaster University" on one line where
 * the badge prints "MCMASTER" bold over "UNIVERSITY" light — a sticker that
 * looks nothing like the card it is joining.
 */
export function splitOrganizationSmart(orgName: string): { line1: string; line2: string } {
  const words = compactWhitespace(orgName).split(" ").filter(Boolean);
  if (words.length <= 1) return { line1: orgName, line2: "" };
  let bestIdx = 1;
  let bestMaxLen = Number.POSITIVE_INFINITY;
  for (let idx = 1; idx < words.length; idx += 1) {
    const l1 = words.slice(0, idx).join(" ");
    const l2 = words.slice(idx).join(" ");
    const maxLen = Math.max(l1.length, l2.length);
    if (maxLen < bestMaxLen) {
      bestMaxLen = maxLen;
      bestIdx = idx;
    }
  }
  return {
    line1: words.slice(0, bestIdx).join(" "),
    line2: words.slice(bestIdx).join(" "),
  };
}

function isFrontLayerVisible(front: BadgeTemplateConfigV1["front"], layerId: string): boolean {
  const settings = front.layerSettings?.[layerId as keyof typeof front.layerSettings];
  return settings?.visible !== false;
}

function resolveTextBindingValue(params: {
  binding: BadgeTextBindingKey;
  person: BadgePersonRecord;
  computed: {
    orgLine1: string;
    orgLine2: string;
    firstName: string;
    lastName: string;
    roleTitle: string;
  };
}): string {
  const { binding, person, computed } = params;
  switch (binding) {
    case "computed.org_line_1":
      return computed.orgLine1;
    case "computed.org_line_2":
      return computed.orgLine2;
    case "computed.first_name":
      return computed.firstName;
    case "computed.last_name":
      return computed.lastName;
    case "computed.role_title":
      return computed.roleTitle;
    case "person.display_name":
      return compactWhitespace(person.displayName || "");
    case "person.first_name":
      return compactWhitespace(person.firstName || "");
    case "person.last_name":
      return compactWhitespace(person.lastName || "");
    case "person.role_title":
      return compactWhitespace(person.roleTitle || "");
    case "person.organization_name":
      return compactWhitespace(person.organizationName || "");
    case "person.city":
      return compactWhitespace(person.city || "");
    case "person.province":
      return compactWhitespace(person.province || "");
    default:
      return "";
  }
}

function resolveLogoUrl(
  binding: BadgeLogoBindingKey,
  person: BadgePersonRecord,
  staticUrl: string | null | undefined
): string | null {
  if (binding === "none") return null;
  if (binding === "static_url") {
    const candidate = staticUrl?.trim() || "";
    return candidate.length > 0 ? candidate : null;
  }
  const personLogo = person.logoUrl?.trim() || "";
  return personLogo.length > 0 ? personLogo : null;
}

/**
 * Size and place a measured logo in its frame, centred on its content.
 *
 * In a circle the logo is scaled until its farthest real pixel sits just
 * inside the edge, so a round crest fills the circle and only a logo with
 * something in its corners is pulled in, and only as far as those corners
 * need. In a square frame its content box is contained. Pixel values are
 * relative to the frame.
 */
function placeLogo(params: {
  box: LogoContentBox;
  frameSize: number;
  circle: boolean;
  /** Share of the frame the content may reach, so it never touches the edge. */
  fill?: number;
}): { left: number; top: number; width: number; height: number } {
  const { box, frameSize, circle } = params;
  const fill = params.fill ?? 0.96;
  let imgW: number;
  if (circle && box.reach > 0) {
    imgW = (fill * frameSize) / (2 * box.reach);
  } else {
    const d = frameSize * fill;
    const contentW = Math.min(d, d * box.aspect);
    imgW = contentW / box.width;
  }
  const imgH = imgW / box.imageAspect;
  const centreX = box.left + box.width / 2;
  const centreY = box.top + box.height / 2;
  return {
    width: imgW,
    height: imgH,
    left: frameSize / 2 - centreX * imgW,
    top: frameSize / 2 - centreY * imgH,
  };
}

function renderTextBlock(params: {
  lines: string[];
  slot: BadgeSlotText;
  layout: FittedTextLayout;
  dpi: number;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}): string {
  const familyCss =
    params.slot.family === "primary"
      ? "var(--font-primary)"
      : params.slot.family === "secondary"
        ? "var(--font-secondary)"
        : "var(--font-slab)";

  const fontDesignPx = designPxFromPt(params.layout.sizePt, params.dpi);
  const fontPx = fontDesignPx * params.scaleX;
  const topDesignY = params.slot.baselineY - fontDesignPx * 0.8;
  const leftPx = (params.slot.x + params.offsetX) * params.scaleX;
  const topPx = (topDesignY + params.offsetY) * params.scaleY;
  const widthPx = params.slot.width * params.scaleX;
  const heightPx =
    slotHeightDesignPx(params.slot, params.dpi, {
      maxLines: params.lines.length,
      lineHeightEm: params.layout.lineHeightEm,
      fallbackPt: params.layout.sizePt,
    }) * params.scaleY;
  const linesHtml = params.lines
    .map(
      (line) =>
        `<div class="slot-text-line" style="font-size:${fontPx}px;letter-spacing:${params.layout.trackingEm}em;line-height:${params.layout.lineHeightEm};">${escapeHtml(
          line
        )}</div>`
    )
    .join("");
  return `<div class="slot-text" style="left:${leftPx}px;top:${topPx}px;width:${widthPx}px;height:${heightPx}px;font-family:${familyCss};font-weight:${params.slot.weight};">${linesHtml}</div>`;
}

function renderShapeLayer(params: {
  shape: BadgeShapeLayer;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}): string {
  const { shape, scaleX, scaleY, offsetX, offsetY } = params;
  const left = (shape.x + offsetX) * scaleX;
  const top = (shape.y + offsetY) * scaleY;
  const width = shape.width * scaleX;
  const height = shape.height * scaleY;
  const opacity = Number.isFinite(shape.opacity) ? shape.opacity : 1;
  const strokeWidth = Math.max(0, shape.strokeWidth * scaleX);
  const rotation = shape.rotationDeg ?? 0;

  if (shape.kind === "line") {
    return `<div class="shape-layer" style="left:${left}px;top:${top}px;width:${width}px;height:${Math.max(
      1,
      height
    )}px;opacity:${opacity};transform:rotate(${rotation}deg);transform-origin:top left;border-top:${strokeWidth}px solid ${escapeHtml(
      shape.strokeColor
    )};"></div>`;
  }

  const borderRadius =
    shape.kind === "circle"
      ? "9999px"
      : "0px";

  const fillCss = shape.fillColor ? `background:${escapeHtml(shape.fillColor)};` : "";
  return `<div class="shape-layer" style="left:${left}px;top:${top}px;width:${width}px;height:${height}px;opacity:${opacity};transform:rotate(${rotation}deg);transform-origin:top left;border:${strokeWidth}px solid ${escapeHtml(
    shape.strokeColor
  )};border-radius:${borderRadius};${fillCss}"></div>`;
}

function renderImageLayer(params: {
  image: BadgeImageLayer;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}): string {
  const { image, scaleX, scaleY, offsetX, offsetY } = params;
  if (!image.src || image.src.trim().length === 0) return "";
  const left = (image.x + offsetX) * scaleX;
  const top = (image.y + offsetY) * scaleY;
  const width = image.width * scaleX;
  const height = image.height * scaleY;
  const opacity = Number.isFinite(image.opacity) ? image.opacity : 1;
  const rotation = image.rotationDeg ?? 0;
  const fit = image.fit ?? "contain";
  const objectFit = fit === "fill" ? "fill" : fit === "cover" ? "cover" : "contain";
  return `<img class="image-layer" src="${escapeHtml(image.src)}" alt="" style="left:${left}px;top:${top}px;width:${width}px;height:${height}px;opacity:${opacity};transform:rotate(${rotation}deg);transform-origin:top left;object-fit:${objectFit};" />`;
}


/** "09:00" / "09:00:00" -> "9:00 AM". Anything else passes through unchanged. */
function formatClock(value: string | null): string {
  if (!value) return "";
  const match = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!match) return value.trim();
  const hour = Number(match[1]);
  if (!Number.isFinite(hour)) return value.trim();
  const suffix = hour < 12 ? "AM" : "PM";
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${match[2]} ${suffix}`;
}

/** What the badge admits its holder to, as display lines. Derived, never authored. */
function accessLines(access: AccessSummary | null): string[] {
  if (!access) return [];
  const lines: string[] = [];
  if (access.days.length) lines.push(access.days.join(" · "));
  if (access.mealsIncluded) lines.push("All meals included");
  if (access.meetingDay) lines.push(`Curated meetings — ${access.meetingDay}`);
  if (access.tradeShowDays.length) {
    lines.push(`Trade show — ${access.tradeShowDays.map((d) => d.name).join(", ")}`);
  }
  // Deliberately NOT listing access.events by name: the agenda block below
  // prints every one of them with its day and time. Naming them twice cost five
  // lines on a full delegate badge and pushed the schedule into the QR.
  if (access.events.length) {
    lines.push(
      access.events.length === 1
        ? "1 evening event — see schedule"
        : `${access.events.length} evening events — see schedule`
    );
  }
  return lines;
}

type BackRow = { html: string; text: string };

/** The derived rows of one block, plus its heading. No layout decisions here. */
function backBlockRows(params: {
  block: BadgeBackBlock;
  person: BadgePersonRecord;
  venueAddress: string | null;
  onsiteContact: { name: string; phone: string } | null;
}): { heading: string | null; rows: BackRow[] } {
  const { block, person, venueAddress, onsiteContact } = params;
  const rows: BackRow[] = [];
  const plain = (text: string, cls = "bb-row") =>
    rows.push({ html: `<div class="${cls}">${escapeHtml(text)}</div>`, text });

  if (block.source === "access_summary") {
    for (const line of accessLines(person.access)) plain(line);
  } else if (block.source === "agenda") {
    let currentDay = "";
    for (const item of person.agenda) {
      if (item.dayName && item.dayName !== currentDay) {
        currentDay = item.dayName;
        plain(currentDay, "bb-day");
      }
      const time = formatClock(item.startTime);
      const room = item.venueName
        ? `<span class="bb-room">${escapeHtml(item.venueName)}</span>`
        : "";
      rows.push({
        html: `<div class="bb-item"><span class="bb-time">${escapeHtml(
          time
        )}</span><span class="bb-name">${escapeHtml(item.name)}${room}</span></div>`,
        // The time sits in a fixed column; name and room share what is left.
        text: `${item.name} ${item.venueName ?? ""}`,
      });
    }
  } else if (block.source === "qr_caption") {
    // ⛔ INVARIANT CHROME — prints on every badge, blanks included.
    //
    // The text never varies by person or by registration type, so it belongs to
    // the card the way the logo plate does. That makes it something a company
    // blank CAN carry, which in turn means an on-site reprint only has to supply
    // the QR itself rather than re-printing a line already sitting there in
    // colour. One less thing on the sticker is one less thing to misalign.
    //
    // ⚠️ THIS REVERSES AN EARLIER FIX OF MINE, deliberately. I gated it on
    // `person.qrPayload` because a caption over empty space tells the holder a
    // code identifies them when none is there. That was right about a BADGE and
    // wrong about a BLANK: a blank is never handed to anybody before a sticker
    // goes on it, so the only moment the line is untrue is while the card is in
    // a box. Stephen's read — it does not change between varieties, so treat it
    // as a background layer — is the better one.
    //
    // ⛔ The gate survives for the one case it was really protecting: a badge for
    // a REAL PERSON whose QR failed to generate. That is a genuine defect and the
    // caption must not paper over it. A blank has no person at all, which is what
    // separates the two.
    const captionHasPerson = Boolean(person.firstName?.trim() || person.lastName?.trim());
    if (person.qrPayload || !captionHasPerson) {
      plain(
        block.text?.trim() ||
          "This code identifies your badge for check-in and scanning on site."
      );
    }
  } else if (block.source === "venue") {
    if (venueAddress) plain(venueAddress);
    if (onsiteContact) {
      plain(
        onsiteContact.name
          ? `On site: ${onsiteContact.name} · ${onsiteContact.phone}`
          : `On site: ${onsiteContact.phone}`
      );
    }
    if (block.text?.trim()) plain(block.text.trim());
  }

  return { heading: block.heading, rows };
}

function familyCssFor(family: BadgeBackBlock["family"]): string {
  return family === "primary"
    ? "var(--font-primary)"
    : family === "slab"
      ? "var(--font-slab)"
      : "var(--font-secondary)";
}

/**
 * The back's vertical rhythm, in em of the block's own size.
 *
 * ⛔ ONE set of numbers for the stylesheet AND the estimate below. The generator
 * cannot measure text, so it predicts each row's height from these; if the CSS
 * and the prediction drift apart, a full schedule either runs into the QR or is
 * cut short when it would have fitted.
 *
 * 📏 Tightened 2026-12-07 (line 1.25 → 1.12, day gap 0.55 → 0.35) when the lanyard
 * slots took the top 0.6875" of the back. The fullest delegate schedule (35 rows,
 * Full Conference) then had to fit about 0.5" less height at the same 5.9pt type.
 * Steve's worry was legibility on exactly those badges, so the type size stayed
 * and the air between rows gave.
 */
const BACK_LINE_HEIGHT = 1.12;
const BACK_HEAD_SIZE_EM = 0.86;
const BACK_HEAD_GAP_EM = 0.45;
const BACK_DAY_GAP_EM = 0.35;
const BACK_GROUP_GAP_EM = 0.9;
const BACK_MORE_GAP_EM = 0.3;
/** Width of the right-aligned time column, plus the gap after it. */
const BACK_TIME_COL_EM = 5.8;
const BACK_TIME_GAP_EM = 0.5;
/**
 * Average advance of a character in the schedule face, in em, for predicting
 * wraps. 📏 Gotham Book, 5.9pt, 2.75" column: "Tuesday Evening Trade Show ·
 * Mississauga Ballroom A&D" wraps and "Meeting Block 1 · Mississauga Ballroom
 * A&D" does not. 0.5 (the old figure) predicted neither wrap; 0.55 gets both.
 */
const BACK_CHAR_EM = 0.55;
/** Space kept between the bottom of the schedule and the QR below it. */
const BACK_FLOOR_GAP_IN = 0.06;

/**
 * How a back block reads: the schedule and access summary. ⛔ ONE copy, shared
 * by the printed badge and the desk's schedule sticker (renderScheduleLabel),
 * so a reprinted schedule reads exactly like the printed ones.
 */
const BACK_BLOCK_CSS = `
      .back-block {
        position: absolute;
        color: #14161a;
        line-height: ${BACK_LINE_HEIGHT};
      }
      /* Flow groups stack; the gap is what keeps a long access summary from
         touching the schedule heading below it. */
      .bb-group + .bb-group { margin-top: ${BACK_GROUP_GAP_EM}em; }
      .bb-head {
        font-weight: 700;
        letter-spacing: 0.09em;
        text-transform: uppercase;
        font-size: ${BACK_HEAD_SIZE_EM}em;
        margin-bottom: ${BACK_HEAD_GAP_EM}em;
      }
      .bb-day {
        font-weight: 700;
        margin-top: ${BACK_DAY_GAP_EM}em;
      }
      .bb-item {
        display: flex;
        gap: ${BACK_TIME_GAP_EM}em;
      }
      .bb-time {
        flex: 0 0 auto;
        width: ${BACK_TIME_COL_EM}em;
        text-align: right;
        font-variant-numeric: tabular-nums;
      }
      .bb-name { flex: 1 1 auto; }
      .bb-room { opacity: 0.62; }
      .bb-room::before { content: " · "; }
      .bb-more { font-style: italic; opacity: 0.75; margin-top: ${BACK_MORE_GAP_EM}em; }
      /* Operator wording (the QR caption, the venue's extra line) keeps the line
         breaks it was typed with. */
      .bb-row { white-space: pre-line; }`;

type FlowGroup = { block: BadgeBackBlock; heading: string | null; rows: BackRow[] };

/**
 * Which rows of the flow column print, and how tall the column comes out.
 *
 * Every number is a PREDICTION in design px (see the constants above): heading,
 * day gaps and wrapped rows all counted, because the old count of "one line per
 * row" left a 35-row schedule about two lines taller than it thought it was.
 *
 * Two limits, both optional: `availablePx`, the room the card actually has (top
 * of the column to whatever sits below it), and the operator's `maxLines` cap.
 *
 * ⛔ The first row that does not fit ends the column: it and everything after it
 * are dropped AND COUNTED, so the card says "+ N more". The old loop skipped a
 * long row and carried on, which could print Thursday's lunch with Thursday's
 * trade show missing above it. A schedule with a hole in it reads as complete.
 */
function layoutFlowColumn(params: {
  blocks: BadgeBackBlock[];
  person: BadgePersonRecord;
  venueAddress: string | null;
  onsiteContact: { name: string; phone: string } | null;
  dpi: number;
  availablePx: number;
}): { groups: FlowGroup[]; dropped: number; heightPx: number } {
  const { blocks, person, venueAddress, onsiteContact, dpi, availablePx } = params;
  const anchor = blocks[0];
  const lineCap = anchor?.maxLines && anchor.maxLines > 0 ? anchor.maxLines : Infinity;
  const anchorEm = anchor ? designPxFromPt(anchor.sizePt, dpi) : 0;
  const moreRowPx = anchorEm * (BACK_MORE_GAP_EM + BACK_LINE_HEIGHT);

  type Planned = { groupIndex: number; row: BackRow; px: number; lines: number; isDay: boolean };
  const planned: Planned[] = [];
  const groups: FlowGroup[] = [];
  const groupHeadPx: number[] = [];
  const groupHeadLines: number[] = [];

  for (const block of blocks) {
    const { heading, rows } = backBlockRows({ block, person, venueAddress, onsiteContact });
    if (rows.length === 0) continue;
    const em = designPxFromPt(block.sizePt, dpi);
    const lineH = em * BACK_LINE_HEIGHT;
    const fullChars = Math.max(12, Math.floor(anchor.width / (em * BACK_CHAR_EM)));
    const nameChars = Math.max(
      8,
      Math.floor((anchor.width - em * (BACK_TIME_COL_EM + BACK_TIME_GAP_EM)) / (em * BACK_CHAR_EM))
    );
    const groupIndex = groups.length;
    groups.push({ block, heading, rows: [] });
    let headPx = groupIndex > 0 ? em * BACK_GROUP_GAP_EM : 0;
    if (heading) headPx += em * BACK_HEAD_SIZE_EM * (BACK_LINE_HEIGHT + BACK_HEAD_GAP_EM);
    groupHeadPx.push(headPx);
    groupHeadLines.push(heading ? 1 : 0);
    for (const row of rows) {
      const isDay = row.html.includes('class="bb-day"');
      const isItem = row.html.includes('class="bb-item"');
      const chars = isItem ? nameChars : fullChars;
      const lines = Math.max(1, Math.ceil(row.text.length / chars));
      const px = lines * lineH + (isDay ? em * BACK_DAY_GAP_EM : 0);
      planned.push({ groupIndex, row, px, lines, isDay });
    }
  }

  // Fill in order until the first row that does not fit.
  const fill = (roomPx: number, roomLines: number): number => {
    let used = 0;
    let lines = 0;
    let kept = 0;
    const headCounted = new Set<number>();
    for (const item of planned) {
      let px = item.px;
      let ln = item.lines;
      if (!headCounted.has(item.groupIndex)) {
        px += groupHeadPx[item.groupIndex];
        ln += groupHeadLines[item.groupIndex];
      }
      if (used + px > roomPx || lines + ln > roomLines) break;
      headCounted.add(item.groupIndex);
      used += px;
      lines += ln;
      kept += 1;
    }
    return kept;
  };

  let kept = fill(availablePx, lineCap);
  if (kept < planned.length) {
    // Something is cut, so the "+ N more" line needs its own room too.
    kept = fill(availablePx - moreRowPx, lineCap - 1);
    // A day heading with none of its events under it is noise.
    while (kept > 0 && planned[kept - 1].isDay) kept -= 1;
  }

  let heightPx = 0;
  const seen = new Set<number>();
  for (const item of planned.slice(0, kept)) {
    if (!seen.has(item.groupIndex)) {
      seen.add(item.groupIndex);
      heightPx += groupHeadPx[item.groupIndex];
    }
    groups[item.groupIndex].rows.push(item.row);
    heightPx += item.px;
  }
  const dropped = planned.length - kept;
  if (dropped > 0) heightPx += moreRowPx;
  // A group whose rows were all cut still shows its heading only if it is the
  // column's first group: an orphan heading lower down says nothing.
  const shown = groups.filter((g, i) => g.rows.length > 0 || (i === 0 && g.heading));
  return { groups: shown, dropped, heightPx };
}

/**
 * Every back block, laid out.
 *
 * Flow blocks share one column so a type with a long agenda pushes down instead
 * of colliding with whatever sits below it. The column starts at the first flow
 * block's y, or at the lanyard-slot line if that is lower (`clearTopY`), and
 * runs down to `floorY` when the caller knows what sits below it. Rows beyond
 * that room are TRUNCATED AND COUNTED, never silently cut, because a badge
 * missing half an agenda looks exactly like one that never had it.
 *
 * Pinned blocks keep their own place, but never above the slot line either.
 */
function renderBackBlocks(params: {
  blocks: BadgeBackBlock[];
  person: BadgePersonRecord;
  venueAddress: string | null;
  onsiteContact: { name: string; phone: string } | null;
  dpi: number;
  scaleX: number;
  scaleY: number;
  /** Design px: nothing in a block starts above this. */
  clearTopY?: number | null;
  /** Design px: the flow column ends above this. */
  floorY?: number | null;
}): string {
  const { blocks, person, venueAddress, onsiteContact, dpi, scaleX, scaleY } = params;
  const clearTop = params.clearTopY ?? -Infinity;
  const flow = blocks.filter((b) => b.flow);
  const pinned = blocks.filter((b) => !b.flow);
  const out: string[] = [];

  const renderOne = (block: BadgeBackBlock, rows: BackRow[], heading: string | null) => {
    const sizePx = designPxFromPt(block.sizePt, dpi) * scaleX;
    const head = heading ? `<div class="bb-head">${escapeHtml(heading)}</div>` : "";
    return `<div class="bb-group" style="font-family:${familyCssFor(
      block.family
    )};font-size:${sizePx}px;">${head}${rows.map((r) => r.html).join("")}</div>`;
  };

  if (flow.length > 0) {
    const anchor = flow[0];
    const top = Math.max(anchor.y, clearTop);
    const floor = params.floorY ?? null;
    const { groups, dropped } = layoutFlowColumn({
      blocks: flow,
      person,
      venueAddress,
      onsiteContact,
      dpi,
      availablePx: floor === null ? Infinity : Math.max(0, floor - top),
    });
    const html = groups.map((g) => renderOne(g.block, g.rows, g.heading));
    if (dropped > 0) {
      html.push(`<div class="bb-more">+ ${dropped} more — see the full programme</div>`);
    }
    out.push(
      `<div class="back-block" style="left:${anchor.x * scaleX}px;top:${
        top * scaleY
      }px;width:${anchor.width * scaleX}px;font-size:${
        designPxFromPt(anchor.sizePt, dpi) * scaleX
      }px;">${html.join("")}</div>`
    );
  }

  for (const block of pinned) {
    const { heading, rows } = backBlockRows({ block, person, venueAddress, onsiteContact });
    if (rows.length === 0) continue;
    out.push(
      `<div class="back-block" style="left:${block.x * scaleX}px;top:${
        Math.max(block.y, clearTop) * scaleY
      }px;width:${block.width * scaleX}px;">${renderOne(block, rows, heading)}</div>`
    );
  }

  return out.join("");
}

/**
 * Where the back's flow column must stop: just above the first thing below its
 * top (the QR, or a pinned block such as the QR caption), less a small gap.
 * Null when nothing sits below it.
 */
function backFlowFloorY(back: BadgeTemplateConfigV1["back"], topY: number, dpi: number): number | null {
  const below = [
    back.qr.y,
    ...(back.blocks ?? []).filter((b) => !b.flow).map((b) => b.y),
  ].filter((y) => Number.isFinite(y) && y > topY);
  if (below.length === 0) return null;
  return Math.min(...below) - BACK_FLOOR_GAP_IN * dpi;
}

function renderFreeTextLayer(params: {
  textLayer: BadgeFreeTextLayer;
  dpi: number;
  scaleX: number;
  scaleY: number;
  offsetX: number;
  offsetY: number;
}): string {
  const { textLayer, dpi, scaleX, scaleY, offsetX, offsetY } = params;
  const familyCss =
    textLayer.family === "primary"
      ? "var(--font-primary)"
      : textLayer.family === "secondary"
        ? "var(--font-secondary)"
        : "var(--font-slab)";
  const text = escapeHtml(textLayer.text ?? "");
  const left = (textLayer.x + offsetX) * scaleX;
  const top = (textLayer.y + offsetY) * scaleY;
  const width = textLayer.width * scaleX;
  const sizePx = designPxFromPt(textLayer.sizePt, dpi) * scaleX;
  const lineHeight = textLayer.lineHeight ?? 1.2;
  const opacity = Number.isFinite(textLayer.opacity) ? textLayer.opacity : 1;
  const rotation = textLayer.rotationDeg ?? 0;
  return `<div class="slot-text" style="left:${left}px;top:${top}px;width:${width}px;font-family:${familyCss};font-weight:${textLayer.weight};font-size:${sizePx}px;line-height:${lineHeight};opacity:${opacity};transform:rotate(${rotation}deg);transform-origin:top left;white-space:pre-wrap;">${text}</div>`;
}

/**
 * Trim marks, drawn OUTSIDE the trim in the bleed and pointing away from the card.
 *
 * ⛔ They used to be L-brackets whose corner sat ON the trim corner with both arms
 * running INTO the card. Martini Vispak's print department crossed that out on a
 * printed sample (2026-12-04, "corrections for print"): any drift in the cut leaves
 * a black line on a finished badge. Their ticked version is the standard one: at
 * each corner a short tick on the trim line, out in the bleed, with a gap before
 * the corner so the cut never touches ink.
 *
 * Gap and tick each take half the bleed, which is what the ticked sample measured
 * on a 1/8" bleed. No bleed means nowhere outside the trim to draw, so no marks.
 */
export function cropMarkRects(params: {
  pageWidthIn: number;
  pageHeightIn: number;
  bleedIn: number;
}): Array<{ leftIn: number; topIn: number; widthIn: number; heightIn: number }> {
  const { pageWidthIn, pageHeightIn, bleedIn } = params;
  if (!(bleedIn > 0)) return [];
  const gapIn = bleedIn / 2;
  const tickIn = bleedIn - gapIn;
  // A hairline centred on the trim line rather than hanging off one side of it.
  const stroke = 0.5 / 72;
  const half = stroke / 2;
  const trimLeft = bleedIn;
  const trimTop = bleedIn;
  const trimRight = Math.max(trimLeft, pageWidthIn - bleedIn);
  const trimBottom = Math.max(trimTop, pageHeightIn - bleedIn);
  const rects: Array<{ leftIn: number; topIn: number; widthIn: number; heightIn: number }> = [];
  for (const x of [trimLeft, trimRight]) {
    for (const y of [trimTop, trimBottom]) {
      const outwardX = x === trimLeft ? -1 : 1;
      const outwardY = y === trimTop ? -1 : 1;
      // Horizontal tick: on the trim's y, out past the trim's x.
      rects.push({
        leftIn: outwardX < 0 ? x - gapIn - tickIn : x + gapIn,
        topIn: y - half,
        widthIn: tickIn,
        heightIn: stroke,
      });
      // Vertical tick: on the trim's x, out past the trim's y.
      rects.push({
        leftIn: x - half,
        topIn: outwardY < 0 ? y - gapIn - tickIn : y + gapIn,
        widthIn: stroke,
        heightIn: tickIn,
      });
    }
  }
  return rects;
}

function renderCropMarks(params: { pageWidthIn: number; pageHeightIn: number; bleedIn: number }): string {
  const r = (n: number) => Number(n.toFixed(5));
  return cropMarkRects(params)
    .map(
      (m) =>
        `<div class="crop-mark" style="left:${r(m.leftIn)}in;top:${r(m.topIn)}in;width:${r(
          m.widthIn
        )}in;height:${r(m.heightIn)}in;"></div>`
    )
    .join("");
}

export function renderBadgeHtml(options: RenderBadgeOptions): string {
  const { template, person, side } = options;
  // One resolution point for "what does this person's badge look like" — see
  // resolveBadgeVariant. Registration type wins, legacy role is the fallback.
  const {
    front,
    back,
    theme: roleTheme,
    resolvedKey,
  } = resolveBadgeVariant(template, { variantKey: options.variantKey });
  const { firstName, lastName } = splitDisplayName(person);
  const orgName = compactWhitespace(person.organizationName || "");
  const orgSplit = splitOrganizationSmart(orgName.toUpperCase());

  const computedFirst = front.firstName.allCaps ? firstName.toUpperCase() : firstName;
  const computedLast = front.lastName.allCaps ? lastName.toUpperCase() : lastName;
  const computedRoleText = compactWhitespace(person.roleTitle || "");
  const bindingValues = {
    organizationLine1: resolveTextBindingValue({
      binding: front.bindings.organizationLine1,
      person,
      computed: {
        orgLine1: orgSplit.line1,
        orgLine2: orgSplit.line2,
        firstName: computedFirst,
        lastName: computedLast,
        roleTitle: computedRoleText,
      },
    }),
    organizationLine2: resolveTextBindingValue({
      binding: front.bindings.organizationLine2,
      person,
      computed: {
        orgLine1: orgSplit.line1,
        orgLine2: orgSplit.line2,
        firstName: computedFirst,
        lastName: computedLast,
        roleTitle: computedRoleText,
      },
    }),
    firstName: resolveTextBindingValue({
      binding: front.bindings.firstName,
      person,
      computed: {
        orgLine1: orgSplit.line1,
        orgLine2: orgSplit.line2,
        firstName: computedFirst,
        lastName: computedLast,
        roleTitle: computedRoleText,
      },
    }),
    lastName: resolveTextBindingValue({
      binding: front.bindings.lastName,
      person,
      computed: {
        orgLine1: orgSplit.line1,
        orgLine2: orgSplit.line2,
        firstName: computedFirst,
        lastName: computedLast,
        roleTitle: computedRoleText,
      },
    }),
    title: resolveTextBindingValue({
      binding: front.bindings.title,
      person,
      computed: {
        orgLine1: orgSplit.line1,
        orgLine2: orgSplit.line2,
        firstName: computedFirst,
        lastName: computedLast,
        roleTitle: computedRoleText,
      },
    }),
  };
  const logoUrl = resolveLogoUrl(
    front.bindings.logo,
    person,
    front.logo.staticUrl
  );

  // widthIn/heightIn are total physical output dimensions and already include bleed.
  const pageWidthIn = template.canvas.widthIn;
  const pageHeightIn = template.canvas.heightIn;
  const cssWidthPx = pageWidthIn * 96;
  const cssHeightPx = pageHeightIn * 96;
  const designWidthPx = pageWidthIn * template.canvas.dpi;
  const designHeightPx = pageHeightIn * template.canvas.dpi;
  const scaleX = cssWidthPx / designWidthPx;
  const scaleY = cssHeightPx / designHeightPx;
  const frontOffsetX = front.offsetX ?? 0;
  const frontOffsetY = front.offsetY ?? 0;
  const cropMarksHtml = renderCropMarks({
    pageWidthIn,
    pageHeightIn,
    bleedIn: template.canvas.bleedIn,
  });

  const orgLayout1 = fitTextLayout(
    bindingValues.organizationLine1 || " ",
    front.organizationLine1,
    template.canvas.dpi,
    { maxLines: front.organizationLine1.maxLines ?? 1 }
  );
  const orgLayout2 = fitTextLayout(
    bindingValues.organizationLine2 || " ",
    front.organizationLine2,
    template.canvas.dpi,
    { maxLines: front.organizationLine2.maxLines ?? 1 }
  );
  // ⛔ Was `|| "ATTENDEE"`, the SAME bug the note on splitDisplayName above says
  // was killed — it had simply moved one function over. fitTextLayout does not
  // just measure, it returns the lines that print (see `lines: firstLayout.lines`
  // below), so a badge with no first name printed the literal word ATTENDEE
  // across its name block. It survived because every real badge has a name and
  // preflight blocks the ones that do not; blanks, which have no name BY
  // DESIGN, printed 152 cards reading ATTENDEE. A space, matching lastName:
  // fit against something non-empty, print nothing.
  const firstLayout = fitTextLayout(bindingValues.firstName || " ", front.firstName, template.canvas.dpi, {
    maxLines: 1,
    lineHeightEm: 1.0,
  });
  /**
   * ⛔ A LAST NAME SHRINKS BEFORE IT WRAPS, AND A WRAP MOVES THE TITLE.
   *
   * The title sits at a fixed baseline one line below the last name. Fitting
   * the last name with two lines allowed broke a two-word surname at full size
   * ("Test Full / Conference" at 29pt) and printed its second line on top of
   * the title. So: one line, shrinking to the slot's minimum. Only a name that
   * cannot fit on one line even then wraps, at the minimum size, and the title
   * moves down by exactly the extra line.
   */
  const lastMaxLines = front.lastName.maxLines ?? 2;
  const lastOneLine = fitTextLayout(bindingValues.lastName || " ", front.lastName, template.canvas.dpi, {
    maxLines: 1,
    lineHeightEm: 1.02,
  });
  const lastLayout =
    lastOneLine.overflowed && lastMaxLines > 1
      ? fitTextLayout(
          bindingValues.lastName || " ",
          { ...front.lastName, defaultPt: front.lastName.minPt },
          template.canvas.dpi,
          { maxLines: lastMaxLines, lineHeightEm: 1.02 }
        )
      : lastOneLine;
  const lastExtraPx =
    (lastLayout.lines.length - 1) *
    designPxFromPt(lastLayout.sizePt, template.canvas.dpi) *
    lastLayout.lineHeightEm;
  const titleSlot =
    lastExtraPx > 0 ? { ...front.title, baselineY: front.title.baselineY + lastExtraPx } : front.title;
  const titleLayout = fitTextLayout(bindingValues.title, titleSlot, template.canvas.dpi, {
    maxLines: front.title.maxLines ?? 3,
    lineHeightEm: front.title.lineHeight ?? 1.15,
  });
  /**
   * ⛔ A ONE-LINE ORGANISATION NAME IS CENTRED ON THE LOGO.
   *
   * Two lines are a bold line above a light one, and together they optically
   * balance the disc beside them. Drop the second line and the first would stay
   * on the upper baseline — one line hanging at the top of a space built for
   * two, with the disc beside it reading bottom-heavy. Stephen: "If there aren't
   * two lines it is one bold line that is centered to the center of the logo."
   *
   * ⛔ This CANNOT live in the layout editor. It depends on the CONTENT of the
   * badge being printed, not on the template: a one-line org and a two-line org
   * share one set of coordinates and must resolve differently at render time.
   * That is the whole reason this rule is code and the rail is config.
   *
   * ⛔ Derived from renderTextBlock's OWN box model, not from a cap-height
   * constant. My first attempt used "a cap is 0.7em" and landed 7.5px (0.6mm)
   * low, because that ratio is a property of the typeface, not a fact — and a
   * number tuned until a render looks right is the hand-crafting this work has
   * already been pulled up for once.
   *
   * renderTextBlock draws the box at `baselineY - em*0.8` with height `em*lh`.
   * Setting that box's centre to the logo's centre and solving for baselineY
   * needs no font metric and stays correct if the typeface changes:
   *
   *   top + height/2 = logoCentre
   *   (baselineY - 0.8em) + (em*lh)/2 = logoCentre
   *   baselineY = logoCentre + 0.8em - (em*lh)/2
   */
  const orgIsSingleLine = !(bindingValues.organizationLine2 ?? "").trim();
  const orgSlot1 = orgIsSingleLine
    ? {
        ...front.organizationLine1,
        baselineY: (() => {
          const em = designPxFromPt(orgLayout1.sizePt, template.canvas.dpi);
          const lh = orgLayout1.lineHeightEm;
          return front.logo.y + front.logo.diameter / 2 + em * 0.8 - (em * lh) / 2;
        })(),
        weight: Math.max(front.organizationLine1.weight, 700),
      }
    : front.organizationLine1;

  const overflowFields: string[] = [];
  if (orgLayout1.overflowed) overflowFields.push("organizationLine1");
  if (orgLayout2.overflowed) overflowFields.push("organizationLine2");
  if (firstLayout.overflowed) overflowFields.push("firstName");
  if (lastLayout.overflowed) overflowFields.push("lastName");
  if (titleLayout.overflowed) overflowFields.push("title");

  // Generated locally in document.ts and inlined. The old path fetched every
  // badge's code from api.qrserver.com, which handed a third party an
  // identifier for every attendee and made printing depend on their uptime.
  //
  // ⛔ Empty payload → NO QR, and in particular no fetch. A blank badge has no
  // person and therefore no token, and both branches below would otherwise
  // misfire on it: the fallback would ask a third party to encode the empty
  // string, printing a scannable code that resolves to nothing. A card with no
  // code on it reads as "not issued yet", which is what a blank is.
  const qrUrl =
    person.qrImageDataUri ??
    (person.qrPayload
      ? `https://api.qrserver.com/v1/create-qr-code/?size=512x512&data=${encodeURIComponent(
          person.qrPayload
        )}`
      : null);

  const frontMapBg = mapboxStaticBackground(
    process.env.NEXT_PUBLIC_MAPBOX_TOKEN,
    template.mapbox.styleId,
    person.longitude,
    person.latitude,
    template.mapbox.defaultZoom,
    Math.round(designWidthPx),
    Math.round(designHeightPx)
  );

  const finalBackgroundUrl =
    side === "front"
      ? frontMapBg || generatedFallbackBackground(roleTheme.mapTintColor)
      : roleTheme.backBackgroundUrl;
  const overlayUrl = side === "front" ? roleTheme.frontOverlayUrl : null;

  if (side === "back") {
    const renderedBackShapes = (back.shapes ?? [])
      .map((shape) =>
        renderShapeLayer({
          shape,
          scaleX,
          scaleY,
          offsetX: 0,
          offsetY: 0,
        })
      )
      .join("");
    const renderedBackImages = (back.images ?? [])
      .map((image) =>
        renderImageLayer({
          image,
          scaleX,
          scaleY,
          offsetX: 0,
          offsetY: 0,
        })
      )
      .join("");
    // The lanyard slots go through the card; the back's blocks start below them.
    const clearLineIn = backClearLineIn(template.canvas);
    const backClearTopY = clearLineIn === null ? null : clearLineIn * template.canvas.dpi;
    const firstFlow = (back.blocks ?? []).find((b) => b.flow);
    const backFlowTopY = Math.max(firstFlow?.y ?? 0, backClearTopY ?? -Infinity);
    const renderedBackText = (back.textLayers ?? [])
      .map((textLayer) =>
        renderFreeTextLayer({
          textLayer,
          dpi: template.canvas.dpi,
          scaleX,
          scaleY,
          offsetX: 0,
          offsetY: 0,
        })
      )
      .join("");
    return `
<article class="badge variant-${resolvedKey}">
  ${cropMarksHtml}
  <div class="badge-canvas">
    ${finalBackgroundUrl ? `<img class="badge-bg" src="${escapeHtml(finalBackgroundUrl)}" alt="" />` : ""}
    ${overlayUrl ? `<img class="badge-overlay" src="${escapeHtml(overlayUrl)}" alt="" />` : ""}
    ${renderedBackShapes}
    ${renderedBackImages}
    ${renderedBackText}
    ${qrUrl ? `<img class="qr" src="${qrUrl}" alt="Badge QR code" style="left:${back.qr.x * scaleX}px;top:${back.qr.y * scaleY}px;width:${back.qr.size * scaleX}px;height:${back.qr.size * scaleY}px;" />` : ""}
    ${renderBackBlocks({
      blocks: back.blocks ?? [],
      person,
      venueAddress: options.venueAddress ?? null,
      onsiteContact: options.onsiteContact ?? null,
      dpi: template.canvas.dpi,
      scaleX,
      scaleY,
      clearTopY: backClearTopY,
      floorY: backFlowFloorY(back, backFlowTopY, template.canvas.dpi),
    })}
    ${frontMapBg ? `<div class="map-credit">© Mapbox © OpenStreetMap</div>` : ""}
  </div>
</article>`;
  }

  const frontLayerHtml = new Map<string, string>();
  frontLayerHtml.set(
    "role_visuals",
    `<div class="map-tint" style="background:${escapeHtml(roleTheme.mapTintColor)};opacity:${roleTheme.mapTintOpacity};"></div>${
      overlayUrl ? `<img class="badge-overlay" src="${escapeHtml(overlayUrl)}" alt="" />` : ""
    }`
  );

  // ⛔ The FRONT QR is the ORGANISATION's public listing code, not the person's
  // badge token. The two codes are deliberately different and deliberately on
  // different faces: the front faces outward and can be scanned in passing, so
  // it may only reach a public page built from opted-in listing data. The
  // person's token lives on the back, where showing it is a deliberate act.
  // Nothing renders when the org has no public code — a floating QR over the
  // map with no plate behind it is worse than no QR.
  frontLayerHtml.set(
    "front_qr",
    person.orgQrImageDataUri
      ? `<img class="qr" src="${person.orgQrImageDataUri}" alt="${escapeHtml(
          person.organizationName ?? "Exhibitor"
        )} directory listing" style="left:${(front.qr.x + frontOffsetX) * scaleX}px;top:${
          (front.qr.y + frontOffsetY) * scaleY
        }px;width:${front.qr.size * scaleX}px;height:${front.qr.size * scaleY}px;" />`
      : ""
  );

  // A measured logo is placed so its content is as large as the frame allows
  // without clipping; the person's own logo only, since a static URL is
  // template art and was sized when it was drawn.
  const renderLogoImage = (url: string): string => {
    const circle = front.logo.shape === "circle";
    const fit = front.bindings.logo === "static_url" ? null : person.logoFit ?? null;
    if (!fit) {
      return `<img class="org-logo ${circle ? "circle safe" : ""}" src="${escapeHtml(url)}" alt="" />`;
    }
    if (fit.photo) {
      return `<img class="org-logo photo ${circle ? "circle" : ""}" src="${escapeHtml(url)}" alt="" />`;
    }
    const frame = front.logo.diameter * scaleX;
    const at = placeLogo({ box: fit, frameSize: frame, circle });
    return `<img class="org-logo fitted" src="${escapeHtml(url)}" alt="" style="left:${at.left}px;top:${at.top}px;width:${at.width}px;height:${at.height}px;" />`;
  };

  frontLayerHtml.set(
    "logo",
    `<div class="org-logo-shell ${front.logo.shape === "circle" ? "circle" : ""}" style="left:${
      (front.logo.x + frontOffsetX) * scaleX
    }px;top:${(front.logo.y + frontOffsetY) * scaleY}px;width:${
      front.logo.diameter * scaleX
    }px;height:${front.logo.diameter * scaleY}px;">${
      logoUrl ? renderLogoImage(logoUrl) : ""
    }</div>`
  );

  frontLayerHtml.set(
    "organizationLine1",
    bindingValues.organizationLine1
      ? renderTextBlock({
          lines: [bindingValues.organizationLine1],
          slot: orgSlot1,
          layout: orgLayout1,
          dpi: template.canvas.dpi,
          scaleX,
          scaleY,
          offsetX: frontOffsetX,
          offsetY: frontOffsetY,
        })
      : ""
  );

  frontLayerHtml.set(
    "organizationLine2",
    bindingValues.organizationLine2
      ? renderTextBlock({
          lines: [bindingValues.organizationLine2],
          slot: front.organizationLine2,
          layout: orgLayout2,
          dpi: template.canvas.dpi,
          scaleX,
          scaleY,
          offsetX: frontOffsetX,
          offsetY: frontOffsetY,
        })
      : ""
  );

  frontLayerHtml.set(
    "firstName",
    renderTextBlock({
      lines: firstLayout.lines,
      slot: front.firstName,
      layout: firstLayout,
      dpi: template.canvas.dpi,
      scaleX,
      scaleY,
      offsetX: frontOffsetX,
      offsetY: frontOffsetY,
    })
  );

  frontLayerHtml.set(
    "lastName",
    bindingValues.lastName
      ? renderTextBlock({
          lines: lastLayout.lines,
          slot: front.lastName,
          layout: lastLayout,
          dpi: template.canvas.dpi,
          scaleX,
          scaleY,
          offsetX: frontOffsetX,
          offsetY: frontOffsetY,
        })
      : ""
  );

  frontLayerHtml.set(
    "title",
    bindingValues.title
      ? renderTextBlock({
          lines: titleLayout.lines,
          slot: titleSlot,
          layout: titleLayout,
          dpi: template.canvas.dpi,
          scaleX,
          scaleY,
          offsetX: frontOffsetX,
          offsetY: frontOffsetY,
        })
      : ""
  );

  for (const shape of front.shapes ?? []) {
    frontLayerHtml.set(
      `shape:${shape.id}`,
      renderShapeLayer({
        shape,
        scaleX,
        scaleY,
        offsetX: frontOffsetX,
        offsetY: frontOffsetY,
      })
    );
  }
  for (const image of front.images ?? []) {
    frontLayerHtml.set(
      `image:${image.id}`,
      renderImageLayer({
        image,
        scaleX,
        scaleY,
        offsetX: frontOffsetX,
        offsetY: frontOffsetY,
      })
    );
  }
  for (const textLayer of front.textLayers ?? []) {
    frontLayerHtml.set(
      `text:${textLayer.id}`,
      renderFreeTextLayer({
        textLayer,
        dpi: template.canvas.dpi,
        scaleX,
        scaleY,
        offsetX: frontOffsetX,
        offsetY: frontOffsetY,
      })
    );
  }

  const frontLayerOrder = front.layerOrder ?? [];
  const renderedFrontLayers = frontLayerOrder
    .map((layerId) =>
      isFrontLayerVisible(front, layerId) ? frontLayerHtml.get(layerId) ?? "" : ""
    )
    .join("");

  return `
<article class="badge variant-${resolvedKey}">
  ${cropMarksHtml}
  <div class="badge-canvas">
    ${finalBackgroundUrl ? `<img class="badge-bg" src="${escapeHtml(finalBackgroundUrl)}" alt="" />` : ""}
    ${renderedFrontLayers}
  </div>
</article>`;
}

export function renderJobDocumentHtml(params: {
  title: string;
  template: BadgeTemplateConfigV1;
  people: BadgePersonRecord[];
  includeBack: boolean;
  venueAddress?: string | null;
  onsiteContact?: { name: string; phone: string } | null;
}): string {
  const pages = params.people.flatMap((person) => {
    // The badge's layout is its registration type. No role, no person kind.
    const variantKey = person.variantKey;
    const front = renderBadgeHtml({
      template: params.template,
      variantKey,
      person,
      side: "front",
      venueAddress: params.venueAddress ?? null,
      onsiteContact: params.onsiteContact ?? null,
    });
    if (!params.includeBack) return [front];
    const back = renderBadgeHtml({
      template: params.template,
      variantKey,
      person,
      side: "back",
      venueAddress: params.venueAddress ?? null,
      onsiteContact: params.onsiteContact ?? null,
    });
    return [front, back];
  });

  const pageWidthIn = params.template.canvas.widthIn;
  const pageHeightIn = params.template.canvas.heightIn;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width,initial-scale=1" />
    <link rel="stylesheet" href="https://use.typekit.net/uxh8ckq.css" />
    <title>${escapeHtml(params.title)}</title>
    <style>
      @page { size: ${pageWidthIn}in ${pageHeightIn}in; margin: 0; }
      /* ⛔ Chrome DROPS background colours and images when printing unless this
         is set. Everything that makes a badge a badge is a background here: the
         map photo, the tint layer, the overlay artwork, and the crop marks
         (which are background-coloured divs). Without it the PDF comes out as
         text on white with no trim guides — and nothing in the HTML preview
         hints at it, because on screen they all render fine. */
      *, *::before, *::after {
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      html, body { margin: 0; padding: 0; background: #f5f5f5; }
      body {
        --font-primary: ${params.template.fonts.primary};
        --font-secondary: ${params.template.fonts.secondary};
        --font-slab: ${params.template.fonts.slab};
        font-family: var(--font-secondary);
      }
      .sheet { display: flex; flex-wrap: wrap; gap: 12px; padding: 12px; justify-content: center; }
      .badge {
        width: ${pageWidthIn}in;
        height: ${pageHeightIn}in;
        position: relative;
        background: #fff;
        overflow: hidden;
        box-shadow: 0 1px 4px rgba(0,0,0,0.12);
        page-break-after: always;
      }
      .crop-mark {
        position: absolute;
        background: #111;
        z-index: 30;
        pointer-events: none;
      }
      .badge-canvas {
        position: absolute;
        inset: 0;
      }
      .badge-bg {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .badge-overlay {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      /* The static map request suppresses Mapbox's burnt-in credit, which used to
         print inside the trim on the front. Mapbox's terms allow that only if the
         attribution appears elsewhere in the product -- this is that elsewhere. */
      ${BACK_BLOCK_CSS}
      .map-credit {
        position: absolute;
        left: 0.125in;
        right: 0.125in;
        bottom: 0.3in;
        text-align: center;
        font-family: Arial, Helvetica, sans-serif;
        font-size: 4pt;
        line-height: 1.3;
        color: #8a8a8a;
      }
      .map-tint {
        position: absolute;
        inset: 0;
        mix-blend-mode: multiply;
      }
      /* ⛔ No background of its own. The white disc is the overlay's plate, and
         a second white circle drawn here never sat exactly on it. */
      .org-logo-shell {
        position: absolute;
        overflow: hidden;
      }
      .org-logo-shell.circle { border-radius: 999px; }
      .org-logo {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: contain;
        background: transparent;
      }
      .org-logo.circle { border-radius: 999px; }
      /* Unmeasured: the square inside the circle, which nothing can poke out of. */
      .org-logo.safe { inset: 14.6%; width: auto; height: auto; border-radius: 0; }
      .org-logo.fitted { inset: auto; object-fit: fill; }
      .org-logo.photo { object-fit: cover; }
      .shape-layer { position: absolute; box-sizing: border-box; }
      .image-layer { position: absolute; }
      .slot-text {
        position: absolute;
        color: #111;
        overflow: visible;
      }
      .slot-text-line {
        white-space: nowrap;
        overflow: visible;
      }
      .qr {
        position: absolute;
        background: #fff;
      }
      @media print {
        body { background: #fff; }
        .sheet { padding: 0; gap: 0; display: block; }
        /* One badge per sheet — flex centring is a screen affordance and leaves
           the page origin somewhere Chrome has to guess at. */
        .badge { box-shadow: none; margin: 0; break-after: page; }
        .badge:last-child { break-after: auto; }
      }
    </style>
  </head>
  <body>
    <main class="sheet">
      ${pages.join("\n")}
    </main>
  </body>
</html>`;
}

/**
 * The desk's SCHEDULE sticker for a spare card (Stephen, 2026-10-20).
 *
 * A spare prints with its schedule area empty, so the reprint supplies the
 * person's own schedule on the QL. ⛔ The badge back's flow column itself —
 * same rows (backBlockRows), same styles, same line budget — narrowed to the
 * roll's width, so it reads like every printed badge. Only the flow blocks:
 * the QR and the venue have their own places on the card.
 *
 * The sticker is as long as the schedule. A browser cannot measure text here,
 * so the length is ESTIMATED the way the badge budget already is (characters
 * per line), with a margin: a few millimetres of spare film beats a cut-off
 * last line.
 */
export function renderScheduleLabel(params: {
  template: BadgeTemplateConfigV1;
  person: BadgePersonRecord;
  widthMm: number;
}): { html: string; widthMm: number; heightMm: number } {
  const { template, person, widthMm } = params;
  const dpi = template.canvas.dpi;
  const K = 96 / dpi;
  const flow = (template.back.blocks ?? []).filter((b) => b.flow);
  if (flow.length === 0 || (person.agenda.length === 0 && !person.access)) {
    return { html: "", widthMm, heightMm: 0 };
  }
  const pad = (3 / 25.4) * dpi; // 3 mm, in design px
  const widthDesign = (widthMm / 25.4) * dpi;
  const blocks = flow.map((b, i) =>
    i === 0 ? { ...b, x: pad, y: pad, width: widthDesign - 2 * pad } : { ...b, width: widthDesign - 2 * pad }
  );
  const body = renderBackBlocks({ blocks, person, venueAddress: null, onsiteContact: null, dpi, scaleX: K, scaleY: K });

  // The column's height, predicted the same way the printed back predicts it.
  const { heightPx } = layoutFlowColumn({
    blocks,
    person,
    venueAddress: null,
    onsiteContact: null,
    dpi,
    availablePx: Infinity,
  });
  // 📏 +8%: measured 103.7 mm of real text where the bare estimate said ~103.
  const contentPx = heightPx * K * 1.08;
  const naturalMm = Math.ceil(((pad * K + contentPx + pad * K) * 25.4) / 96);

  // ⛔ It must FIT THE CARD: from the top of the schedule area down to the QR,
  // less a gap. The roll is narrower than the card's column, so a long schedule
  // wraps more and runs longer than it does on a printed badge — 📏 a Full
  // Conference schedule measured 104 mm against ~95 mm of room. Too long:
  // scale the whole sticker down to the room, never into the QR.
  // ⛔ And never into the lanyard slots: a spare card is punched like any other,
  // so the sticker's room starts where the printed schedule's does.
  const clearLineIn = backClearLineIn(template.canvas);
  const areaTop = Math.max(flow[0].y, clearLineIn === null ? -Infinity : clearLineIn * dpi);
  const roomMm = Math.max(20, ((template.back.qr.y - areaTop) / dpi) * 25.4 - 2);
  const scale = naturalMm > roomMm ? roomMm / naturalMm : 1;
  const heightMm = Math.ceil(naturalMm * scale);

  const fonts = template.fonts;
  const html = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="https://use.typekit.net/uxh8ckq.css" />
<style>
  @page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
  :root { --font-primary: ${fonts.primary}; --font-secondary: ${fonts.secondary}; --font-slab: ${fonts.slab}; }
  html,body { margin:0; padding:0; background:transparent; }
  .label { position:relative; width:${widthMm}mm; height:${heightMm}mm; overflow:hidden; }
  .fit { transform: scale(${scale.toFixed(4)}); transform-origin: top left; }
  ${BACK_BLOCK_CSS}
  /* Thermal prints one colour. */
  .back-block, .bb-room { color:#000; opacity:1; }
</style></head><body><div class="label"><div class="fit">${body}</div></div></body></html>`;
  return { html, widthMm, heightMm };
}
