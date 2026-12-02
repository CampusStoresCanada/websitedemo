import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import DynamicSurveySection from "../DynamicSurveySection";
import { DEFAULT_FIELD_CONFIG } from "@/lib/benchmarking/default-field-config";

/**
 * The store-in-store answer is typed as text and held as a list, so the box has
 * to read a list back; and a refused answer has to say so where it was typed.
 */

const section = DEFAULT_FIELD_CONFIG.sections.find((s) => s.id === "technology_systems")!;

function render(formData: Record<string, unknown>, unsavedErrors?: Record<string, string>) {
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
      unsavedErrors={unsavedErrors}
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

  it("says so under the question when the answer did not save, and only there", () => {
    const html = render({ store_in_stores: "No" }, { store_in_stores: "We could not save this answer." });
    expect(html.match(/Not saved\./g)).toHaveLength(1);
    const question = html.slice(html.indexOf('id="field-store_in_stores"'));
    expect(question.slice(0, question.indexOf("field-social_media_platforms"))).toContain(
      "Not saved. We could not save this answer.",
    );
    expect(render({ store_in_stores: "No" })).not.toContain("Not saved.");
  });
});
