/**
 * The website contact form's subject choices, as the sender sees them.
 *
 * Shared by the form (app/contact/ContactForm.tsx) and the email each message
 * sends to the support address (lib/actions/contact.ts), so the email names
 * the subject in the sender's own words. Lives outside both because the form
 * is a client component and the action is a "use server" file, and neither
 * can export a constant the other can import.
 */
export const CONTACT_SUBJECTS = [
  { value: "general",              label: "General inquiry" },
  { value: "membership",           label: "Membership" },
  { value: "events",               label: "Events & conference" },
  { value: "benchmarking",         label: "Benchmarking survey" },
  { value: "partnership",          label: "Vendor partnership" },
  { value: "independence-defense", label: "Independence Defense Network" },
  { value: "other",                label: "Something else" },
] as const;

export function contactSubjectLabel(value: string): string {
  return CONTACT_SUBJECTS.find((s) => s.value === value)?.label ?? value;
}
