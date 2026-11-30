// ---------------------------------------------------------------------------
// CircleAdminClient — thin fetch wrapper for Circle Admin API v2
// ---------------------------------------------------------------------------

import { CIRCLE_ADMIN_API_BASE, CIRCLE_V1_API_BASE, getCircleConfig } from "./config";
import { CircleApiError } from "./types";
import type {
  CircleMember,
  CircleMemberInput,
  CirclePost,
  CircleSpace,
  CircleTag,
  CircleAccessGroup,
  CircleEvent,
  CircleEventInput,
  CircleEventAttendee,
  CircleDirectUpload,
} from "./types";

interface ListPostsOptions {
  per_page?: number;
  page?: number;
  sort?: "latest" | "oldest";
  status?: "published" | "draft";
}

export class CircleAdminClient {
  private readonly apiKey: string;
  private readonly communityId: string;
  private readonly baseUrl: string;

  constructor(apiKey: string, communityId: string) {
    this.apiKey = apiKey;
    this.communityId = communityId;
    this.baseUrl = CIRCLE_ADMIN_API_BASE;
  }

  // ---- Internal fetch with retry ------------------------------------------

  private async request<T>(
    method: string,
    path: string,
    options?: {
      body?: Record<string, unknown>;
      params?: Record<string, string | number | boolean | undefined>;
    }
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    url.searchParams.set("community_id", this.communityId);

    if (options?.params) {
      for (const [key, value] of Object.entries(options.params)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
    };

    const fetchOptions: RequestInit = { method, headers };
    if (options?.body && method !== "GET") {
      fetchOptions.body = JSON.stringify(options.body);
    }

    // First attempt
    let response = await fetch(url.toString(), fetchOptions);

    // Retry once on 429 or 5xx
    if (response.status === 429 || response.status >= 500) {
      const retryAfter = response.headers.get("retry-after");
      const delay = retryAfter ? parseInt(retryAfter, 10) * 1000 : 1000;
      await new Promise((r) => setTimeout(r, delay));
      response = await fetch(url.toString(), fetchOptions);
    }

    if (!response.ok) {
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = await response.text().catch(() => null);
      }
      throw new CircleApiError(
        `Circle API ${method} ${path} failed: ${response.status}`,
        response.status,
        body
      );
    }

    // DELETE often returns 204 with no body
    if (response.status === 204) {
      return undefined as T;
    }

    return response.json() as Promise<T>;
  }

  // ---- Members ------------------------------------------------------------

  async getMember(id: number): Promise<CircleMember> {
    return this.request<CircleMember>("GET", `/community_members/${id}`);
  }

  /**
   * Look up a single member by email.
   *
   * Uses Circle's dedicated search endpoint. This previously paginated the
   * whole member list and matched client-side, on the belief that Circle had
   * no server-side email filter — it does, and more importantly the list
   * endpoint does NOT return members who never accepted their invitation,
   * while this one does. Circle's own spec documents the 200 response as
   * "Invited (unconfirmed) community member is returned".
   *
   * That gap is why link_member kept missing existing members, falling through
   * to create, and stranding contacts with no usable Circle id. It is also 1
   * API call instead of ~8 pages — see the Circle call-volume work.
   *
   * Returns null when Circle has no member for that email (404).
   */
  async findMemberByEmail(email: string): Promise<CircleMember | null> {
    try {
      return await this.request<CircleMember>("GET", "/community_members/search", {
        params: { email },
      });
    } catch (err) {
      // Circle answers 404 when no member has that email — that is "absent",
      // not a failure. Anything else (auth, rate limit, 5xx) must propagate.
      if (err instanceof CircleApiError && err.status === 404) return null;
      throw err;
    }
  }

  /** @deprecated Use findMemberByEmail — this shape exists for older callers. */
  async searchMembers(email: string): Promise<CircleMember[]> {
    const member = await this.findMemberByEmail(email);
    return member ? [member] : [];
  }

  /**
   * Fetch all Circle members (all pages) and return a Map of email → member.
   * Circle has no server-side email filter, so bulk operations must do this.
   */
  async buildEmailMap(): Promise<Map<string, CircleMember>> {
    const map = new Map<string, CircleMember>();
    let page = 1;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const result = await this.request<{
        records: CircleMember[];
        has_next_page: boolean;
      }>("GET", "/community_members", {
        // status defaults to "active" (profile_confirmed_at set) — WITHOUT this
        // param the list returns only ~271 of ~512 members and is completely
        // blind to everyone who was invited but never completed profile setup
        // (Circle admin UI: Audience -> Manage -> Invited; 241 people as of
        // 2026-08-18). That blindness is why link_member kept missing existing
        // members and falling through to create.
        params: { per_page: 100, page, status: "all" },
      });
      const records = result.records ?? [];
      for (const m of records) {
        if (m.email) map.set(m.email.toLowerCase(), m);
      }
      if (!result.has_next_page || records.length === 0) break;
      page++;
    }
    return map;
  }

  /**
   * Create/invite a member.
   *
   * The response is `{ message, community_member: {...} }` — the member is
   * NESTED, so reading `.id` off the top level always yielded undefined. That
   * undefined was being stringified into contacts.circle_id as the literal
   * text "undefined". Unwrap it here so callers get a real member back.
   */
  async createMember(data: CircleMemberInput): Promise<CircleMember> {
    const raw = await this.request<
      CircleMember & { community_member?: CircleMember }
    >("POST", "/community_members", {
      body: data as unknown as Record<string, unknown>,
    });
    return raw?.community_member ?? raw;
  }

  async updateMember(
    id: number,
    data: Partial<CircleMemberInput>
  ): Promise<CircleMember> {
    return this.request<CircleMember>("PUT", `/community_members/${id}`, {
      body: data as unknown as Record<string, unknown>,
    });
  }

  async deleteMember(id: number): Promise<void> {
    await this.request<void>("DELETE", `/community_members/${id}`);
  }

  // ---- Tags ---------------------------------------------------------------

  async listTags(): Promise<CircleTag[]> {
    const result = await this.request<{ records: CircleTag[] }>(
      "GET",
      "/member_tags"
    );
    return result.records ?? (Array.isArray(result) ? result : []);
  }

  /**
   * Create a new member tag. (This comment previously described
   * addTagToMember — and described it wrongly; see that method.)
   */
  async createTag(data: {
    name: string;
    color?: string;
    custom_emoji_url?: string;
    display_format?: string;
    is_public?: boolean;
    is_background_enabled?: boolean;
    display_locations?: { post_bio?: boolean; profile_page?: boolean; member_directory?: boolean };
  }): Promise<CircleTag> {
    return this.request<CircleTag>("POST", "/member_tags", { body: data });
  }

  async updateTag(
    tagId: number,
    data: {
      name?: string;
      color?: string;
      custom_emoji_url?: string;
      display_format?: string;
      is_public?: boolean;
      is_background_enabled?: boolean;
      display_locations?: { post_bio?: boolean; profile_page?: boolean; member_directory?: boolean };
    }
  ): Promise<CircleTag> {
    return this.request<CircleTag>("PUT", `/member_tags/${tagId}`, { body: data });
  }

  async deleteTag(tagId: number): Promise<void> {
    await this.request<void>("DELETE", `/member_tags/${tagId}`);
  }

  /**
   * Tag a member.
   *
   * `tagged_members` is a TOP-LEVEL collection, not a sub-resource of
   * `member_tags` — its records carry their own id plus `member_tag_id` and
   * `user_email` as fields. The nested path this used to call
   * (`POST /member_tags/{id}/tagged_members`) does not exist, and 404'd on
   * every call from 2026-03 to 2026-08: 237 queued, 237 failed, 0 ever
   * succeeded — across every tag id, including tags verified to exist with
   * members already on them. It was never a deleted-tag or missing-member
   * problem; the path was simply wrong.
   *
   * Note the parameter names: `member_tag_id`/`user_email`, NOT `tag_id`/`email`.
   */
  async addTagToMember(tagId: number, email: string): Promise<void> {
    await this.request<void>("POST", "/tagged_members", {
      body: { member_tag_id: tagId, user_email: email },
    });
  }

  /**
   * Untag a member. Identified by the (tag, member) pair rather than by the
   * tagged_member record id, so no lookup step is needed.
   *
   * Sent as query params, not a body: DELETE request bodies are not reliably
   * read by servers. Same wrong-path bug as addTagToMember — remove_tag was
   * 16 failed / 0 completed for the identical reason.
   */
  async removeTagFromMember(tagId: number, email: string): Promise<void> {
    await this.request<void>("DELETE", "/tagged_members", {
      params: { member_tag_id: tagId, user_email: email },
    });
  }

  // ---- Spaces -------------------------------------------------------------

  async listSpaces(): Promise<CircleSpace[]> {
    const spaces: CircleSpace[] = [];
    let page = 1;
    while (true) {
      const result = await this.request<{ records: CircleSpace[]; has_next_page?: boolean }>(
        "GET",
        "/spaces",
        { params: { per_page: 100, page } }
      );
      const records = result.records ?? [];
      spaces.push(...records);
      if (!result.has_next_page || records.length === 0) break;
      page++;
    }
    return spaces;
  }

  /**
   * Circle addresses space membership by email (`POST /space_members`). The
   * previous `/spaces/{id}/members` + community_member_id shape is not an
   * admin v2 endpoint; nothing had ever successfully queued through it.
   */
  async addMemberToSpace(spaceId: number, email: string): Promise<void> {
    await this.request<void>("POST", "/space_members", {
      body: { email, space_id: spaceId },
    });
  }

  async removeMemberFromSpace(spaceId: number, email: string): Promise<void> {
    await this.request<void>("DELETE", "/space_members", {
      params: { email, space_id: spaceId },
    });
  }

  /**
   * Community member ids of everyone in a space (paginated, 100/page).
   *
   * ⚠️ `status: "all"`, not `"active"`. Someone who has never accepted their
   * community invite is in the space with status `inactive`. Reading only the
   * active ones made the conference reconciler think they were missing and
   * re-add them every day; Circle answers 422 to an add for someone already
   * there (about 90 people a day, 2,355 failed queue rows by 2026-11-17).
   */
  async listSpaceMemberIds(spaceId: number): Promise<number[]> {
    const ids: number[] = [];
    let page = 1;
    while (true) {
      const result = await this.request<{
        records: { community_member_id: number }[];
        has_next_page: boolean;
      }>("GET", "/space_members", {
        params: { space_id: spaceId, status: "all", per_page: 100, page },
      });
      const records = result.records ?? [];
      for (const row of records) {
        if (typeof row.community_member_id === "number") ids.push(row.community_member_id);
      }
      if (!result.has_next_page || records.length === 0) break;
      page++;
    }
    return ids;
  }

  // ---- Space groups -------------------------------------------------------
  //
  // ⚠️ A space GROUP is not an access group. The group is the sidebar heading
  // that holds a set of spaces; `is_hidden_from_non_members` on the Board of
  // Directors group is true, so somebody in the two board spaces but not in the
  // group cannot see either of them in their sidebar. Both are needed.

  /**
   * Add somebody to a space group.
   *
   * ⚠️ Circle's own contract: this adds them to the group AND to every space in
   * it. That is why provisioning a board member is one call rather than three —
   * but the caller still reads each space back, because a documented side
   * effect is not evidence that it happened.
   */
  async addMemberToSpaceGroup(spaceGroupId: number, email: string): Promise<void> {
    await this.request<void>("POST", "/space_group_members", {
      body: { email, space_group_id: spaceGroupId },
    });
  }

  async removeMemberFromSpaceGroup(spaceGroupId: number, email: string): Promise<void> {
    await this.request<void>("DELETE", "/space_group_members", {
      params: { email, space_group_id: spaceGroupId },
    });
  }

  /**
   * Community member ids in a space group.
   *
   * ⚠️ `status: "all"` for the same reason as `listSpaceMemberIds`: somebody who
   * has never accepted their community invite is in the group as `inactive`, and
   * reading only the active ones makes a reconciler re-add them every run until
   * Circle starts answering 422.
   */
  async listSpaceGroupMemberIds(spaceGroupId: number): Promise<number[]> {
    const ids: number[] = [];
    let page = 1;
    while (true) {
      const result = await this.request<{
        records: { community_member_id: number }[];
        has_next_page: boolean;
      }>("GET", "/space_group_members", {
        params: { space_group_id: spaceGroupId, status: "all", per_page: 100, page },
      });
      const records = result.records ?? [];
      for (const row of records) {
        if (typeof row.community_member_id === "number") ids.push(row.community_member_id);
      }
      if (!result.has_next_page || records.length === 0) break;
      page++;
    }
    return ids;
  }

  /** The spaces a group contains, so a caller can read each one back. */
  async listSpaceIdsInGroup(spaceGroupId: number): Promise<number[]> {
    const spaces = await this.listSpaces();
    return spaces
      .filter((sp) => {
        const g = (sp as unknown as { space_group_id?: number; space_group?: { id?: number } });
        return g.space_group_id === spaceGroupId || g.space_group?.id === spaceGroupId;
      })
      .map((sp) => sp.id);
  }

  // ---- Access Groups ------------------------------------------------------

  async createAccessGroup(name: string): Promise<CircleAccessGroup> {
    return this.request<CircleAccessGroup>("POST", "/access_groups", {
      body: { name },
    });
  }

  async listAccessGroups(): Promise<CircleAccessGroup[]> {
    const result = await this.request<{ records: CircleAccessGroup[] }>(
      "GET",
      "/access_groups"
    );
    return result.records ?? (Array.isArray(result) ? result : []);
  }

  async addMemberToAccessGroup(
    groupId: number,
    email: string
  ): Promise<void> {
    await this.request<void>(
      "POST",
      `/access_groups/${groupId}/community_members`,
      { body: { email } }
    );
  }

  async removeMemberFromAccessGroup(
    groupId: number,
    email: string
  ): Promise<void> {
    await this.request<void>(
      "DELETE",
      `/access_groups/${groupId}/community_members`,
      { body: { email } }
    );
  }

  async updateAccessGroup(
    groupId: number,
    data: { name?: string }
  ): Promise<CircleAccessGroup> {
    return this.request<CircleAccessGroup>(
      "PUT",
      `/access_groups/${groupId}`,
      { body: data }
    );
  }

  async deleteAccessGroup(groupId: number): Promise<void> {
    await this.request<void>("DELETE", `/access_groups/${groupId}`);
  }

  /**
   * Community member IDs currently in an access group (paginated, 100/page).
   *
   * The rows this endpoint returns are *memberships*, not members: each has its
   * own `id` (the membership row) alongside `community_member_id` (the person).
   * Reading `id` here yields numbers that match no member anywhere, and the
   * failure is silent — every diff against it reports "missing" and re-queues
   * the whole roster. Only `community_member_id` is the person.
   */
  async listAccessGroupMemberIds(groupId: number): Promise<number[]> {
    const ids: number[] = [];
    let page = 1;
    while (true) {
      const result = await this.request<{
        records: { community_member_id: number }[];
        has_next_page: boolean;
      }>("GET", `/access_groups/${groupId}/community_members`, {
        params: { per_page: 100, page },
      });
      const records = result.records ?? [];
      for (const row of records) {
        if (typeof row.community_member_id === "number") {
          ids.push(row.community_member_id);
        }
      }
      if (!result.has_next_page || records.length === 0) break;
      page++;
    }
    return ids;
  }

  // ---- Posts (announcements feed) -----------------------------------------

  /**
   * List posts in a Circle space.
   *
   * Circle's posts API exists at the v1 base (`/api/v1/posts`), not admin v2.
   * We build the request manually here with the v1 base URL.
   * Falls back gracefully on 404 (space has no posts or env var misconfigured).
   */
  async listPosts(
    spaceId: number,
    options?: ListPostsOptions
  ): Promise<CirclePost[]> {
    const config = getCircleConfig();
    if (!config) return [];

    const params = new URLSearchParams({
      community_id: config.communityId,
      space_id: String(spaceId),
      per_page: String(options?.per_page ?? 10),
      page: String(options?.page ?? 1),
      sort: options?.sort ?? "newest",
    });
    // Note: `status` filter omitted — v1 API may not support it; filter client-side if needed

    // Try admin v2 first (reliable), fall back to v1 if 404
    const candidates = [
      `${this.baseUrl}/posts?${params}`,
      `${CIRCLE_V1_API_BASE}/posts?${params}`,
    ];

    for (const url of candidates) {
      const response = await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
      });

      if (response.status === 404) continue; // try next candidate

      if (!response.ok) {
        // Non-404 error — throw so caller can handle
        const body = await response.json().catch(() => null);
        throw new (await import("./types")).CircleApiError(
          `Circle API GET /posts failed: ${response.status}`,
          response.status,
          body
        );
      }

      const data = await response.json();
      const records: CirclePost[] = data.records ?? (Array.isArray(data) ? data : []);

      // Continue to next candidate if this URL returned nothing
      if (records.length === 0) continue;

      // Filter to published posts client-side if status was requested
      if (options?.status === "published") {
        return records.filter((p) => p.status === "published" || !p.status);
      }
      return records;
    }

    // All candidates returned 404 or empty
    return [];
  }

  // ---- Events -------------------------------------------------------------

  async listEvents(options?: {
    space_id?: number;
    per_page?: number;
    page?: number;
  }): Promise<{ records: CircleEvent[]; has_next_page: boolean }> {
    return this.request<{ records: CircleEvent[]; has_next_page: boolean }>(
      "GET",
      "/events",
      { params: { per_page: options?.per_page ?? 50, page: options?.page ?? 1, ...(options?.space_id ? { space_id: options.space_id } : {}) } }
    );
  }

  /** Fetch all Circle events across all pages. */
  async listAllEvents(spaceId?: number): Promise<CircleEvent[]> {
    const events: CircleEvent[] = [];
    let page = 1;
    while (true) {
      const result = await this.listEvents({ space_id: spaceId, per_page: 50, page });
      events.push(...(result.records ?? []));
      if (!result.has_next_page || (result.records ?? []).length === 0) break;
      page++;
    }
    return events;
  }

  async getEvent(id: number): Promise<CircleEvent> {
    return this.request<CircleEvent>("GET", `/events/${id}`);
  }

  /**
   * ⛔ The event goes in a `event` envelope, with `space_id` repeated OUTSIDE
   * it — Circle reads the space from the top-level copy and rejects the call
   * without the inner one. This was previously posted flat, which 422'd every
   * time; see the note on `CircleEventInput`.
   */
  async createEvent(payload: CircleEventInput): Promise<CircleEvent> {
    return this.request<CircleEvent>("POST", "/events", {
      body: {
        space_id: payload.space_id,
        event: payload as unknown as Record<string, unknown>,
      },
    });
  }

  async updateEvent(id: number, payload: Partial<CircleEventInput>): Promise<CircleEvent> {
    return this.request<CircleEvent>("PUT", `/events/${id}`, {
      body: { event: payload as unknown as Record<string, unknown> },
    });
  }

  /**
   * Put an image into Circle's own store and return the `signed_id` that
   * attaches it.
   *
   * ⛔ Circle will not take a URL for a cover image. It runs Rails
   * ActiveStorage, so a picture is registered first (which hands back a
   * presigned PUT and a signed id), then the bytes are sent straight to that
   * URL, and only then can the signed id be used on an event. Three calls, and
   * the middle one does NOT go to Circle's API — it goes wherever Circle's
   * storage lives, with exactly the headers Circle supplied.
   *
   * The checksum is a base64 MD5 of the bytes and is not optional: the storage
   * endpoint verifies it and rejects the upload if it does not match.
   */
  async uploadImage(bytes: Uint8Array, filename: string, contentType: string): Promise<string> {
    const { createHash } = await import("node:crypto");
    const checksum = createHash("md5").update(bytes).digest("base64");

    const registration = await this.request<CircleDirectUpload>("POST", "/direct_uploads", {
      body: {
        blob: {
          filename,
          content_type: contentType,
          byte_size: bytes.byteLength,
          checksum,
        },
      },
    });

    const put = await fetch(registration.direct_upload.url, {
      method: "PUT",
      headers: registration.direct_upload.headers,
      body: bytes as unknown as BodyInit,
    });

    if (!put.ok) {
      throw new CircleApiError(
        `Circle direct upload PUT failed: ${put.status}`,
        put.status,
        await put.text().catch(() => null)
      );
    }

    return registration.signed_id;
  }

  /**
   * ⛔ `space_id` is REQUIRED, and was missing. Circle answers 404 with
   * "Missing parameter: space_id" — a status that reads like "already gone"
   * while meaning "I did not understand you", which is how this one hid.
   *
   * Found 2026-11-30 by the push probe, whose own cleanup could not delete the
   * scratch event it had just created. `removeEventFromCircle` runs when an
   * event is cancelled or completed, so a cancelled meeting stayed on Circle's
   * calendar with nothing anywhere saying it had not come off.
   */
  async destroyEvent(id: number, spaceId: number): Promise<void> {
    await this.request<void>("DELETE", `/events/${id}`, { params: { space_id: spaceId } });
  }

  // ---- Basic posts + comments ---------------------------------------------

  /**
   * Creates a basic post. Pass `user_email` to attribute it to a specific
   * member — that is how Butler Ghost authors its own posts.
   *
   * ⚠️ Circle silently discards node types it does not support in
   * `tiptap_body`, returning HTTP 200 with the node missing from the rendered
   * HTML (`poll` behaves exactly this way — see lib/board/vote-post.ts).
   * Verify anything new by reading the post back and checking `body.body`.
   *
   * ⚠️ ALWAYS pass `is_liking_enabled` and `is_comments_enabled` explicitly.
   * Omitting them stores NULL, and the member-facing API resolves NULL to
   * FALSE — the post ships with no like button and no comment box, unlike
   * anything created through Circle's own UI. Worse, a comments-disabled post
   * rejects even our own API comments ("You cannot perform this action"), so
   * anything that follows up on its own post (a reminder, a closing tally)
   * silently loses the ability to do so.
   */
  async createPost(payload: {
    space_id: number;
    name: string;
    tiptap_body?: Record<string, unknown>;
    body_html?: string;
    status?: "draft" | "published" | "scheduled";
    user_email?: string;
    skip_notifications?: boolean;
    is_comments_enabled?: boolean;
    is_liking_enabled?: boolean;
  }): Promise<CirclePost> {
    const result = await this.request<{ post?: CirclePost } & CirclePost>("POST", "/posts", {
      body: payload as unknown as Record<string, unknown>,
    });
    return (result.post ?? result) as CirclePost;
  }

  async getPost(id: number): Promise<CirclePost> {
    return this.request<CirclePost>("GET", `/posts/${id}`);
  }

  async destroyPost(id: number): Promise<void> {
    await this.request<void>("DELETE", `/posts/${id}`);
  }

  /**
   * Adds a comment to a post. Circle's comment endpoint takes HTML, not tiptap.
   * Butler uses this for the "closes tomorrow" reminder and the closing tally —
   * one API call that rides Circle's own notifications to everyone following
   * the post, instead of nine direct messages.
   */
  async createComment(payload: {
    post_id: number;
    body: string;
    user_email?: string;
    skip_notifications?: boolean;
  }): Promise<{ id: number }> {
    const result = await this.request<{ comment?: { id: number }; id?: number }>(
      "POST",
      "/comments",
      { body: payload as unknown as Record<string, unknown> }
    );
    return { id: result.comment?.id ?? result.id ?? 0 };
  }

  /**
   * ⛔ THERE IS DELIBERATELY NO `listComments(postId)` HERE. Do not add one back.
   *
   * A per-post comment reader is one API call per post, and this community has
   * ~790 posts. It existed for a week and cost ~11,000 Circle calls across 14
   * runs before anyone noticed — 96% of all Circle traffic in that window — for
   * data the same nightly was already fetching by another route.
   *
   * ⚠️ The cheap route already exists and is incremental: `scripts/circle-comments.mts`
   * pages the GLOBAL /comments endpoint, stops as soon as a page holds nothing
   * new (~1-2 calls a night), and writes `.cache/circle-comments.json` with
   * postId, spaceName, userId and userName on every record. Read that.
   *
   * ⚠️ It is also the only source that attributes a reply: the per-post records
   * spell the author `user_id` and the cache spells it `userId`, and reading the
   * wrong one compiles cleanly while making all 2,868 comments anonymous. That is
   * what actually happened, so replies carried no supply signal at all.
   *
   * If you genuinely need comments for ONE post, filter the cache by postId. If
   * you need them fresher than the cache, run that script — do not reach for the
   * API per post.
   */

  // ---- Event attendees ----------------------------------------------------

  async listEventAttendees(
    eventId: number,
    options?: { per_page?: number; page?: number }
  ): Promise<{ records: CircleEventAttendee[]; has_next_page: boolean }> {
    return this.request<{ records: CircleEventAttendee[]; has_next_page: boolean }>(
      "GET",
      `/event_attendees`,
      { params: { event_id: eventId, per_page: options?.per_page ?? 100, page: options?.page ?? 1 } }
    );
  }

  async listAllEventAttendees(eventId: number): Promise<CircleEventAttendee[]> {
    const attendees: CircleEventAttendee[] = [];
    let page = 1;
    while (true) {
      const result = await this.listEventAttendees(eventId, { per_page: 100, page });
      attendees.push(...(result.records ?? []));
      if (!result.has_next_page || (result.records ?? []).length === 0) break;
      page++;
    }
    return attendees;
  }

  async createEventAttendee(
    eventId: number,
    communityMemberId: number
  ): Promise<CircleEventAttendee> {
    return this.request<CircleEventAttendee>(
      "POST",
      `/event_attendees`,
      { body: { event_id: eventId, community_member_id: communityMemberId } }
    );
  }

  async destroyEventAttendee(eventId: number, attendeeId: number): Promise<void> {
    await this.request<void>("DELETE", `/event_attendees/${attendeeId}`);
  }

  // ---- Community ----------------------------------------------------------

  async getCommunity(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/community");
  }

  // ---- Direct messaging ---------------------------------------------------

  /**
   * Send a direct message TO a member (identified by email) via the Admin API v2.
   * The message appears as coming from the API key owner.
   * Returns null if the recipient is the same as the API key owner (self-DM not allowed).
   */
  async sendDirectMessage(
    recipientEmail: string,
    text: string
  ): Promise<{ success: boolean; selfDm?: boolean; error?: string }> {
    const content = [{ type: "paragraph", content: [{ type: "text", text }] }];
    return this.sendDirectMessageRich(recipientEmail, content, text);
  }

  /**
   * Open (or reuse) a group conversation and post to it.
   *
   * Circle keys a chat room to its exact participant set, which is the whole
   * behaviour worth knowing here. The same list of people always lands in the
   * same room, so a second message to the same group continues the conversation
   * rather than starting another one; a different list — one person added or
   * removed — is a different room, and the earlier thread stays where it was.
   * Measured, not assumed: [Helpful, Stephen] returned 41d3017a twice, and
   * [Helpful, Stephen, Sean] returned c14515b3.
   *
   * Nothing is created in advance. The room comes into existence on the first
   * send, so a member who never raises anything never has a thread.
   *
   * The sender is the API key's own account and is implicitly in the room, so it
   * does not appear in `emails`.
   */
  async sendGroupDirectMessage(
    emails: string[],
    text: string
  ): Promise<{ success: boolean; chatRoomUuid?: string; error?: string }> {
    const recipients = [...new Set(emails.filter(Boolean))];
    if (recipients.length === 0) return { success: false, error: "No recipients" };

    try {
      const res = await this.request<{
        chat_room_message?: { chat_room_uuid?: string };
      }>("POST", "/messages", {
        body: {
          user_emails: recipients,
          rich_text_body: {
            body: {
              type: "doc",
              content: [{ type: "paragraph", content: [{ type: "text", text }] }],
            },
            circle_ios_fallback_text: text,
            format: "chat",
            attachments: [],
            community_members: [],
            entities: [],
            group_mentions: [],
            inline_attachments: [],
            polls: [],
            sgids_to_object_map: {},
          },
        },
      });
      return { success: true, chatRoomUuid: res?.chat_room_message?.chat_room_uuid };
    } catch (err) {
      if (err instanceof CircleApiError) {
        const body = err.responseBody as { message?: string } | null;
        return { success: false, error: body?.message ?? err.message };
      }
      return { success: false, error: String(err) };
    }
  }

  /**
   * Send a DM with a ProseMirror content array — supports bold, links, multiple
   * paragraphs, etc. Pass a plain-text fallbackText for the iOS push notification.
   *
   * Content node shape (subset):
   *   { type: "paragraph", content: TextNode[] }
   *   TextNode: { type: "text", text: string, marks?: Mark[] }
   *   Mark: { type: "link", attrs: { href: string; target?: string } }
   *         { type: "bold" }
   */
  async sendDirectMessageRich(
    recipientEmail: string,
    content: unknown[],
    fallbackText: string
  ): Promise<{ success: boolean; selfDm?: boolean; error?: string }> {
    try {
      await this.request("POST", "/messages", {
        body: {
          user_email: recipientEmail,
          rich_text_body: {
            body: { type: "doc", content },
            circle_ios_fallback_text: fallbackText,
            format: "chat",
            attachments: [],
            community_members: [],
            entities: [],
            group_mentions: [],
            inline_attachments: [],
            polls: [],
            sgids_to_object_map: {},
          },
        },
      });
      return { success: true };
    } catch (err) {
      if (err instanceof CircleApiError) {
        const body = err.responseBody as { message?: string } | null;
        /*
          ⛔ Circle's wording, not ours. It answers "You cannot send direct
          messages." — this matched on "direct message yourself", which Circle
          does not say, so a self-DM was recorded as a generic failure and the
          caller silently fell back to email. That is how a bot configured to
          send as a real person went unnoticed: the one error that would have
          named the problem was the one we could not recognise.
        */
        const msg = body?.message?.toLowerCase() ?? "";
        if (msg.includes("direct message yourself") || msg.includes("cannot send direct messages")) {
          return { success: false, selfDm: true };
        }
        return { success: false, error: body?.message ?? err.message };
      }
      return { success: false, error: String(err) };
    }
  }
}

// ---------------------------------------------------------------------------
// Singleton accessor
// ---------------------------------------------------------------------------

let _instance: CircleAdminClient | null = null;
let _ghostInstance: CircleAdminClient | null = null;
let _helpfulGhostInstance: CircleAdminClient | null = null;

/**
 * Returns a CircleAdminClient singleton using the main API key.
 */
export function getCircleClient(): CircleAdminClient | null {
  if (_instance) return _instance;

  const config = getCircleConfig();
  if (!config) return null;

  _instance = new CircleAdminClient(config.apiKey, config.communityId);
  return _instance;
}

/**
 * Returns a CircleAdminClient using Butler Ghost's API key.
 * Use this for sending DMs — messages appear as coming from Butler, not the super admin.
 * Falls back to the main client if CIRCLE_GHOST_KEY is not configured.
 */
export function getCircleGhostClient(): CircleAdminClient | null {
  if (_ghostInstance) return _ghostInstance;

  const config = getCircleConfig();
  if (!config) return null;

  const key = config.ghostApiKey || config.apiKey;
  _ghostInstance = new CircleAdminClient(key, config.communityId);
  return _ghostInstance;
}

/**
 * Returns a CircleAdminClient using Helpful Ghost's API key, so DMs come from
 * Helpful. Falls back to Butler's (then the main key) if CIRCLE_HELPFULGHOST
 * is not configured.
 */
export function getCircleHelpfulGhostClient(): CircleAdminClient | null {
  if (_helpfulGhostInstance) return _helpfulGhostInstance;

  const config = getCircleConfig();
  if (!config) return null;

  const key = config.helpfulGhostApiKey || config.ghostApiKey || config.apiKey;
  _helpfulGhostInstance = new CircleAdminClient(key, config.communityId);
  return _helpfulGhostInstance;
}
