/**
 * File a board meeting's minutes as a .docx on the meeting's Documents panel.
 *
 * Minutes go through the csc-board-minutes skill's own `build_minutes.js` —
 * the CSC letterhead, the same builder a CoWork session uses — after the stored
 * HTML is read back into its data.json shape. Imported statically for the same
 * reason minutes-render.ts imports build_html.js: a runtime require of a skills/
 * path fails the production build.
 *
 * The Documents panel is the filed copy. This used to push a second one to
 * OneDrive, and an agenda .docx with it. Removed 2026-11-30: it had never
 * worked in production, and the Graph permission it needed covers every file in
 * the tenant.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import * as buildMinutesModule from "../../skills/csc-board-minutes/scripts/build_minutes.js";
import { parseMinutesHtml } from "@/lib/board/minutes-parse";
import { removeGeneratedBoardDocuments, storeBoardDocument } from "@/lib/board/documents";
import { createAdminClient } from "@/lib/supabase/admin";
import type { MinutesData } from "@/lib/board/minutes-schema";

interface BuildMinutesModule {
  buildMinutesDocx: (data: MinutesData, logo: Buffer) => Promise<Buffer>;
}

export async function minutesHtmlToDocxBuffer(html: string): Promise<Buffer> {
  const mod = buildMinutesModule as unknown as BuildMinutesModule & { default?: BuildMinutesModule };
  const build = mod.buildMinutesDocx ?? mod.default?.buildMinutesDocx;
  if (typeof build !== "function") {
    throw new Error("build_minutes.js did not export buildMinutesDocx");
  }
  const logo = await readFile(path.join(process.cwd(), "skills/csc-board-minutes/assets/csc_logo.jpeg"));
  return build(parseMinutesHtml(html), logo);
}

/** The file name every set of minutes in the board's archive already uses. */
export function minutesTitle(meetingDate: string): string {
  return `Minutes - CSC Board Minutes - ${meetingDate}`;
}

export interface ExportResult {
  meetingId:       string;
  meetingDate:     string;
  minutesAttached: boolean;
  errors:          string[];
}

/**
 * File a meeting's minutes on its Documents panel.
 *
 * Called by "Mark completed" and by the monthly cron as a catch-up. Safe to run
 * twice: the new copy replaces the previous generated one.
 */
export async function exportBoardMeeting(meetingId: string): Promise<ExportResult> {
  const db = createAdminClient();

  const { data: meeting } = await db
    .from("board_meetings")
    .select("id, meeting_date, minutes_html")
    .eq("id", meetingId)
    .maybeSingle();

  if (!meeting) throw new Error(`Board meeting ${meetingId} not found`);

  const meetingDate = meeting.meeting_date;
  const result: ExportResult = { meetingId, meetingDate, minutesAttached: false, errors: [] };

  if (!meeting.minutes_html) return result;

  let buffer: Buffer;
  try {
    buffer = await minutesHtmlToDocxBuffer(meeting.minutes_html);
  } catch (err) {
    result.errors.push(`minutes: ${err instanceof Error ? err.message : String(err)}`);
    return result;
  }

  const title = minutesTitle(meetingDate);
  await removeGeneratedBoardDocuments(meetingId, "minutes", title);
  const stored = await storeBoardDocument({
    meetingId,
    documentType: "minutes",
    title,
    body:         buffer,
    mimeType:     "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    sizeBytes:    buffer.length,
    extension:    "docx",
    uploadedBy:   null,
  });
  if ("error" in stored) result.errors.push(`minutes: ${stored.error}`);
  else result.minutesAttached = true;

  return result;
}
