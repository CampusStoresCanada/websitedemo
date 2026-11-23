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
import { raiseAlertIfNotOpen } from "@/lib/ops/alerts";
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

/**
 * File the minutes that were just saved on a meeting. Saving the minutes is the
 * one thing that files them, so the filed copy is always the saved text: there
 * is no close-out press to forget and no later run to wait for.
 *
 * Emptied minutes take the generated copy down instead of filing a blank
 * letterhead. Safe to run on every save: the new copy replaces the previous
 * generated one.
 *
 * Never throws: a failed filing must not fail the save that triggered it, so
 * every error is raised as the `board_docx_export_errors` ops alert instead.
 */
export async function exportBoardMeeting(meetingId: string): Promise<void> {
  const errors: string[] = [];
  try {
    await fileMinutes(meetingId, errors);
  } catch (err) {
    errors.push(`minutes: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (errors.length === 0) return;

  console.error("[exportBoardMeeting]", meetingId, errors);
  await raiseAlertIfNotOpen({
    ruleKey:  "board_docx_export_errors",
    severity: "warning",
    message:  `Board DOCX export completed with ${errors.length} error(s)`,
    details:  { errors: errors.slice(0, 10), meetingId },
  }).catch(() => {});
}

async function fileMinutes(meetingId: string, errors: string[]): Promise<void> {
  const db = createAdminClient();

  const { data: meeting } = await db
    .from("board_meetings")
    .select("meeting_date, minutes_html")
    .eq("id", meetingId)
    .maybeSingle();

  if (!meeting) throw new Error(`Board meeting ${meetingId} not found`);

  const title = minutesTitle(meeting.meeting_date);

  if (!meeting.minutes_html?.trim()) {
    await removeGeneratedBoardDocuments(meetingId, "minutes", title);
    return;
  }

  let buffer: Buffer;
  try {
    buffer = await minutesHtmlToDocxBuffer(meeting.minutes_html);
  } catch (err) {
    errors.push(`minutes: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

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
  if ("error" in stored) errors.push(`minutes: ${stored.error}`);
}
