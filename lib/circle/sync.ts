// ---------------------------------------------------------------------------
// Circle sync infrastructure — enqueue, process queue, link accounts
// ---------------------------------------------------------------------------

import { createAdminClient } from "@/lib/supabase/admin";
import { getIntegrationConfig } from "@/lib/policy/engine";
import { isCircleConfigured, getAccessGroupIds, circleAccessGroupForOrgType } from "./config";
import { getCircleClient } from "./client";
import { executeCircleSyncOperation } from "./operations";
import { nameFromCircle } from "./incoming-name";
import type { CircleMember, CircleSyncOperation, CircleSyncQueueItem } from "./types";
import type { Json } from "@/lib/database.types";
import { hasNonMemberTag } from "@/lib/contacts/tags";
import { ACCESS_ACTIVE_STATUSES } from "@/lib/contacts/login-policy";
import { cleanEmailForFilter } from "@/lib/identity/lifecycle";

// ---------------------------------------------------------------------------
// Enqueue — called from server actions, non-throwing
// ---------------------------------------------------------------------------

interface EnqueueParams {
  operation: CircleSyncOperation;
  entityType: "contact" | "organization";
  entityId: string;
  payload: Record<string, unknown>;
  orgId?: string;
  idempotencyKey?: string;
}

/**
 * Enqueue a Circle sync operation. Safe to call from any server action.
 *
 * - Returns immediately (non-blocking).
 * - Checks policy flags before enqueuing.
 * - No-ops silently if Circle is not configured or cutover is disabled.
 * - Never throws — logs errors instead.
 */
export async function enqueueCircleSync(params: EnqueueParams): Promise<void> {
  try {
    // 1. Skip if Circle env vars are not set
    if (!isCircleConfigured()) return;

    // 2. Check policy feature flags
    let integrationConfig;
    try {
      integrationConfig = await getIntegrationConfig();
    } catch {
      // Policy engine unavailable — skip silently
      console.warn(
        "[circle/sync] Could not read integration config — skipping enqueue"
      );
      return;
    }

    if (!integrationConfig.circle_cutover_enabled) return;

    // 3. Canary check: if canary list is non-empty and orgId not in it, skip
    const canaryOrgs = integrationConfig.circle_canary_org_ids;
    if (
      canaryOrgs &&
      canaryOrgs.length > 0 &&
      params.orgId &&
      !canaryOrgs.includes(params.orgId)
    ) {
      return;
    }

    // 4. Insert into queue
    const adminClient = createAdminClient();
    const { error } = await adminClient.from("circle_sync_queue").insert({
      operation: params.operation,
      entity_type: params.entityType,
      entity_id: params.entityId,
      payload: params.payload as Json,
      status: "pending",
      next_retry_at: new Date().toISOString(),
      idempotency_key: params.idempotencyKey ?? null,
    });

    if (error) {
      // Duplicate idempotency_key → 23505 unique violation → expected, skip
      if (error.code === "23505") return;
      console.error("[circle/sync] Failed to enqueue:", error.message);
    }
  } catch (err) {
    console.error(
      "[circle/sync] Unexpected enqueue error:",
      err instanceof Error ? err.message : err
    );
  }
}

// ---------------------------------------------------------------------------
// Process queue — called by the cron job
// ---------------------------------------------------------------------------

const BATCH_SIZE = 50;

interface QueueResult {
  processed: number;
  succeeded: number;
  failed: number;
  errors: string[];
}

/**
 * Process pending items from the circle_sync_queue.
 *
 * - Picks up to BATCH_SIZE items in pending/failed state.
 * - Executes each via the Circle API.
 * - Marks completed or failed with exponential backoff.
 * - Logs results to sync_log table.
 */
export async function processCircleSyncQueue(): Promise<QueueResult> {
  const result: QueueResult = {
    processed: 0,
    succeeded: 0,
    failed: 0,
    errors: [],
  };

  const circleClient = getCircleClient();
  if (!circleClient) {
    return result; // Not configured
  }

  const adminClient = createAdminClient();

  // Fetch pending items ready for processing
  const { data: items, error: fetchErr } = await adminClient
    .from("circle_sync_queue")
    .select("*")
    .in("status", ["pending", "failed"])
    .or("next_retry_at.is.null,next_retry_at.lte." + new Date().toISOString())
    .lt("attempts", 3) // max_attempts default
    .order("created_at", { ascending: true })
    .limit(BATCH_SIZE);

  if (fetchErr) {
    result.errors.push(`Queue fetch failed: ${fetchErr.message}`);
    return result;
  }

  if (!items || items.length === 0) {
    return result;
  }

  // Build email map once for the batch if any link_member items are present.
  // Avoids fetching all Circle pages once per item (N fetches → 1 fetch).
  let emailMap: Map<string, CircleMember> | undefined;
  if (items.some((i) => i.operation === "link_member")) {
    try {
      emailMap = await circleClient.buildEmailMap();
    } catch (err) {
      result.errors.push(
        `Email map fetch failed: ${err instanceof Error ? err.message : String(err)}`
      );
      // Continue without it — individual items will fall back to per-item fetch
    }
  }

  for (const item of items) {
    result.processed++;

    // Mark as processing + increment attempts
    await adminClient
      .from("circle_sync_queue")
      .update({
        status: "processing",
        attempts: (item.attempts ?? 0) + 1,
      })
      .eq("id", item.id);

    try {
      // Execute the actual Circle API call
      await executeCircleSyncOperation(
        circleClient,
        item as unknown as CircleSyncQueueItem,
        emailMap
      );

      // Mark completed
      await adminClient
        .from("circle_sync_queue")
        .update({
          status: "completed",
          processed_at: new Date().toISOString(),
          last_error: null,
        })
        .eq("id", item.id);

      result.succeeded++;

      // Log success to sync_log
      await logSyncResult(adminClient, item, "completed");
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      const attempts = (item.attempts ?? 0) + 1;

      // Exponential backoff: attempts^2 * 30 seconds
      const backoffMs = Math.pow(attempts, 2) * 30_000;
      const nextRetry = new Date(Date.now() + backoffMs).toISOString();

      // Both branches used to read "failed", so an item with retries still
      // left reported as failed. The attempts < max gate in the fetch query is
      // what actually governs retry, so this was cosmetic — but it made the
      // queue lie about its own state, which is how a permanently-dead backlog
      // and a still-retrying one became indistinguishable.
      const newStatus =
        attempts >= (item.max_attempts ?? 3) ? "failed" : "pending";

      await adminClient
        .from("circle_sync_queue")
        .update({
          status: newStatus,
          last_error: errorMsg,
          next_retry_at: nextRetry,
        })
        .eq("id", item.id);

      result.failed++;
      result.errors.push(
        `${item.operation} for ${item.entity_id}: ${errorMsg}`
      );

      // Log failure to sync_log
      await logSyncResult(adminClient, item, "failed", errorMsg);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Inbound sync — pull profile updates from Circle → Supabase
// ---------------------------------------------------------------------------

const INBOUND_SYNC_BATCH_SIZE = 10;
const INBOUND_SYNC_INTERVAL_MINUTES = 1440; // 24 hours — bio/avatar/headline change rarely

/**
 * Pull non-canonical profile data (bio, headline, avatar) from Circle into
 * contact.circle_properties for all linked contacts not synced recently.
 *
 * - Only updates non-canonical fields (Supabase wins on identity fields).
 * - Safe to run on a schedule; no-ops if Circle is not configured.
 */
export async function pullInboundFromCircle(): Promise<{
  checked: number;
  updated: number;
  errors: string[];
}> {
  // DISABLED — was generating ~30k GET /community_members/{id} calls/month via
  // per-contact polling every 60 min. Shut down pending a webhook-based approach.
  // To re-enable: design a webhook listener that pushes changes instead of polling.
  return { checked: 0, updated: 0, errors: ["pullInboundFromCircle disabled"] };
}

// ---------------------------------------------------------------------------
// Inbound sweep — daily bulk pull of bio/headline/avatar from Circle
// ---------------------------------------------------------------------------

/**
 * Bulk-sweep Circle member profiles into circle_properties.
 *
 * Fetches all Circle members in one paginated pass (~5 API calls for 500 members),
 * then writes only the contacts whose stored circle_properties differ. Safe to
 * run once per day; costs O(pages) API calls regardless of member count.
 *
 * This is the replacement for the per-contact polling approach that was burning
 * ~30k calls/month. Webhooks handle real-time updates; this is the daily catch-up.
 */
export async function sweepInboundFromCircle(): Promise<{
  checked: number;
  updated: number;
  errors: string[];
}> {
  const result = { checked: 0, updated: 0, errors: [] as string[] };

  const circleClient = getCircleClient();
  if (!circleClient) return result;

  const adminClient = createAdminClient();

  // One paginated sweep of all Circle members
  let circleMap: Map<string, CircleMember>;
  try {
    circleMap = await circleClient.buildEmailMap();
  } catch (err) {
    result.errors.push(
      `Circle member fetch failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return result;
  }

  // All contacts with a linked circle_id
  const { data: contacts, error } = await adminClient
    .from("contacts")
    .select("id, email, name, updated_at, circle_properties")
    .not("circle_id", "is", null)
    .not("email", "is", null);

  if (error) {
    result.errors.push(`Contact fetch failed: ${error.message}`);
    return result;
  }

  if (!contacts || contacts.length === 0) return result;

  for (const contact of contacts) {
    if (!contact.email) continue;
    result.checked++;

    const member = circleMap.get(contact.email.toLowerCase());
    if (!member) continue;

    // Write public_uid to circle_member_mapping if we have it and it's not stored yet.
    // This is a cheap conditional write — no extra API call needed since buildEmailMap()
    // already returned the full member record including public_uid.
    if (member.public_uid) {
      try {
        await adminClient
          .from("circle_member_mapping")
          .update({ circle_public_uid: member.public_uid })
          .eq("contact_id", contact.id)
          .is("circle_public_uid", null); // only write if not already set (avoids churn)
      } catch {
        // Non-fatal — profile URL just won't work until next sweep
      }
    }

    // Fields we pull from Circle (non-canonical engagement data)
    const incoming: Record<string, unknown> = {};
    if (member.headline != null) incoming.headline = member.headline;
    if (member.bio != null) incoming.bio = member.bio;
    if (member.avatar_url != null) incoming.avatar_url = member.avatar_url;

    // Last-write-wins name catch-up — same rule as the webhook handler in
    // app/api/webhooks/circle/route.ts: only take Circle's name if its event
    // time is newer than this contact's own updated_at (whole-row heuristic,
    // see plan notes). Catches anything a webhook missed.
    let nameUpdate: { name: string } | null = null;
    const circleName = nameFromCircle(member.name);
    if (circleName && circleName !== contact.name) {
      const circleEventAt = member.updated_at ? new Date(member.updated_at) : null;
      const oursUpdatedAt = contact.updated_at ? new Date(contact.updated_at) : new Date(0);
      if (circleEventAt && circleEventAt > oursUpdatedAt) {
        nameUpdate = { name: circleName };
      }
    }

    if (Object.keys(incoming).length === 0 && !nameUpdate) continue;

    // Skip write if nothing actually changed
    const existing =
      typeof contact.circle_properties === "object" &&
      contact.circle_properties !== null
        ? (contact.circle_properties as Record<string, unknown>)
        : {};

    const hasChanges = Object.keys(incoming).some(
      (k) => existing[k] !== incoming[k]
    );
    if (!hasChanges && !nameUpdate) continue;

    const merged = { ...existing, ...incoming };
    const photoUpdate: Record<string, unknown> = {};
    if (member.avatar_url) photoUpdate.profile_picture_url = member.avatar_url;

    try {
      await adminClient
        .from("contacts")
        .update({
          circle_properties: merged as Json,
          synced_from_circle_at: new Date().toISOString(),
          ...photoUpdate,
          ...nameUpdate,
        })
        .eq("id", contact.id);

      result.updated++;
    } catch (err) {
      result.errors.push(
        `contact ${contact.id}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// Access group sync — reflect org membership state in Circle access groups
// ---------------------------------------------------------------------------

/**
 * Active-access statuses: add to the appropriate access group.
 * Inactive statuses: remove from the access group, optionally add to alumni.
 *
 * Now shared with the portal-login provisioning gate — see
 * lib/contacts/login-policy.ts.
 */

/**
 * Enqueue Circle access group add/remove operations for all contacts in an org.
 *
 * Called after a membership state transition. Non-throwing, fire-and-forget safe.
 *
 * Partner orgs each have their own Circle access group (stored on the org row).
 * Member orgs share the global Members access group from env config.
 *
 * Lifecycle:
 *   active/grace/reactivated → add to access group (create partner group if needed)
 *   locked                   → remove from access group + delete from Circle
 *   canceled                 → same as locked + delete the partner access group
 */
export async function enqueueOrgCircleAccessSync(
  orgId: string,
  newStatus: string,
  _orgType?: string | null  // kept for backwards compat; we fetch from DB
): Promise<void> {
  try {
    if (!isCircleConfigured()) return;

    const groupIds = getAccessGroupIds();
    const adminClient = createAdminClient();

    // Fetch org details we need
    const { data: org } = await adminClient
      .from("organizations")
      .select("name, type, circle_access_group_id, circle_tag_id, logo_url")
      .eq("id", orgId)
      .single();

    if (!org) return;

    const isPartner = org.type?.toLowerCase().includes("partner") ?? false;
    const isActive = ACCESS_ACTIVE_STATUSES.has(newStatus);
    const isLocked = newStatus === "locked";
    const isCanceled = newStatus === "canceled";
    const isDeactivated = isLocked || isCanceled;

    if (!isActive && !isDeactivated) {
      // applied, approved, etc. — no Circle action needed
      return;
    }

    // Shared downgrade group for this org's type — where a lapsed org's
    // contacts land instead of being deleted from Circle entirely.
    const lapsedGroupId = isPartner ? groupIds.nonPartner : groupIds.nonMember;

    // ── Resolve the access group ID for this org ──────────────────────────────
    // Dedicated per-org partner groups are rolled back (2026-08-05) — no
    // longer marketed, no longer auto-created. Every active partner lands in
    // the shared "Partners" group, exactly like members land in the shared
    // "Members" group; org.circle_access_group_id is no longer read here.
    // One-off dedicated groups a partner specifically asks for are handled
    // manually outside this pipeline (see /api/admin/circle/access-groups).
    const activeGroupId: number | null = isPartner
      ? (groupIds.partner ?? null)
      : (groupIds.member ?? null);

    // ── Ensure partner has a Circle tag — create one if missing ──────────────
    if (isPartner && isActive && !org.circle_tag_id) {
      const circleClient = getCircleClient();
      if (circleClient) {
        try {
          const tag = await circleClient.createTag({
            name: org.name,
            color: "#ffffff",
            display_format: "label",
            is_background_enabled: false,
            // Without this the tag is created with display_locations = null and
            // renders nowhere. Every one of the 164 curated tags has all three
            // set; the only tags missing it were the ones this code made.
            display_locations: {
              post_bio: true,
              profile_page: true,
              member_directory: true,
            },
            // NOTE: a tag's image CANNOT be set through the Admin API. This
            // used to pass `custom_emoji_url: org.logo_url`, which is a
            // READ-ONLY response field — Circle returns 200 and silently drops
            // it, which is why every tag created here has no logo. The
            // documented writable field `custom_emoji` is also inert: even a
            // plain unicode emoji (`{emoji_type:"emoji", emoji:"🧢"}`) reads
            // back null after a 200. Logos are set in the Circle admin UI only,
            // by hand, per org. Do not re-add a logo line here believing it
            // works — it will look like it succeeded. See project-circle-tag-logos.
          });
          (org as Record<string, unknown>).circle_tag_id = String(tag.id);
          await adminClient
            .from("organizations")
            .update({ circle_tag_id: String(tag.id) })
            .eq("id", orgId);
          console.log(
            `[circle/sync] Created tag "${org.name}" (id=${tag.id}) for org ${orgId}`
          );
        } catch (err) {
          console.error(
            `[circle/sync] Failed to create tag for org ${orgId}:`,
            err instanceof Error ? err.message : err
          );
        }
      }
    }

    // ── Fetch all org contacts with emails ────────────────────────────────────
    const { data: contacts, error } = await adminClient
      .from("contacts")
      .select("id, email, name")
      .eq("organization_id", orgId)
      .not("email", "is", null);

    if (error || !contacts || contacts.length === 0) {
      return;
    }

    const now = new Date().toISOString();

    for (const contact of contacts) {
      if (!contact.email) continue;

      if (isActive) {
        // Make sure the contact actually exists in Circle before anything
        // below tries to act on them. add_to_access_group and add_tag both
        // address the member by email, so if no Circle account exists yet
        // they 404 — which is exactly what happened to every first-time
        // activation: this used to run only for "reactivated", so an org
        // going approved → active on its first payment got the group and
        // tag jobs queued against a member Circle had never heard of.
        // link_member is find-or-create, so queuing it for every activation
        // is a no-op for contacts who are already linked.
        await enqueueCircleSync({
          operation: "link_member",
          entityType: "contact",
          entityId: contact.id,
          payload: { email: contact.email, name: contact.name ?? contact.email },
          orgId,
          idempotencyKey: `activate-link-${contact.id}-${now}`,
        });
        // Add to access group
        if (activeGroupId) {
          await enqueueCircleSync({
            operation: "add_to_access_group",
            entityType: "contact",
            entityId: contact.id,
            payload: { groupId: activeGroupId, email: contact.email },
            orgId,
            idempotencyKey: `access-add-${contact.id}-${activeGroupId}-${newStatus}`,
          });
        }
        // Tag with org tag
        if (org.circle_tag_id) {
          await enqueueCircleSync({
            operation: "add_tag",
            entityType: "contact",
            entityId: contact.id,
            payload: { tagId: Number(org.circle_tag_id), email: contact.email },
            orgId,
            idempotencyKey: `org-tag-add-${contact.id}-${org.circle_tag_id}-${newStatus}`,
          });
        }
        // Clear the lapsed-org downgrade group, in case this contact was
        // previously locked/canceled and is now reactivating — otherwise
        // they'd stay labeled "Non-Member"/"Non-Partner" forever. Harmless
        // (no-op in Circle) if they were never in it.
        if (lapsedGroupId) {
          await enqueueCircleSync({
            operation: "remove_from_access_group",
            entityType: "contact",
            entityId: contact.id,
            payload: { groupId: lapsedGroupId, email: contact.email },
            orgId,
            idempotencyKey: `lapsed-remove-${contact.id}-${lapsedGroupId}-${newStatus}`,
          });
        }
      } else if (isDeactivated) {
        // Remove org tag
        if (org.circle_tag_id) {
          await enqueueCircleSync({
            operation: "remove_tag",
            entityType: "contact",
            entityId: contact.id,
            payload: { tagId: Number(org.circle_tag_id), email: contact.email },
            orgId,
            idempotencyKey: `org-tag-remove-${contact.id}-${org.circle_tag_id}-${now}`,
          });
        }
        // Remove from access group
        if (activeGroupId) {
          await enqueueCircleSync({
            operation: "remove_from_access_group",
            entityType: "contact",
            entityId: contact.id,
            payload: { groupId: activeGroupId, email: contact.email },
            orgId,
            idempotencyKey: `access-remove-${contact.id}-${activeGroupId}-${now}`,
          });
        }
        // Downgrade into the shared "Non-Member"/"Non-Partner" group instead
        // of deleting the Circle account — they keep community access, just
        // lose the org-tier perks (removed above) until they reactivate.
        if (lapsedGroupId) {
          await enqueueCircleSync({
            operation: "add_to_access_group",
            entityType: "contact",
            entityId: contact.id,
            payload: { groupId: lapsedGroupId, email: contact.email },
            orgId,
            idempotencyKey: `lapsed-add-${contact.id}-${lapsedGroupId}-${now}`,
          });
        }
      }
    }
  } catch (err) {
    console.error(
      "[circle/sync] enqueueOrgCircleAccessSync failed:",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Provision a single newly-added contact into Circle.
 * Called from add-contact.ts after a contact row is created.
 * Queues: link_member + add_to_access_group + add_tag (if org is active).
 * Safe to call — never throws.
 */
export async function enqueueNewContactCircleProvisioning(
  contactId: string,
  orgId: string
): Promise<void> {
  if (!isCircleConfigured()) return;

  try {
    const adminClient = createAdminClient();
    const groupIds = getAccessGroupIds();

    // Fetch contact email
    const { data: contact } = await adminClient
      .from("contacts")
      .select("email, contact_type, name")
      .eq("id", contactId)
      .single();

    if (!contact?.email) return;
    // Non-member contacts (lapsed/prospect/conference-only/board/external
    // vendor) never get a Circle account, regardless of the org's own
    // membership status below.
    if (hasNonMemberTag(contact.contact_type)) return;

    // Fetch org details + active membership status
    const { data: org } = await adminClient
      .from("organizations")
      .select("type, membership_status, circle_access_group_id, circle_tag_id")
      .eq("id", orgId)
      .single();

    if (!org || !ACCESS_ACTIVE_STATUSES.has(org.membership_status ?? "")) return;

    // Shared tier groups only — see enqueueOrgCircleAccessSync for why
    // org.circle_access_group_id is no longer used here.
    const groupId = circleAccessGroupForOrgType(org.type, groupIds);

    const now = new Date().toISOString();

    // 1. Link to Circle (create account if needed)
    await enqueueCircleSync({
      operation: "link_member",
      entityType: "contact",
      entityId: contactId,
      payload: { email: contact.email, name: contact.name ?? contact.email },
      orgId,
      idempotencyKey: `new-contact-link-${contactId}-${now}`,
    });

    // 2. Add to access group
    if (groupId) {
      await enqueueCircleSync({
        operation: "add_to_access_group",
        entityType: "contact",
        entityId: contactId,
        payload: { groupId, email: contact.email },
        orgId,
        idempotencyKey: `new-contact-access-${contactId}-${groupId}`,
      });
    }

    // 3. Apply org tag
    if (org.circle_tag_id) {
      await enqueueCircleSync({
        operation: "add_tag",
        entityType: "contact",
        entityId: contactId,
        payload: { tagId: Number(org.circle_tag_id), email: contact.email },
        orgId,
        idempotencyKey: `new-contact-tag-${contactId}-${org.circle_tag_id}`,
      });
    }

    console.log(`[circle/sync] Queued Circle provisioning for new contact ${contactId} in org ${orgId}`);
  } catch (err) {
    console.error(
      "[circle/sync] enqueueNewContactCircleProvisioning failed:",
      err instanceof Error ? err.message : err
    );
  }
}

/**
 * Queue Circle de-provisioning for an archived/deleted contact.
 * Removes them from their access group, removes their org tag, and deletes
 * their Circle member account — unless another row still on file holds that
 * account (see below). Safe to call — never throws.
 */
export async function enqueueContactCircleDeprovisioning(
  contactId: string,
): Promise<void> {
  if (!isCircleConfigured()) return;

  try {
    const adminClient = createAdminClient();
    const groupIds = getAccessGroupIds();

    // Fetch contact email, circle_id, and org details in one go
    const { data: contact } = await adminClient
      .from("contacts")
      .select("email, circle_id, organization_id, organizations(type, circle_access_group_id, circle_tag_id)")
      .eq("id", contactId)
      .single();

    if (!contact?.email) return;

    // ⛔ The Circle account is the person's, not this row's. If anyone else
    // still on file holds it — the same person listed twice, someone who moved
    // to another store, whoever keeps a shared address — it stays. Removing a
    // duplicate row used to delete the surviving row's Circle account. Same
    // rule as the login (endOrgLinkForRemovedContact: kept_other_contact).
    const email = cleanEmailForFilter(contact.email);
    const sameAccount = [
      email && `email.eq.${email}`,
      email && `work_email.eq.${email}`,
      contact.circle_id && `circle_id.eq.${contact.circle_id}`,
    ].filter(Boolean);
    let holderOrgIds: (string | null)[] = [];
    if (sameAccount.length > 0) {
      const { data: holders, error: holdersError } = await adminClient
        .from("contacts")
        .select("organization_id")
        .is("archived_at", null)
        .neq("id", contactId)
        .or(sameAccount.join(","));
      // Unsure who holds it → touch nothing (the catch below logs it).
      if (holdersError) throw holdersError;
      holderOrgIds = (holders ?? []).map((h) => h.organization_id);
    }
    if (holderOrgIds.includes(contact.organization_id)) {
      console.log(`[circle/sync] Kept Circle access for archived contact ${contactId}: still on file at this org`);
      return;
    }
    const keptElsewhere = holderOrgIds.length > 0;

    const org = Array.isArray(contact.organizations)
      ? contact.organizations[0]
      : contact.organizations;

    const orgId = contact.organization_id ?? undefined;
    const isPartner = org?.type?.toLowerCase().includes("partner") ?? false;
    // Shared tier groups only — see enqueueOrgCircleAccessSync for why
    // org.circle_access_group_id is no longer used here.
    const groupId = isPartner ? (groupIds.partner ?? null) : (groupIds.member ?? null);

    // 1. Remove from access group — not while another store still has them.
    if (groupId && !keptElsewhere) {
      await enqueueCircleSync({
        operation: "remove_from_access_group",
        entityType: "contact",
        entityId: contactId,
        payload: { groupId, email: contact.email },
        orgId,
        idempotencyKey: `archive-contact-access-${contactId}-${groupId}`,
      });
    }

    // 2. Remove org tag
    if (org?.circle_tag_id) {
      await enqueueCircleSync({
        operation: "remove_tag",
        entityType: "contact",
        entityId: contactId,
        payload: { tagId: Number(org.circle_tag_id), email: contact.email },
        orgId,
        idempotencyKey: `archive-contact-tag-${contactId}-${org.circle_tag_id}`,
      });
    }

    // 3. Delete Circle member account — only when nobody else holds it.
    if (contact.circle_id && !keptElsewhere) {
      await enqueueCircleSync({
        operation: "delete_member",
        entityType: "contact",
        entityId: contactId,
        payload: { circleId: Number(contact.circle_id), email: contact.email },
        orgId,
        idempotencyKey: `archive-contact-delete-${contactId}`,
      });
    }

    console.log(`[circle/sync] Queued Circle de-provisioning for archived contact ${contactId}`);
  } catch (err) {
    console.error(
      "[circle/sync] enqueueContactCircleDeprovisioning failed:",
      err instanceof Error ? err.message : err
    );
  }
}

// ---------------------------------------------------------------------------
// Profile sync — push canonical Supabase data to Circle member profile
// ---------------------------------------------------------------------------

/**
 * Enqueue a Circle profile update for a single contact.
 * Uses contacts.name and contacts.role_title as the source of truth.
 *
 * Safe to call from server actions. Never throws.
 */
export async function enqueueContactProfileSync(
  contactId: string,
  overrides?: { name?: string; headline?: string }
): Promise<void> {
  try {
    if (!isCircleConfigured()) return;

    const payload: Record<string, unknown> = {};
    if (overrides?.name) payload.name = overrides.name;
    if (overrides?.headline) payload.headline = overrides.headline;

    await enqueueCircleSync({
      operation: "update_profile",
      entityType: "contact",
      entityId: contactId,
      payload,
      // No idempotency key — allow multiple updates
    });
  } catch (err) {
    console.error(
      "[circle/sync] enqueueContactProfileSync failed:",
      err instanceof Error ? err.message : err
    );
  }
}

// ---------------------------------------------------------------------------
// Link a CSC contact to their Circle member
// ---------------------------------------------------------------------------

/**
 * Look up a Circle member by email. If found, link to the local contact.
 * If not found, optionally create a new Circle member.
 *
 * Updates contacts.circle_id and synced_to_circle_at.
 */
export async function linkCircleAccount(
  contactId: string,
  email: string,
  name?: string,
  autoCreate = false
): Promise<{ circleId: number | null; error?: string }> {
  const client = getCircleClient();
  if (!client) {
    return { circleId: null, error: "Circle not configured" };
  }

  try {
    // Search for existing Circle member
    const members = await client.searchMembers(email);

    let circleId: number | null = null;

    if (members.length > 0) {
      circleId = members[0].id;
    } else if (autoCreate && name) {
      // Create new Circle member
      const created = await client.createMember({
        email,
        name,
        skip_invitation: true,
      });
      circleId = created.id;
    }

    if (circleId !== null) {
      // Intentional exception to identity lifecycle helper usage:
      // this is sync metadata for external integration, not person identity.
      const adminClient = createAdminClient();
      await adminClient
        .from("contacts")
        .update({
          circle_id: String(circleId),
          synced_to_circle_at: new Date().toISOString(),
        })
        .eq("id", contactId);
    }

    return { circleId };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    console.error("[circle/sync] linkCircleAccount failed:", errorMsg);
    return { circleId: null, error: errorMsg };
  }
}

// ---------------------------------------------------------------------------
// Sync log helper
// ---------------------------------------------------------------------------

async function logSyncResult(
  adminClient: ReturnType<typeof createAdminClient>,
  item: Record<string, unknown>,
  status: "completed" | "failed",
  errorMessage?: string
): Promise<void> {
  try {
    await adminClient.from("sync_log").insert({
      id: crypto.randomUUID(),
      entity_type: String(item.entity_type ?? "unknown"),
      entity_id: String(item.entity_id ?? ""),
      operation: String(item.operation ?? "unknown"),
      source_system: "circle",
      status,
      error_message: errorMessage ?? null,
      synced_at: new Date().toISOString(),
      tenant_id: "00000000-0000-0000-0000-000000000000", // system tenant
    });
  } catch {
    // Non-critical — don't break the queue on log failure
    console.warn("[circle/sync] Failed to write sync_log entry");
  }
}
