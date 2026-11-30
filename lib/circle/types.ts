// ---------------------------------------------------------------------------
// Circle API types — derived from Admin API v2 + Headless Member API docs
// ---------------------------------------------------------------------------

// ---- Core entities --------------------------------------------------------

export interface CircleMember {
  id: number;
  email: string;
  name: string;
  avatar_url: string | null;
  headline: string | null;
  bio: string | null;
  created_at: string;
  /** Present on the raw API response; used for last-write-wins name sync. */
  updated_at?: string;
  space_ids: number[];
  tag_ids: number[];
  admin: boolean;
  active: boolean;
  public_uid: string | null;
  profile_url: string | null;
}

export interface CircleMemberInput {
  email: string;
  name: string;
  headline?: string;
  bio?: string;
  tag_ids?: number[];
  space_ids?: number[];
  skip_invitation?: boolean;
  active?: boolean;
  /**
   * Custom profile fields, keyed by Circle's field `key` (not its label).
   * Job title lives here as `jobtitle` — it is not a top-level member column,
   * which is why title edits never reached Circle before.
   */
  community_member_profile_fields?: Record<string, string>;
}

export interface CirclePost {
  id: number;
  name: string; // title
  body: string | { body: string; [key: string]: unknown } | null; // HTML string or admin v2 nested object
  space_id: number;
  user_id: number;
  created_at: string;
  updated_at: string;
  url: string;
  status: string;
  slug: string | null;
  user: { id: number; name: string; avatar_url: string | null } | null;
}

/**
 * A reply on a post. The half of every thread we were not reading.
 *
 * `user_id` is the same id space as CirclePost.user_id — the Circle USER id, not
 * the community member id, so it needs the same hop through the member record
 * before it can be attributed to a contact.
 */
export interface CircleComment {
  id: number;
  body: string | { body?: string } | null;
  post_id: number;
  user_id: number;
  created_at: string;
  parent_comment_id?: number | null;
}

export interface CircleSpace {
  id: number;
  name: string;
  slug: string;
  space_type: string;
  is_private: boolean;
  created_at: string;
}

export interface CircleTag {
  id: number;
  name: string;
  created_at: string;
}

export interface CircleAccessGroup {
  id: number;
  name: string;
  created_at: string;
}

export interface CircleMessage {
  id: number;
  body: string;
  user_id: number;
  chat_room_uuid: string;
  created_at: string;
  updated_at: string;
  user: { id: number; name: string; avatar_url: string | null } | null;
}

export interface CircleChatRoomParticipant {
  community_member_id: number;
  name: string;
  avatar_url: string | null;
}

export interface CircleChatRoom {
  id: number;
  uuid: string;
  chat_room_kind: "direct" | "group_chat";
  chat_room_name: string;
  unread_messages_count: number;
  last_message: {
    body: string;
    sender: { name: string; avatar_url: string | null };
    created_at: string;
  } | null;
  other_participants_preview: CircleChatRoomParticipant[];
  current_participant: CircleChatRoomParticipant | null;
}

// ---- Headless Auth --------------------------------------------------------

export interface CircleHeadlessTokenResponse {
  access_token: string;
  refresh_token: string;
  access_token_expires_at: string;
  refresh_token_expires_at: string;
  community_member_id: number;
  community_id: number;
}

export interface CircleHeadlessTokenRequest {
  email?: string;
  community_member_id?: number;
  sso_id?: string;
}

// ---- API responses --------------------------------------------------------

export interface CirclePaginatedResponse<T> {
  records: T[];
  has_next_page: boolean;
  page: number;
  per_page: number;
}

// ---- Sync queue -----------------------------------------------------------

export type CircleSyncOperation =
  | "link_member"
  | "add_tag"
  | "remove_tag"
  | "add_to_space"
  | "remove_from_space"
  | "add_to_access_group"
  | "remove_from_access_group"
  | "send_dm"
  | "update_profile"
  | "delete_member";

export interface CircleSyncQueueItem {
  id: string;
  operation: CircleSyncOperation;
  entity_type: "contact" | "organization";
  entity_id: string;
  payload: Record<string, unknown>;
  status: "pending" | "processing" | "completed" | "failed";
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  created_at: string;
  processed_at: string | null;
  next_retry_at: string | null;
  idempotency_key: string | null;
}

// ---- Events ---------------------------------------------------------------

export interface CircleEvent {
  id: number;
  name: string;
  /** Rich text / HTML event body — Circle v2 API uses "body", not "description" */
  body: string | null;
  starts_at: string;
  ends_at: string | null;
  /** "virtual" | "in_person" — Circle v2 uses location_type, not is_virtual */
  location_type: "virtual" | "in_person" | string;
  in_person_location: string | null;
  virtual_location_url: string | null;
  space_id?: number;
  space?: { id: number; slug: string; name: string; community_id: number };
  community_id?: number;
  url: string;
  cover_image_url?: string | null;
  host?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * What Circle actually accepts when CREATING an event.
 *
 * ⛔ THE SHAPE IS NESTED, AND THIS WAS WRONG FOR MONTHS. The old version of
 * this interface was flat — name, starts_at, location_type and the rest all at
 * the top level — and carried no `status` at all. Circle requires `name`,
 * `space_id` and `status` on the event, and takes the scheduling and location
 * fields inside `event_setting_attributes`. Every push 422'd.
 *
 * Nothing said so. `pushEventToCircle` is called fire-and-forget with a
 * `.catch(console.error)`, so the failure went to a server log nobody reads
 * and the admin screen still said "published". Measured 2026-11-30: of 65
 * events, 51 carried a Circle id and all 51 had `circle_origin: true` — pulled
 * FROM Circle. Fourteen were created on the website, including every board
 * meeting, and not one of them ever reached Circle.
 *
 * ⚠️ `ends_at` is not a field. Circle takes `duration_in_seconds` and computes
 * the end from the start.
 */
export interface CircleEventInput {
  /** Required, and must be non-blank even for a draft. */
  name: string;
  /** Event description as HTML. */
  body?: string;
  space_id: number;
  status: "draft" | "published";
  /**
   * `signed_id` of the cover image, NOT a URL.
   *
   * Circle stores images in its own ActiveStorage, so a picture has to be
   * uploaded to Circle before it can be attached — see `uploadImage` on the
   * client. The website keeps its own copy in `events.featured_image_url`;
   * this is the same picture, uploaded a second time to Circle's store.
   */
  cover_image?: string;
  /** Circle member id to credit as the event's author. Defaults to the API key's owner. */
  user_id?: number;
  event_setting_attributes?: CircleEventSettingInput;
}

export interface CircleEventSettingInput {
  /** ISO 8601. */
  starts_at?: string;
  /** Circle has no end time — it stores a duration and derives the end. */
  duration_in_seconds?: number;
  location_type?: "virtual" | "in_person" | "tbd" | "live_stream" | "live_room";
  /**
   * ⚠️ A STRINGIFIED Google Places result, not an address.
   *
   * Circle stores whatever it is given here verbatim and its own UI reads
   * `formatted_address` out of it. We hold plain address text, so the push
   * wraps it in that one field rather than sending a bare string Circle's
   * event page would render as nothing.
   */
  in_person_location?: string;
  virtual_location_url?: string;
  /**
   * Display name of the host, e.g. "Greg McPherson".
   *
   * ⛔ A STRING, not a member link — Circle will show whatever it is told.
   * The push derives it from whoever holds the role, so it keeps saying the
   * right name after the person changes. See `eventHostName`.
   */
  host?: string;
  /**
   * ⛔ Circle DEFAULTS THIS TO TRUE — publishing emails the whole space.
   * The push sends false; see the note where it is set.
   */
  send_publish_email?: boolean;
}

/** What Circle hands back from its direct-upload endpoint. */
export interface CircleDirectUpload {
  id: number;
  /** The value to pass as `cover_image`. */
  signed_id: string;
  direct_upload: {
    url: string;
    headers: Record<string, string>;
  };
}

export interface CircleEventAttendee {
  id: number;
  event_id: number;
  community_member_id: number;
  rsvp_status: string; // "yes" | "no" | "maybe"
  member_name: string | null;
  member_email: string | null;
  rsvp_date: string;
  created_at?: string;
}

// ---- Error ----------------------------------------------------------------

export class CircleApiError extends Error {
  public readonly status: number;
  public readonly code: string | null;
  public readonly responseBody: unknown;

  constructor(
    message: string,
    status: number,
    responseBody?: unknown,
    code?: string
  ) {
    super(message);
    this.name = "CircleApiError";
    this.status = status;
    this.code = code ?? null;
    this.responseBody = responseBody ?? null;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }

  get isServerError(): boolean {
    return this.status >= 500;
  }
}
