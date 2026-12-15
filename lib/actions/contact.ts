"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { getOptionalAuthContext } from "@/lib/auth/guards";
import { triggerAutomation } from "@/lib/comms/automation";
import { getPlatformIdentity } from "@/lib/data";
import { escapeHtml } from "@/lib/conference/order-receipt-lines";
import { contactSubjectLabel } from "@/lib/contact/subjects";
import { screenContactMessage } from "@/lib/contact/spam";

export interface ContactFormData {
  subject: string;
  name: string;
  email: string;
  organization?: string;
  message: string;
  is_idn: boolean;
}

export async function submitContactInquiry(
  data: ContactFormData
): Promise<{ success: true } | { success: false; error: string }> {
  // Basic validation
  if (!data.name.trim())    return { success: false, error: "Name is required." };
  if (!data.email.trim())   return { success: false, error: "Email is required." };
  if (!data.message.trim()) return { success: false, error: "Message is required." };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    return { success: false, error: "Please enter a valid email address." };
  }

  const authCtx = await getOptionalAuthContext();
  const userId  = authCtx?.userId ?? null;

  const db = createAdminClient();
  const { data: row, error } = await db
    .from("contact_inquiries")
    .insert({
      subject:      data.subject,
      name:         data.name.trim(),
      email:        data.email.trim().toLowerCase(),
      organization: data.organization?.trim() || null,
      message:      data.message.trim(),
      is_idn:       data.is_idn,
      user_id:      userId,
      status:       "new",
    })
    .select("id")
    .single();

  if (error || !row) {
    console.error("[contact] insert failed:", error);
    return { success: false, error: "Something went wrong. Please try again." };
  }

  // Saved first, so a slow or failed screen can never lose a message.
  const screening = await screenContactMessage({
    subject:      data.subject,
    name:         data.name,
    email:        data.email,
    organization: data.organization?.trim() || null,
    message:      data.message,
    isIdn:        data.is_idn,
    signedIn:     userId !== null,
  });

  if (screening.hold) {
    // The sender still sees "Message received". It stays on /admin/contact,
    // under Held as spam, with the reason; it just doesn't email info@.
    const { error: holdError } = await db
      .from("contact_inquiries")
      .update({ status: "spam", spam_reason: screening.reason })
      .eq("id", row.id);
    if (holdError) console.error("[contact] could not mark inquiry", row.id, "as spam:", holdError);
    return { success: true };
  }

  await notifySupportOfInquiry(row.id, data);

  return { success: true };
}

/**
 * Email the support address about a new form message, with reply-to set to
 * the sender so answering is just pressing reply.
 *
 * Until 2026-12-02 the form only saved the row, and nothing told anyone: 30
 * messages sat as "new" on /admin/contact, among them a prospect asking what
 * it costs to exhibit. The support address (platform_config.support_email),
 * never the global_admins audience: that list includes the board, and these
 * are members' own questions about logins and receipts.
 *
 * Never fails the submission. The message is already saved and listed on
 * /admin/contact either way. Awaited rather than fired off, because work left
 * running after a Server Action returns can be cut short on Vercel.
 */
async function notifySupportOfInquiry(inquiryId: string, data: ContactFormData): Promise<void> {
  try {
    const { supportEmail } = await getPlatformIdentity();
    if (!supportEmail) {
      console.error("[contact] no support email configured; inquiry", inquiryId, "not emailed");
      return;
    }
    const name = data.name.trim();
    const email = data.email.trim().toLowerCase();
    const organization = data.organization?.trim();
    const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? "https://www.campusstores.ca";

    const result = await triggerAutomation({
      triggerSource: "contact_form",
      triggerEventKey: `contact_inquiry:${inquiryId}`,
      templateKey: "contact_inquiry_received",
      automationMode: "auto_send",
      campaignName: `Website message: ${name}`,
      audience: { type: "custom_emails", filters: { emails: [supportEmail] } },
      replyTo: email,
      variableValues: {
        // The subject line is plain text; everything else lands in HTML.
        sender_name_plain: name,
        sender_name: escapeHtml(name),
        sender_email: escapeHtml(email),
        sender_org_line: organization ? `, ${escapeHtml(organization)}` : "",
        inquiry_subject: escapeHtml(contactSubjectLabel(data.subject)),
        message_html: escapeHtml(data.message.trim()).replace(/\r?\n/g, "<br>"),
        admin_url: `${appUrl}/admin/contact`,
      },
    });
    if (result.status === "failed") {
      console.error("[contact] notification failed for inquiry", inquiryId, result.error);
    }
  } catch (err) {
    console.error("[contact] notification threw for inquiry", inquiryId, err);
  }
}
