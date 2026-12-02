import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import DynamicSurveySection from "../DynamicSurveySection";
import { DEFAULT_FIELD_CONFIG } from "@/lib/benchmarking/default-field-config";

/**
 * The store-in-store answer is typed as text and held as a list, so the box has
 * to read a list back.
 */

const section = DEFAULT_FIELD_CONFIG.sections.find((s) => s.id === "technology_systems")!;

function render(formData: Record<string, unknown>) {
  return renderToStaticMarkup(
    <DynamicSurveySection
      sectionConfig={section}
      formData={formData}
      priorYearData={null}
      onFieldChange={() => {}}
      onDeltaFlag={async () => {}}
      deltaFlags={[]}
      isReadOnly={false}
      organizationName="Test"
      organizationProvince="Alberta"
    />,
  );
}

describe("a typed answer held as a list", () => {
  it("shows the stored answer as the text that was typed", () => {
    expect(render({ store_in_stores: ["A kiosk, run by Food Services"] })).toContain(
      'value="A kiosk, run by Food Services"',
    );
  });

  it("separates a 2025 answer that has two entries", () => {
    expect(render({ store_in_stores: ["Convenience Store", "Coffee Shop"] })).toContain(
      'value="Convenience Store, Coffee Shop"',
    );
  });
});
