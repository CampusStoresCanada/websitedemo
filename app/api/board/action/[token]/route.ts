/**
 * Board action item magic-complete endpoint (no auth — the token is the key).
 *
 *   GET  — renders a confirmation page. Never mutates.
 *   POST — performs the completion.
 *
 * The split matters: mail security scanners and link prefetchers (Exchange
 * Safe Links among them) follow GET links in email before a human ever sees
 * them. When GET was the mutation, a scanner could silently close a board
 * action item on the assignee's behalf. Requiring the POST from a real button
 * press defeats that without putting a login in front of a one-click link.
 *
 * An item that collects a REPORT (lib/board/meeting-reports.ts) shows a file
 * control in place of the button. The same rule holds: the page only asks, and
 * the browser's POSTs do the work. The file itself goes from the browser
 * straight to storage on a signed upload; this route only says where it may go
 * and then records that it arrived, which is what completes the item.
 */
import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { lookupUserEmailsByIds } from "@/lib/supabase/user-lookup";
import { getCircleGhostClient } from "@/lib/circle/client";
import { isCircleConfigured } from "@/lib/circle/config";
import {
  MEETING_REPORTS,
  authorizeMeetingReportUpload,
  fileMeetingReport,
  getMeetingReports,
  parseMeetingReportMarker,
} from "@/lib/board/meeting-reports";

export const dynamic = "force-dynamic";

type ActionItemRow = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  assignees: string[] | null;
  source_excerpt: string | null;
};

/** Item text is admin-authored, but it still ends up inside an HTML document. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function loadItem(token: string): Promise<ActionItemRow | null> {
  const db = createAdminClient();
  const { data, error } = await db
    .from("board_action_items")
    .select("id, title, description, status, assignees, source_excerpt")
    .eq("complete_token", token)
    .maybeSingle();
  return error || !data ? null : (data as ActionItemRow);
}

function invalidResponse() {
  return new NextResponse(
    htmlPage({
      heading: "Invalid link",
      body: "This link is invalid or has expired.",
      success: false,
    }),
    { status: 404, headers: { "Content-Type": "text/html" } }
  );
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  const item = await loadItem(token);
  if (!item) return invalidResponse();

  // The item's own name — not its description, which is frequently blank and
  // used to render as an empty pair of quotation marks.
  const label = escapeHtml(item.title);

  const report = parseMeetingReportMarker(item.source_excerpt);
  if (report) return reportPage(token, item, report);

  if (item.status === "complete") {
    return new NextResponse(
      htmlPage({
        heading: "Already marked complete ✓",
        body: `“${label}” was already marked complete. No changes made.`,
        success: true,
        redirect: true,
      }),
      { status: 200, headers: { "Content-Type": "text/html" } }
    );
  }

  return new NextResponse(
    htmlPage({
      heading: "Mark this complete?",
      body: `“${label}”`,
      success: true,
      confirmToken: token,
    }),
    { status: 200, headers: { "Content-Type": "text/html" } }
  );
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;
  const item = await loadItem(token);
  if (!item) return invalidResponse();

  // A report item is completed by the report arriving, never by a bare press.
  const report = parseMeetingReportMarker(item.source_excerpt);
  if (report) return receiveReport(req, token, item, report);

  const label = escapeHtml(item.title);

  if (item.status === "complete") {
    return new NextResponse(
      htmlPage({
        heading: "Already marked complete ✓",
        body: `“${label}” was already marked complete. No changes made.`,
        success: true,
        redirect: true,
      }),
      { status: 200, headers: { "Content-Type": "text/html" } }
    );
  }

  const db = createAdminClient();
  await db.from("board_action_items").update({ status: "complete" }).eq("id", item.id);
  await tellAssignees(item, "was marked complete");

  return new NextResponse(
    htmlPage({
      heading: "Action item marked complete ✓",
      body: `“${label}” has been marked as complete. Thank you!`,
      success: true,
      redirect: true,
    }),
    { status: 200, headers: { "Content-Type": "text/html" } }
  );
}

/**
 * Tell the assignees it's done. Deliberately a neutral statement of fact
 * rather than "Thanks" — the token is anonymous, so we don't know which of
 * several co-assignees actually did the work, and thanking all of them for
 * one person's work reads badly.
 */
async function tellAssignees(item: ActionItemRow, what: string) {
  if (!isCircleConfigured()) return;
  const ghost = getCircleGhostClient();
  const assignees = item.assignees ?? [];
  if (!ghost || assignees.length === 0) return;
  const db = createAdminClient();
  const emailMap = await lookupUserEmailsByIds(db, assignees);
  const emails = Object.values(emailMap).filter(Boolean);
  await Promise.allSettled(
    emails.map((email) => ghost.sendDirectMessage(email, `“${item.title}” ${what}. 👻`))
  );
}

type ReportTarget = NonNullable<ReturnType<typeof parseMeetingReportMarker>>;

/** The page a report item's link opens: what has arrived, and a file control. */
async function reportPage(token: string, item: ActionItemRow, report: ReportTarget) {
  const state = (await getMeetingReports(report.meetingId)).find((r) => r.type === report.type);
  const received = state?.document ?? null;
  const name = MEETING_REPORTS[report.type].label;

  return new NextResponse(
    htmlPage({
      heading: received ? `${escapeHtml(name)} received ✓` : `Attach the ${escapeHtml(name)}`,
      body: received
        ? `We have “${escapeHtml(received.title)}”. Sending another file replaces it.`
        : `“${escapeHtml(item.title)}”<br /><br />Choose the report as a PDF or a Word document. Sending it is what completes this item.`,
      success: true,
      uploadToken: token,
      uploadLabel: received ? "Send a replacement" : "Send the report",
    }),
    { status: 200, headers: { "Content-Type": "text/html" } }
  );
}

/**
 * The two POSTs behind the file control. `authorize` says where the browser may
 * put the file; `file` records that it arrived and completes the item.
 */
async function receiveReport(
  req: NextRequest,
  token: string,
  item: ActionItemRow,
  report: ReportTarget
) {
  let body: { step?: string; filename?: string; contentType?: string; size?: number; path?: string };
  try {
    body = await req.json();
  } catch {
    // A plain form post, as from the ordinary Mark complete button. Show the
    // file control again rather than completing a report nobody sent.
    return reportPage(token, item, report);
  }

  if (body.step === "authorize") {
    const authorized = await authorizeMeetingReportUpload({
      meetingId: report.meetingId,
      type: report.type,
      filename: String(body.filename ?? ""),
      contentType: String(body.contentType ?? ""),
      size: Number(body.size ?? 0),
    });
    return NextResponse.json(authorized, { status: "error" in authorized ? 400 : 200 });
  }

  if (body.step === "file") {
    const filed = await fileMeetingReport({
      meetingId: report.meetingId,
      type: report.type,
      storagePath: String(body.path ?? ""),
      filename: String(body.filename ?? ""),
      // The link is the key, so nobody in particular is on record as the sender.
      uploadedBy: null,
    });
    if ("error" in filed) return NextResponse.json(filed, { status: 400 });
    if (item.status !== "complete")
      await tellAssignees(item, `has arrived: ${MEETING_REPORTS[report.type].label.toLowerCase()} received`);
    return NextResponse.json({ ok: true, title: filed.doc.title });
  }

  return NextResponse.json({ error: "Unknown request." }, { status: 400 });
}

function htmlPage({
  heading,
  body,
  success,
  redirect = false,
  confirmToken,
  uploadToken,
  uploadLabel,
}: {
  heading: string;
  body: string;
  success: boolean;
  redirect?: boolean;
  confirmToken?: string;
  /** Set for a report item: renders the file control in place of the button. */
  uploadToken?: string;
  uploadLabel?: string;
}) {
  const colour = success ? "#163D6D" : "#b91c1c";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${heading} — Campus Stores Canada</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, sans-serif;
      background: #f0f4f8;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 1rem;
    }
    .card {
      background: white;
      border-radius: 16px;
      padding: 2.5rem 2rem;
      max-width: 420px;
      width: 100%;
      box-shadow: 0 4px 24px rgba(0,0,0,0.08);
      text-align: center;
    }
    .ghost {
      width: 140px;
      height: 140px;
      object-fit: contain;
      margin-bottom: 1.25rem;
      animation: float 2s ease-in-out infinite;
    }
    @keyframes float {
      0%, 100% { transform: translateY(0); }
      50%       { transform: translateY(-10px); }
    }
    @media (prefers-reduced-motion: reduce) {
      .ghost { animation: none; }
      .bar-fill { animation: none; width: 100%; }
    }
    h1 { font-size: 1.25rem; color: ${colour}; margin-bottom: 0.6rem; font-weight: 700; }
    p  { color: #6b7280; font-size: 0.9rem; line-height: 1.6; }
    .sub { margin-top: 1.5rem; font-size: 0.75rem; color: #9ca3af; }
    button {
      margin-top: 1.5rem;
      width: 100%;
      border: none;
      border-radius: 10px;
      background: #163D6D;
      color: white;
      font-size: 0.95rem;
      font-weight: 600;
      padding: 0.8rem 1rem;
      cursor: pointer;
      font-family: inherit;
    }
    button:hover { background: #12325a; }
    button:disabled { background: #9ca3af; cursor: default; }
    input[type=file] { margin-top: 1.5rem; width: 100%; font-size: 0.85rem; color: #374151; }
    .note { margin-top: 1rem; font-size: 0.85rem; }
    .note.bad { color: #b91c1c; }
    .note.good { color: #166534; }
    button:focus-visible { outline: 3px solid #7ea8dc; outline-offset: 2px; }
    .bar {
      margin-top: 1.5rem;
      height: 3px;
      background: #e5e7eb;
      border-radius: 99px;
      overflow: hidden;
    }
    .bar-fill {
      height: 100%;
      width: 0%;
      background: #163D6D;
      border-radius: 99px;
      animation: fill 3s linear forwards;
    }
    @keyframes fill { to { width: 100%; } }
  </style>
</head>
<body>
  <div class="card">
    <img src="/Butler.png" alt="" class="ghost" />
    <h1>${heading}</h1>
    <p>${body}</p>
    ${
      confirmToken
        ? `<form method="POST" action="/api/board/action/${encodeURIComponent(confirmToken)}">
      <button type="submit">Mark complete</button>
    </form>`
        : ""
    }
    ${
      uploadToken
        ? `<form id="report">
      <input type="file" id="file" accept=".pdf,.doc,.docx" required />
      <button type="submit" id="send">${uploadLabel ?? "Send the report"}</button>
      <p class="note" id="note" role="status"></p>
    </form>
    <script>
      (function () {
        var endpoint = "/api/board/action/${encodeURIComponent(uploadToken)}";
        var form = document.getElementById("report");
        var input = document.getElementById("file");
        var button = document.getElementById("send");
        var note = document.getElementById("note");
        var label = button.textContent;
        function say(text, kind) { note.textContent = text; note.className = "note " + kind; }
        function ask(payload) {
          return fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }).then(function (res) {
            return res.json().then(function (data) {
              if (!res.ok || data.error) throw new Error(data.error || "Something went wrong. Try again.");
              return data;
            });
          });
        }
        form.addEventListener("submit", function (event) {
          event.preventDefault();
          var file = input.files && input.files[0];
          if (!file) { say("Choose a file first.", "bad"); return; }
          button.disabled = true;
          button.textContent = "Sending…";
          say("", "");
          ask({ step: "authorize", filename: file.name, contentType: file.type, size: file.size })
            .then(function (where) {
              var data = new FormData();
              data.append("cacheControl", "3600");
              data.append("", file);
              return fetch(where.signedUrl, { method: "PUT", body: data }).then(function (res) {
                if (!res.ok) throw new Error("The file could not be uploaded. Try again.");
                return ask({ step: "file", path: where.path, filename: file.name });
              });
            })
            .then(function (done) {
              say("Received: " + done.title + ". You can close this page.", "good");
              form.reset();
            })
            .catch(function (error) { say(error.message, "bad"); })
            .then(function () { button.disabled = false; button.textContent = label; });
        });
      })();
    </script>`
        : ""
    }
    ${
      redirect
        ? `<div class="bar"><div class="bar-fill"></div></div>
    <p class="sub">Heading home in a moment…</p>
    <script>setTimeout(function () { window.location.href = "/"; }, 3000);</script>`
        : ""
    }
  </div>
</body>
</html>`;
}
