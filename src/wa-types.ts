/** Public shapes of the WhatsApp service: what the MCP tools and the CLI consume. */

import type { SearchCoverage } from "./coverage.js";
import type { DraftContext, StyleCheck } from "./draft-style.js";
import type { DraftPayload, DraftSchedule, DraftView } from "./drafts.js";
import type { CatchupQuote, CatchupScan, CatchupScanRequest, CatchupTagJids, CatchupWindow } from "./catchup-scan.js";
import type { AccountFind, FindContactQuery } from "./find-contact.js";
import type { RecallStatus } from "./recall/index.js";
import type { ProviderName } from "./transcribe/index.js";

export type ConnectionStatus =
  | "not_linked"
  /** A pairing code has been issued and WhatsApp is waiting for it on the phone. */
  | "linking"
  | "connecting"
  | "connected"
  | "disconnected"
  | "logged_out"
  | "session_corrupt"
  | "auth_failure";

export type SyncState = "in_progress" | "done";

export type ChatType = "individual" | "group";

export type ChatFilter = "all" | "unread" | "groups" | "individual" | "archived";

/** The zod enum the tools expose derives from this, so the two cannot drift. */
export const MESSAGE_TYPES = [
  "text",
  "image",
  "video",
  "audio",
  "voice",
  "document",
  "sticker",
  "location",
  "contact",
  "poll",
  "reaction",
  "deleted",
  "view_once",
  "call",
  "event",
  "invite",
  "system",
  "unknown",
] as const;

export type MessageType = (typeof MESSAGE_TYPES)[number];

export type CallKind = "voice" | "video";

export type CallDirection = "incoming" | "outgoing";

/** "unanswered" is the outgoing side of "missed": nobody picked up either way. */
export type CallOutcome = "answered" | "missed" | "rejected" | "unanswered";

export interface CallInfo {
  kind: CallKind;
  direction: CallDirection;
  outcome: CallOutcome;
  duration_seconds?: number;
  participants?: string[];
}

/** The code the user types into their phone, and how long it stays good for. */
export interface PairingInfo {
  code: string;
  phone_masked: string;
  expires_at: string;
}

export interface StatusInfo {
  status: ConnectionStatus;
  /** When the socket entered `status`. What /healthz calls a stall on. */
  status_since: string;
  sync: SyncState;
  account: { id: string; name: string; number: string } | null;
  /** Registry id (`default`, `work`, …), not the WhatsApp jid. */
  account_id: string;
  account_name: string;
  enabled: boolean;
  /**
   * Account writes policy (`!read_only`). `get_status` overwrites this key with
   * whether the current MCP session registered write tools.
   */
  write_tools: boolean;
  last_message_received_at: string | null;
  reconnect_attempts: number;
  /** Contacts carrying a name from the phone's address book. Zero means it never arrived. */
  contacts_named: number;
  wazap_version: string;
  /** Present when the install on disk holds another version than this process runs: it needs a restart. */
  installed_version?: string;
  baileys_version: string;
  data_dir: string;
  read_only: boolean;
  rate_limit: number;
  last_error: string | null;
  /** W1 outbound webhook: on/off, whether url+secret are present, delivery `last_error`. */
  webhook: WebhookInfo;
  /** Local semantic recall: off, or how far the index is from caught-up. */
  recall: RecallStatus;
  /** Opt-in local visual image index for search_by_image (`WAZAP_VISUAL_INDEX`). */
  visual?: VisualStatus;
  /** The account database: preparing, ready or failed, and the earlier message files it was imported from. */
  storage?: StorageInfo;
  /** Voice notes transcribed without being asked: the durable queue, without content. */
  transcription: TranscriptionStatus;
  /** What WhatsApp says about the account itself: a restriction, a ban, a session taken over. */
  health: HealthInfo;
  /** The link's own watch: an outage under way, whether the owner was told, sleeps seen, sockets replaced. */
  link: LinkInfo;
  /** Counters for checking live what the account receives; no tool acts on them. */
  diagnostics?: StatusDiagnostics;
  /** Present only while `status` is "linking". */
  pairing?: PairingInfo;
  hint?: string;
}

/** get_status's `link` block (src/service/link.ts). Times are local with their offset. */
export interface LinkInfo {
  /** When the link went down, while it is down; null while connected or with no session. */
  down_since: string | null;
  down_for_seconds: number | null;
  /** How long an outage lasts before the webhook's `alert` event tells the owner. */
  alert_after_seconds: number;
  /** What the owner was told about the outage under way, if anything. */
  alerted: "disconnected" | "relink_required" | null;
  last_outage: { from: string; to: string; seconds: number } | null;
  /** Times this process saw the clock jump: the machine slept, or the process was frozen. */
  wakes: number;
  last_wake_at: string | null;
  /** Sockets the watchdog replaced: unanswered pings, stuck opening, opened before a sleep. */
  forced_reconnects: number;
  last_forced_reconnect: { at: string; reason: string } | null;
}

/**
 * `reachout_restricted`: WhatsApp stops the account starting chats with people
 * it has not written to (existing chats still work); `temporarily_banned` and
 * `banned`: WhatsApp refuses the account; `session_replaced`: another client
 * took the session over; `client_outdated`: WhatsApp no longer takes this
 * client; `new_chats_capped`: WhatsApp's cap on first messages to new people
 * is used up for this cycle. Every state but `ok`, `new_chats_capped` and
 * `reachout_restricted` stops every write; those two stop first messages only.
 */
export type HealthState =
  | "ok"
  | "new_chats_capped"
  | "reachout_restricted"
  | "temporarily_banned"
  | "banned"
  | "session_replaced"
  | "client_outdated";

export interface HealthInfo {
  state: HealthState;
  /** When the account entered the state, as this process saw it. */
  since: string | null;
  /** When WhatsApp said it ends; null when it did not say or it does not end. */
  until: string | null;
  /** WhatsApp's own code for it: an enforcement type, or a ban reason. */
  reason: string | null;
  /** WhatsApp's own words, when it gave any. */
  detail: string | null;
  /** The latest send WhatsApp refused after it left, by WhatsApp's code (463: a new chat refused). */
  last_send_error: { code: string; at: string } | null;
  /**
   * WhatsApp's cap on first messages to people who have not written, when it
   * reported one: `status` none, first_warning, second_warning or capped, the
   * quota `used` and `total` of the cycle, and when the cycle ends.
   */
  new_chat_cap: { status: NewChatCapStatus; used: number | null; total: number | null; cycle_ends: string | null } | null;
}

export type NewChatCapStatus = "none" | "first_warning" | "second_warning" | "capped";

export interface StatusDiagnostics {
  /**
   * Read receipts from the account's own devices since the server started:
   * `seen` receipts, `synced` messages that arrived already read, `applied`
   * the ones that moved a chat's read mark, `unmatched` receipts for messages
   * not stored, `last_at` when the latest receipt arrived.
   */
  read_self: { seen: number; synced: number; applied: number; unmatched: number; last_at: string | null };
}

export interface StorageInfo {
  /**
   * `preparing`: importing the earlier message files, once after an upgrade;
   * tools answer NOT_CONNECTED meanwhile. `imported-unverified`: served from
   * the database, but the import found differences it could not explain.
   * `failed`: see `last_error`.
   */
  state: "preparing" | "ready" | "imported-unverified" | "failed";
  /** While preparing: the import phase reached, like "history (3 of 9)". */
  progress?: string;
  /**
   * The earlier message files in `legacy/`: when they are deleted, or why they
   * are kept — the import is unverified, or this database did not move them.
   */
  legacy_files?: { deleted_after: string } | { kept: "unverified" | "inherited" };
}

/**
 * The account's voice-note queue. `auto` is `off` when no provider is set,
 * `WAZAP_TRANSCRIBE_AUTO=0`, or read-only forbids the API provider; `degraded`
 * when the settings do not parse. A queue kept while auto is off stays, idle.
 */
export interface VisualStatus {
  enabled: boolean;
  state: "off" | "unavailable" | "indexing" | "ready";
  model?: string;
  indexed: number;
  pending: number;
  total_local_images: number;
}

export interface VisualHit {
  message: MessageView;
  match_kind: "exact" | "similar";
  score: number;
  full_similarity: number;
  animal_similarity?: number;
  hamming: number;
  source_kind: "original" | "opened" | "preview";
}

export interface VisualSearchOptions extends SearchOptions {
  signal?: AbortSignal;
}

export interface VisualSearchAnswer {
  /** Internal visibility check for an indexed query after asynchronous sender lookups. */
  verifyReference?: (rules: { private: PrivateRule; noCatchup: PrivateRule }) => void;
  mode: "auto" | "exact" | "similar";
  hits: VisualHit[];
  contexts?: SearchContext[];
  query_animal?: string;
  index: VisualStatus;
  privateOmitted?: number;
  noCatchupOmitted?: number;
  noCatchupNames?: string[];
}

export interface TranscriptionStatus {
  auto: "on" | "off" | "degraded";
  /** Notes waiting or being transcribed. */
  queued: number;
  /** How long the run under way has been going, or null. */
  running_for_seconds: number | null;
  /** Notes given up on (media gone, audio refused, attempts used up). */
  failed: number;
  /** The latest failure on a note still queued or given up on: a short reason, never content. */
  last_error: { reason: string; at: string; final: boolean } | null;
  /** The provider cannot take any note (not ready, key refused): no note runs until then. Process-wide. */
  paused: { reason: string; until: string } | null;
}

/** One row of `get_status.accounts`. Policy `write_tools`, not the session bit. */
export interface ListedAccount {
  id: string;
  name: string;
  status: ConnectionStatus | "disabled";
  phone_masked: string | null;
  owner_name: string | null;
  write_tools: boolean;
  enabled: boolean;
}

export interface WebhookInfo {
  enabled: boolean;
  valid: boolean;
  last_error: string | null;
  /** Only while the webhook is on and valid: the account's outbox, as its database records it. */
  delivery?: WebhookDelivery;
  /**
   * Set when a chat allowlist is configured. `empty` posts no message events.
   * Otherwise a short phrase: `tag autopeloc`, `2 chats`, or both.
   */
  allowlist?: string;
  /** The quiet window, in seconds, when bursts in one chat share a POST. */
  coalesce_seconds?: number;
  /** A 401 is retried instead of failing the event at once. */
  retry_unauthorized?: true;
}

/**
 * Events, not POSTs: a retried event that finally fails is one `failed`. The
 * outbox keeps delivered events 7 days and failed or cancelled ones 30, so the
 * counts cover those windows.
 */
export interface WebhookDelivery {
  delivered: number;
  /** Refused with a 4xx, or still failing 24 hours after it was created. */
  failed: number;
  /** Never posted because its message was deleted, expired or cleared first, or the webhook stopped wanting it. */
  cancelled: number;
  /** Waiting to be posted: behind another event, for a transcript, or for its next retry. */
  pending: number;
  /** Events this server could not store to post, because the account database refused the write. */
  dropped: number;
  /** Failed events since the last delivery; zero once one gets through. */
  consecutive_failures: number;
  /** POSTs the oldest waiting event already failed: above zero, the receiver is refusing or unreachable right now. */
  retrying: number;
  last_success_at: string | null;
  last_failure_at: string | null;
  last_failure: string | null;
  /** The HTTP status of that failure, null for a timeout or an unreachable host. */
  last_status: number | null;
  last_dropped_at: string | null;
  /** When the oldest waiting event was created; null when nothing waits. */
  oldest_pending_at: string | null;
}

export interface ChatSummary {
  chat_id: string;
  /** A one-to-one chat: the other person's contact in this account's database, stable across the spellings of their id. */
  contact_id?: number;
  /** A one-to-one chat: the other person's number in E.164, once WhatsApp revealed it. */
  phone?: string;
  name: string;
  note?: string;
  /** A one-to-one chat: the tags the user filed the person under, sorted. */
  tags?: string[];
  type: ChatType;
  unread_count: number;
  /** `private`: written by someone tagged #private, or in their chat, in a list that did not ask for them; `text` holds no words. */
  last_message: { text: string; timestamp: string; from_me: boolean; private?: true } | null;
  archived: boolean;
  pinned: boolean;
  muted_until: string | null;
  /** Groups only: we are no longer a participant. */
  left?: boolean;
}

export interface MessageSender {
  id: string;
  /** The sender's contact in this account's database: stable when a lid's number becomes known. Absent while none is stored. */
  contact_id?: number;
  name: string;
  phone?: string;
  /** The user's own note on this person, when there is one. */
  note?: string;
  /** The tags the user filed this person under, sorted, when there are any. */
  tags?: string[];
}

export interface Mention {
  id: string;
  name: string;
  token?: string;
}

export interface MessageLocation {
  latitude?: number;
  longitude?: number;
  name?: string;
  address?: string;
  url?: string;
  live: boolean;
  accuracy_meters?: number;
  speed_mps?: number;
  heading_degrees?: number;
  caption?: string;
  comment?: string;
}

export interface SharedContact {
  display_name?: string;
  vcard?: string;
}

/** Sender-provided data, never permission to open a URL, call or execute an action. */
export type MessageButton = { label?: string; card?: { index: number; title?: string; subtitle?: string; body?: string } } & (
  | { kind: "url"; url: string }
  | { kind: "call"; phone_number: string }
  | { kind: "copy"; code: string }
  | { kind: "reply"; id: string }
  | { kind: "unknown"; name: string; parameters_json?: string }
);

export interface MessageView {
  message_id: string;
  chat_id: string;
  /** The chat's name, where an answer spans chats or shows one message (search, get_message, wait_for_messages): a group's subject, the other person's name. */
  chat_name?: string;
  from_me: boolean;
  sender: MessageSender;
  type: MessageType;
  /** Never empty: media and system messages get a placeholder like "[sticker]". */
  text: string;
  timestamp: string;
  age: string;
  has_media: boolean;
  media?: { mime: string; size?: number; filename?: string };
  /** Full-message details, not included in compact list responses. All strings are untrusted sender data. */
  location?: MessageLocation;
  contacts?: SharedContact[];
  buttons?: MessageButton[];
  quoted?: { message_id: string; text: string; sender: string };
  call?: CallInfo;
  /** What a voice note or audio message says, once it has been transcribed. */
  transcript?: string;
  /** Text read from an image by local OCR when WAZAP_OCR=local is enabled. */
  ocr_text?: string;
  /** Text extracted from a kept/opened document when WAZAP_INDEX_DOCUMENTS=local is enabled. */
  doc_text?: string;
  /** Derived, unverified Maps labels on a search result or individually opened message. */
  map_text?: string;
  forwarded: boolean;
  /** One per person who reacted; `name` resolves `sender` the way a message's sender is. */
  reactions?: Array<{ emoji: string; sender: string; name: string }>;
  /**
   * Who the message @-mentions, each once, resolved the way a reaction's sender
   * is. `token` is the digits `text` names them by after its "@" (a lid's, or a
   * number's), when the text carries them.
   */
  mentions?: Mention[];
  /** A group notice spelled out: who made which change, to whom. */
  system?: SystemEvent;
  /** On a poll: its options, each with who chose it. */
  poll?: PollResults;
  /** On an event: who answered going, maybe and not going. */
  event_responses?: EventResponses;
  edited: boolean;
  /** Deleted, for everyone or only here: only new_since lists a message in this state, with the words "[deleted]". */
  deleted?: true;
  /** On the account's own messages: how far it got. Absent while WhatsApp has confirmed nothing. */
  delivery?: Delivery;
  /** In a broad read, from someone tagged #private: who, when and what kind, no words (src/private-contacts.ts). */
  private?: true;
}

export type DeliveryStatus = "error" | "pending" | "sent" | "delivered" | "read" | "played";

export interface Delivery {
  /** In a group, the furthest any one member got. */
  status: DeliveryStatus;
  /** Group members who read it, earliest first. */
  read_by?: Receiver[];
  /** Group members it reached who have not read it yet, earliest first. */
  delivered_to?: Receiver[];
}

/** A group member a message reached, resolved the way a reaction's sender is; `at` in timestamp's format. */
export interface Receiver {
  id: string;
  name: string;
  at: string;
}

/** Someone who voted or answered, resolved the way a reaction's sender is. */
export interface Voter {
  id: string;
  name: string;
}

export interface PollResults {
  question: string;
  options: Array<{ name: string; votes: number; voters: Voter[] }>;
  /** How many people voted; with multiple answers allowed, fewer than the votes. */
  voters: number;
}

export interface EventResponses {
  going: Voter[];
  maybe: Voter[];
  not_going: Voter[];
}

/** Someone a group notice names, resolved the way a sender is. */
export interface EventParty {
  id: string;
  name: string;
  phone?: string;
}

/** The change behind a group notice, in manage_group's words where it has one. */
export type SystemEventAction =
  | "create"
  | "add"
  | "remove"
  | "promote"
  | "demote"
  | "leave"
  | "join_via_link"
  | "change_number"
  | "set_subject"
  | "set_description"
  | "set_picture"
  | "reset_invite_link"
  | "set_announcement_only"
  | "set_info_locked"
  | "set_add_mode"
  | "set_join_approval"
  | "set_member_label"
  | "set_disappearing"
  | "join_request"
  | "pin_message"
  | "unpin_message"
  | "keep_message"
  | "unkeep_message"
  | "share_history";

export interface SystemEvent {
  action: SystemEventAction;
  /** Absent when WhatsApp did not say who made the change. */
  actor?: EventParty;
  /** Whom the change was made to; empty for a change to the group itself. */
  targets: EventParty[];
  /**
   * The new subject or description, the new state of a setting, the message_id
   * a pin or a keep points at, or how many messages a shared history holds.
   */
  value?: string;
}

/** Content-free removal of a message with an expiry. */
export interface ExpiredMessageView {
  key: string;
  chat_id: string;
  expired: true;
}

/** What new_since answers: messages past a change_seq cursor, in the order they changed. */
export interface NewSinceResult {
  /** Random, fixed when the numbering was created: a cursor kept with another epoch means start again from 0. */
  epoch: string;
  after: number;
  /** Pass as `after` next: the last message listed while more remain, else top. */
  through: number;
  /** The newest change_seq when the call started. */
  top: number;
  more: boolean;
  /** Each carries `key`, which does not change when a lid's pairing changes `message_id`. */
  messages: Array<(MessageView & { key: string; expires_at?: string; view_once?: true }) | ExpiredMessageView>;
}

export interface RecentConversation {
  chat_id: string;
  chat_name: string;
  note?: string;
  type: ChatType;
  last_activity: string;
  messages: MessageView[];
}

/** Internal cursor references, newest first; never retain message bodies or names. */
export interface RecentMessageRefs {
  chat_id: string;
  last_activity: string;
  ids: Array<{ id: number; key: string; from_me: boolean }>;
}

export interface RecentReadOptions {
  hours: number;
  filter: Exclude<ChatFilter, "archived">;
  includeSystem: boolean;
  types?: MessageType[];
  private?: PrivateRule;
}

export interface RecentMessagePage {
  conversation: RecentConversation | null;
  remaining: RecentMessageRefs | null;
}

/** What wait_for_messages is asked to watch for. */
export interface WaitOptions {
  timeoutMs: number;
  chatId?: string;
  /** Only messages that address the linked account: any direct message, or a group message that @-mentions it or replies to one of its own. */
  addressedToMe: boolean;
  cursor?: string;
  /** Without a chat, a #private person's messages come without their words; a chat named reads whole. */
  private?: PrivateRule;
  /** Ends the wait early, answering with what has arrived so far: the call was cancelled, or the server is shutting down. */
  signal?: AbortSignal;
}

export interface WaitResult {
  messages: MessageView[];
  /** Pass back on the next call to continue from here without a gap. */
  cursor: string;
  timed_out: boolean;
  /** The cursor came from another run of wazap and could not be honoured; the wait started from now. */
  cursor_reset: boolean;
}

/** A small JPEG of a photo: the one WhatsApp shipped in the message, or one made here from the photo. */
export interface Preview {
  message_id: string;
  mime: string;
  base64: string;
}

/** A conversation whose last word is theirs and reads as something asked of the user. */
export interface UnansweredChat {
  chat_id: string;
  name: string;
  type: ChatType;
  /** The message that asks; a voice note counts as an ask until it has been heard. */
  ask: MessageView;
  /** How many of their messages arrived after the user's last one. */
  messages_since_you: number;
  /** A WhatsApp Business account, whose asks are often automatic replies. */
  business: boolean;
  note?: string;
  waiting_since: string;
  age: string;
}

export interface SearchOptions {
  /** Read small, fresh conversation windows with the best hits, in the same call. */
  includeContext?: boolean;
  /** Tool orchestration renders windows only in its final synchronous snapshot. */
  deferContext?: boolean;
  /** An automatic code/quoted literal must be a whole value, not the prefix of another. */
  literal?: string;
  /** Exclusive message cursor for older lexical matches. */
  before?: string;
  /** Epoch ms; only messages at or after it. */
  sinceMs?: number;
  /** Epoch ms; only messages at or before it. */
  untilMs?: number;
  /** "me", or a contact / chat id: only messages that person sent. */
  from?: string;
  /** Only the direct chats of the people filed under this tag. */
  tag?: string;
  /** Multiple chat ids to search together (e.g. a contact with two numbers). */
  chatIds?: readonly string[];
  /** Without a chat, the #private rule (src/private-contacts.ts): their messages are left out and counted, unless `from` names them. */
  private?: PrivateRule;
  /** Without chat_id/from/tag, direct chats tagged #no-catchup (bots, assistants) are left out unless the query names them. */
  noCatchup?: PrivateRule;
}

/**
 * A broad read's #private rule (src/private-contacts.ts): the words of someone
 * tagged #private stay out of what the call did not ask of them by name.
 * `others` are the people another account of the call tagged, by number or lid.
 */
export interface PrivateRule {
  others: readonly string[];
  /** False while a live account could not report tags; retain the stored snapshot. */
  complete?: boolean;
}

/** One recall hit: the message plus the score it ranked by. */
export interface RecallHit {
  /** The fused base score (reciprocal rank fusion of words and meaning), not confidence. */
  score: number;
  /** Final contextual rank, when refined; otherwise score orders hits before variety. */
  rank_score?: number;
  /** Raw cosine similarity to the query; null when only the words matched and the meaning did not rank it. */
  similarity: number | null;
  /** What found it: the query's words, its meaning, or both. */
  matched: "words" | "meaning" | "both" | "context";
  message: MessageView;
  /** The database holds the message only as text (from the earlier recall index): get_message and get_media cannot open it. */
  from_index: boolean;
}

export interface RecallAnswer {
  hits: RecallHit[];
  /** The index at query time; "indexing" means more matches may still land. */
  index: RecallStatus;
  /** More messages held the query's words than the word side examined: older word matches may be missing. */
  lexicalCapped: boolean;
  /** Matches from people kept #private that ranked among these, left out; absent when none were. */
  privateOmitted?: number;
  /** Matches from direct chats tagged #no-catchup that were left out; absent when none were. */
  noCatchupOmitted?: number;
  /** Display names of the omitted #no-catchup chats (capped), so agents know who was skipped. */
  noCatchupNames?: string[];
  contexts?: SearchContext[];
}

export interface SearchContext {
  anchor_id: string;
  /** Neighbouring sources in time order; not all necessarily answer the query. */
  messages: Array<Pick<MessageView, "message_id" | "chat_id" | "from_me" | "sender" | "timestamp" | "type" | "text" | "quoted"> & { text_truncated?: true; text_offset?: number }>;
  /** Newer messages of the same chat on the anchor's subject, past the window: they may change or settle it. */
  later?: SearchContext["messages"];
  bounded: true;
}

export interface SearchAssessment {
  state: "no_matches" | "ambiguous" | "candidates";
  note: string;
}

/** Final synchronous read after asynchronous identity/metadata work. No search, phone fetch or model work. */
export interface SearchRefresh {
  rows: Array<{ source_id: string; message: MessageView }>;
  contexts?: SearchContext[];
  dropped: number;
}
export type SearchSource = Pick<MessageView, "message_id" | "text" | "transcript" | "ocr_text" | "doc_text" | "map_text"> & {
  matched?: RecallHit["matched"];
};

export interface HandledResult {
  chat_id: string;
  name: string;
  /** The ask that was open; the chat is off the waiting list until a newer one arrives. */
  ask_id: string | null;
  ask_text: string | null;
}

export interface ContactSummary {
  contact_id: string;
  name: string;
  /** What the user told wazap about this person; kept locally, never sent. */
  note?: string;
  /** Local labels the agent filed this person under ("client", "echipa"); searchable. */
  tags?: string[];
  /** Local key-value details ("role": "contabil"); searchable. */
  fields?: Record<string, string>;
  number: string | null;
  is_my_contact: boolean;
  is_business: boolean;
}

/** What updateContactDetails applies; all four are optional but at least one must do something. */
export interface ContactDetailsEdit {
  addTags?: string[];
  removeTags?: string[];
  /** Keys set to the given value; an empty value deletes the key. */
  fields?: Record<string, string>;
  removeFields?: string[];
}

export interface ContactDetails extends ContactSummary {
  about: string | null;
  profile_pic_url: string | null;
  is_blocked: boolean;
}

export interface GroupParticipantInfo {
  contact_id: string;
  name: string;
  is_admin: boolean;
}

export interface GroupInfo {
  chat_id: string;
  name: string;
  description: string | null;
  owner: string | null;
  created_at: string | null;
  participant_count: number;
  participants: GroupParticipantInfo[];
  announcement_only: boolean;
  i_am_admin: boolean;
  /** Only admins may change the name, description and photo. */
  info_locked: boolean;
  /** Who may add members. */
  member_add_mode: "admins" | "all";
  /** New members wait for an admin to approve them. */
  join_approval: boolean;
  /** How long messages last before they disappear; 0 when disappearing messages are off. */
  disappearing_seconds: number;
  /** Present when the group is a community, or belongs to one. */
  community?: { is_community: boolean; parent_group_id: string | null };
  invite_link?: string;
}

/** Someone waiting for an admin to let them into a group. */
export interface JoinRequest {
  id: string;
  name: string;
  requested_at: string | null;
  /** How they asked, in WhatsApp's words ("invite_link", "linked_group_join", "non_admin_add"), when it says. */
  method: string | null;
}

export interface ParticipantResult {
  id: string;
  status: "ok" | "invite_needed" | "failed";
  reason?: string;
}

export interface SentMessage {
  message_id: string;
  chat_id: string;
  text: string;
  timestamp: string;
  /** confirm_send of a draft an earlier confirm sent: this is that send's receipt, and nothing went out again. */
  already_sent?: true;
}

/** A scheduled message as the tools show it. */
export interface ScheduledView {
  schedule_id: string;
  state: "pending" | "sending" | "sent" | "unknown" | "failed" | "missed" | "cancelled";
  to: OutgoingTarget;
  kind: string;
  /** What will go, or went: the preview the user said yes to; "" once sent (the message is in the chat). */
  preview: string;
  /** When it is to go: ISO 8601 in time_zone, with its offset. */
  send_at: string;
  time_zone: string;
  created_at: string;
  attempts: number;
  /** The sent message, once it went. */
  message_id?: string;
  /** Why it failed or was missed, or the last attempt's error while it still waits. */
  error_code?: string;
  error?: string;
  /** A repeated confirm_send of the same draft: nothing new was scheduled. */
  already_scheduled?: true;
}

export interface NewReminderInput {
  chatId: string;
  note: string;
  condition: "always" | "no_reply";
  dueAt: number;
  timeZone: string;
}

/** A reminder as the tools show it. */
export interface ReminderView {
  reminder_id: string;
  state: "pending" | "fired" | "skipped" | "cancelled";
  chat_id: string;
  chat_name: string;
  note: string;
  condition: "always" | "no_reply";
  /** ISO 8601 in time_zone, with its offset. */
  due_at: string;
  time_zone: string;
  created_at: string;
  /** What became of it: posted, webhook_off, event_off, or replied. */
  outcome?: string;
}

/** Who a draft or send is aimed at, after jid resolution. Groups have no number. */
export interface OutgoingTarget {
  chat_id: string;
  name: string;
  number?: string;
}

export interface MediaResult {
  path: string;
  mime: string;
  size: number;
  filename: string;
  /** Base64 of the JPEG view of an image (src/images.ts), to attach to the tool result. */
  inline_base64: string | null;
  /** "kept": the copy wazap kept when the media arrived; "whatsapp": downloaded from WhatsApp now. */
  source: "kept" | "whatsapp";
}

/** How much of an image get_media's view keeps: standard (1,024 px) or high (2,048 px, for small print). */
export type MediaDetail = "standard" | "high";

/** Pages of a document, 1-based and inclusive; `to` null runs until the text budget is spent. */
export interface PageRange {
  from: number;
  to: number | null;
}

export interface MediaOpenOptions {
  /** Write the original into this absolute directory; <data-dir>/accounts/<id>/media when omitted. */
  saveTo?: string;
  /** Write no file at all: a remote session can never open one. */
  noFile?: boolean;
  detail?: MediaDetail;
  /** Cap each rendered image view in bytes (e.g. a shared budget across a high-detail batch). */
  maxImageBytes?: number;
  pages?: PageRange;
  /**
   * The call was cancelled, or its session closed: the wait for a download
   * slot, the download, a request to the phone and the work that draws or
   * reads the file stop, and the call fails with the cancellation.
   */
  signal?: AbortSignal;
}

/** A JPEG made for the agent to look at. */
export interface MediaPicture {
  jpeg: Buffer;
  width: number;
  height: number;
}

/** What get_media shows of a message's media, beside the file itself. */
export type MediaRendition =
  /** An image (photo, sticker, image sent as a document), as a JPEG view. */
  | (MediaPicture & {
      kind: "image";
      detail: MediaDetail;
      original_width: number;
      original_height: number;
      frames?: number;
      /** A long image shown cut into strips, side by side (columns) or one under another (rows). */
      strips?: { count: number; layout: "columns" | "rows" };
    })
  /** A video, GIF or round video: frames across its length, tiled left to right, top to bottom. */
  | (MediaPicture & { kind: "sheet"; frames_at: number[]; duration_seconds?: number })
  /** One frame or the thumbnail WhatsApp shipped, when nothing better could be made. */
  | (MediaPicture & { kind: "frame"; duration_seconds?: number })
  /** A document's text, and a picture of its first asked page when there is one. */
  | {
      kind: "document";
      format: string;
      text: string | null;
      /** Pages (a PDF), slides (a presentation) or parts (any other document longer than one answer) it has. */
      pages_total?: number;
      /** The pages, slides or parts whose text is returned. */
      pages?: { from: number; to: number };
      /** What `pages` counts here. */
      unit?: "page" | "slide" | "part";
      truncated: boolean;
      /** The read failed (`note` says why), as opposed to a document with no text in it. */
      unreadable?: boolean;
      page_image?: MediaPicture & { page: number };
      note?: string;
    }
  /** Nothing to show: `note` says why. */
  | { kind: "none"; note: string };

/** A message's media opened for get_media: the original's facts, where it was written (local calls), and what to show. */
export interface OpenedMedia {
  mime: string;
  /** The original's bytes; when it was not downloaded (`source` absent), what its message states, if anything. */
  size?: number;
  /** Where the bytes came from; absent when nothing needed downloading (a Lottie sticker's thumbnail in a remote session). */
  source?: "kept" | "whatsapp";
  path?: string;
  filename?: string;
  rendition: MediaRendition;
}

/** How a caller spends a transcription. */
export interface TranscribeOptions {
  /** Taken just before a provider runs: never for a transcript on hand, nor for one that cannot run. */
  limit?: { take(): void };
  /** Only a transcript on hand; none on hand is TRANSCRIBE_UNAVAILABLE, and no provider runs. */
  cachedOnly?: boolean;
  /**
   * The caller stops waiting when it aborts. A run several callers share goes
   * on for the rest; its download stops once every one has aborted, and a
   * provider already running finishes, its transcript kept.
   */
  signal?: AbortSignal;
  /** A person asked: a recording WhatsApp's CDN let go is asked of the phone again. */
  reupload?: boolean;
}

export interface TranscribeResult {
  text: string;
  language?: string;
  duration_seconds?: number;
  provider: ProviderName;
  /** The transcript was already on hand, so no provider ran and nothing was billed. */
  cached: boolean;
}

export type ChatAction =
  | "archive"
  | "unarchive"
  | "pin"
  | "unpin"
  | "mute"
  | "unmute"
  | "mark_read"
  | "mark_unread"
  | "pin_message"
  | "unpin_message"
  | "star_message"
  | "unstar_message"
  | "clear"
  | "delete"
  | "block"
  | "unblock";

/** What some chat actions need beside the chat: the hours of a mute or a pin, the message a pin or a star is on. */
export interface ChatActionOptions {
  muteHours?: number;
  messageId?: string;
  /** How long a pinned message stays pinned: 24, 168 or 720 hours, the choices WhatsApp offers. */
  pinHours?: number;
}

export type GroupAction =
  | "add"
  | "remove"
  | "promote"
  | "demote"
  | "leave"
  | "set_subject"
  | "set_description"
  | "set_picture"
  | "remove_picture"
  | "get_invite_link"
  | "revoke_invite_link"
  | "list_join_requests"
  | "approve_join_requests"
  | "reject_join_requests"
  | "set_announcement_only"
  | "set_info_locked"
  | "set_add_mode"
  | "set_join_approval"
  | "set_disappearing";

export interface ChatActionResult {
  chat_id: string;
  action: ChatAction;
  applied: string;
  /** On the actions that take a message: the message acted on. */
  message_id?: string;
}

/** A group invite looked at, or acted on. The invite code itself is never part of it. */
export interface JoinGroupResult {
  /** "preview": nothing joined yet; "joined": the account is in; "pending_approval": an admin must let it in. */
  status: "preview" | "joined" | "pending_approval";
  group_id: string | null;
  name: string | null;
  description: string | null;
  participant_count: number | null;
  /** New members wait for an admin to approve them; null when WhatsApp did not say. */
  join_approval: boolean | null;
}

export interface GroupActionResult {
  group_id: string;
  action: GroupAction;
  applied: string;
  participants?: ParticipantResult[];
  invite_link?: string;
  /** After set_picture: the new photo's URL, or null while WhatsApp has not published one. */
  profile_pic_url?: string | null;
  /** After list_join_requests: who is waiting, as WhatsApp listed them. */
  join_requests?: JoinRequest[];
}

export interface MediaSource {
  file_path?: string;
  url?: string;
  /** A file the call carried itself (send_message's data_base64), decoded. */
  inline?: InlineMedia;
}

/** A file a remote agent sent in the call: its bytes, the name it gave, and the type when it said one. */
export interface InlineMedia {
  bytes: Buffer;
  filename: string;
  mime?: string;
}

/** Read results carry the sync state, so an agent knows the data may be partial. */
export interface Synced<T> {
  data: T;
  sync: SyncState;
}

/** A send confirm_send handed to WhatsApp whose echo has not come back: it may or may not have arrived. */
export interface UnconfirmedSend {
  draft_id: string;
  /** The words it went out with; empty on an account that keeps no history. */
  text: string;
  /** When its outcome became unknown, ISO with the local offset. */
  handed_at: string;
  state: "unknown";
}

/** One page of a chat, and what the read cannot vouch for. */
/** A read's time window: messages sent at or after sinceMs and at or before untilMs (epoch ms). */
export interface ReadWindow {
  sinceMs?: number;
  untilMs?: number;
  /** Exclusive lower message_id bound (from `after: <message_id>`), so same-second messages are never skipped. */
  afterId?: string;
  /** Start at since/after (or the oldest stored message) and read forward instead of taking the newest tail. */
  oldestFirst?: boolean;
}

export interface ChatRead extends Synced<MessageView[]> {
  /** On the newest page of the chat: sends whose outcome is unknown, oldest first. */
  unconfirmedSends?: UnconfirmedSend[];
  /**
   * Set when the page ran past what is held and the phone was asked for older
   * messages: how many came back for it. None is not the start of the chat.
   */
  older?: { askedPhone: true; received: number };
  /**
   * A window read (ReadWindow): whether the window holds more messages than
   * the page showed (`more`: older by default, newer with `oldestFirst`, with
   * `nextAfter` to page forward), and when the window reaches back past the
   * chat's stored history (`startsInside`), the time and id of its oldest stored
   * message of any type (`storedFrom`, epoch ms, and `storedFromId`; null and
   * absent when nothing of the chat is stored).
   */
  window?: { more: boolean; storedFrom: number | null; storedFromId?: string; startsInside?: true; nextAfter?: string; forward?: true };
  /**
   * Set when `types` left the page short and the walk past what they leave
   * out stopped at its bound with more messages still stored: the id of the
   * last message it looked at, which `before` (or `after` with `oldest_first`)
   * goes on from. More messages may still match; the page is not all there is.
   */
  scanStoppedAt?: string;
}

/** A keyword search's messages, and where the storage scan limit stopped it when it did. */
export interface SearchAnswer extends Synced<MessageView[]> {
  contexts?: SearchContext[];
  /** Set when the scan limit stopped the search before the history ran out: older messages were not searched. */
  scanCapped?: { searchedBackTo: string };
  /** Matches from people kept #private, left out before the limit; absent when none were. */
  privateOmitted?: number;
  /** Matches from direct chats tagged #no-catchup, left out before the limit; absent when none were. */
  noCatchupOmitted?: number;
  /** Display names of the omitted #no-catchup chats (capped), so agents know who was skipped. */
  noCatchupNames?: string[];
}

/** list_contacts on one account (src/list-contacts.ts). */
export interface ListContactsQuery {
  order: "recent" | "address_book";
  limit: number;
  /** The previous page's `next`; absent for a first page. */
  cursor?: string;
  /** People tagged #private on this account are always left out; this adds the ones the call's other accounts tagged. */
  private?: PrivateRule;
}

/** A person in the phone's address book, as list_contacts gives them: metadata, never a message's words. */
export interface ListedContact {
  /** The name saved in the phone's address book. */
  name: string;
  /** E.164, with "+". */
  phone: string;
  chat_id: string;
  /** The person's contact row, the webhook's contact_id. */
  contact_id: number;
  /** The newest message of the direct chat with them; null when they never talked. */
  last_message: { at: string; direction: "in" | "out" } | null;
}

export interface ContactList {
  contacts: ListedContact[];
  /** Everyone the listing holds, every page together. */
  total: number;
  /** Pass as cursor for the next page; null on the last one. */
  next: string | null;
  /** Whether the phone's address book has reached wazap: someone saved has no chat with the account (src/list-contacts.ts). */
  address_book_synced: boolean;
  sync: SyncState;
}

export interface ContactSyncResult {
  requested: boolean;
  named_before: number;
  named_after: number;
}

/** Cheap in-memory status fields used on hot paths (no DB or FS I/O). */
export interface AccountStatusSummary {
  status: ConnectionStatus;
  status_since: string;
  sync: SyncState;
  account: { id: string; name: string; number: string } | null;
  account_id: string;
  account_name: string;
  enabled: boolean;
  read_only: boolean;
  last_message_received_at: string | null;
}

/**
 * The surface the MCP tools and the CLI use. Declared here so tools.ts compiles
 * against the contract rather than the implementation.
 */
export interface WhatsAppApi {
  getStatus(): StatusInfo;
  /** Cheap in-memory status summary (no DB or FS I/O); optional so test stubs need not implement it. */
  statusSummary?(): AccountStatusSummary;
  /** catch_up (F2-2): the account's entries over a window, unbudgeted; see catchup-scan.ts. */
  catchUpScan?(request: CatchupScanRequest): Promise<CatchupScan>;
  /** Who this account tagged #private or #no-catchup, by jid, for the other accounts of a catch-up. */
  catchUpTags?(): Promise<CatchupTagJids>;
  /** Gives the messages of people another account tagged or untagged #private new change numbers (reconcilePrivate in src/catchup.ts). */
  reconcilePrivate?(others: readonly string[]): Promise<void>;
  /** The messages a catch-up page quotes, read in full by id. */
  catchUpQuotes?(ids: number[]): Promise<CatchupQuote[]>;
  /** Moves `client`'s catch-up mark to the top of `window`, while it still is the window's `expected` (compare-and-set). */
  catchUpAdvance?(client: string, window: CatchupWindow): Promise<{ advanced: boolean }>;
  hasChat(jid: string): boolean;
  /** Each chat's name as views show it, by id: a group's subject, a person's name. Local, never asks WhatsApp; optional, so a stand-in need not name. */
  chatNames?(chatIds: readonly string[]): Record<string, string>;
  hasMessage(id: string): boolean;
  findBareMessageIds?(id: string): string[];
  /** What search ran across by words; optional, so a stand-in need not count. */
  searchCoverage?(chatId: string | undefined, opts?: { sinceMs?: number; untilMs?: number; tag?: string; chatIds?: readonly string[] }): SearchCoverage | null;
  hasDraft(id: string): boolean;
  /** `phone` absent: the number this account was last linked to, when one is known. */
  link(phone?: string): Promise<PairingInfo>;
  /** With `private`, a last message from someone tagged #private, or in their chat, comes without its words. */
  listChats(filter: ChatFilter, limit: number, opts?: { private?: PrivateRule; cursor?: string; tag?: string }): Promise<Synced<ChatSummary[]> & { nextCursor?: string | null }>;
  readMessages(chatId: string, limit: number, before?: string, types?: MessageType[], window?: ReadWindow): Promise<ChatRead>;
  getRecentMessages(
    hours: number,
    filter: Exclude<ChatFilter, "archived">,
    includeSystem?: boolean,
    types?: MessageType[],
    opts?: { private?: PrivateRule }
  ): Promise<Synced<RecentConversation[]>>;
  /** Messages that arrived or changed after the change_seq cursor `after`, across every chat but stories; #private people's words stay out. */
  newSince(after: number, limit: number, opts?: { private?: PrivateRule }): Promise<Synced<NewSinceResult>>;
  recentMessageRefs(options: RecentReadOptions): Promise<Synced<RecentMessageRefs[]>>;
  readRecentMessages(ref: RecentMessageRefs, limit: number, options: RecentReadOptions): Promise<Synced<RecentMessagePage>>;
  searchMessages(
    query: string,
    chatId: string | undefined,
    limit: number,
    opts?: SearchOptions
  ): Promise<SearchAnswer>;
  /** Refresh visible sources immediately before returning search; optional for stand-ins. */
  refreshSearch?(messages: readonly SearchSource[], chatId: string | undefined, opts: SearchOptions, query: string): SearchRefresh;
  recall(
    query: string,
    chatId: string | undefined,
    limit: number,
    opts?: SearchOptions
  ): Promise<Synced<RecallAnswer>>;
  /** Visual image search over locally indexed photos; optional, so stand-ins need not implement it. */
  searchByImage?(
    query: { filePath?: string; buffer?: Buffer; mime?: string; messageId?: string },
    mode: "auto" | "exact" | "similar",
    chatId: string | undefined,
    limit: number,
    opts?: VisualSearchOptions
  ): Promise<Synced<VisualSearchAnswer>>;
  getMessage(messageId: string): Promise<MessageView>;
  searchContacts(query: string, limit: number, opts?: { tag?: string }): Promise<ContactSummary[]>;
  /** searchContacts' match for one exact number, without the scan; optional, so a stand-in need not have it. */
  contactByNumber?(phone: string): Promise<ContactSummary | undefined>;
  getContact(contactId: string): Promise<ContactDetails>;
  /** Profile photo links by chat id; optional, so a stand-in need not have it. */
  profilePictures?(chatIds: readonly string[]): Promise<Record<string, string | null>>;
  syncContacts(): Promise<ContactSyncResult>;
  // find_contact and the draft context (F2-3); optional, so a stand-in need not have them.
  /** Who a name, nickname or relationship means on this account; asks WhatsApp for an empty address book once per boot first. */
  findContact?(query: FindContactQuery): Promise<AccountFind>;
  /** The phone's address book, a page at a time (list_contacts); optional, so a stand-in need not have it. */
  listContacts?(query: ListContactsQuery): Promise<ContactList>;
  /** The recent exchange (unless `recent: false`) and the user's style in a chat, or null when it has no history. */
  draftContext?(chatJid: string, options: { recent: boolean; private?: PrivateRule }): DraftContext | null;
  /**
   * How a text draft to a direct chat compares with the user's own messages
   * there; null without enough of them. With too few, the language is read off
   * the recipient's own messages instead, so `private` carries the same rule
   * every read does: nothing of a `#private` contact, on this account or on
   * another, is read for it.
   */
  styleCheck?(chatJid: string, text: string, options?: { private?: PrivateRule }): StyleCheck | null;
  updateContactDetails(contactId: string, edit: ContactDetailsEdit): Promise<ContactSummary>;
  /** updateContactDetails on several people at once, all or none. */
  updateManyContactDetails?(contactIds: readonly string[], edit: ContactDetailsEdit): Promise<ContactSummary[]>;
  getGroupInfo(groupId: string): Promise<GroupInfo>;
  /** With `signal`, a cancelled call stops the download instead of waiting for it. */
  downloadMedia(messageId: string, saveTo?: string, opts?: { signal?: AbortSignal }): Promise<MediaResult>;
  /** The original once, written where `opts` says, and what an agent can see of it; `opts.signal` stops the work when the call is cancelled. */
  openMedia(messageId: string, opts: MediaOpenOptions): Promise<OpenedMedia>;
  /** The original's bytes for a download link: no file written, nothing derived; `signal` stops the download when the link's fetch goes away. */
  mediaOriginal(messageId: string, opts?: { signal?: AbortSignal }): Promise<{ buffer: Buffer; mime: string; filename: string | null }>;
  /** The original's mime and filename from the message alone, nothing downloaded (a HEAD on a link); null when it carries no media. */
  mediaOriginalInfo?(messageId: string): { mime: string; filename: string | null } | null;
  /** What a download link names a message by (src/media-links.ts): its row and a tag of its id; null when it is not stored. */
  mediaLinkRef?(messageId: string): { row: number; tag: string } | null;
  /** The live message a link names, by row and tag; null when it is gone or is not that message. */
  mediaLinkTarget?(row: number, tag: string): string | null;
  transcribeAudio(messageId: string, language?: string, opts?: TranscribeOptions): Promise<TranscribeResult>;
  waitForMessages(opts: WaitOptions): Promise<WaitResult>;
  /** With `private`, a story of someone tagged #private comes without its words. */
  getStories(hours: number, opts?: { private?: PrivateRule }): Promise<Synced<MessageView[]>>;
  setContactNote(contactId: string, note: string): Promise<ContactSummary>;
  markHandled(chatId: string): Promise<HandledResult>;
  /** `signal` is the read's: a cancelled read stops waiting for a download, a frame or a shrink, and answers with the cancellation. */
  previews(messageIds: string[], max: number, signal?: AbortSignal): Promise<Preview[]>;
  getUnanswered(minAgeHours: number, maxAgeHours: number, limit: number, opts?: { private?: PrivateRule }): Promise<Synced<UnansweredChat[]>>;
  /**
   * `owner` is the MCP session drafting; only the same owner may confirm.
   * With `schedule`, confirming it schedules it instead (confirmSchedule).
   */
  draft(payload: DraftPayload, owner?: string, schedule?: DraftSchedule): Promise<DraftView>;
  /**
   * Schedules a draft made with a schedule, once: the owner's yes to it. A
   * repeated call answers the same scheduled message, with already_scheduled.
   * Optional, so a stand-in need not have it (nor the calls below).
   */
  confirmSchedule?(draftId: string, owner?: string): Promise<ScheduledView>;
  /** Scheduled messages: waiting ones the soonest first, then with `includeClosed` the week's closed ones. */
  listScheduled?(includeClosed: boolean, limit: number): Promise<ScheduledView[]>;
  /** Cancels a waiting scheduled message; one already under way or closed is answered as it stands. */
  cancelScheduled?(scheduleId: string): Promise<{ cancelled: boolean; scheduled: ScheduledView }>;
  /** Whether the webhook would post a reminder and a scheduled message's outcome now, or is off. */
  scheduleDelivery?(): { webhook: boolean; reminder: boolean; scheduled: boolean };
  addReminder?(input: NewReminderInput, owner?: string): Promise<ReminderView>;
  listReminders?(includeClosed: boolean, limit: number): Promise<ReminderView[]>;
  cancelReminder?(reminderId: string): Promise<{ cancelled: boolean; reminder: ReminderView }>;
  /**
   * Sends a draft once. Confirming it again answers the same receipt; a send
   * that reached WhatsApp and then failed is SEND_OUTCOME_UNKNOWN, and stays so.
   */
  confirm(draftId: string, owner?: string): Promise<SentMessage>;
  sendMessage(chatId: string, text: string, replyTo?: string, mentionIds?: string[]): Promise<SentMessage>;
  sendMedia(
    chatId: string,
    source: MediaSource,
    opts: { caption?: string; asDocument: boolean; asVoice: boolean; asGif: boolean; asSticker: boolean }
  ): Promise<SentMessage>;
  sendPoll(chatId: string, question: string, options: string[], multiSelect: boolean): Promise<SentMessage>;
  sendLocation(
    chatId: string,
    latitude: number,
    longitude: number,
    name?: string,
    address?: string
  ): Promise<SentMessage>;
  editMessage(messageId: string, text: string): Promise<SentMessage>;
  reactToMessage(messageId: string, emoji: string): Promise<{ message_id: string; emoji: string }>;
  forwardMessage(messageId: string, toChatId: string): Promise<SentMessage>;
  deleteMessage(messageId: string, forEveryone: boolean): Promise<{ message_id: string; for_everyone: boolean }>;
  manageChat(chatId: string, action: ChatAction, opts?: ChatActionOptions): Promise<ChatActionResult>;
  createGroup(name: string, participantIds: string[]): Promise<{ chat_id: string; participants: ParticipantResult[] }>;
  joinGroup(opts: { invite?: string; messageId?: string; confirm: boolean }): Promise<JoinGroupResult>;
  manageGroup(
    groupId: string,
    action: GroupAction,
    participantIds?: string[],
    value?: string,
    source?: MediaSource
  ): Promise<GroupActionResult>;
}

/** Cheap status summary when available and `getStatus` was not overridden on the instance; otherwise `getStatus()`. */
export function statusSummaryOf(wa: WhatsAppApi): AccountStatusSummary {
  if (typeof wa.statusSummary === "function" && !Object.prototype.hasOwnProperty.call(wa, "getStatus")) {
    return wa.statusSummary();
  }
  return wa.getStatus();
}
