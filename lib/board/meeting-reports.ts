/**
 * A report somebody owes a meeting: the President's, the Treasurer's.
 *
 * Nothing here is a new store or a new permission.
 *   - The report is a meeting document (`board_documents`, through
 *     recordBoardDocument), labelled by its own document type so the members'
 *     package can find it.
 *   - Asking for it is a board action item, assigned to the office holder and
 *     chased by the reminders every action item already gets.
 *   - The item's own link is what lets its holder attach the file. The marker
 *     on the item (source_excerpt, as the sponsored-post items use it) says
 *     which meeting and which report that link may write to, and nothing else.
 *
 * The bytes go from the browser straight to storage on a signed upload, never
 * through a request body of ours.
 */

import { createAdminClient } from "@/lib/supabase/admin";
import {
  BOARD_DOCUMENTS_BUCKET,
  BOARD_DOCUMENT_MAX_BYTES,
  recordBoardDocument,
  type StoredBoardDocument,
} from "@/lib/board/documents";

export const MEETING_REPORTS = {
  president_report: { label: "President's report" },
  treasurer_report: { label: "Treasurer's report" },
} as const;

export type MeetingReportType = keyof typeof MEETING_REPORTS;

export const MEETING_REPORT_TYPES = Object.keys(MEETING_REPORTS) as MeetingReportType[];

/** A report is something a person wrote: a PDF or a Word document. */
export const MEETING_REPORT_MIME_TYPES = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];

export function meetingReportMarker(meetingId: string, type: MeetingReportType): string {
  return `meeting_report:${meetingId}:${type}`;
}

export function parseMeetingReportMarker(
  marker: string | null | undefined
): { meetingId: string; type: MeetingReportType } | null {
  const m = /^meeting_report:([0-9a-f-]{36}):([a-z_]+)$/.exec(marker ?? "");
  if (!m || !(m[2] in MEETING_REPORTS)) return null;
  return { meetingId: m[1], type: m[2] as MeetingReportType };
}

/**
 * What an item's own link is called in a message about it. A report item's
 * link takes a file, so calling it "Mark complete" would send its owner to a
 * page that asks for something else.
 */
export function actionLinkWording(sourceExcerpt: string | null | undefined): {
  button: string;
  plain: string;
} {
  return parseMeetingReportMarker(sourceExcerpt)
    ? { button: "📎 Attach the report", plain: "Attach the report" }
    : { button: "✅ Mark as complete", plain: "Mark complete" };
}

function reportFolder(meetingId: string, type: MeetingReportType): string {
  return `meetings/${meetingId}/${type}`;
}

/** Why a file cannot be taken as a report, or null when it can. */
export function meetingReportRefusal(file: { contentType: string; size: number }): string | null {
  if (!MEETING_REPORT_MIME_TYPES.includes(file.contentType))
    return "Send the report as a PDF or a Word document.";
  if (file.size <= 0) return "That file is empty.";
  if (file.size > BOARD_DOCUMENT_MAX_BYTES) return "That file is over the 50 MB limit.";
  return null;
}

/**
 * Somewhere for the browser to put the file. The caller has already decided
 * this person may attach this report; this decides where and what.
 */
export async function authorizeMeetingReportUpload(params: {
  meetingId: string;
  type: MeetingReportType;
  filename: string;
  contentType: string;
  size: number;
}): Promise<{ signedUrl: string; path: string } | { error: string }> {
  const refusal = meetingReportRefusal(params);
  if (refusal) return { error: refusal };

  const extension = (params.filename.split(".").pop() ?? "pdf").replace(/[^A-Za-z0-9]/g, "") || "pdf";
  const path = `${reportFolder(params.meetingId, params.type)}/${Date.now()}.${extension}`;

  const db = createAdminClient();
  const { data, error } = await db.storage.from(BOARD_DOCUMENTS_BUCKET).createSignedUploadUrl(path);
  if (error || !data) return { error: "Could not start the upload. Try again." };
  return { signedUrl: data.signedUrl, path: data.path };
}

/**
 * Record an uploaded report and close the item that asked for it.
 *
 * What the file is comes from storage, not from the caller: the path must sit
 * in this report's own folder and the object must actually be there.
 */
export async function fileMeetingReport(params: {
  meetingId: string;
  type: MeetingReportType;
  storagePath: string;
  filename: string;
  uploadedBy: string | null;
}): Promise<{ doc: StoredBoardDocument } | { error: string }> {
  const folder = reportFolder(params.meetingId, params.type);
  const name = params.storagePath.slice(folder.length + 1);
  if (!params.storagePath.startsWith(`${folder}/`) || !name || name.includes("/"))
    return { error: "That upload does not belong to this report." };

  const db = createAdminClient();
  const { data: found } = await db.storage.from(BOARD_DOCUMENTS_BUCKET).list(folder, { search: name });
  const object = (found ?? []).find((o) => o.name === name);
  if (!object) return { error: "The file did not arrive. Try sending it again." };

  const metadata = (object.metadata ?? {}) as { size?: number; mimetype?: string };
  const refusal = meetingReportRefusal({
    contentType: metadata.mimetype ?? "",
    size: metadata.size ?? 0,
  });
  if (refusal) {
    await db.storage.from(BOARD_DOCUMENTS_BUCKET).remove([params.storagePath]);
    return { error: refusal };
  }

  const recorded = await recordBoardDocument({
    meetingId: params.meetingId,
    documentType: params.type,
    title: params.filename.trim() || MEETING_REPORTS[params.type].label,
    mimeType: metadata.mimetype ?? "application/octet-stream",
    sizeBytes: metadata.size ?? 0,
    uploadedBy: params.uploadedBy,
    storagePath: params.storagePath,
  });
  if ("error" in recorded) {
    await db.storage.from(BOARD_DOCUMENTS_BUCKET).remove([params.storagePath]);
    return recorded;
  }

  await db
    .from("board_action_items")
    .update({ status: "complete" })
    .eq("source_excerpt", meetingReportMarker(params.meetingId, params.type))
    .in("status", ["open", "in_progress"]);

  return recorded;
}

export interface MeetingReportState {
  type: MeetingReportType;
  label: string;
  /** The report as it stands: the latest one filed. */
  document: { id: string; title: string; storagePath: string | null; createdAt: string } | null;
  /** The item asking for it, when one has been raised. */
  task: { completeToken: string; status: string; assigneeNames: string[] } | null;
}

/** Each report a meeting can carry: what has been filed, and who was asked. */
export async function getMeetingReports(meetingId: string): Promise<MeetingReportState[]> {
  const db = createAdminClient();
  const [{ data: docs }, { data: tasks }] = await Promise.all([
    db
      .from("board_documents")
      .select("id, title, document_type, storage_path, created_at")
      .eq("meeting_id", meetingId)
      .in("document_type", MEETING_REPORT_TYPES)
      .order("created_at", { ascending: false }),
    db
      .from("board_action_items")
      .select("complete_token, status, assignees, source_excerpt")
      .in(
        "source_excerpt",
        MEETING_REPORT_TYPES.map((type) => meetingReportMarker(meetingId, type))
      )
      .neq("status", "dropped"),
  ]);

  const assigneeIds = [...new Set((tasks ?? []).flatMap((t) => (t.assignees as string[] | null) ?? []))];
  const { data: profiles } = assigneeIds.length
    ? await db.from("profiles").select("id, display_name").in("id", assigneeIds)
    : { data: [] as { id: string; display_name: string | null }[] };
  const nameById = new Map((profiles ?? []).map((p) => [p.id as string, (p.display_name as string) ?? ""]));

  return MEETING_REPORT_TYPES.map((type) => {
    const doc = (docs ?? []).find((d) => d.document_type === type);
    const task = (tasks ?? []).find((t) => t.source_excerpt === meetingReportMarker(meetingId, type));
    return {
      type,
      label: MEETING_REPORTS[type].label,
      document: doc
        ? {
            id: doc.id as string,
            title: doc.title as string,
            storagePath: (doc.storage_path as string) ?? null,
            createdAt: doc.created_at as string,
          }
        : null,
      task:
        task && task.complete_token
          ? {
              completeToken: task.complete_token as string,
              status: task.status as string,
              assigneeNames: ((task.assignees as string[] | null) ?? [])
                .map((id) => nameById.get(id) ?? "")
                .filter(Boolean),
            }
          : null,
    };
  });
}

/**
 * Take a report back out of the meeting: the wrong file, or one sent by
 * somebody who should not have had the link. The item that asked for it opens
 * again when no other copy of the report remains.
 */
export async function removeMeetingReport(documentId: string): Promise<{ ok: true } | { error: string }> {
  const db = createAdminClient();
  const { data: doc } = await db
    .from("board_documents")
    .select("id, meeting_id, document_type, storage_path")
    .eq("id", documentId)
    .maybeSingle();
  if (!doc || !doc.meeting_id || !((doc.document_type as string) in MEETING_REPORTS))
    return { error: "That report is no longer there." };

  if (doc.storage_path)
    await db.storage.from(BOARD_DOCUMENTS_BUCKET).remove([doc.storage_path as string]);
  const { error } = await db.from("board_documents").delete().eq("id", documentId);
  if (error) return { error: "Could not remove the report." };

  const type = doc.document_type as MeetingReportType;
  const { count } = await db
    .from("board_documents")
    .select("id", { count: "exact", head: true })
    .eq("meeting_id", doc.meeting_id as string)
    .eq("document_type", type);
  if (!count) {
    await db
      .from("board_action_items")
      .update({ status: "open" })
      .eq("source_excerpt", meetingReportMarker(doc.meeting_id as string, type))
      .eq("status", "complete");
  }
  return { ok: true };
}
