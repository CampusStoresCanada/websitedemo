import { describe, it, expect } from "vitest";
import { minutesTitle } from "@/lib/board/docx-export";

describe("minutesTitle", () => {
  it("matches the archive's existing file names", () => {
    expect(minutesTitle("2026-09-24")).toBe("Minutes - CSC Board Minutes - 2026-09-24");
  });
});
