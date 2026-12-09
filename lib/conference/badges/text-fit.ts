import type { BadgeSlotText } from "@/lib/conference/badges/template";

export type FittedTextLayout = {
  lines: string[];
  sizePt: number;
  trackingEm: number;
  lineHeightEm: number;
  overflowed: boolean;
};

const ABSOLUTE_MIN_FIT_PT = 1;

export function compactWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

export function designPxFromPt(pt: number, dpi: number): number {
  return (pt * dpi) / 72;
}

export function slotHeightDesignPx(
  slot: BadgeSlotText,
  dpi: number,
  options?: { maxLines?: number; lineHeightEm?: number; fallbackPt?: number }
): number {
  const lineHeightEm = options?.lineHeightEm ?? slot.lineHeight ?? 1.12;
  const maxLines = Math.max(1, options?.maxLines ?? slot.maxLines ?? 1);
  if (typeof slot.height === "number" && Number.isFinite(slot.height) && slot.height > 0) {
    return slot.height;
  }
  const fallbackPt = options?.fallbackPt ?? slot.defaultPt;
  return designPxFromPt(fallbackPt, dpi) * lineHeightEm * maxLines;
}

/**
 * Advance widths (em) for printable ASCII, U+0020..U+007E, in the SECONDARY
 * family (`Calibri, Arial, sans-serif`). Each value is the WIDER of Arial and
 * Calibri for that glyph, read from the font files' hmtx tables and rounded
 * up, so the estimate bounds whichever of the two the printing browser has.
 * Calibri is narrower overall but wider on M, t, f, i, l, r: neither font
 * alone is a safe bound. Chrome on the badge Mac does not see Office's private
 * Calibri, so badges printed there are set in Arial.
 *
 * ⛔ "General Manager, College Retail Services" (Shawn Davies, CSC 2027)
 * printed as "General / Manager, College / Retail Services". The generic
 * model below put "College Retail Services" at 833px against a 749px slot;
 * it prints at 642px in Arial Bold. Real widths let it take two lines.
 */
const SECONDARY_REGULAR_EM: readonly number[] = [
  0.278, 0.326, 0.401, 0.557, 0.557, 0.89, 0.683, 0.221, 0.333, 0.333, 0.498, 0.584, 0.278, 0.333, 0.278, 0.387,
  0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.278, 0.278, 0.584, 0.584, 0.584, 0.557,
  1.016, 0.667, 0.667, 0.723, 0.723, 0.667, 0.611, 0.778, 0.723, 0.278, 0.5, 0.667, 0.557, 0.855, 0.723, 0.778,
  0.667, 0.778, 0.723, 0.667, 0.611, 0.723, 0.667, 0.944, 0.667, 0.667, 0.611, 0.307, 0.387, 0.307, 0.498, 0.557,
  0.333, 0.557, 0.557, 0.5, 0.557, 0.557, 0.306, 0.557, 0.557, 0.23, 0.24, 0.5, 0.23, 0.833, 0.557, 0.557,
  0.557, 0.557, 0.349, 0.5, 0.335, 0.557, 0.5, 0.723, 0.5, 0.5, 0.5, 0.334, 0.461, 0.334, 0.584,
];
const SECONDARY_BOLD_EM: readonly number[] = [
  0.278, 0.333, 0.475, 0.557, 0.557, 0.89, 0.723, 0.238, 0.333, 0.333, 0.498, 0.584, 0.278, 0.333, 0.278, 0.43,
  0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.557, 0.333, 0.333, 0.584, 0.584, 0.584, 0.611,
  0.976, 0.723, 0.723, 0.723, 0.723, 0.667, 0.611, 0.778, 0.723, 0.278, 0.557, 0.723, 0.611, 0.874, 0.723, 0.778,
  0.667, 0.778, 0.723, 0.667, 0.611, 0.723, 0.667, 0.944, 0.667, 0.667, 0.611, 0.333, 0.43, 0.333, 0.584, 0.557,
  0.333, 0.557, 0.611, 0.557, 0.611, 0.557, 0.333, 0.611, 0.611, 0.278, 0.278, 0.557, 0.278, 0.89, 0.611, 0.611,
  0.611, 0.611, 0.39, 0.557, 0.347, 0.611, 0.557, 0.778, 0.557, 0.557, 0.5, 0.39, 0.476, 0.39, 0.584,
];

type GlyphTable = readonly number[];

/** The measured table for a slot, or null where only the generic model applies. */
function glyphTableFor(slot: Pick<BadgeSlotText, "family" | "weight">): GlyphTable | null {
  if (slot.family !== "secondary") return null;
  // CSS weight matching: 600+ takes the Bold face, 500 and below the Regular.
  return slot.weight >= 600 ? SECONDARY_BOLD_EM : SECONDARY_REGULAR_EM;
}

/** Generic per-character guess, used for fonts we have not measured. */
function genericGlyphEm(ch: string): number {
  if (/[A-Z]/.test(ch)) return 0.7;
  if (/[0-9]/.test(ch)) return 0.61;
  if (/\s/.test(ch)) return 0.34;
  return 0.58;
}

function tableGlyphEm(ch: string, table: GlyphTable): number {
  const code = ch.charCodeAt(0);
  if (code >= 32 && code <= 126) return table[code - 32];
  // Accented letters (é, ü, ç) take their base letter's width.
  const base = ch.normalize("NFD").charCodeAt(0);
  if (base >= 32 && base <= 126) return table[base - 32];
  return genericGlyphEm(ch);
}

function estimateLineWidthDesignPx(
  text: string,
  pt: number,
  dpi: number,
  trackingEm: number,
  table: GlyphTable | null = null
): number {
  const cleaned = compactWhitespace(text);
  if (!cleaned) return 0;
  const fontDesignPx = designPxFromPt(pt, dpi);
  // Conservative width model so fit decisions shrink earlier and avoid
  // real-render overflow with Gotham/Calibri in browser PDF output. Fonts with
  // a measured table use real widths; the rest use the generic per-class guess.
  let glyphEm = 0;
  for (const ch of cleaned) {
    glyphEm += table ? tableGlyphEm(ch, table) : genericGlyphEm(ch);
  }
  const glyphWidth = glyphEm * fontDesignPx;
  const trackingWidth = Math.max(0, cleaned.length - 1) * trackingEm * fontDesignPx;
  const safetyFactor = 1.08;
  return (glyphWidth + trackingWidth) * safetyFactor;
}

function lineCandidates(text: string, maxLines: number): string[][] {
  const clean = compactWhitespace(text);
  if (!clean) return [[""]];
  const words = clean.split(" ");
  const candidates: string[][] = [[clean]];
  if (maxLines <= 1) return candidates;

  if (words.length <= 1) {
    return candidates;
  }

  if (maxLines >= 2) {
    for (let i = 1; i < words.length; i += 1) {
      candidates.push([words.slice(0, i).join(" "), words.slice(i).join(" ")]);
    }
  }

  if (maxLines >= 3 && words.length >= 3) {
    for (let i = 1; i < words.length - 1; i += 1) {
      for (let j = i + 1; j < words.length; j += 1) {
        candidates.push([
          words.slice(0, i).join(" "),
          words.slice(i, j).join(" "),
          words.slice(j).join(" "),
        ]);
      }
    }
  }

  return candidates;
}

function bestEffortUnclippedLines(params: {
  text: string;
  lineCount: number;
  pt: number;
  dpi: number;
  trackingEm: number;
  maxWidthDesignPx: number;
  table: GlyphTable | null;
}): { lines: string[]; overflowed: boolean } {
  const clean = compactWhitespace(params.text);
  if (!clean) return { lines: [""], overflowed: false };

  const candidates = lineCandidates(clean, params.lineCount).filter(
    (candidate) => candidate.length <= params.lineCount
  );
  const fallback = candidates[0] ?? [clean];

  let best = fallback;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const candidate of candidates) {
    const maxLineWidth = candidate.reduce(
      (maxWidth, line) =>
        Math.max(
          maxWidth,
          estimateLineWidthDesignPx(line, params.pt, params.dpi, params.trackingEm, params.table)
        ),
      0
    );
    if (maxLineWidth < bestScore) {
      bestScore = maxLineWidth;
      best = candidate;
    }
  }

  const overflowed = best.some(
    (line) =>
      estimateLineWidthDesignPx(line, params.pt, params.dpi, params.trackingEm, params.table) >
      params.maxWidthDesignPx
  );
  return { lines: best, overflowed };
}

export function fitTextLayout(
  text: string,
  slot: BadgeSlotText,
  dpi: number,
  options?: { maxLines?: number; lineHeightEm?: number }
): FittedTextLayout {
  const clean = compactWhitespace(text);
  const maxLines = Math.max(1, options?.maxLines ?? slot.maxLines ?? 1);
  const lineHeightEm = options?.lineHeightEm ?? slot.lineHeight ?? 1.12;
  const table = glyphTableFor(slot);
  const trackingMax = slot.trackingMaxEm ?? 0;
  const trackingMin = slot.trackingMinEm ?? -0.06;
  const trackingStep = slot.trackingStepEm ?? 0.005;
  const availableHeightDesignPx = slotHeightDesignPx(slot, dpi, {
    maxLines,
    lineHeightEm,
    fallbackPt: slot.defaultPt,
  });

  // ⛔ Math.MAX. This was `Math.min(slot.minPt, ABSOLUTE_MIN_FIT_PT)`, which —
  // since the absolute backstop is 1pt — resolved to 1pt for every slot and
  // made EVERY declared minimum in every template dead code. The shrink loop
  // ran all the way down rather than stopping and reporting, so text that
  // could not fit was silently rendered too small to read and `overflowed`
  // stayed false, which is the flag preflight raises TEXT_OVERFLOW from. The
  // result: the badge passed preflight clean and printed a 4.5pt organisation
  // name against a declared 9pt minimum.
  //
  // The backstop keeps its job — it guards a template that sets minPt to 0 or
  // omits it — but it is a floor under the minimum, not a replacement for it.
  const sizeFloor = Math.max(slot.minPt, ABSOLUTE_MIN_FIT_PT);
  for (let size = slot.defaultPt; size >= sizeFloor; size -= 0.25) {
    const roundedSize = Number(size.toFixed(2));
    const lineHeightPx = designPxFromPt(size, dpi) * lineHeightEm;
    const maxByHeight = Math.max(1, Math.floor(availableHeightDesignPx / lineHeightPx));
    const allowedLines = Math.max(1, Math.min(maxLines, maxByHeight));
    const candidates = lineCandidates(clean, allowedLines);
    for (let tracking = trackingMax; tracking >= trackingMin; tracking -= trackingStep) {
      // ⛔ The BEST split, not the first one that fits. Candidates run
      // shortest-first-line first, so taking the first fit put one word alone
      // on top ("General / Manager, College / Retail Services", "Chief /
      // Executive Officer"). Fewest lines still wins. Among those: the most
      // breaks right after a comma or semicolon ("Manager, / Business
      // Enterprises"), then the split whose widest line is narrowest, then
      // the one whose narrowest line is widest.
      let best: string[] | null = null;
      let bestPunctuated = -1;
      let bestWidest = Number.POSITIVE_INFINITY;
      let bestNarrowest = -1;
      for (const candidate of candidates) {
        if (best && candidate.length > best.length) break;
        const widths = candidate.map((line) =>
          estimateLineWidthDesignPx(line, roundedSize, dpi, tracking, table)
        );
        const widest = Math.max(...widths);
        if (widest > slot.width) continue;
        const narrowest = Math.min(...widths);
        const punctuated = candidate.slice(0, -1).filter((line) => /[,;:]$/.test(line)).length;
        const better =
          punctuated !== bestPunctuated
            ? punctuated > bestPunctuated
            : widest !== bestWidest
              ? widest < bestWidest
              : narrowest > bestNarrowest;
        if (better) {
          best = candidate;
          bestPunctuated = punctuated;
          bestWidest = widest;
          bestNarrowest = narrowest;
        }
      }
      if (best) {
        return {
          lines: best,
          sizePt: roundedSize,
          trackingEm: Number(tracking.toFixed(3)),
          lineHeightEm,
          overflowed: false,
        };
      }
    }
  }

  const minLineHeightPx = designPxFromPt(sizeFloor, dpi) * lineHeightEm;
  const maxByHeightAtMin = Math.max(1, Math.floor(availableHeightDesignPx / minLineHeightPx));
  const fallbackLineCount = Math.max(1, Math.min(maxLines, maxByHeightAtMin));
  const bestEffort = bestEffortUnclippedLines({
    text: clean,
    lineCount: fallbackLineCount,
    pt: sizeFloor,
    dpi,
    trackingEm: trackingMin,
    maxWidthDesignPx: slot.width,
    table,
  });
  return {
    lines: bestEffort.lines,
    sizePt: sizeFloor,
    trackingEm: trackingMin,
    lineHeightEm,
    overflowed: true,
  };
}
