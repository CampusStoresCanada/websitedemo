"use client";

import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { formatDeadline } from "@/lib/benchmarking/deadline";
import type { Benchmarking, DeltaFlag } from "@/lib/types/db";
import {
  saveBenchmarkingField,
  submitBenchmarkingSurvey,
  amendBenchmarkingSurvey,
  saveDeltaFlag,
} from "@/lib/actions/benchmarking-survey";
import type { SurveyFieldConfig } from "@/lib/benchmarking/default-field-config";
import { DEFAULT_FIELD_CONFIG } from "@/lib/benchmarking/default-field-config";
import { useAuth } from "@/components/providers/AuthProvider";
import UnsavedChangesGuard from "@/components/comms/UnsavedChangesGuard";
import { usePendingWrites, type SendResult } from "@/hooks/usePendingWrites";
import { loginWithNext } from "@/lib/auth/login-redirect";
import DynamicSurveySection from "./DynamicSurveySection";
import RespondentPicker from "./RespondentPicker";
import LocationsEditor from "./LocationsEditor";
import KeyDatesEditor from "./KeyDatesEditor";
import ServicesJourney from "./ServicesJourney";
import LogoConfirm from "./LogoConfirm";
import CategorySales from "./CategorySales";
import OtherIncomeEditor from "./OtherIncomeEditor";
import OtherExpensesEditor from "./OtherExpensesEditor";
import StaffingEditor from "./StaffingEditor";
import ReviewFinancials from "./ReviewFinancials";
import ReviewAllAnswers from "./ReviewAllAnswers";
import CompetitorsEditor from "./CompetitorsEditor";
import BetaResetPanel from "./BetaResetPanel";
import SurveyFlagCallout from "./SurveyFlagCallout";
import PrintWorksheetLink from "./PrintWorksheetLink";
import SocialOwner, { isInternalSocialAnswer } from "./SocialOwner";
import WagesAndBenefits from "./WagesAndBenefits";
import type { CompetitorRow } from "@/lib/actions/benchmarking-competitors";
import { matchesShowIf } from "@/lib/benchmarking/show-if";
import { iaEaContradiction } from "@/lib/benchmarking/iaea-consistency";
import {
  hasAnySales,
  submitErrorResolved,
  type SubmitErrorAbout,
} from "@/lib/benchmarking/completeness";
import type { SurveyCategory } from "@/lib/actions/benchmarking-categories";
import {
  seedServiceIncome,
  seedStaffFromContacts,
  type OtherIncomeRow,
  type OtherExpenseRow,
  type StaffRow,
} from "@/lib/actions/benchmarking-financials";
import {
  NAMED_EXPENSE_LINES,
  categorySalesTotal,
  sumFields,
} from "@/lib/benchmarking/financial-lines";
import type { KeyDate } from "@/lib/actions/benchmarking-profile";
import { keyDateYear, type ServiceStatus } from "@/lib/benchmarking/key-dates";
import type { SurveyLocation } from "@/lib/actions/benchmarking-locations";
import type { StoreContact } from "@/lib/actions/benchmarking-respondent";
import { parseUTC } from "@/lib/utils";

type AnswerValue = string | number | boolean | string[] | null;

/**
 * The actions catch their own errors, so a rejection means the request never got
 * an answer. Uncaught, it left "Submitting..." up for good.
 */
function noReply(
  error = "We could not reach the website.",
): Awaited<ReturnType<typeof submitBenchmarkingSurvey>> {
  return { success: false, error };
}

interface BenchmarkingSurveyFormProps {
  benchmarkingId: string;
  fiscalYear: number;
  organizationId: string;
  /** The CYCLE, not the submission — a note hangs off the survey. */
  surveyId: string;
  organizationName: string;
  organizationProvince: string;
  currentData: Benchmarking;
  priorYearData: Benchmarking | null;
  deltaFlags: DeltaFlag[];
  surveyClosesAt: string | null;
  fieldConfig?: SurveyFieldConfig | null;
  /** The store's known people, for the "who is filling this in" picker. */
  storeContacts?: StoreContact[];
  /** Per-location square footage — see LocationsEditor. */
  locations?: SurveyLocation[];
  /** Section 1 answers that live on the organisation, not the submission. */
  keyDates?: KeyDate[];
  /** Dates already on the organisation's profile, offered for adoption. */
  profileKeyDates?: { title: string; date: string }[];
  logos?: { logoUrl: string | null; logoHorizontalUrl: string | null; confirmedAt: string | null };
  /** §2 and §3, both category-driven. */
  gmCategories?: SurveyCategory[];
  cmCategories?: SurveyCategory[];
  /** §4, §7 and §6 — the rows a store adds itself. */
  otherIncome?: OtherIncomeRow[];
  otherExpenses?: OtherExpenseRow[];
  staff?: StaffRow[];
  /** §1 — who else sells to this store's students. */
  competitors?: CompetitorRow[];
  /** Appointed to break this on purpose. Unlocks the wipe. */
  isBetaTester?: boolean;
  /**
   * Prior fiscal years the printable worksheet will carry for this store,
   * newest first. ⛔ Not derivable from `priorYearData`, which is only
   * fiscal_year - 1 — see the query in app/benchmarking/survey/page.tsx.
   */
  worksheetPriorYears?: number[];
  /** Calculated figures this store has already overwritten, keyed by line. */
  figureOverrides?: Record<string, { stated: number; note: string }>;
}

export default function BenchmarkingSurveyForm({
  benchmarkingId,
  fiscalYear,
  organizationId,
  surveyId,
  organizationName,
  organizationProvince,
  currentData,
  priorYearData,
  deltaFlags: initialDeltaFlags,
  surveyClosesAt,
  fieldConfig,
  storeContacts = [],
  locations: initialLocations = [],
  keyDates: initialKeyDates = [],
  profileKeyDates = [],
  isBetaTester = false,
  logos,
  gmCategories: initialGmCategories = [],
  cmCategories: initialCmCategories = [],
  otherIncome: initialOtherIncome = [],
  otherExpenses: initialOtherExpenses = [],
  staff: initialStaff = [],
  competitors: initialCompetitors = [],
  worksheetPriorYears = [],
  figureOverrides = {},
}: BenchmarkingSurveyFormProps) {
  /*
    The lists a store builds itself live HERE, not in the editors that render
    them. ⛔ Do not move them back down.

    Only the active section is mounted. An editor that held its own rows in
    `useState(initialRows)` therefore re-seeded from the page-load snapshot
    every time the store left the section and came back — empty, for a draft
    that started empty. The rows were safely in the database the whole time;
    they simply stopped being on screen, the chips for categories already added
    reappeared, and clicking one returned "you already have that category".

    ⛔ The server props are a snapshot, not a subscription. Nothing on this page
    calls router.refresh(), so they are fixed from first render to reload, and
    the only live copy of these lists is the one held here. That is also what
    the whole-survey review reads: before this, §8 reported "None added" for
    everything added in the current sitting, which reads as lost work.

    Found 2026-10-29, on a store nine categories deep.
  */
  const [locations, setLocations] = useState<SurveyLocation[]>(initialLocations);
  const [keyDates, setKeyDates] = useState<KeyDate[]>(initialKeyDates);
  const [gmCategories, setGmCategories] = useState<SurveyCategory[]>(initialGmCategories);
  const [cmCategories, setCmCategories] = useState<SurveyCategory[]>(initialCmCategories);
  const [otherIncome, setOtherIncome] = useState<OtherIncomeRow[]>(initialOtherIncome);
  const [otherExpenses, setOtherExpenses] = useState<OtherExpenseRow[]>(initialOtherExpenses);
  const [staff, setStaff] = useState<StaffRow[]>(initialStaff);
  const [competitors, setCompetitors] = useState<CompetitorRow[]>(initialCompetitors);

  const config = useMemo(
    () => fieldConfig ?? DEFAULT_FIELD_CONFIG,
    [fieldConfig]
  );
  /** Field names the server filled from last year at submission. */
  const [carriedForward, setCarriedForward] = useState<string[]>([]);

  const sections = useMemo(
    () => [...config.sections].sort((a, b) => a.order - b.order),
    [config]
  );

  /**
   * The carried figures, as labels under their section headings.
   *
   * The server returns column names, which mean nothing to the person reading
   * the confirmation — "cm_print_new_total" is not a thing anybody recognises
   * as the number they just filed. Resolve them against the same config that
   * rendered the form, and drop any that no longer appear in it rather than
   * printing a raw column name.
   */
  const carriedForwardBySection = useMemo(() => {
    if (carriedForward.length === 0) return [];
    const wanted = new Set(carriedForward);
    return sections
      .map((section) => ({
        section: section.title,
        labels: section.fields
          .filter((f) => wanted.has(f.name))
          .sort((a, b) => a.order - b.order)
          .map((f) => f.label),
      }))
      .filter((g) => g.labels.length > 0);
  }, [carriedForward, sections]);

  const [activeSection, setActiveSection] = useState(0); // index into sections array
  /** The whole-survey read-through, opened before submitting. */
  const [reviewingAll, setReviewingAll] = useState(false);
  /**
   * True once the store has opened the review, so "Back to review" can appear
   * beside the section they went off to fix. Without it, changing one answer
   * meant walking back through every section in between.
   */
  const [hasReviewed, setHasReviewed] = useState(false);
  /**
   * The field to scroll to and light up when a section opens.
   *
   * `why` matters: a highlight set because an answer is MISSING should vanish
   * the moment it is supplied, but one set because somebody clicked an answer
   * in the review must not. That field already has a value, so clearing on
   * "is it answered yet" would wipe it before the scroll even finished.
   */
  const [highlight, setHighlight] = useState<{
    field: string;
    why: "required" | "review";
  } | null>(null);
  const highlightField = highlight?.field ?? null;
  const formTopRef = useRef<HTMLDivElement | null>(null);

  const [formData, setFormData] = useState<Record<string, unknown>>(
    currentData as unknown as Record<string, unknown>
  );
  const [deltaFlags, setDeltaFlags] = useState<DeltaFlag[]>(initialDeltaFlags);

  const [justSaved, setJustSaved] = useState(false);
  const [lastSaved, setLastSaved] = useState<Date | null>(
    currentData.updated_at ? new Date(currentData.updated_at) : null
  );
  const [submitError, setSubmitError] = useState<{
    text: string;
    about: SubmitErrorAbout;
  } | null>(null);
  /** Submit was pressed while an answer was still not saved. */
  const [submitHeld, setSubmitHeld] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  /*
    One pending save PER FIELD, not one for the whole form.

    This was a single shared timeout, cleared on every change — so a second
    field edited within the 800ms window cancelled the first field's save
    outright. Filling in the Square Footage Breakdown by tabbing wrote only the
    last box; the other three looked saved on screen, said "Last saved", and
    were never sent. Found by typing four numbers and reading the row back.

    Keyed by field name, so each debounces against itself and none of them can
    cancel another.
  */
  const saveTimersRef = useRef<Map<string, NodeJS.Timeout>>(new Map());

  const isSubmitted = formData.status === "submitted";
  const isReadOnly = isSubmitted;

  /*
    An answer is kept until the server has it.

    ⛔ It used to be sent once. When that failed the indicator said it would
    retry, nothing did, and the only copy was on screen. A store signed out
    part-way through lost everything typed after it (2026-11-30).

    Kept per person, so someone else signing in on this computer never files
    them, and in sessionStorage, so they outlive a reload or a sign-in in this
    tab and go when the tab does.
  */
  const { user } = useAuth();
  const [ownerId] = useState(user?.id ?? null);
  const isOwner = ownerId !== null && user?.id === ownerId;
  const [refusedAsSignedOut, setRefusedAsSignedOut] = useState(false);
  /** Remounts the open section: its boxes read their value once, on mount. */
  const [restored, setRestored] = useState(0);

  const sendAnswer = async (field: string, value: AnswerValue): Promise<SendResult> => {
    const result = await saveBenchmarkingField(benchmarkingId, field, value);
    if (result.success) {
      setRefusedAsSignedOut(false);
      setJustSaved(true);
      setLastSaved(new Date());
      // If server returned a corrected value, update local state
      if (result.correctedValue !== undefined) {
        setFormData((prev) => ({ ...prev, [field]: result.correctedValue }));
      }
      return "saved";
    }
    console.error(`Save failed for ${field}:`, result.error);
    if (result.retry) {
      if (result.retry === "signed_out") setRefusedAsSignedOut(true);
      return "retry";
    }
    // Validation messages name the column. Under the question, or beside its
    // label, "This answer" is the one they mean.
    return {
      refused: (result.error || "We could not save this answer.").replace(
        `"${field}"`,
        "This answer",
      ),
    };
  };

  const { waiting, queue } = usePendingWrites<AnswerValue>({
    key: `csc:survey-unsaved:${benchmarkingId}:${ownerId ?? "unknown"}`,
    storage: "session",
    send: sendAnswer,
    onRestore: (answers) => {
      if (isReadOnly) {
        queue.clear();
        return;
      }
      setFormData((prev) => ({
        ...prev,
        ...Object.fromEntries(answers.map((a) => [a.id, a.value])),
      }));
      setRestored((n) => n + 1);
    },
    paused: !isOwner,
  });

  useEffect(() => {
    if (!justSaved) return;
    const t = setTimeout(() => setJustSaved(false), 3000);
    return () => clearTimeout(t);
  }, [justSaved, lastSaved]);

  /*
    Moving between sections puts you at the TOP of the next one.

    Clicking Next left the reader exactly where they were on the page, which on
    a long section is its foot — so the next section opened already scrolled
    past its heading, its description, and often its first two questions.
  */
  const goToSection = useCallback(
    (idx: number, field?: string, why: "required" | "review" = "review") => {
      setReviewingAll(false);
      setActiveSection(idx);
      setHighlight(field ? { field, why } : null);

      /*
        One scroll, after the new section has actually rendered.

        Both scrolls used to fire inside a single animation frame: the section
        top went first and the field second, and because `smooth` scrolling is
        asynchronous the browser simply abandoned the second one. The field was
        the target that mattered and it was the one that lost, every time.

        Two frames, because the first only guarantees React has committed the
        state change, not that the new section's DOM is laid out — and an
        element with no layout scrolls to the wrong place.
      */
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const target = field ? document.getElementById(`field-${field}`) : null;
          if (target) {
            target.scrollIntoView({ behavior: "smooth", block: "center" });
            return;
          }
          formTopRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        }),
      );
    },
    [],
  );

  const openReview = useCallback(() => {
    setReviewingAll(true);
    setHasReviewed(true);
    setHighlight(null);
    requestAnimationFrame(() =>
      formTopRef.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
    );
  }, []);

  /*
    Two lists start from what we already hold, rather than from nothing.

    Both seeders used to run inside the section that shows their rows, which
    meant re-running on every visit to it, each time judging "has this been
    seeded?" against the page-load snapshot. §4 replaced the list wholesale on
    every visit; §6 re-added exactly the people the store had deleted. Up here
    they run once, on the mount that lasts as long as the page does.

    ⛔ Never a page reload to reveal what was seeded. Saves in this form are
    debounced by 800ms, so a reload can discard a figure typed seconds ago in
    another section.
  */
  const seeded = useRef(false);
  useEffect(() => {
    if (isReadOnly || seeded.current) return;
    seeded.current = true;
    let cancelled = false;

    void seedServiceIncome(benchmarkingId).then((r) => {
      if (!cancelled && r.rows.length > 0) setOtherIncome(r.rows);
    });

    // Only for a store that has not named its team yet: the seeder skips
    // contacts that already have a row, so running it over a list somebody has
    // pruned would put the pruned people back.
    if (initialStaff.length === 0) {
      void seedStaffFromContacts(benchmarkingId).then((r) => {
        if (!cancelled && r.rows.length > 0) setStaff(r.rows);
      });
    }

    return () => {
      cancelled = true;
    };
  }, [benchmarkingId, isReadOnly, initialStaff.length]);

  /*
    Running totals for the sections that show the store where it stands before
    asking for the next number. §4 is the first place merchandise and course
    materials are seen together, and §7 is the only place an expense total
    means anything while it is still being typed.
  */
  const merchandiseTotal = useMemo(() => categorySalesTotal(gmCategories), [gmCategories]);
  const courseMaterialsTotal = useMemo(() => categorySalesTotal(cmCategories), [cmCategories]);
  const namedExpenseTotal = useMemo(
    () => sumFields(formData, NAMED_EXPENSE_LINES),
    [formData],
  );

  /**
   * Jump to a section by id — what §8's statement lines do when clicked.
   *
   * Takes an id rather than an index because the index depends on the stored
   * config's ordering, and a review line that lands on the wrong section is
   * worse than one that does nothing.
   */
  const jumpToSection = useCallback(
    (sectionId: string) => {
      const idx = sections.findIndex((section) => section.id === sectionId);
      if (idx >= 0) goToSection(idx);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sections],
  );

  // Auto-save a single field with debounce
  const handleFieldChange = useCallback(
    (field: string, value: AnswerValue) => {
      setFormData((prev) => ({ ...prev, [field]: value }));

      if (isReadOnly) return;

      queue.put(field, value);

      // Debounce this field against itself.
      const pending = saveTimersRef.current.get(field);
      if (pending) clearTimeout(pending);
      const timer = setTimeout(() => {
        saveTimersRef.current.delete(field);
        void queue.send(field);
      }, 800);
      saveTimersRef.current.set(field, timer);
    },
    [queue, isReadOnly]
  );

  // Handle delta flag
  const handleDeltaFlag = useCallback(
    async (
      fieldName: string,
      previousValue: number | null,
      currentValue: number | null,
      action: "fixed" | "explained",
      explanation?: string
    ) => {
      const result = await saveDeltaFlag(
        benchmarkingId,
        fieldName,
        previousValue,
        currentValue,
        action,
        explanation
      );

      if (result.success) {
        if (action === "fixed") {
          setDeltaFlags((prev) => prev.filter((f) => f.field_name !== fieldName));
        } else {
          setDeltaFlags((prev) => {
            const existing = prev.findIndex((f) => f.field_name === fieldName);
            const newFlag = {
              id: "",
              benchmarking_id: benchmarkingId,
              field_name: fieldName,
              previous_value: previousValue,
              current_value: currentValue,
              pct_change: previousValue ? ((currentValue ?? 0) - previousValue) / previousValue * 100 : null,
              abs_change: (currentValue ?? 0) - (previousValue ?? 0),
              respondent_action: action,
              respondent_explanation: explanation ?? null,
              committee_status: "pending",
              committee_notes: null,
              reviewed_by: null,
              reviewed_at: null,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            } as DeltaFlag;

            if (existing >= 0) {
              const updated = [...prev];
              updated[existing] = newFlag;
              return updated;
            }
            return [...prev, newFlag];
          });
        }
      }
    },
    [benchmarkingId]
  );

  // Submit survey
  /**
   * Required answers that are still missing, in the order they are asked.
   *
   * ⛔ Skips anything a conditional is hiding. A store cannot answer a question
   * it was never shown, and demanding it would be a dead end with no box to
   * type in.
   */
  /**
   * The store says two things that cannot both be true.
   *
   * ⛔ A contradiction, not a missing answer, so it is checked separately and
   * worded differently. Adding the Inclusive or Equitable Access format in §3
   * means the store sells course materials through such a program; answering
   * "Neither" in §10 says it runs none. One of the two is wrong and only the
   * store knows which, so we point at both rather than picking a winner.
   */
  const iaeaContradiction = useMemo(() => {
    const message = iaEaContradiction({
      courseMaterialCategories: cmCategories,
      programType: formData.ia_ea_program_type,
    });
    if (!message) return null;
    return {
      sectionIdx: sections.findIndex((x) => x.id === "inclusive_access"),
      field: "ia_ea_program_type",
      message,
    };
  }, [cmCategories, formData.ia_ea_program_type, sections]);

  const missingRequired = useMemo(() => {
    const out: { sectionIdx: number; field: string; label: string; section: string }[] = [];
    sections.forEach((section, idx) => {
      section.fields
        .filter((f) => f.required && f.visible !== false)
        .filter((f) => !f.calculated && !f.displayOnly)
        .filter((f) => matchesShowIf(f.showIf, formData))
        .forEach((f) => {
          const v = formData[f.name];
          const empty =
            v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);
          if (empty) {
            out.push({ sectionIdx: idx, field: f.name, label: f.label, section: section.title });
          }
        });
    });
    return out;
  }, [sections, formData]);

  /*
    Clear the complaint as soon as it stops being true.

    The error and the amber ring used to persist until the next submit, so a
    store would fill in the box it had been sent to and still be looking at a
    message telling it the box was empty. missingRequired is already derived
    from formData, so watching it is enough.

    Done while rendering rather than in an effect, so the stale complaint is
    never painted first: React renders again at once with it gone.
  */
  if (
    highlight?.why === "required" &&
    !missingRequired.some((m) => m.field === highlight.field)
  ) {
    setHighlight(null);
  }
  if (
    submitError &&
    submitErrorResolved(submitError.about, {
      answersOutstanding: missingRequired.length > 0 || Boolean(iaeaContradiction),
      hasSales: hasAnySales(gmCategories, cmCategories),
    })
  ) {
    setSubmitError(null);
  }

  const handleSubmit = async (withoutRefused = false) => {
    // Take them to the first gap rather than naming it and leaving them to
    // hunt: the survey is ten sections long and the name of a field is not a
    // location.
    if (iaeaContradiction) {
      setSubmitError({ text: iaeaContradiction.message, about: "answers" });
      goToSection(iaeaContradiction.sectionIdx, iaeaContradiction.field, "required");
      return;
    }

    /*
      Not a field, so it cannot carry `required`: sales live on the category
      rows. A submission with no sales anywhere is not a thin submission, it is
      an empty one, and letting it into the aggregate moves every median it
      touches.
    */
    if (!hasAnySales(gmCategories, cmCategories)) {
      setSubmitError({
        text: "There are no sales figures anywhere yet. Add what you sold in General Merchandise or Course Materials before filing.",
        about: "sales",
      });
      const idx = sections.findIndex((x) => x.id === "general_merchandise");
      if (idx >= 0) goToSection(idx);
      return;
    }

    if (missingRequired.length > 0) {
      const first = missingRequired[0];
      setSubmitError({
        text:
          missingRequired.length === 1
            ? `“${first.label}” is still needed, in ${first.section}.`
            : `${missingRequired.length} required answers are still missing. The first is “${first.label}”, in ${first.section}.`,
        about: "answers",
      });
      goToSection(first.sectionIdx, first.field, "required");
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);

    // ⛔ Nothing still on its way may be filed over: submitting fills every
    // empty figure from last year, so a figure waiting here would be filed as
    // theirs.
    await queue.flush();
    const notSaved = queue.entries();
    /*
      Stop, say which, and let them decide. The list above the questions names
      each one.

      An answer that did not get through will save on its own, so submitting
      waits for it. One the server refused will not, and ⛔ that is never a dead
      end: a refusal may be our fault, as the store-in-store one was, and a
      store cannot be stuck on the deadline behind a question it has no way to
      save. "Submit without it" files over a refusal, and only a refusal.
    */
    const stillSaving = notSaved.some((e) => e.failed || e.refused === undefined);
    if (stillSaving || (notSaved.length > 0 && !withoutRefused)) {
      setSubmitHeld(true);
      setIsSubmitting(false);
      formTopRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    setSubmitHeld(false);

    // A reply that never came does not mean the submission did not arrive.
    const result = await submitBenchmarkingSurvey(benchmarkingId).catch(() =>
      noReply("We lost the connection, so we do not know if your survey was submitted. Reload the page to check."),
    );
    if (result.success) {
      // Figures the store left as last year's. Named rather than applied
      // silently — carry-forward cannot tell a deliberate blank from an
      // unvisited box, so the store gets to see which ones it filled and amend
      // if one of them was meant to be empty.
      setCarriedForward(result.carriedForward ?? []);
      setFormData((prev) => ({ ...prev, status: "submitted" }));
    } else {
      setSubmitError({
        text: result.error || "We could not submit your survey.",
        about: "request",
      });
      formTopRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
    setIsSubmitting(false);
  };

  // Amend survey
  const handleAmend = async () => {
    setIsSubmitting(true);
    setSubmitError(null);

    const result = await amendBenchmarkingSurvey(benchmarkingId).catch(() => noReply());
    if (result.success) {
      setFormData((prev) => ({ ...prev, status: "draft" }));
    } else {
      setSubmitError({
        text: result.error || "We could not open your survey for changes.",
        about: "request",
      });
    }
    setIsSubmitting(false);
  };

  // Leaving the page sends what is still inside its 800ms, rather than dropping it.
  useEffect(() => {
    const timers = saveTimersRef.current;
    return () => {
      for (const [field, t] of timers) {
        clearTimeout(t);
        void queue.send(field);
      }
      timers.clear();
    };
  }, [queue]);

  const signedOut = !isReadOnly && ownerId !== null && (refusedAsSignedOut || user === null);

  /**
   * The answers on screen that are not in the database, as the questions they
   * belong to, in the order asked. Read from the queue still holding them, so
   * an answer comes off this list by saving and in no other way.
   *
   * ⛔ A refusal used to be one message for the whole form, cleared after eight
   * seconds and by the next keystroke anywhere, beside an indicator promising a
   * retry nothing performed. Seven schools had their store-in-store answer
   * refused in November 2026, and five of them went on to file without it.
   */
  const unsavedAnswers = useMemo(() => {
    const notSaved = new Map(
      waiting.filter((w) => w.failed || w.refused !== undefined).map((w) => [w.id, w]),
    );
    // A refusal is named until the answer saves, even while a new one is typed.
    const why = (w: { refused?: string }) =>
      w.refused ??
      (signedOut ? "It will save once you sign in again." : "We will keep trying.");
    const located = sections.flatMap((section, sectionIdx) =>
      section.fields
        .filter((f) => notSaved.has(f.name))
        .map((f) => {
          const w = notSaved.get(f.name)!;
          return { field: f.name, label: f.label, sectionIdx, retrying: w.failed, error: why(w) };
        }),
    );
    // A few answers are written by an editor rather than a config field, so they
    // have no label here. Losing one of those unannounced is the same loss.
    const known = new Set(located.map((u) => u.field));
    const others = [...notSaved.values()]
      .filter((w) => !known.has(w.id))
      .map((w) => ({
        field: w.id,
        label: null,
        sectionIdx: null,
        retrying: w.failed,
        error: why(w),
      }));
    return [...located, ...others];
  }, [sections, waiting, signedOut]);

  const unsavedErrors = useMemo(
    () => Object.fromEntries(unsavedAnswers.map((u) => [u.field, u.error])),
    [unsavedAnswers],
  );
  const stillTrying = unsavedAnswers.filter((u) => u.retrying).length;
  /** Waiting to go, as opposed to sent and turned down. */
  const willSaveOnTheirOwn = waiting.filter((w) => w.refused === undefined).length;

  const priorData = priorYearData as unknown as Record<string, unknown> | null;

  const sectionProps = {
    highlightField,
    unsavedErrors,
    formData,
    priorYearData: priorData,
    onFieldChange: handleFieldChange,
    onDeltaFlag: handleDeltaFlag,
    deltaFlags,
    isReadOnly,
    organizationName,
    organizationProvince,
  };

  /*
    The worksheet's address, for the one line on the printed sheet whose whole
    job is to be typed back in by hand.

    ⛔ Never a hardcoded host. This said campusstorescanada.ca, which I had not
    checked: that domain does not exist at all (NXDOMAIN, no web host and no
    mail, measured 2026-12-02; CSC's mail is info@campusstores.ca), so a reader
    typing it in would have got nowhere, with no link to
    click and nothing to explain why. Derived from the same env var the rest of
    the app builds its links from, so it is correct wherever this is deployed,
    and degrades to a plain instruction rather than a broken address.
  */
  const appOrigin = (process.env.NEXT_PUBLIC_APP_URL ?? "").replace(/^https?:\/\//, "");
  const worksheetPrintAddress = appOrigin
    ? `${appOrigin}/benchmarking/worksheet`
    : "the Benchmarking section of the CSC website";

  return (
    <UnsavedChangesGuard
      unsaved={waiting.length > 0}
      message="Some of your answers have not saved yet. Leave anyway?"
    >
      {/*
        Paper, when somebody printed this page from the browser's own File menu.

        That is the one print route a page cannot intercept — ⌘P is taken over
        in PrintWorksheetLink, but the menu goes straight to the document. What
        used to come out was thirty sheets of collapsed sections and greyed-out
        selects: recognisably the survey, impossible to fill in. One sheet
        saying where the real worksheet is beats a ream of that.
      */}
      <div className="hidden print:block text-black">
        <h1 className="text-xl font-bold">FY{fiscalYear} Benchmarking Survey</h1>
        <p className="mt-3 text-sm">
          The online survey does not print usefully, so this page is deliberately
          not what comes out of the printer.
        </p>
        <p className="mt-2 text-sm">
          The worksheet is the printable version. It carries every question, your
          own figures from previous years where we hold them, and room to write
          this year&apos;s in by hand. It is at{" "}
          <strong>{worksheetPrintAddress}</strong>, or from the &ldquo;Print a blank
          copy&rdquo; link near the top of the survey.
        </p>
      </div>

    <div className="print:hidden">
      {/* Header */}
      <div className="mb-8">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">
              FY{fiscalYear} Benchmarking Survey
            </h1>
            <p className="text-gray-600 mt-1">{organizationName}</p>
          </div>
          {/* ⛔ Never "Saved" while something is not: the next question going in
              says nothing about the one before it. */}
          <SaveIndicator
            status={
              unsavedAnswers.length > 0
                ? "error"
                : waiting.length > 0
                  ? "saving"
                  : justSaved
                    ? "saved"
                    : "idle"
            }
            unsavedCount={unsavedAnswers.length}
            stillTrying={stillTrying > 0}
            signedOut={signedOut}
            lastSaved={lastSaved}
            isSubmitted={isSubmitted}
          />
        </div>

        {surveyClosesAt && (
          <p className="text-sm text-gray-500 mt-2">
            {/* closes_at is an exclusive boundary — see lib/benchmarking/deadline.ts */}
            Survey closes {formatDeadline(surveyClosesAt)}
          </p>
        )}

        {/*
          Print lives here rather than at the foot: gathering figures on paper
          is something you do BEFORE working through the form, so the control
          has to be visible from the question you are stuck on, not after the
          last one.
        */}
        <div className="mt-2">
          <PrintWorksheetLink priorYears={worksheetPriorYears} />
        </div>

        {isSubmitted && (
          <div className="mt-4 bg-green-50 border border-green-200 rounded-lg p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center">
                <svg className="w-5 h-5 text-green-600 mr-2" fill="currentColor" viewBox="0 0 20 20">
                  <path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" />
                </svg>
                <span className="text-green-800 font-medium">
                  Survey submitted successfully
                </span>
              </div>
              <button
                onClick={handleAmend}
                disabled={isSubmitting}
                className="text-sm text-green-700 hover:text-green-900 underline"
              >
                {isSubmitting ? "..." : "Amend Submission"}
              </button>
            </div>

            {/*
              What we filled in on their behalf, said out loud.

              Carry-forward cannot distinguish a box left alone because nothing
              changed from one left alone because it was never opened, and a
              store that cleared a figure deliberately gets last year's back.
              Listing them by label, grouped by section, is what makes that
              recoverable: they can see it, and Amend is right there.
            */}
            {carriedForward.length > 0 && (
              <div className="mt-3 border-t border-green-200 pt-3">
                <p className="text-sm text-green-900">
                  {carriedForward.length === 1
                    ? "One figure was carried forward unchanged from FY"
                    : `${carriedForward.length} figures were carried forward unchanged from FY`}
                  {fiscalYear - 1}, because you left them as they were:
                </p>
                <ul className="mt-2 space-y-1">
                  {carriedForwardBySection.map(({ section, labels }) => (
                    <li key={section} className="text-sm text-green-800">
                      <span className="font-medium">{section}:</span>{" "}
                      {labels.join(", ")}
                    </li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-green-700">
                  If any of those should be blank or different this year, choose
                  Amend Submission and correct them.
                </p>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Section Navigation */}
      <div ref={formTopRef} className="mb-6 flex scroll-mt-24 items-stretch gap-3 border-b border-gray-200">
        <nav className="flex flex-1 overflow-x-auto -mb-px" aria-label="Survey sections">
          {sections.map((section, idx) => (
            <button
              key={section.id}
              onClick={() => goToSection(idx)}
              className={`whitespace-nowrap px-4 py-3 border-b-2 text-sm font-medium transition-colors ${
                activeSection === idx && !reviewingAll
                  ? "border-[#EE2A2E] text-[#EE2A2E]"
                  : "border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300"
              }`}
            >
              {section.order}. {section.title}
            </button>
          ))}
        </nav>
        {/*
          Outside the scrolling list on purpose. Inside it, ten section tabs
          pushed this off the right-hand edge and the only way to find the
          review was to scroll a nav bar nobody scrolls.

          Shown after submitting too. Reading back what you filed is the most
          obvious thing to want once it is in, and hiding the only whole-survey
          view the moment it becomes a record made no sense.
        */}
        {(
          <button
            onClick={openReview}
            className={`-mb-px shrink-0 self-end whitespace-nowrap border-b-2 px-4 py-3 text-sm font-semibold transition-colors ${
              reviewingAll
                ? "border-[#EE2A2E] text-[#EE2A2E]"
                : "border-transparent text-[#163D6D] hover:border-[#163D6D]"
            }`}
          >
            {isSubmitted ? "Read back what you filed" : "Review all answers"}
          </button>
        )}
      </div>

      {/*
        Shown the moment the two answers disagree, not held back until submit.
        A store that finds out at the end has to go and work out which of two
        sections it got wrong; a store that sees it while it is still in one of
        them already knows.
      */}
      {iaeaContradiction && !isSubmitted && (
        <div className="mb-4 rounded-lg border-l-4 border-amber-500 bg-amber-50 p-3">
          <p className="text-sm font-semibold text-amber-900">
            Two answers disagree
          </p>
          <p className="mt-1 text-xs text-amber-900">{iaeaContradiction.message}</p>
          <div className="mt-2 flex flex-wrap gap-3">
            <button
              onClick={() => jumpToSection("course_materials")}
              className="text-xs font-medium text-amber-900 underline underline-offset-4"
            >
              Go to Section 3
            </button>
            <button
              onClick={() =>
                goToSection(iaeaContradiction.sectionIdx, iaeaContradiction.field, "review")
              }
              className="text-xs font-medium text-amber-900 underline underline-offset-4"
            >
              Go to Section 10
            </button>
          </div>
        </div>
      )}

      {/* Error display */}
      {submitError && (
        <div role="alert" className="mb-6 bg-red-50 border border-red-200 rounded-lg p-4 text-red-800">
          {submitError.text}
        </div>
      )}

      {/* Stays in view: it has to be seen from whichever question they are on. */}
      {signedOut && (
        <div
          role="alert"
          className="sticky top-16 z-40 mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"
        >
          You are signed out, so your answers are not saving.{" "}
          <a
            href={loginWithNext("/benchmarking")}
            target="_blank"
            rel="noopener"
            className="font-semibold underline underline-offset-4"
          >
            Sign in in a new tab
          </a>
          , then come back here.
          {willSaveOnTheirOwn > 0 &&
            ` ${
              willSaveOnTheirOwn === 1 ? "The answer" : `The ${willSaveOnTheirOwn} answers`
            } you entered will save on ${willSaveOnTheirOwn === 1 ? "its" : "their"} own.`}
        </div>
      )}

      {/*
        Stays until each answer saves, through every section and the review,
        because the question it is about is usually three screens up by the time
        the save comes back. Shown after filing too, for an answer that was left
        out of it.
      */}
      {unsavedAnswers.length > 0 && (
        <div
          role="alert"
          className="mb-4 rounded-lg border-l-4 border-red-600 bg-red-50 p-3 text-red-900"
        >
          <p className="text-sm font-semibold">
            {unsavedAnswers.length === 1
              ? "One of your answers is not saved"
              : `${unsavedAnswers.length} of your answers are not saved`}
          </p>
          <ul className="mt-1 space-y-1">
            {unsavedAnswers.map((u) => (
              <li key={u.field} className="text-xs">
                {u.sectionIdx !== null ? (
                  <button
                    type="button"
                    onClick={() => goToSection(u.sectionIdx, u.field, "review")}
                    className="font-medium underline underline-offset-4"
                  >
                    {u.label}
                  </button>
                ) : null}{" "}
                {u.error}
              </li>
            ))}
          </ul>
          <p className="mt-2 text-xs">
            You can still see what you typed, but it is not part of your survey
            until it saves.
            {unsavedAnswers.some((u) => !u.retrying) &&
              " If an answer will not save, flag the question so we can look into it."}
          </p>
          {submitHeld && !isSubmitted && (
            <div className="mt-2 border-t border-red-200 pt-2 text-xs">
              {stillTrying > 0 ? (
                <p className="font-medium">
                  Your survey was not submitted, because{" "}
                  {stillTrying === 1
                    ? "an answer has not saved yet. Submit again once it has."
                    : `${stillTrying} answers have not saved yet. Submit again once they have.`}
                </p>
              ) : (
                <>
                  <p className="font-medium">
                    Your survey was not submitted. If you submit now,{" "}
                    {unsavedAnswers.length === 1
                      ? "this answer will be left out."
                      : "these answers will be left out."}
                  </p>
                  {reviewingAll && (
                    <button
                      type="button"
                      onClick={() => void handleSubmit(true)}
                      disabled={isSubmitting}
                      className="mt-1 font-medium underline underline-offset-4 disabled:opacity-50"
                    >
                      {unsavedAnswers.length === 1 ? "Submit without it" : "Submit without them"}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* Active Section */}
      <div className="bg-white border border-gray-200 rounded-lg p-6 shadow-sm">
        {reviewingAll && (
          <ReviewAllAnswers
            config={config}
            formData={formData}
            fiscalYear={fiscalYear}
            lists={{
              gmCategories,
              cmCategories,
              otherIncome,
              otherExpenses,
              staff,
              competitors,
              locations,
              keyDates,
            }}
            onJumpToSection={jumpToSection}
            onJumpToField={(sectionId, fieldName) => {
              const idx = sections.findIndex((x) => x.id === sectionId);
              if (idx >= 0) goToSection(idx, fieldName, "review");
            }}
            onClose={() => goToSection(activeSection)}
          />
        )}
        {!reviewingAll && sections[activeSection] && (
          <>
            {/*
              Above the questions, because "who is answering" is not one of the
              questions — it decides who a reviewer rings in November, and it is
              the one thing on this page a store should not have to retype.
            */}
            {sections[activeSection]?.id === "institution_profile" && (
            <RespondentPicker
              benchmarkingId={benchmarkingId}
              contacts={storeContacts}
              initialContactId={
                (formData.respondent_contact_id as string | null) ?? null
              }
              initialDelegated={Boolean(formData.respondent_delegate_profile_id)}
              isReadOnly={isReadOnly}
            />
          )}
            <DynamicSurveySection
              key={restored}
              sectionConfig={sections[activeSection]}
              {...sectionProps}
              /* §2 and §3 are category-driven: the store says what it carries
                 before we ask anything about it. */
              beforeFields={
                sections[activeSection]?.id === "general_merchandise" ? (
                  <CategorySales
                    key="general_merchandise"
                    benchmarkingId={benchmarkingId}
                    scope="general_merchandise"
                    categories={gmCategories}
                    onCategoriesChange={setGmCategories}
                    locations={locations}
                    contacts={storeContacts}
                    isReadOnly={isReadOnly}
                  />
                ) : sections[activeSection]?.id === "course_materials" ? (
                  /*
                    Still keyed. Both branches render CategorySales at the same
                    position in the tree, so without a key React reuses the one
                    instance across the switch and whatever it holds of its own
                    goes with it — today the error line, so §3 would open under
                    a complaint about a category in §2. The lists themselves no
                    longer travel that way; they are held above.
                  */
                  <CategorySales
                    key="course_materials"
                    benchmarkingId={benchmarkingId}
                    scope="course_materials"
                    categories={cmCategories}
                    onCategoriesChange={setCmCategories}
                    locations={locations}
                    contacts={storeContacts}
                    isReadOnly={isReadOnly}
                  />
                ) : sections[activeSection]?.id === "other_income" ? (
                  /* The running total leads the section: this is the first
                     place a store sees merchandise and course materials
                     together, and it is the context for everything under it. */
                  <OtherIncomeEditor
                    benchmarkingId={benchmarkingId}
                    rows={otherIncome}
                    onRowsChange={setOtherIncome}
                    merchandiseTotal={merchandiseTotal}
                    courseMaterialsTotal={courseMaterialsTotal}
                    centralFunding={
                      typeof formData.central_funding === "number"
                        ? formData.central_funding
                        : 0
                    }
                    isReadOnly={isReadOnly}
                  />
                ) : null
              }
            />
            {/* §9 — "store staff" names an arrangement, not a person. */}
            {sections[activeSection]?.id === "technology_systems" &&
              isInternalSocialAnswer(formData.social_media_run_by) && (
                <SocialOwner
                  benchmarkingId={benchmarkingId}
                  contacts={storeContacts}
                  value={
                    typeof formData.social_media_run_by_contact_id === "string"
                      ? formData.social_media_run_by_contact_id
                      : null
                  }
                  onChange={(id) => handleFieldChange("social_media_run_by_contact_id", id)}
                  isReadOnly={isReadOnly}
                />
              )}
            {/* §6 — pay as a grid, so benefits sit beside the wages they go with. */}
            {sections[activeSection]?.id === "staffing" && (
              <WagesAndBenefits
                formData={formData}
                onFieldChange={handleFieldChange}
                isReadOnly={isReadOnly}
              />
            )}
            {/* §6 — the team, not just the headcount above it. */}
            {sections[activeSection]?.id === "staffing" && (
              <StaffingEditor
                benchmarkingId={benchmarkingId}
                staff={staff}
                onStaffChange={setStaff}
                isReadOnly={isReadOnly}
              />
            )}
            {/* §7 — the escape hatch, under the lines we named. */}
            {sections[activeSection]?.id === "expenses" && (
              <OtherExpensesEditor
                benchmarkingId={benchmarkingId}
                rows={otherExpenses}
                onRowsChange={setOtherExpenses}
                namedExpenseTotal={namedExpenseTotal}
                isReadOnly={isReadOnly}
              />
            )}
            {/* §8 — everything above, as one statement they can check. */}
            {sections[activeSection]?.id === "review_financials" && (
              <ReviewFinancials
                surveyId={surveyId}
                organizationId={organizationId}
                overrides={figureOverrides}
                gmCategories={gmCategories}
                cmCategories={cmCategories}
                otherIncome={otherIncome}
                otherExpenses={otherExpenses}
                formData={formData}
                onJumpToSection={jumpToSection}
              />
            )}
            {sections[activeSection]?.id === "institution_profile" && (
              <LocationsEditor
                benchmarkingId={benchmarkingId}
                locations={locations}
                onLocationsChange={setLocations}
                isReadOnly={isReadOnly}
              />
            )}
            {sections[activeSection]?.id === "institution_profile" && (
              <>
                {/*
                  One editor, twice: the year being reported, then the year
                  ahead. Both write the same table and are told apart by
                  academic_year, so the split is a filter rather than a second
                  store. keyDateYear is the only place that decides which
                  group a row is in, because the printed worksheet has to
                  agree with this screen.

                  ⛔ Both are handed the SAME setKeyDates. The actions return
                  the whole list back, so a row added in one block has to land
                  in the state both blocks read or it vanishes from the other
                  until a reload.
                */}
                {(["reported", "ahead"] as const).map((variant) => (
                  <KeyDatesEditor
                    key={variant}
                    variant={variant}
                    benchmarkingId={benchmarkingId}
                    dates={keyDates.filter(
                      (d) => keyDateYear(d.academicYear, fiscalYear) === variant,
                    )}
                    allDates={keyDates}
                    onDatesChange={setKeyDates}
                    fiscalYear={fiscalYear}
                    isReadOnly={isReadOnly}
                    isSemesterBased={formData.is_semester_based === true}
                    inventoryCountStyle={
                      typeof formData.inventory_count_style === "string"
                        ? formData.inventory_count_style
                        : null
                    }
                    profileSuggestions={profileKeyDates}
                  />
                ))}
                <CompetitorsEditor
                  benchmarkingId={benchmarkingId}
                  rows={competitors}
                  onRowsChange={setCompetitors}
                  isReadOnly={isReadOnly}
                />
                <ServicesJourney
                  benchmarkingId={benchmarkingId}
                  initialStatus={
                    (formData.service_status as Record<string, ServiceStatus> | null) ?? {}
                  }
                  isReadOnly={isReadOnly}
                />
                {logos && (
                  <LogoConfirm
                    benchmarkingId={benchmarkingId}
                    organizationId={organizationId}
                    logoUrl={logos.logoUrl}
                    logoHorizontalUrl={logos.logoHorizontalUrl}
                    confirmedAt={logos.confirmedAt}
                    isReadOnly={isReadOnly}
                  />
                )}
              </>
            )}
          </>
        )}
      </div>

      {/*
        Shown once, on first arrival, pointing at the toolkit.

        ⛔ Not gated to beta testers. A member guessing at a question during the
        real round is the same loss as a beta tester guessing during the trial,
        and we only hear about either if asking is easier than guessing.
      */}
      {!isReadOnly && <SurveyFlagCallout />}

      {/* The wipe, at the foot, for the people asked to break this. */}
      {isBetaTester && !isReadOnly && (
        <BetaResetPanel benchmarkingId={benchmarkingId} />
      )}

      {/* Navigation + Submit */}
      <div className="mt-6 flex items-center justify-between">
        <button
          onClick={() => goToSection(Math.max(0, activeSection - 1))}
          disabled={activeSection === 0 || reviewingAll}
          className="px-4 py-2 text-sm font-medium text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          Previous
        </button>

        <div className="flex items-center gap-3">
          {reviewingAll ? (
            /*
              The only place Submit lives. Reviewing is not submitting, and the
              old flow put the two on the same button at the end of §10 — so the
              last thing a store did before filing was answer a question about
              Inclusive Access, not read back what it had said.
            */
            !isSubmitted && (
              <button
                onClick={() => void handleSubmit()}
                disabled={isSubmitting}
                className="px-8 py-2.5 text-sm font-medium text-white bg-[#EE2A2E] rounded-lg hover:bg-[#D92327] disabled:opacity-50"
              >
                {isSubmitting ? "Submitting..." : "Submit Survey"}
              </button>
            )
          ) : hasReviewed && !isSubmitted ? (
            /*
              Once they have been to the review, the primary button IS the way
              back. It used to be a banner at the top of the page, which is not
              where this form teaches anyone to navigate: every other move is
              made from this corner, and a control somewhere else does not read
              as navigation at all.

              Next section stays as a quiet link beside it. Someone who came
              from the review to fix one thing wants to go back; someone who
              decided to keep working forward should not be sent to the tab bar
              to do it.
            */
            <>
              {activeSection < sections.length - 1 && (
                <button
                  onClick={() => goToSection(activeSection + 1)}
                  className="text-sm font-medium text-gray-600 underline underline-offset-4 hover:text-gray-900"
                >
                  Next section
                </button>
              )}
              <button
                onClick={openReview}
                className="rounded-lg bg-[#163D6D] px-8 py-2.5 text-sm font-medium text-white hover:bg-[#12325a]"
              >
                Return to review
              </button>
            </>
          ) : activeSection < sections.length - 1 ? (
            <button
              onClick={() => goToSection(Math.min(sections.length - 1, activeSection + 1))}
              className="px-6 py-2 text-sm font-medium text-white bg-[#EE2A2E] rounded-lg hover:bg-[#D92327]"
            >
              Next Section
            </button>
          ) : !isSubmitted ? (
            <button
              onClick={openReview}
              className="px-8 py-2.5 text-sm font-medium text-white bg-[#163D6D] rounded-lg hover:bg-[#12325a]"
            >
              Review your answers
            </button>
          ) : null}
        </div>
      </div>
    </div>
    </UnsavedChangesGuard>
  );
}

// Save status indicator
function SaveIndicator({
  status,
  unsavedCount,
  stillTrying,
  signedOut,
  lastSaved,
  isSubmitted,
}: {
  status: "idle" | "saving" | "saved" | "error";
  unsavedCount: number;
  /** At least one of them did not get through, and is sent again. */
  stillTrying: boolean;
  signedOut: boolean;
  lastSaved: Date | null;
  isSubmitted: boolean;
}) {
  if (isSubmitted) return null;

  return (
    <div className="text-sm text-gray-500">
      {status === "saving" && (
        <span className="flex items-center">
          <span className="w-2 h-2 bg-amber-400 rounded-full mr-2 animate-pulse" />
          Saving...
        </span>
      )}
      {status === "saved" && (
        <span className="flex items-center text-green-600">
          <svg className="w-4 h-4 mr-1" fill="currentColor" viewBox="0 0 20 20">
            <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
          </svg>
          Saved
        </span>
      )}
      {status === "error" && (
        <span className="text-red-600">
          {unsavedCount === 1 ? "1 answer" : `${unsavedCount} answers`} not saved
          {stillTrying ? (signedOut ? " yet" : " yet, retrying") : ""}
        </span>
      )}
      {status === "idle" && lastSaved && (
        <span>
          Last saved {lastSaved.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit" })}
        </span>
      )}
    </div>
  );
}
