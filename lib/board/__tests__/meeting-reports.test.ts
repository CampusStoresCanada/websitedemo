import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));

import {
  meetingReportMarker,
  meetingReportRefusal,
  parseMeetingReportMarker,
} from "../meeting-reports";
import { ELECTION_TASKS } from "@/lib/elections/action-items";

const MEETING = "86926d32-c6d6-47a6-8f92-bbc63a0c3344";

describe("the marker that ties an action item to a report", () => {
  it("round-trips the meeting and the report", () => {
    expect(parseMeetingReportMarker(meetingReportMarker(MEETING, "treasurer_report"))).toEqual({
      meetingId: MEETING,
      type: "treasurer_report",
    });
  });

  it("is nothing for an ordinary item, another marker, or a report that does not exist", () => {
    expect(parseMeetingReportMarker(null)).toBeNull();
    expect(parseMeetingReportMarker("From the minutes: follow up with the bank")).toBeNull();
    expect(parseMeetingReportMarker(`sponsor_post:${MEETING}:2026-09-01`)).toBeNull();
    expect(parseMeetingReportMarker(`meeting_report:${MEETING}:financials`)).toBeNull();
  });
});

describe("what a report's link will take", () => {
  it("takes a PDF or a Word document", () => {
    expect(meetingReportRefusal({ contentType: "application/pdf", size: 1000 })).toBeNull();
    expect(meetingReportRefusal({ contentType: "application/msword", size: 1000 })).toBeNull();
  });

  it("refuses anything else, an empty file, and one over the bucket's limit", () => {
    expect(meetingReportRefusal({ contentType: "image/png", size: 1000 })).toMatch(/PDF/);
    expect(meetingReportRefusal({ contentType: "", size: 1000 })).toMatch(/PDF/);
    expect(meetingReportRefusal({ contentType: "application/pdf", size: 0 })).toMatch(/empty/);
    expect(meetingReportRefusal({ contentType: "application/pdf", size: 60 * 1024 * 1024 })).toMatch(/50 MB/);
  });
});

describe("the election's items that collect a report", () => {
  it("asks the President and the Treasurer, each for their own", () => {
    const collecting = ELECTION_TASKS.filter((t) => t.report).map((t) => [t.report, t.owners]);
    expect(collecting).toEqual([
      ["president_report", ["president"]],
      ["treasurer_report", ["treasurer"]],
    ]);
  });

  it("carries the year in every title, because items are matched on the title", () => {
    for (const task of ELECTION_TASKS) expect(task.title).toContain("{year}");
  });
});

describe("what an item's link is called in a reminder", () => {
  it("says to attach the report for a report item, and to mark complete otherwise", async () => {
    const { actionLinkWording } = await import("../meeting-reports");
    expect(actionLinkWording(meetingReportMarker(MEETING, "president_report")).plain).toBe("Attach the report");
    expect(actionLinkWording(null).plain).toBe("Mark complete");
    expect(actionLinkWording(`sponsor_post:${MEETING}:2026-09-01`).button).toBe("✅ Mark as complete");
  });

  it("carries that wording into the calendar file", async () => {
    const { buildActionIcs } = await import("../action-ics");
    const ics = buildActionIcs({
      id: "a", title: "Send in the report", description: null, dueDate: "2027-01-07",
      status: "open", completeToken: "tok", createdAt: "2026-11-25T00:00:00Z",
      linkLabel: "Attach the report",
    });
    expect(ics).toContain("Attach the report");
    expect(ics).not.toContain("Mark complete");
  });
});
