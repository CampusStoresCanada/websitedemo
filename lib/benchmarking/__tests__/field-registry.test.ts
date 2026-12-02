import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";
import { FIELD_REGISTRY, type FieldDef } from "@/lib/benchmarking/field-registry";
import { DEFAULT_FIELD_CONFIG } from "@/lib/benchmarking/default-field-config";
import type { FieldConfig } from "@/lib/benchmarking/default-field-config";

/**
 * The survey has two lists of allowed answers and they have to be the same one.
 *
 * The field config decides what a store SEES in a dropdown; the registry decides
 * what the save action ACCEPTS. They drifted five times in a single rebuild, and
 * every time the symptom was identical and baffling: a store picks an option
 * that is right there on the screen, and the form rejects it.
 *
 * Nothing about that is visible to tsc, to a reviewer, or to anyone who is not
 * holding both files open at once — which is why it kept happening.
 */

const allFields: FieldConfig[] = DEFAULT_FIELD_CONFIG.sections.flatMap((s) => s.fields);

describe("field config and save registry", () => {
  it("never offers an option the save action would reject", () => {
    const problems: string[] = [];

    for (const field of allFields) {
      const def = FIELD_REGISTRY[field.name];
      if (!def || !field.options) continue;
      // allowOther means the list is a prompt rather than a closed set, so an
      // unlisted value is accepted by design.
      if (def.allowOther) continue;
      if (!def.options) continue;

      const rejected = field.options.filter((o) => !def.options!.includes(o));
      if (rejected.length > 0) {
        problems.push(`${field.name}: config offers ${JSON.stringify(rejected)}, registry does not accept them`);
      }
    }

    expect(problems).toEqual([]);
  });

  it("accepts a typed answer wherever the form offers one", () => {
    // "Something else" opens a box. Five dropdowns offered it while the save
    // action held them to their list, so nothing typed there could be stored.
    const problems = allFields
      .filter((f) => f.allowOther && !FIELD_REGISTRY[f.name]?.allowOther)
      .map((f) => f.name);

    expect(problems).toEqual([]);
  });

  it("agrees with the registry about which fields are lists", () => {
    const problems: string[] = [];

    for (const field of allFields) {
      const def = FIELD_REGISTRY[field.name];
      if (!def) continue;
      const configIsList = field.type === "multiselect";
      const registryIsList = def.type === "multiselect";
      if (configIsList !== registryIsList) {
        problems.push(
          `${field.name}: config says ${field.type}, registry says ${def.type} — one writes an array and the other a string`,
        );
      }
    }

    expect(problems).toEqual([]);
  });

  it("has a registry entry for every visible field a store can answer", () => {
    const missing = allFields
      .filter((f) => f.visible !== false)
      .filter((f) => !f.calculated && !f.displayOnly)
      .filter((f) => !f.name.startsWith("_calc"))
      .filter((f) => !FIELD_REGISTRY[f.name])
      .map((f) => f.name);

    expect(missing).toEqual([]);
  });
});

/**
 * The third list, and the one that decides whether an answer exists at all: the
 * database column.
 *
 * The config and the registry agreed with each other that store_in_stores was
 * text. The column was text[], so every answer typed into it was rejected from
 * the day the survey opened, and the two tests above passed throughout.
 *
 * Read from database.types.ts because it is the only copy of the schema in the
 * repo and it is regenerated, never hand-kept. It is types only, so there is
 * nothing to import at runtime; hence the text.
 */
describe("save registry and database columns", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../../database.types.ts", import.meta.url)),
    "utf8",
  );
  const row = source.match(/^ {6}benchmarking: \{\n {8}Row: \{\n([\s\S]*?)^ {8}\}/m)?.[1] ?? "";
  const columns = new Map(
    [...row.matchAll(/^ {10}(\w+): (.+)$/gm)].map((m) => [m[1], m[2].replace(" | null", "")]),
  );

  function stored(def: FieldDef): string {
    if (def.type === "multiselect" || def.storedAsList) return "string[]";
    if (def.type === "boolean") return "boolean";
    if (["currency", "number", "integer", "percentage"].includes(def.type)) return "number";
    return "string";
  }

  it("found the benchmarking table", () => {
    // Without this, a change to the generated layout would leave the check
    // below comparing every field against nothing.
    expect(columns.get("fiscal_year")).toBe("number");
    expect(columns.get("pos_system")).toBe("string[]");
  });

  it("stores every answer in the shape its column holds", () => {
    const problems: string[] = [];

    for (const [name, def] of Object.entries(FIELD_REGISTRY)) {
      const column = columns.get(name);
      if (column !== stored(def)) {
        problems.push(`${name}: registry stores ${stored(def)}, column is ${column ?? "missing"}`);
      }
    }

    expect(problems).toEqual([]);
  });
});
