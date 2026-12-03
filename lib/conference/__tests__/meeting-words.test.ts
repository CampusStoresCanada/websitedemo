import { describe, expect, it } from "vitest";
import ts from "typescript";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Connected Exhibitors host small groups of buyers AT THEIR OWN BOOTH on
 * Tuesday. There is no private room and no one-on-one meeting.
 *
 * Inside the code a `suite` is the scheduler's kind for the meeting use of a
 * booth (booth 107 includes suite 107). The kind stays general on purpose: a
 * different conference could sell real suites. But nobody outside the admin
 * setup screens should ever read the word: to a member, an exhibitor or CANCOLL
 * the place is "Booth 107" and the meeting is a small group.
 *
 * Steve corrected this on 2026-11-24, and it kept coming back anyway, because
 * the code's own vocabulary taught it to whoever wrote the next string: the
 * directory pop-ups promised "a meeting suite" and "one-on-one meetings", and
 * the member agenda would have printed "Suite 107" beside every Tuesday
 * meeting. A remembered rule did not hold, so this test holds it. It reads only
 * text a person can see (JSX text and string or template literals), never
 * comments or identifiers.
 *
 * If this fails on new copy, rewrite the copy. Do not add an exemption unless
 * the file is read only by staff setting up the scheduler.
 */

const ROOTS = ["app", "components", "lib"];

/** Staff-only: the scheduler's setup screens and errors, where `suite` is the kind's name. */
const STAFF_ONLY = [
  "components/admin/",
  "lib/scheduler/",
  "lib/actions/conference-scheduler.ts",
  "lib/actions/conference-schedule-assign.ts",
  "lib/actions/conference-entities.ts",
  "lib/conference/entity-kinds.ts",
];

/** Text where "suite" means something else entirely. */
const UNRELATED = new Set([
  "Suite, building (optional)", // a mailing address line
]);

const SUITE = /\bsuites?\b/i;
// Wrong everywhere, staff screens included: no meeting is ever one-on-one.
const NEVER = /\bone[- ]on[- ]one\b|\bprivate (suite|room)s?\b/i;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(path);
  }
  return out;
}

/** Every piece of visible text in a file: JSX text, and string and template literal parts. */
function visibleText(path: string): Array<{ line: number; text: string }> {
  const source = ts.createSourceFile(
    path,
    readFileSync(path, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: Array<{ line: number; text: string }> = [];
  const visit = (node: ts.Node) => {
    let text: string | null = null;
    if (ts.isJsxText(node)) text = node.text;
    else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      // A single word with no space is a key or a value ("suite",
      // "?view=suites"), not something a person reads as a sentence.
      if (/\s/.test(node.text)) text = node.text;
    }
    if (text && text.trim()) {
      found.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, text: text.trim() });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const files = ROOTS.flatMap((root) => sourceFiles(root));

describe("how a Connected Exhibitor meeting is described", () => {
  it("never says one-on-one or a private room, anywhere", () => {
    const hits = files.flatMap((f) =>
      visibleText(f)
        .filter(({ text }) => NEVER.test(text))
        .map(({ line, text }) => `${f}:${line}: ${text}`)
    );
    expect(hits).toEqual([]);
  });

  it("never says suite to a member, an exhibitor or CANCOLL: it is a booth", () => {
    const hits = files
      .filter((f) => !STAFF_ONLY.some((prefix) => f.startsWith(prefix)))
      .flatMap((f) =>
        visibleText(f)
          .filter(({ text }) => SUITE.test(text) && !UNRELATED.has(text))
          .map(({ line, text }) => `${f}:${line}: ${text}`)
      );
    expect(hits).toEqual([]);
  });

  it("still sees the words, so a pass means something", () => {
    // Guards the guard: if the walk or the parser broke, both tests above would
    // pass on nothing. The scheduler's own errors use the word on purpose.
    const staff = files
      .filter((f) => f.startsWith("lib/scheduler/"))
      .flatMap((f) => visibleText(f).filter(({ text }) => SUITE.test(text)));
    expect(files.length).toBeGreaterThan(500);
    expect(staff.length).toBeGreaterThan(0);
  });
});
