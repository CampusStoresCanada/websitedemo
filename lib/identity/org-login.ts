import { createAdminClient } from "@/lib/supabase/admin";
import { enqueueCircleSync } from "@/lib/circle/sync";
import { circleAccessGroupForOrgType, getAccessGroupIds } from "@/lib/circle/config";
import {
  ensureKnownPerson,
  ensurePersonForUser,
  linkUserToPerson,
  upsertPersonContact,
} from "@/lib/identity/lifecycle";
import { sendTransactional } from "@/lib/comms/send";
import { findUserByEmail } from "@/lib/supabase/user-lookup";

/**
 * What actually happened, for callers that need to distinguish outcomes
 * rather than parse `error` strings.
 */
export type InviteOutcome =
  | "invited"
  | "added_existing_account"
  | "reactivated"
  | "already_member";

export interface ProvisionOrgLoginResult {
  success: boolean;
  error?: string;
  outcome?: InviteOutcome;
}

/**
 * Create (or attach) the auth account and org membership behind an email,
 * sending the invite when the account is new.
 *
 * Unguarded — every caller must authorize first. It lives here rather than
 * inside the inviteOrgUser server action so the add-contact flow can share it
 * without going through a second identity sync.
 */
export async function provisionOrgLogin(params: {
  orgId: string;
  email: string;
  role: "member" | "org_admin";
  /**
   * Create the person + contact projection for this email before
   * provisioning. Callers that just wrote those records themselves pass
   * false: ensureKnownPerson overwrites title/work_phone/mobile_phone with
   * whatever it is handed, so re-running it here with only a name and email
   * would blank the details the caller just saved.
   */
  syncIdentity: boolean;
  /** Existing person to fall back to when linking. Used when syncIdentity is false. */
  personId?: string | null;
  /**
   * How a brand-new account hears about it. "code" (the default) emails the
   * set-up code. "silent" sends nothing: the caller's own email carries the
   * way in, and the sign-in page emails a code to any address with an account.
   * The paid day-pass mint uses it so a buyer gets one email, the registration
   * confirmation, rather than three.
   */
  newAccount?: "code" | "silent";
  /**
   * The name a brand-new account carries (profiles.display_name, via the
   * handle_new_user trigger). Without it the account is named after its email
   * address, which is what /me then shows as the person's name. Defaults to
   * the contact's own name; never renames an existing account.
   */
  displayName?: string | null;
  /**
   * Send "You've been added to <org> as a member". False for a non-member
   * conference attendee, whom that sentence would mislead. Default true.
   */
  announce?: boolean;
}): Promise<ProvisionOrgLoginResult> {
  const { orgId, role } = params;
  const adminClient = createAdminClient();
  const normalizedEmail = params.email.trim().toLowerCase();

  try {
    const { data: orgRow } = await adminClient
      .from("organizations")
      .select("id, name, tenant_id, circle_tag_id, type")
      .eq("id", orgId)
      .maybeSingle();

    if (!orgRow) {
      return { success: false, error: "Organization not found" };
    }

    let knownPersonId: string | null = params.personId ?? null;

    if (params.syncIdentity) {
      // Prefer an already-known real name over the raw email. A contact for
      // this email/org often already exists — e.g. an admin registering a
      // known person (by name) for a conference, which invites them under the
      // hood via resolveAssigneeForEmail() below. Passing the email as `name`
      // unconditionally used to overwrite that person's real contact name
      // with their email address on every invite, a confirmed real bug —
      // ensureKnownPerson's own existing-person match doesn't touch the name
      // field, but upsertPersonContact's existing-contact match does, and a
      // non-empty `name` here always wins over the record's real one.
      const { data: existingContact } = await adminClient
        .from("contacts")
        .select("name")
        .eq("organization_id", orgId)
        .or(`work_email.eq.${normalizedEmail},email.eq.${normalizedEmail}`)
        .limit(1)
        .maybeSingle();
      const knownName = existingContact?.name?.trim() || normalizedEmail;

      const knownPerson = await ensureKnownPerson({
        organizationId: orgId,
        tenantId: orgRow.tenant_id,
        name: knownName,
        email: normalizedEmail,
      });
      knownPersonId = knownPerson.personId;

      if (knownPerson.personId) {
        await upsertPersonContact({
          organizationId: orgId,
          personId: knownPerson.personId,
          name: knownName,
          email: normalizedEmail,
          contactType: ["directory"],
        });
      }
    }

    const displayName = params.displayName?.trim() || (await contactName(adminClient, knownPersonId));

    const attached = await attachLoginToContact({
      orgId,
      email: normalizedEmail,
      role,
      contactId: knownPersonId,
      displayName,
      ifAlreadyActive: "refuse",
    });

    if (!attached.success || !attached.userId) {
      if (attached.membership === "already_active") {
        return {
          success: false,
          outcome: "already_member",
          error: "User is already an active member of this organization",
        };
      }
      return { success: false, error: attached.error ?? "Failed to add user to organization" };
    }

    const userId = attached.userId;
    const isNewAccount = attached.isNewAccount === true;

    if (attached.membership === "reactivated") {
      if (params.announce !== false) sendTransactional({
        templateKey: "org_user_added_to_org",
        to: normalizedEmail,
        variables: { user_name: normalizedEmail, org_name: orgRow.name ?? orgId, role },
      }).catch(() => {});
      return { success: true, outcome: "reactivated" };
    }

    // The contact this login belongs to. Circle queue rows are keyed by
    // contact — entity_id used to be handed the auth user id instead, which
    // points at no contacts row at all, so every tool that joins on it (the
    // ops panel, the access-group reconcile) saw an orphan.
    const circleContactId = attached.linkedContactId ?? null;

    // ── Circle: link, then group, then tag ───────────────────────────────────
    // This used to queue the tag alone. add_tag and add_to_access_group both
    // address the member by email, so against someone Circle has never seen
    // they 404 — which is what happened to every invite for a brand-new
    // person. link_member is find-or-create and runs first for that reason;
    // it is a no-op for anyone already linked. The access group was simply
    // missing, so an invited user got their org tag and never the Members or
    // Partners access that comes with it.
    const circleEntityId = circleContactId ?? userId;

    await enqueueCircleSync({
      operation: "link_member",
      entityType: "contact",
      entityId: circleEntityId,
      // ⛔ The person's name, not their address. Creating an account Circle
      // already has renames it, and the nightly sweep copies that name back.
      payload: { email: normalizedEmail, name: displayName ?? normalizedEmail },
      orgId,
      idempotencyKey: `invite-link:${circleEntityId}`,
    });

    const inviteGroupId = circleAccessGroupForOrgType(orgRow.type, getAccessGroupIds());

    if (inviteGroupId) {
      await enqueueCircleSync({
        operation: "add_to_access_group",
        entityType: "contact",
        entityId: circleEntityId,
        payload: { groupId: inviteGroupId, email: normalizedEmail },
        orgId,
        idempotencyKey: `invite-access:${circleEntityId}:${inviteGroupId}`,
      });
    }

    if (orgRow.circle_tag_id) {
      await enqueueCircleSync({
        operation: "add_tag",
        entityType: "contact",
        entityId: circleEntityId,
        payload: { tagId: Number(orgRow.circle_tag_id), email: normalizedEmail },
        orgId,
        idempotencyKey: `invite-tag:${circleEntityId}:${orgRow.circle_tag_id}`,
      });
    }

    if (params.announce !== false) {
      sendTransactional({
        templateKey: "org_user_added_to_org",
        to: normalizedEmail,
        variables: { user_name: normalizedEmail, org_name: orgRow.name ?? orgId, role },
      }).catch(() => {});
    }

    // Last, so a failed email leaves a whole login behind it: the person can
    // still get their own code from Forgot password.
    if (isNewAccount && (params.newAccount ?? "code") === "code") {
      const sent = await sendAccountSetupCode(adminClient, normalizedEmail, displayName);
      if (!sent.ok) {
        console.error("[provisionOrgLogin] Set-up code not sent:", sent.error);
        return {
          success: false,
          error: `Their login was created, but the set-up email did not go out (${sent.error}). They can get a code from Forgot password on the sign-in page.`,
        };
      }
    }

    return {
      success: true,
      outcome: isNewAccount ? "invited" : "added_existing_account",
    };
  } catch (err) {
    console.error("[provisionOrgLogin] Unexpected error:", err);
    return {
      success: false,
      error: err instanceof Error ? err.message : "Unknown error",
    };
  }
}

/** The contact's name, or null when there is none or it is just an address. */
async function contactName(
  db: ReturnType<typeof createAdminClient>,
  contactId: string | null
): Promise<string | null> {
  if (!contactId) return null;
  const { data } = await db.from("contacts").select("name").eq("id", contactId).maybeSingle();
  const name = data?.name?.trim();
  return name && !name.includes("@") ? name : null;
}

/**
 * Email a brand-new account its 6-digit set-up code.
 *
 * ⛔ A code, never a link. This used to be Supabase's own invite, whose
 * single-use link Microsoft's mail scanner opens within seconds of delivery.
 * Ten people invited in November 2026 had theirs spent before they saw it, and
 * the account then read as signed in. Same email, same code and same
 * /reset-password page as an application approval.
 */
async function sendAccountSetupCode(
  db: ReturnType<typeof createAdminClient>,
  email: string,
  name: string | null
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const { data, error } = await db.auth.admin.generateLink({ type: "recovery", email });
    const code = data?.properties?.email_otp;
    if (error || !code) return { ok: false, error: error?.message ?? "no code was issued" };

    // Loaded here, not at the top: the email client needs its API key the
    // moment the module loads.
    const { accountInviteEmail, sendEmail } = await import("@/lib/email/send");
    const invite = await accountInviteEmail(name ?? "there", code, email);
    const sent = await sendEmail({ to: email, subject: invite.subject, html: invite.html });
    return sent.success ? { ok: true } : { ok: false, error: sent.error ?? "the email was refused" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "unknown error" };
  }
}

export interface AttachLoginResult {
  success: boolean;
  error?: string;
  userId?: string;
  /** True when this call created the auth account. */
  isNewAccount?: boolean;
  /** What happened to the membership. "already_active" with success false
   *  means the caller asked to refuse an existing active member. */
  membership?: "created" | "reactivated" | "already_active";
  /** The contact now linked to this login (contacts.profile_id), if any. */
  linkedContactId?: string | null;
}

/**
 * Give a person a login at an organisation. THE one place this happens.
 *
 * Finds or creates the auth account for the email, links it to the contact
 * the caller names (contacts.profile_id), and makes sure the membership
 * exists with the role asked for. It sends nothing; which email a person gets
 * is the caller's business.
 *
 * ⛔ Never auth.admin.inviteUserByEmail: it mails a single-use link, and
 * Outlook's Safe Links scanner spends it before the person opens the email.
 *
 * ⛔ Why this exists: application approval, merge and account recovery each
 * used to do these steps by hand, and each linked the contact only when the
 * email lookup found nothing. That lookup always finds the contact the flow
 * had just written, so the link was never made: 24 of 230 org admins had no
 * linked contact on 2026-11-12. Commit 11c69c9b had fixed the same thing in
 * provisionOrgLogin alone. Every path that gives someone a login goes through
 * here so the link cannot be forgotten by a new one.
 *
 * The contact the caller names wins. The email lookup is only a fallback for
 * a caller that has none, never a reason to link a different row: with two
 * contacts on one address it would pick whichever came back first.
 *
 * Unguarded — every caller must authorize first.
 */
export async function attachLoginToContact(params: {
  orgId: string;
  email: string;
  role: "member" | "org_admin";
  /** The contact this login IS. */
  contactId: string | null;
  /** Display name for a brand-new account. */
  displayName?: string | null;
  /** An active membership already at this org: leave it as it is ("keep"),
   *  or stop and report it ("refuse"). */
  ifAlreadyActive: "keep" | "refuse";
}): Promise<AttachLoginResult> {
  const adminClient = createAdminClient();
  const email = params.email.trim().toLowerCase();
  if (!email) return { success: false, error: "An email address is required" };

  // 1. The account.
  let userId: string;
  let isNewAccount = false;
  const existingUser = await findUserByEmail(adminClient, email);
  if (existingUser) {
    userId = existingUser.id;
  } else {
    const { data, error } = await adminClient.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: params.displayName ? { display_name: params.displayName } : undefined,
    });
    if (error || !data.user) {
      console.error("[attachLoginToContact] createUser failed:", error);
      return { success: false, error: error?.message ?? "Could not create the account" };
    }
    userId = data.user.id;
    isNewAccount = true;
  }

  if (isNewAccount) {
    const { error: profileErr } = await adminClient
      .from("profiles")
      .upsert({ id: userId, global_role: "user" }, { onConflict: "id" });
    // Non-fatal: the profile trigger may handle this.
    if (profileErr) console.error("[attachLoginToContact] Profile creation failed:", profileErr);
  }

  // 2. The link: this login IS this contact.
  const linkedContactId =
    params.contactId ??
    (await ensurePersonForUser({ userId, organizationId: params.orgId, fallbackEmail: email })).personId;
  if (linkedContactId) {
    await linkUserToPerson({ userId, personId: linkedContactId });
  }

  // 3. The membership.
  const { data: membership } = await adminClient
    .from("user_organizations")
    .select("id, status")
    .eq("user_id", userId)
    .eq("organization_id", params.orgId)
    .maybeSingle();

  if (membership?.status === "active") {
    return params.ifAlreadyActive === "refuse"
      ? {
          success: false,
          error: "User is already an active member of this organization",
          userId,
          isNewAccount,
          membership: "already_active",
          linkedContactId,
        }
      : { success: true, userId, isNewAccount, membership: "already_active", linkedContactId };
  }

  if (membership) {
    // ⛔ Clears any old end date too: a temp whose link expired and is invited
    // back would otherwise be reactivated straight into a date already past,
    // and still locked out.
    const { error } = await adminClient
      .from("user_organizations")
      .update({ status: "active", role: params.role, expires_at: null, updated_at: new Date().toISOString() })
      .eq("id", membership.id);
    if (error) {
      console.error("[attachLoginToContact] Reactivation failed:", error);
      return { success: false, error: "Failed to reactivate user membership" };
    }
    return { success: true, userId, isNewAccount, membership: "reactivated", linkedContactId };
  }

  const { error: insertErr } = await adminClient
    .from("user_organizations")
    .insert({ user_id: userId, organization_id: params.orgId, role: params.role, status: "active" });
  if (insertErr) {
    console.error("[attachLoginToContact] user_organizations insert failed:", insertErr);
    return {
      success: false,
      error: insertErr.message.includes("duplicate")
        ? "User is already a member of this organization"
        : "Failed to add user to organization",
    };
  }
  return { success: true, userId, isNewAccount, membership: "created", linkedContactId };
}
