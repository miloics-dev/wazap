/**
 * Messages and everything hanging off them: the upsert with its barriers,
 * tombstones, expiry, clearing and deleting chats, reactions, votes,
 * receipts, derived media files, and the reads the tools page through.
 *
 * The barriers, in the order a write meets them:
 * 1. a tombstone is final — no upsert touches a deleted row again;
 * 2. a chat cleared through T refuses every message at or before T;
 * 3. an expiry only ever moves earlier, and a message past it is stored as a
 *    tombstone so a replay without the ephemeral marker cannot revive it;
 * 4. an older version never overwrites a newer stored edit.
 */
import { localMapText, type MapPreviewReader } from "../map-links.js";
import { performance } from "node:perf_hooks";
import { sqlLimit, type Connection } from "./connection.js";
import { StorageError } from "./errors.js";
import { checkInstant, checkTimestamp, firstIdOfSecond, idLowerBound, idUpperBound, SEQ_SPAN } from "./ids.js";
import { chatKindOf, normalizeJid, parseSid, sidOf, type ChatMeta, type Identity, type MessageKey } from "./identity.js";
import {
  chatFromRow,
  MESSAGE_COLUMNS,
  MESSAGE_COLUMNS_LIGHT,
  MESSAGE_COLUMNS_SIMPLE,
  MESSAGE_COLUMNS_SIMPLE_LIGHT,
  MESSAGE_FROM,
  MESSAGE_FROM_SIMPLE,
  messageFromRow,
  RECOMPUTE_LAST,
  SINGLE_CHAT_COLUMNS,
  SINGLE_CHAT_COLUMNS_LIGHT,
  SINGLE_CHAT_SIMPLE_COLUMNS,
  SINGLE_CHAT_SIMPLE_COLUMNS_LIGHT,
  singleChatMessageFromRow,
  transcriptInfoJson,
  VISIBLE,
  type ChatRow,
  type MessageRow,
  type SingleChatMessageRow,
} from "./rows.js";
import { NEXT_CHANGE_SEQ } from "./schema.js";
import { styleOf, type StyleStats } from "./style.js";
import { MESSAGE_FLAGS } from "./types.js";
import type {
  BulkDeleteResult,
  ChatCursor,
  ChatKind,
  ChatListItem,
  ChatRecord,
  Coverage,
  DeleteResult,
  MediaRecord,
  MessageInput,
  TranscriptInfo,
  Page,
  Reaction,
  Receipt,
  StoredMessage,
  UpsertResult,
  Vote,
  WaitingCandidate,
} from "./types.js";

/**
 * Removes the embedded copy of a quoted message from a quoting message's
 * protobuf. The storage layer does not parse protobuf; the service supplies
 * this, and a retraction then scrubs every quote of the retracted message.
 */
export type ScrubQuote = (raw: Uint8Array, quotedSid: string) => Uint8Array | null;

/**
 * A hash of the content a protobuf carries, without what varies between copies
 * of one message (messages.content_hash); supplied by the service for the same
 * reason as ScrubQuote. Null when the bytes do not decode.
 */
export type ContentHasher = (raw: Uint8Array) => string | null;

const MAX_PAGE = 1_000;
/** How far back styleFor reads the user's own messages, and how many it needs in a chat before it reads the account instead. */
const STYLE_DAYS = 90;
const STYLE_MIN_OWN = 5;
const STYLE_SAMPLE = 200;
const STYLE_ACCOUNT_SAMPLE = 500;

/** One message of recentExchange. */
export interface RecentExchangeItem {
  id: number;
  sid: string;
  fromMe: boolean;
  senderJid: string | null;
  ts: number;
  type: string;
  /** The words, the transcript of a voice note, or the stored placeholder; cut to maxChars with an ellipsis. */
  text: string;
  /** The text is a voice note's transcript. */
  transcribed: boolean;
  truncated: boolean;
}

/** The meta row saying before when via_wazap is incomplete: an epoch ms, or `migrated_v5` for the migration's time. */
const VIA_WAZAP_KNOWN_META = "via_wazap_known_after";
/**
 * The key shapes Baileys gives the messages it sends ("3EB0…", and "BAE5…"
 * in older releases). Before via_wazap is known, only an own message under
 * another shape — written on the phone — is surely the user's own words.
 */
const BAILEYS_KEY_SQL = "(m.key_id LIKE '3EB0%' OR m.key_id LIKE 'BAE5%')";

/** The meta row holding the descending id cursor of the flags backfill. */
export const FLAGS_BACKFILL_META = "flags_backfill_before";
/** How far back the flags backfill reaches: what catch_up and the draft context ever read. */
export const FLAGS_BACKFILL_WINDOW_MS = 14 * 86_400_000;

/**
 * The flags one stored message's protobuf carries, for backfillFlags: the
 * service decodes, the storage layer does not parse protobuf.
 */
export type FlagDetector = (message: { raw: Uint8Array; fromMe: boolean; type: string; chatJid: string }) => number;
/** A message's public sid in SQL, over the canonical jid of the chat it reads as part of; needs `m`, `c` and `ck`. */
const SID_EXPR = `(CASE WHEN m.from_me = 1 THEN 'true' ELSE 'false' END) || '_' || coalesce(ck.jid, c.jid) || '_' || m.key_id`;
const NO_UPPER_BOUND = Number.MAX_SAFE_INTEGER;

/**
 * The single upsert. On a key conflict the row keeps its id, and content only
 * moves when the incoming version is not older than the stored edit; status
 * only rises (in statusRank's order), expiry only falls, a transcript or
 * sender is never erased. A tombstone matches no update at all.
 */
const FRESH = "(messages.edited_at IS NULL OR (excluded.edited_at IS NOT NULL AND excluded.edited_at >= messages.edited_at))";

/**
 * A delivery status's place in the order it only climbs through: WhatsApp's
 * number, except ERROR (0), which can only follow a send still PENDING (1) and
 * so outranks that and nothing the server confirmed.
 */
export function statusRank(status: number): number {
  return status === 0 ? 1.5 : status;
}
const rank = (column: string): string => `(CASE WHEN ${column} = 0 THEN 1.5 ELSE ${column} END)`;
/**
 * The bits a write carries, and via_wazap whenever the account's own message
 * is filed under the key of a send wazap let go of in the last 90 days
 * (sent_keys), whoever stores it: the send itself, WhatsApp's echo, a history
 * sync, after a restart or not, after the send's own row is gone.
 */
const FLAGS_EXPR = `(:flags | CASE WHEN :from_me = 1 AND EXISTS (SELECT 1 FROM sent_keys WHERE key_id = :key_id)
  THEN ${MESSAGE_FLAGS.viaWazap} ELSE 0 END)`;
/**
 * The newest stored_seq handed out: the highest a row holds, or the one a
 * physical delete took with it (meta stored_seq_high), 0 before any. Off the
 * messages_stored index, a single descent.
 */
export const STORED_SEQ_TOP = `max(
  coalesce((SELECT stored_seq FROM messages INDEXED BY messages_stored WHERE stored_seq IS NOT NULL ORDER BY stored_seq DESC LIMIT 1), 0),
  coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'stored_seq_high'), 0))`;
export type ChangedRow = { seq: number; message: StoredMessage } | { seq: number; key: string; chatJid: string; expired: true };

/** The newest change_seq handed out, 0 before any: the top new_since fixes when a call starts. */
const CHANGE_SEQ_TOP = `max(
  coalesce((SELECT max(change_seq) FROM expired_removals), 0),
  coalesce((SELECT change_seq FROM messages INDEXED BY messages_changed WHERE change_seq IS NOT NULL ORDER BY change_seq DESC LIMIT 1), 0),
  coalesce((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'change_seq_high'), 0))`;
/** MESSAGE_FROM driven off the change_seq index. */
const CHANGED_FROM = MESSAGE_FROM.replace("messages m ", "messages m INDEXED BY messages_changed ");
/** The stored_seq a message stored now takes: one past every one handed out. */
const NEXT_STORED_SEQ = `(${STORED_SEQ_TOP} + 1)`;
const INSERT_DIRECT_SQL = `
INSERT INTO messages(id, chat_id, key_id, from_me, sender_id, ts, type, quoted_sid, quoted_from_me, quoted_key_id, status,
  edited_at, expires_at, observed_expires_at, text, transcript, transcript_info, map_text, raw, content_hash, flags, stored_seq)
VALUES (:id, :chat_id, :key_id, :from_me, :sender_id, :ts, :type, :quoted_sid, :quoted_from_me, :quoted_key_id, :status,
  :edited_at, :expires_at, :observed_expires_at, :text, :transcript, :transcript_info, :map_text, :raw, :content_hash, :flags, :stored_seq)`;

const INSERT_SINGLE_SQL = `
INSERT INTO messages(id, chat_id, key_id, from_me, sender_id, ts, type, quoted_sid, quoted_from_me, quoted_key_id, status,
  edited_at, expires_at, observed_expires_at, text, transcript, transcript_info, map_text, raw, content_hash, flags, stored_seq)
VALUES (:id, :chat_id, :key_id, :from_me, :sender_id, :ts, :type, :quoted_sid, :quoted_from_me, :quoted_key_id, :status,
  :edited_at, :expires_at, :observed_expires_at, :text, :transcript, :transcript_info, :map_text, :raw, :content_hash, :flags, ${NEXT_STORED_SEQ})`;

const UPSERT_SQL = `
INSERT INTO messages(id, chat_id, key_id, from_me, sender_id, ts, type, quoted_sid, quoted_from_me, quoted_key_id, status,
  edited_at, expires_at, observed_expires_at, text, transcript, transcript_info, map_text, raw, content_hash, flags, stored_seq)
VALUES (:id, :chat_id, :key_id, :from_me, :sender_id, :ts, :type, :quoted_sid, :quoted_from_me, :quoted_key_id, :status,
  :edited_at, :expires_at, :observed_expires_at, :text, :transcript, :transcript_info, :map_text, :raw, :content_hash, ${FLAGS_EXPR}, ${NEXT_STORED_SEQ})
ON CONFLICT(chat_id, from_me, key_id) DO UPDATE SET
  flags = messages.flags | excluded.flags,
  -- A stub standing in for a message (one that could not be decrypted) replaced by it: the message reaches the account now.
  stored_seq = CASE WHEN ${FRESH} AND messages.type = 'system' AND excluded.type <> 'system' THEN excluded.stored_seq
    ELSE messages.stored_seq END,
  type = CASE WHEN ${FRESH} THEN excluded.type ELSE messages.type END,
  text = CASE WHEN ${FRESH} THEN coalesce(excluded.text, messages.text) ELSE messages.text END,
  map_text = CASE
    WHEN NOT ${FRESH} OR excluded.text IS NULL THEN messages.map_text
    WHEN messages.text IS excluded.text AND messages.edited_at IS excluded.edited_at
      AND (excluded.raw IS NULL OR messages.raw IS excluded.raw
        OR (excluded.content_hash IS NOT NULL AND excluded.content_hash IS messages.content_hash))
      THEN coalesce(messages.map_text, excluded.map_text)
    ELSE excluded.map_text END,
  raw = CASE WHEN ${FRESH} THEN coalesce(excluded.raw, messages.raw) ELSE messages.raw END,
  content_hash = CASE WHEN ${FRESH} THEN coalesce(excluded.content_hash, messages.content_hash) ELSE messages.content_hash END,
  quoted_sid = CASE WHEN ${FRESH} THEN coalesce(excluded.quoted_sid, messages.quoted_sid) ELSE messages.quoted_sid END,
  quoted_from_me = CASE WHEN ${FRESH} AND excluded.quoted_key_id IS NOT NULL THEN excluded.quoted_from_me
    ELSE messages.quoted_from_me END,
  quoted_key_id = CASE WHEN ${FRESH} THEN coalesce(excluded.quoted_key_id, messages.quoted_key_id) ELSE messages.quoted_key_id END,
  edited_at = CASE WHEN ${FRESH} THEN coalesce(excluded.edited_at, messages.edited_at) ELSE messages.edited_at END,
  transcript = coalesce(excluded.transcript, messages.transcript),
  transcript_info = CASE WHEN excluded.transcript IS NULL THEN messages.transcript_info
    WHEN excluded.transcript_info IS NOT NULL THEN excluded.transcript_info
    WHEN excluded.transcript IS messages.transcript THEN messages.transcript_info ELSE NULL END,
  sender_id = coalesce(messages.sender_id, excluded.sender_id),
  status = CASE WHEN excluded.status IS NULL THEN messages.status WHEN messages.status IS NULL THEN excluded.status
    WHEN ${rank("excluded.status")} > ${rank("messages.status")} THEN excluded.status ELSE messages.status END,
  observed_expires_at = CASE WHEN excluded.observed_expires_at IS NULL THEN messages.observed_expires_at
    WHEN messages.observed_expires_at IS NULL THEN excluded.observed_expires_at
    ELSE min(messages.observed_expires_at, excluded.observed_expires_at) END,
  expires_at = CASE WHEN excluded.expires_at IS NULL THEN messages.expires_at WHEN messages.expires_at IS NULL
    THEN excluded.expires_at ELSE min(messages.expires_at, excluded.expires_at) END
WHERE messages.deleted_at IS NULL`;

/** The quoted message's direction and key, parsed once; a quote is matched by these, never by spelling. */
function quoteColumns(quotedSid: string | null): { quoted_sid: string | null; quoted_from_me: number | null; quoted_key_id: string | null } {
  const parsed = quotedSid === null ? null : parseSid(quotedSid);
  return {
    quoted_sid: quotedSid,
    quoted_from_me: parsed === null || parsed.fromMe === null ? null : parsed.fromMe ? 1 : 0,
    quoted_key_id: parsed?.keyId ?? null,
  };
}

/** Flag bits as stored: a non-negative integer, anything else is none. */
function flagBits(flags: number | undefined): number {
  return typeof flags === "number" && Number.isSafeInteger(flags) && flags > 0 ? flags : 0;
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return MAX_PAGE;
  return Math.min(MAX_PAGE, Math.max(1, Math.floor(limit)));
}

function earliest(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.min(a, b);
}

/** A message as a cursor over a chat keeps it: no words, no protobuf (Messages.chatRefs). */
export interface MessageRefRow {
  id: number;
  keyId: string;
  fromMe: boolean;
  ts: number;
  type: string;
}

function pageOfRows(rows: MessageRow[], limit: number): Page<StoredMessage> {
  const hasMore = rows.length > limit;
  const kept = hasMore ? rows.slice(0, limit) : rows;
  const items = kept.map(messageFromRow);
  return { items, hasMore, nextBefore: hasMore ? items[items.length - 1]!.id : null };
}

function pageOfSingleChatRows(rows: SingleChatMessageRow[], chatId: number, chatJid: string, limit: number): Page<StoredMessage> {
  const hasMore = rows.length > limit;
  const kept = hasMore ? rows.slice(0, limit) : rows;
  const items = kept.map((row) => singleChatMessageFromRow(row, chatId, chatJid));
  return { items, hasMore, nextBefore: hasMore ? items[items.length - 1]!.id : null };
}

function idsJson(ids: readonly number[]): string {
  return JSON.stringify(ids);
}

/** `m.chat_id` against one chat, or against a chat and the chats still folding into it. */
export function chatCondition(ids: readonly number[]): { sql: string; params: Array<number | string> } {
  return ids.length === 1
    ? { sql: "m.chat_id = ?+0", params: [ids[0]!] }
    : { sql: "m.chat_id IN (SELECT value FROM json_each(?))", params: [JSON.stringify(ids)] };
}

/**
 * While a chat folds into another, one message can sit under both spellings.
 * A page lists it once, from the chat it folds into, and not at all when
 * either copy is a tombstone — as get() answers for it. Empty for a chat
 * with nothing folding into it.
 */
function foldTwinCondition(family: readonly number[], canonicalId: number): { sql: string; params: Array<number | string> } {
  if (family.length <= 1) return { sql: "", params: [] };
  return {
    sql: `AND NOT EXISTS (SELECT 1 FROM messages t WHERE t.chat_id IN (SELECT value FROM json_each(?)) AND t.chat_id <> m.chat_id
            AND t.from_me = m.from_me AND t.key_id = m.key_id AND (t.deleted_at IS NOT NULL OR t.chat_id = ?+0))`,
    params: [JSON.stringify(family), canonicalId],
  };
}

/** Transaction-scoped caches valid for the duration of a single `upsertMany` write lock. */
interface UpsertBatch {
  hasMergingChats: boolean;
  hasRetracted: boolean;
  hasSentKeys: boolean;
  hasIdHigh: boolean;
  storedSeq: number | null;
  chats: Map<string, ChatMeta>;
  senders: Map<string, number>;
  families: Map<number, number[]>;
  lastIdBySecond: Map<number, number>;
  /** Keys already inserted into chats that were created fresh inside this batch (capped to keep memory bounded). */
  freshChatKeys: Map<number, Set<string>>;
}

const FRESH_KEY_SET_CAP = 100_000;

export class Messages {
  constructor(
    private readonly c: Connection,
    private readonly identity: Identity,
    private readonly scrubQuote: ScrubQuote | null = null,
    private readonly hashContent: ContentHasher | null = null,
    private readonly mapPreview?: MapPreviewReader
  ) {}

  /**
   * The next id in the message's second: past the newest row and past every
   * id the second ever handed out, so an id freed by a purge is never reused.
   */
  allocateId(ts: number, batch: UpsertBatch | null = null): number {
    const second = Math.floor(ts / 1000);
    const base = firstIdOfSecond(ts);
    const top = base + SEQ_SPAN;
    if (batch !== null) {
      const prev = batch.lastIdBySecond.get(second);
      if (prev !== undefined) {
        const next = prev + 1;
        if (next < top) {
          batch.lastIdBySecond.set(second, next);
          return next;
        }
        throw new StorageError("ID_SPACE_EXHAUSTED", `Second ${second} already handed out ${SEQ_SPAN} ids.`);
      }
    }
    let highest: number;
    if (batch !== null && !batch.hasIdHigh) {
      highest =
        this.c.get<{ id: number }>("SELECT id FROM messages WHERE id >= ?+0 AND id < ?+0 ORDER BY id DESC LIMIT 1", base, top)?.id ?? -1;
    } else {
      highest = this.c.get<{ top: number }>(
        `SELECT max(
           coalesce((SELECT id FROM messages WHERE id >= ?+0 AND id < ?+0 ORDER BY id DESC LIMIT 1), -1),
           coalesce((SELECT top FROM id_high WHERE second = ?+0), -1)
         ) AS top`,
        base,
        top,
        second
      )!.top;
    }
    const next = highest + 1;
    if (next < base) {
      if (batch !== null) batch.lastIdBySecond.set(second, base);
      return base;
    }
    if (next < top) {
      if (batch !== null) batch.lastIdBySecond.set(second, next);
      return next;
    }
    throw new StorageError("ID_SPACE_EXHAUSTED", `Second ${second} already handed out ${SEQ_SPAN} ids.`);
  }

  upsert(input: MessageInput): UpsertResult {
    return this.c.write(() => this.upsertOne(input, null));
  }

  /** Many messages in one transaction: the import and history-sync path. */
  upsertMany(inputs: readonly MessageInput[]): UpsertResult[] {
    if (inputs.length === 0) return [];
    if (inputs.length === 1) return [this.c.write(() => this.upsertOne(inputs[0]!, null))];
    return this.c.write(() => {
      const batch: UpsertBatch = {
        hasMergingChats: this.c.hasMergingChats(),
        hasRetracted: this.c.get("SELECT 1 FROM retracted LIMIT 1") !== undefined,
        hasSentKeys: this.c.get("SELECT 1 FROM sent_keys LIMIT 1") !== undefined,
        hasIdHigh: this.c.get("SELECT 1 FROM id_high LIMIT 1") !== undefined,
        storedSeq: this.c.get<{ top: number }>(`SELECT ${STORED_SEQ_TOP} AS top`)!.top,
        chats: new Map(),
        senders: new Map(),
        families: new Map(),
        lastIdBySecond: new Map(),
        freshChatKeys: new Map(),
      };
      const results: UpsertResult[] = new Array(inputs.length);
      for (let i = 0; i < inputs.length; i++) results[i] = this.upsertOne(inputs[i]!, batch);
      return results;
    });
  }

  private familyOf(chat: ChatMeta, batch: UpsertBatch | null): number[] {
    if (batch === null) return this.identity.chatIdsOf(chat);
    if (!batch.hasMergingChats) return [chat.id];
    let family = batch.families.get(chat.id);
    if (family === undefined) {
      family = this.identity.chatIdsOf(chat);
      batch.families.set(chat.id, family);
    }
    return family;
  }

  private nextBatchStoredSeq(batch: UpsertBatch): number {
    if (batch.storedSeq === null) {
      batch.storedSeq = this.c.get<{ top: number }>(`SELECT ${STORED_SEQ_TOP} AS top`)!.top;
    }
    return ++batch.storedSeq;
  }

  private wasKeySent(keyId: string): boolean {
    return this.c.get("SELECT 1 FROM sent_keys WHERE key_id = ?||''", keyId) !== undefined;
  }

  private upsertOne(input: MessageInput, batch: UpsertBatch | null): UpsertResult {
    const ts = checkTimestamp(input.ts, "ts");
    const expiresAt = checkInstant(input.expiresAt, "expiresAt");
    checkInstant(input.observedExpiresAt, "observedExpiresAt");
    const editedAt = checkInstant(input.editedAt, "editedAt");
    if (!input.chatJid || !input.keyId || !input.type || typeof input.fromMe !== "boolean") {
      throw new StorageError("INVALID_INPUT", "A message needs a chat jid, a key id, a direction and a type.");
    }
    const now = this.c.now();
    let chat: ChatMeta | null = batch?.chats.get(input.chatJid) ?? null;
    if (chat === null) {
      chat = this.identity.chatMeta(input.chatJid);
      if (chat !== null && batch !== null) batch.chats.set(input.chatJid, chat);
    }
    const freshKeys = chat !== null && batch !== null ? batch.freshChatKeys.get(chat.id) : undefined;
    const compositeKey = freshKeys !== undefined ? `${input.fromMe ? 1 : 0}:${input.keyId}` : "";
    const existing =
      chat === null
        ? null
        : freshKeys !== undefined && !freshKeys.has(compositeKey)
          ? null
          : this.identity.findByKey(chat, input.fromMe, input.keyId, this.familyOf(chat, batch));
    if (existing !== null) return this.mergeExisting(existing, input, expiresAt, editedAt, now, batch);

    if (chat !== null && chat.clearedThroughTs !== null && ts <= chat.clearedThroughTs) {
      return { outcome: "cleared", id: null, sid: null };
    }
    let createdFreshSet: Set<string> | undefined = freshKeys;
    if (chat === null) {
      chat = this.identity.ensureChatMeta(input.chatJid);
      if (batch !== null) {
        batch.chats.set(input.chatJid, chat);
        // Only mark fresh when no existing messages can live in this chat (newly inserted row has clearedThroughTs=null and no folds).
        if (!batch.hasMergingChats) {
          createdFreshSet = new Set<string>();
          batch.freshChatKeys.set(chat.id, createdFreshSet);
        }
      }
    }
    const sid = sidOf(input.fromMe, chat.jid, input.keyId);
    const id = this.allocateId(ts, batch);
    const senderId = this.senderIdFor(input, chat, batch);

    const gone = batch !== null && !batch.hasRetracted ? null : this.wasRetracted(chat, input.fromMe, input.keyId, batch);
    // The status feed keeps no tombstones: its retraction record is the barrier, and a story's day is a hard end.
    if (gone !== null && chat.kind === "status") return { outcome: "deleted", id: null, sid };
    if (gone !== null) {
      // Its tombstone was purged with a clear, but the message stays gone.
      if (batch !== null) {
        this.c.run(
          "INSERT INTO messages(id, chat_id, key_id, from_me, sender_id, ts, type, deleted_at, observed_expires_at, stored_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id,
          chat.id,
          input.keyId,
          input.fromMe ? 1 : 0,
          senderId,
          ts,
          input.type,
          gone,
          input.observedExpiresAt ?? null,
          this.nextBatchStoredSeq(batch)
        );
      } else {
        this.c.run(
          `INSERT INTO messages(id, chat_id, key_id, from_me, sender_id, ts, type, deleted_at, observed_expires_at, stored_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_STORED_SEQ})`,
          id,
          chat.id,
          input.keyId,
          input.fromMe ? 1 : 0,
          senderId,
          ts,
          input.type,
          gone,
          input.observedExpiresAt ?? null
        );
      }
      if (createdFreshSet !== undefined) this.rememberFreshKey(batch!, chat.id, createdFreshSet, input.fromMe, input.keyId);
      return { outcome: "deleted", id, sid };
    }

    if (expiresAt !== null && expiresAt <= now && chat.kind === "status") {
      this.recordRetracted(chat.id, input.fromMe, input.keyId, now);
      if (batch !== null) batch.hasRetracted = true;
      return { outcome: "expired", id: null, sid };
    }
    if (expiresAt !== null && expiresAt <= now) {
      if (batch !== null) {
        this.c.run(
          "INSERT INTO messages(id, chat_id, key_id, from_me, sender_id, ts, type, expires_at, observed_expires_at, deleted_at, stored_seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id,
          chat.id,
          input.keyId,
          input.fromMe ? 1 : 0,
          senderId,
          ts,
          input.type,
          expiresAt,
          input.observedExpiresAt ?? null,
          now,
          this.nextBatchStoredSeq(batch)
        );
        batch.hasRetracted = true;
      } else {
        this.c.run(
          `INSERT INTO messages(id, chat_id, key_id, from_me, sender_id, ts, type, expires_at, observed_expires_at, deleted_at, stored_seq)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${NEXT_STORED_SEQ})`,
          id,
          chat.id,
          input.keyId,
          input.fromMe ? 1 : 0,
          senderId,
          ts,
          input.type,
          expiresAt,
          input.observedExpiresAt ?? null,
          now
        );
      }
      this.recordRetracted(chat.id, input.fromMe, input.keyId, now);
      if (createdFreshSet !== undefined) this.rememberFreshKey(batch!, chat.id, createdFreshSet, input.fromMe, input.keyId);
      return { outcome: "expired", id, sid };
    }

    let flags = flagBits(input.flags);
    if (input.fromMe && (batch === null || batch.hasSentKeys) && this.wasKeySent(input.keyId)) {
      flags |= MESSAGE_FLAGS.viaWazap;
    }
    const quote = quoteColumns(input.quotedSid ?? null);
    const params = {
      id,
      chat_id: chat.id,
      key_id: input.keyId,
      from_me: input.fromMe ? 1 : 0,
      sender_id: senderId,
      ts,
      type: input.type,
      ...quote,
      status: input.status ?? null,
      edited_at: editedAt,
      expires_at: expiresAt,
      observed_expires_at: input.observedExpiresAt ?? null,
      text: input.text ?? null,
      transcript: input.transcript ?? null,
      transcript_info: input.transcript ? transcriptInfoJson(input.transcriptInfo) : null,
      ...this.rawColumns(input, quote, batch),
      flags,
    };
    if (batch !== null) {
      this.c.stmt(INSERT_DIRECT_SQL).run({ ...params, stored_seq: this.nextBatchStoredSeq(batch) });
      if (createdFreshSet !== undefined) this.rememberFreshKey(batch, chat.id, createdFreshSet, input.fromMe, input.keyId);
    } else {
      this.c.stmt(INSERT_SINGLE_SQL).run(params);
    }
    return { outcome: "inserted", id, sid };
  }

  private rememberFreshKey(batch: UpsertBatch, chatId: number, set: Set<string>, fromMe: boolean, keyId: string): void {
    if (set.size >= FRESH_KEY_SET_CAP) {
      batch.freshChatKeys.delete(chatId);
      return;
    }
    set.add(`${fromMe ? 1 : 0}:${keyId}`);
  }

  private mergeExisting(
    existing: MessageKey,
    input: MessageInput,
    expiresAt: number | null,
    editedAt: number | null,
    now: number,
    batch: UpsertBatch | null
  ): UpsertResult {
    if (existing.deleted_at !== null) return { outcome: "deleted", id: existing.id, sid: existing.sid };
    const chat = existing.chat;
    if (chat.clearedThroughTs !== null && existing.ts <= chat.clearedThroughTs) {
      return { outcome: "cleared", id: null, sid: null };
    }
    const deadline = earliest(existing.expires_at, expiresAt);
    if (deadline !== null && deadline <= now) {
      if (input.observedExpiresAt != null) this.observeExpiry(existing.sid, input.observedExpiresAt);
      // Past its deadline: the expiry sweep tombstones it and hands back its files.
      if (deadline !== existing.expires_at) {
        this.c.run("UPDATE messages SET expires_at = ? WHERE id = ?+0", deadline, existing.id);
      }
      return { outcome: "expired", id: existing.id, sid: existing.sid };
    }
    const stale = existing.edited_at !== null && (editedAt === null || editedAt < existing.edited_at);
    const quote = quoteColumns(input.quotedSid ?? null);
    this.c.stmt(UPSERT_SQL).run({
      id: existing.id,
      chat_id: existing.chat_id,
      key_id: existing.key_id,
      from_me: existing.from_me,
      sender_id: this.senderIdFor(input, chat, batch),
      ts: existing.ts,
      type: input.type,
      ...quote,
      status: input.status ?? null,
      edited_at: editedAt,
      expires_at: expiresAt,
      observed_expires_at: input.observedExpiresAt ?? null,
      text: input.text ?? null,
      transcript: input.transcript ?? null,
      transcript_info: input.transcript ? transcriptInfoJson(input.transcriptInfo) : null,
      ...this.rawColumns(input, quote, batch),
      flags: flagBits(input.flags),
    });
    if (batch !== null) batch.storedSeq = null;
    return { outcome: stale ? "stale" : "updated", id: existing.id, sid: existing.sid };
  }

  private senderIdFor(input: MessageInput, chat: ChatMeta, batch: UpsertBatch | null): number | null {
    if (input.senderJid) {
      if (batch === null) return this.identity.ensureContact(input.senderJid);
      let id = batch.senders.get(input.senderJid);
      if (id === undefined) {
        id = this.identity.ensureContact(input.senderJid);
        batch.senders.set(input.senderJid, id);
      }
      return id;
    }
    return !input.fromMe && chat.kind === "direct" ? chat.contactId : null;
  }

  /** When the message with this key in this chat was deleted, retracted or expired; null when it never was. */
  private wasRetracted(chat: ChatMeta, fromMe: boolean, keyId: string, batch: UpsertBatch | null): number | null {
    const inChat = chatCondition(this.familyOf(chat, batch));
    const row = this.c.get<{ at: number }>(
      `SELECT at FROM retracted m WHERE key_id = ?||'' AND from_me = ?+0 AND ${inChat.sql} LIMIT 1`,
      keyId,
      fromMe ? 1 : 0,
      ...inChat.params
    );
    return row?.at ?? null;
  }

  /** The content-free record of a message gone for good. Call inside write(). */
  private recordRetracted(chatId: number, fromMe: boolean | number, keyId: string, at: number): void {
    this.c.run(
      "INSERT OR IGNORE INTO retracted(key_id, from_me, chat_id, at) VALUES (?, ?, ?, ?)",
      keyId,
      fromMe === true || fromMe === 1 ? 1 : 0,
      chatId,
      at
    );
  }

  /**
   * A quote of a deleted message arrives without its embedded copy. The quote
   * is matched by the quoted message's direction and WhatsApp key, whichever
   * address spelled it; stanza ids are random enough that the chat is not
   * needed, and a false match only ever removes a copy.
   */
  private scrubbedRaw(
    raw: Uint8Array | null,
    quotedSid: string | null,
    quote: { quoted_from_me: number | null; quoted_key_id: string | null },
    batch: UpsertBatch | null
  ): Uint8Array | null {
    if (raw === null || quotedSid === null || this.scrubQuote === null) return raw;
    if (batch !== null && !batch.hasRetracted) return raw;
    const { quoted_from_me: fromMe, quoted_key_id: keyId } = quote;
    if (keyId === null) return raw;
    const gone =
      fromMe === null
        ? this.c.get("SELECT 1 FROM retracted WHERE key_id = ?||'' LIMIT 1", keyId)
        : this.c.get("SELECT 1 FROM retracted WHERE key_id = ?||'' AND from_me = ?+0 LIMIT 1", keyId, fromMe);
    return gone === undefined ? raw : this.scrubQuote(raw, quotedSid);
  }

  /** The protobuf as stored (a quote of a deleted message scrubbed) and the hash of its content. */
  private rawColumns(
    input: MessageInput,
    quote: { quoted_from_me: number | null; quoted_key_id: string | null },
    batch: UpsertBatch | null
  ): { raw: Uint8Array | null; content_hash: string | null; map_text: string | null } {
    const raw = this.scrubbedRaw(input.raw ?? null, input.quotedSid ?? null, quote, batch);
    const map_text = input.chatJid === "status@broadcast" ? null : localMapText(input.text ?? null, raw, this.mapPreview);
    return { raw, content_hash: raw === null ? null : (this.hashContent?.(raw) ?? null), map_text };
  }

  /** One local pass over URL candidates after v13. No open FTS cursor during writes. */
  backfillMapText(): void {
    if (this.c.readOnly) return;
    const state = this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = 'map_backfill'")?.value;
    if (!state || (state === "previews" && !this.mapPreview)) return;
    this.c.write(() => {
      const ids = this.c.all<{ id: number }>(
        `SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH 'text : ("google." OR "goo.gl")'`
      );
      for (const { id } of ids) {
        const row = this.c.get<{ text: string; raw: Uint8Array | null; map_text: string | null }>(
          `SELECT m.text, m.raw, m.map_text FROM messages m JOIN chats c ON c.id = m.chat_id
           WHERE m.id = ? AND c.kind <> 'status' AND ${VISIBLE}`,
          id, this.c.now()
        );
        if (!row) continue;
        const words = localMapText(row.text, row.raw, this.mapPreview);
        if (words && words !== row.map_text) this.c.run("UPDATE messages SET map_text = ? WHERE id = ?", words, id);
      }
      if (this.mapPreview) this.c.run("DELETE FROM meta WHERE key = 'map_backfill'");
      else this.c.run("UPDATE meta SET value = 'previews' WHERE key = 'map_backfill'");
    });
  }

  /** Every live quote of `(keyId, fromMe)`, however its address was spelled, loses its embedded copy of it. */
  private scrubQuotesByKey(keyId: string, fromMe: number): void {
    if (this.scrubQuote === null) return;
    const quoting = this.c.all<{ id: number; raw: Uint8Array; quoted_sid: string }>(
      `SELECT id, raw, quoted_sid FROM messages
       WHERE quoted_key_id = ?||'' AND (quoted_from_me IS NULL OR quoted_from_me = ?+0) AND raw IS NOT NULL AND deleted_at IS NULL`,
      keyId,
      fromMe
    );
    for (const row of quoting) {
      const scrubbed = this.scrubQuote(row.raw, row.quoted_sid);
      if (scrubbed !== null && Buffer.from(scrubbed).equals(row.raw)) continue;
      this.c.run(
        "UPDATE messages SET raw = ?, content_hash = ? WHERE id = ?+0",
        scrubbed,
        scrubbed === null ? null : (this.hashContent?.(scrubbed) ?? null),
        row.id
      );
      // A row stored without a hash never reads as changed by the trigger; this copy of the quote going is a change.
      this.c.run(`UPDATE messages SET change_seq = ${NEXT_CHANGE_SEQ} WHERE id = ?+0`, row.id);
    }
  }

  /** The row becomes a tombstone (and is deleted directly when `dropRow` is true for stories); returns released files. Call inside write(). */
  private tombstoneRow(messageId: number, at: number, dropRow: boolean): string[] {
    const paths = (
      this.c.arrayStmt("SELECT path FROM media WHERE message_id = ?+0").all(messageId) as unknown as [string][]
    ).map((r) => r[0]);
    if (paths.length > 0) this.c.run("DELETE FROM media WHERE message_id = ?+0", messageId);
    let target = this.c.get<{ chat_id: number; from_me: number; key_id: string }>(
      `UPDATE messages SET deleted_at = ?, flags = flags & ~1, text = NULL, transcript = NULL, transcript_info = NULL, ocr_text = NULL, doc_text = NULL, map_text = NULL, raw = NULL, content_hash = NULL
       WHERE id = ?+0 AND deleted_at IS NULL RETURNING chat_id, from_me, key_id`,
      at,
      messageId
    );
    if (target === undefined) {
      target = this.c.get<{ chat_id: number; from_me: number; key_id: string }>(
        "SELECT chat_id, from_me, key_id FROM messages WHERE id = ?+0",
        messageId
      );
    }
    if (target !== undefined) {
      this.recordRetracted(target.chat_id, target.from_me, target.key_id, at);
      this.scrubQuotesByKey(target.key_id, target.from_me);
    }
    if (dropRow) this.c.run("DELETE FROM messages WHERE id = ?+0", messageId);
    return paths.length === 0 ? [] : this.released(paths);
  }

  /** The row becomes a tombstone; returns the derived files to unlink after commit. Call inside write(). */
  tombstone(messageId: number, at: number): string[] {
    return this.tombstoneRow(messageId, at, false);
  }

  /** The paths no media row references any more: the ones the delete queued for unlinking. */
  private released(paths: readonly string[]): string[] {
    if (paths.length === 0) return [];
    const seen = paths.length === 1 ? paths : [...new Set(paths)];
    return seen.filter((path) => this.c.get("SELECT 1 FROM media WHERE path = ?||''", path) === undefined);
  }

  /**
   * Delete for me, or a retraction for everyone: the message becomes a
   * tombstone. A retraction for a message not seen yet stores the tombstone
   * ahead of it, at the protocol timestamp (`ts`), never at 0.
   */
  delete(
    sid: string,
    options: { at?: number; ts?: number; chatJid?: string; keyId?: string; fromMe?: boolean } = {}
  ): DeleteResult {
    const result = this.c.write((): DeleteResult => {
      const at = checkInstant(options.at, "at") ?? this.c.now();
      const parsed = parseSid(sid);
      const chatJid = options.chatJid ?? parsed?.chatJid;
      const keyId = options.keyId ?? parsed?.keyId;
      const fromMe = options.fromMe ?? parsed?.fromMe ?? undefined;
      const existing =
        chatJid !== undefined && keyId !== undefined && fromMe !== undefined
          ? this.findKey(chatJid, fromMe, keyId)
          : this.identity.findMessage(sid);
      if (existing !== null) {
        if (existing.deleted_at !== null) return { outcome: "already", id: existing.id, mediaPaths: [] };
        // The status feed keeps no tombstones: the retraction record is its barrier.
        const mediaPaths = this.tombstoneRow(existing.id, at, existing.chat.kind === "status");
        return { outcome: "deleted", id: existing.id, mediaPaths };
      }
      if (chatJid === undefined || keyId === undefined || fromMe === undefined) {
        throw new StorageError("INVALID_INPUT", `A tombstone for the unseen ${sid} needs its chat, key and direction.`);
      }
      const ts = checkTimestamp(options.ts, "ts");
      let chat = this.identity.chatMeta(chatJid);
      if (chat !== null && chat.clearedThroughTs !== null && ts <= chat.clearedThroughTs) {
        return { outcome: "cleared", id: null, mediaPaths: [] };
      }
      chat ??= this.identity.ensureChatMeta(chatJid);
      if (chat.kind === "status") {
        this.recordRetracted(chat.id, fromMe, keyId, at);
        return { outcome: "placeholder", id: null, mediaPaths: [] };
      }
      const id = this.allocateId(ts);
      this.c.run(
        `INSERT INTO messages(id, chat_id, key_id, from_me, ts, type, deleted_at, stored_seq) VALUES (?, ?, ?, ?, ?, 'deleted', ?, ${NEXT_STORED_SEQ})`,
        id,
        chat.id,
        keyId,
        fromMe ? 1 : 0,
        ts,
        at
      );
      this.recordRetracted(chat.id, fromMe, keyId, at);
      this.scrubQuotesByKey(keyId, fromMe ? 1 : 0);
      return { outcome: "placeholder", id, mediaPaths: [] };
    });
    if (result.outcome === "deleted") this.c.scheduleCheckpoint();
    return result;
  }

  /** Whether this direction of the key has a row, a tombstone or a retraction record: the message arrived or was retracted. */
  knows(chatJid: string, fromMe: boolean, keyId: string): boolean {
    const chat = this.identity.chatMeta(chatJid);
    return chat !== null && (this.identity.findByKey(chat, fromMe, keyId) !== null || this.wasRetracted(chat, fromMe, keyId, null) !== null);
  }

  private findKey(chatJid: string, fromMe: boolean, keyId: string): MessageKey | null {
    const chat = this.identity.chatMeta(chatJid);
    return chat === null ? null : this.identity.findByKey(chat, fromMe, keyId);
  }

  /** A transcript arrived for a live message, with who made it; it joins the search index and drops a stale embedding. */
  setTranscript(sid: string, transcript: string, info: TranscriptInfo | null = null): boolean {
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      return (
        this.c.run(
          "UPDATE messages SET transcript = ?, transcript_info = ? WHERE id = ? AND deleted_at IS NULL",
          transcript,
          transcriptInfoJson(info),
          key.id
        ) > 0
      );
    });
  }

  /** Local OCR text for a live image message: "" records no readable text without re-embedding; non-empty joins search and embeddings. */
  setOcrText(sid: string, ocrText: string): boolean {
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      return this.c.run("UPDATE messages SET ocr_text = ? WHERE id = ? AND deleted_at IS NULL", ocrText, key.id) > 0;
    });
  }

  /** Visible kept image originals whose OCR has not run yet (`ocr_text IS NULL`), newest first. */
  keptImagesWithoutOcr(limit: number, before?: number): Array<{ id: number; sid: string; path: string }> {
    return this.c.all<{ id: number; sid: string; path: string }>(
      `SELECT m.id, ${SID_EXPR} AS sid, md.path
       FROM media md
       CROSS JOIN messages m ON m.id = md.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       LEFT JOIN chats ck ON ck.id = c.merged_into
       WHERE md.kind = 'original' AND m.type = 'image' AND ${VISIBLE}
         AND m.ocr_text IS NULL AND md.message_id < ?+0
       ORDER BY md.message_id DESC LIMIT ${sqlLimit(clampLimit(limit))}`,
      this.c.now(),
      before ?? NO_UPPER_BOUND
    );
  }

  /** Extracted document text for a live document message: "" records no readable text without re-embedding; non-empty joins search and embeddings. */
  setDocText(sid: string, docText: string): boolean {
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      return this.c.run("UPDATE messages SET doc_text = ? WHERE id = ?+0 AND deleted_at IS NULL", docText, key.id) > 0;
    });
  }

  /** Visible kept document originals whose text has not been extracted yet (`doc_text IS NULL`), newest first. */
  keptDocumentsWithoutDocText(limit: number, before?: number): Array<{ id: number; sid: string; path: string }> {
    return this.c.all<{ id: number; sid: string; path: string }>(
      `SELECT m.id, ${SID_EXPR} AS sid, md.path
       FROM media md
       CROSS JOIN messages m ON m.id = md.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       LEFT JOIN chats ck ON ck.id = c.merged_into
       WHERE md.kind = 'original' AND m.type = 'document' AND ${VISIBLE}
         AND m.doc_text IS NULL AND md.message_id < ?+0
       ORDER BY md.message_id DESC LIMIT ${sqlLimit(clampLimit(limit))}`,
      this.c.now(),
      before ?? NO_UPPER_BOUND
    );
  }

  /**
   * A live message's protobuf, stored again with fresh media fields: the url
   * and directPath WhatsApp handed out when the phone uploaded expired media
   * again. Not an edit (no version, no new words); a tombstone stays one.
   */
  refreshRaw(sid: string, raw: Uint8Array): boolean {
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      return this.c.run("UPDATE messages SET raw = ? WHERE id = ? AND deleted_at IS NULL AND raw IS NOT NULL", raw, key.id) > 0;
    });
  }

  /** Delivery status only rises, in statusRank's order. */
  setStatus(sid: string, status: number): boolean {
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      return (
        this.c.run(
          `UPDATE messages SET status = ? WHERE id = ? AND deleted_at IS NULL AND (status IS NULL OR ${rank("status")} < ?)`,
          status,
          key.id,
          statusRank(status)
        ) > 0
      );
    });
  }

  /** Adds MESSAGE_FLAGS bits to a stored message that is not a tombstone; bits are never taken away. */
  addFlags(sid: string, bits: number): boolean {
    const add = flagBits(bits);
    if (add === 0) return false;
    return this.c.write(() => {
      const key = this.identity.findMessage(sid);
      if (key === null || key.deleted_at !== null) return false;
      return this.c.run("UPDATE messages SET flags = flags | ? WHERE id = ? AND deleted_at IS NULL AND flags & ? <> ?", add, key.id, add, add) > 0;
    });
  }

  /**
   * Asks for the protobuf-derived flags of every stored message to be worked
   * out again, newest first, by the next backfillFlags(): what an import that
   * stored messages without them calls. Rows already flagged only gain bits.
   * It also marks which of the account's own messages wazap sent as unknown
   * up to now (see viaWazapKnownAfter).
   */
  requestFlagsBackfill(): void {
    this.c.write(() => {
      const top = this.c.get<{ id: number | null }>("SELECT max(id) AS id FROM messages")?.id ?? null;
      if (top === null) return;
      // An import brings the account's own messages with no record of which wazap sent.
      const known = this.viaWazapKnownAfter();
      this.c.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", VIA_WAZAP_KNOWN_META, String(Math.max(known, this.c.now())));
      const current = this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", FLAGS_BACKFILL_META)?.value;
      const before = Math.max(top + 1, current === undefined ? 0 : Number(current) || 0);
      this.c.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", FLAGS_BACKFILL_META, String(before));
    });
  }

  /**
   * Before when (epoch ms) via_wazap cannot be trusted to be missing: sends
   * leave no key record older than v5 or than an import, so an own message
   * from before then may be wazap's without saying so. 0 when the record is
   * whole.
   */
  viaWazapKnownAfter(): number {
    const value = this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", VIA_WAZAP_KNOWN_META)?.value;
    if (value === undefined) return 0;
    const at = value === "migrated_v5" ? Number(this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = 'migrated_v5'")?.value) : Number(value);
    return Number.isSafeInteger(at) && at > 0 ? at : 0;
  }

  /** Whether flags are still owed to stored messages: the cursor a migration or an import left. */
  flagsBackfillPending(): boolean {
    return this.c.get("SELECT 1 FROM meta WHERE key = ?", FLAGS_BACKFILL_META) !== undefined;
  }

  /**
   * Works out the flags the protobuf carries (mentions_me) for messages stored
   * before this build set them: from the cursor in meta flags_backfill_before
   * down, newest first, as far as `windowMs` back (14 days), in chunks that
   * commit and yield like every large operation. The cursor moves with each
   * chunk, so a stop or a crash resumes where it was; it is gone once the
   * window is walked. `detect` returns the bits for one message (0 for none)
   * and must not write; a detector that throws counts as none. The account's
   * own messages under a key in sent_keys gain via_wazap on the way.
   */
  backfillFlags(detect: FlagDetector, options: { windowMs?: number } = {}): Promise<{ scanned: number; flagged: number; done: boolean }> {
    this.c.assertWritable();
    return this.c.bulk(async () => {
      const result = { scanned: 0, flagged: 0, done: false };
      const floor = idLowerBound(Math.max(1, this.c.now() - Math.max(0, options.windowMs ?? FLAGS_BACKFILL_WINDOW_MS)));
      await this.c.chunked(() => {
        const cursor = this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", FLAGS_BACKFILL_META)?.value;
        const before = cursor === undefined ? NaN : Number(cursor);
        if (!Number.isSafeInteger(before)) {
          if (cursor !== undefined) this.c.run("DELETE FROM meta WHERE key = ?", FLAGS_BACKFILL_META);
          result.done = true;
          return false;
        }
        const rows = this.c.all<{ id: number; from_me: number; type: string; raw: Uint8Array; chat_jid: string; sent: number }>(
          `SELECT m.id, m.from_me, m.type, m.raw, coalesce(ck.jid, c.jid) AS chat_jid,
             (m.from_me = 1 AND EXISTS (SELECT 1 FROM sent_keys k WHERE k.key_id = m.key_id)) AS sent
           FROM messages m CROSS JOIN chats c ON c.id = m.chat_id LEFT JOIN chats ck ON ck.id = c.merged_into
           WHERE m.id < ? AND m.id >= ? AND m.deleted_at IS NULL AND m.raw IS NOT NULL
           ORDER BY m.id DESC LIMIT ?`,
          before,
          floor,
          this.c.chunkSize
        );
        const started = performance.now();
        let last = before;
        let done = 0;
        for (const row of rows) {
          let bits: number;
          try {
            bits = flagBits(detect({ raw: row.raw, fromMe: row.from_me === 1, type: row.type, chatJid: row.chat_jid }));
          } catch {
            bits = 0;
          }
          if (row.sent === 1) bits |= MESSAGE_FLAGS.viaWazap;
          if (bits !== 0 && this.c.run("UPDATE messages SET flags = flags | ? WHERE id = ? AND flags & ? <> ?", bits, row.id, bits, bits) > 0) {
            result.flagged++;
          }
          result.scanned++;
          last = row.id;
          done++;
          if (performance.now() - started > this.c.chunkBudgetMs) break;
        }
        if (done === rows.length && rows.length < this.c.chunkSize) {
          this.c.run("DELETE FROM meta WHERE key = ?", FLAGS_BACKFILL_META);
          result.done = true;
          return false;
        }
        this.c.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", FLAGS_BACKFILL_META, String(last));
        return true;
      });
      return result;
    });
  }

  /**
   * The account's own devices (the phone) reported this message read: its
   * chat's read mark moves up to it, and never back. Any spelling of the sid
   * works, a bare `<chat>_<key>` too, since a receipt names a key and not
   * always its direction; a message not stored (yet), one of the account's
   * own, or a story, moves nothing (`chatJid` null only for the first). The mark lands on
   * the chat a reader sees, so a lid spelling marks the number's chat.
   */
  markReadSelf(sid: string): { moved: boolean; chatJid: string | null; readThroughId: number | null } {
    return this.c.write(() => {
      const parsed = parseSid(sid);
      const chat = parsed === null ? null : this.identity.chatMeta(parsed.chatJid);
      if (parsed === null || chat === null) return { moved: false, chatJid: null, readThroughId: null };
      // A story viewed is not a chat read.
      if (chat.kind === "status") return { moved: false, chatJid: chat.jid, readThroughId: chat.readThroughId };
      // Only someone else's message is read; a receipt naming one of the account's own moves nothing.
      const family = this.identity.chatIdsOf(chat);
      const key = parsed.fromMe === true ? null : this.identity.findByKey(chat, false, parsed.keyId, family);
      if (key === null) {
        const own = parsed.fromMe === false ? null : this.identity.findByKey(chat, true, parsed.keyId, family);
        return own === null
          ? { moved: false, chatJid: null, readThroughId: null }
          : { moved: false, chatJid: chat.jid, readThroughId: chat.readThroughId };
      }
      if (chat.readThroughId !== null && chat.readThroughId >= key.id) {
        return { moved: false, chatJid: key.chat.jid, readThroughId: chat.readThroughId };
      }
      const moved =
        this.c.run(
          "UPDATE chats SET read_through_id = ? WHERE id = ?+0 AND (read_through_id IS NULL OR read_through_id < ?+0)",
          key.id,
          key.chat.id,
          key.id
        ) > 0;
      const through = moved ? key.id : (this.c.get<{ read_through_id: number | null }>("SELECT read_through_id FROM chats WHERE id = ?+0", key.chat.id)?.read_through_id ?? null);
      return { moved, chatJid: key.chat.jid, readThroughId: through };
    });
  }

  /** A deadline only ever moves earlier; a later one is ignored. */
  setExpiry(sid: string, at: number): boolean {
    const deadline = checkInstant(at, "at")!;
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      return (
        this.c.run(
          "UPDATE messages SET expires_at = ? WHERE id = ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
          deadline,
          key.id,
          deadline
        ) > 0
      );
    });
  }

  /** Record a disappearing deadline without changing retention or ordinary visibility. */
  observeExpiry(sid: string, at: number): void {
    const deadline = checkInstant(at, "at")!;
    this.c.write(() => {
      const key = this.identity.findMessage(sid);
      if (key === null) return;
      this.c.run(
        "UPDATE messages SET observed_expires_at = ? WHERE id = ? AND (observed_expires_at IS NULL OR observed_expires_at > ?)",
        deadline, key.id, deadline
      );
    });
  }

  /** The earliest pending deadline, for the expiry timer. */
  nextExpiry(): number | null {
    const row = this.c.get<{ expires_at: number }>(
      `SELECT expires_at FROM messages INDEXED BY messages_expiry
       WHERE expires_at IS NOT NULL AND deleted_at IS NULL ORDER BY expires_at LIMIT 1`
    );
    return row?.expires_at ?? null;
  }

  /** Content-free deletion records outlive a message for 90 days. The expiry sweep and the storage boot run this, never a read. */
  pruneExpiredRemovals(): Promise<void> {
    return this.c.chunked(() => {
      const rows = this.c.all<{ change_seq: number }>(
        "SELECT change_seq FROM expired_removals WHERE at < ? ORDER BY at LIMIT ?",
        this.c.now() - 90 * 86_400_000, this.c.chunkSize
      );
      if (rows.length === 0) return false;
      const through = Math.max(...rows.map((row) => row.change_seq));
      this.c.run(
        `INSERT INTO meta(key, value) VALUES ('expired_removals_pruned_through', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(excluded.value AS INTEGER) > CAST(meta.value AS INTEGER)`,
        String(through)
      );
      this.c.run("DELETE FROM expired_removals WHERE change_seq IN (SELECT value FROM json_each(?))", JSON.stringify(rows.map((row) => row.change_seq)));
      return rows.length === this.c.chunkSize;
    });
  }

  /**
   * Every message past its deadline becomes a tombstone, a chunk per
   * transaction. An expired story leaves no row at all: its retraction record
   * keeps a replay out, and the status feed is not walked past a day of them.
   */
  expireDue(): Promise<BulkDeleteResult> {
    return this.c.bulk(async () => {
      const result: BulkDeleteResult = { count: 0, sids: [], mediaPaths: [] };
      await this.pruneExpiredRemovals();
      let fetchLimit = Math.min(this.c.chunkSize, 32);
      await this.c.chunked(() => {
        const now = this.c.now();
        const started = performance.now();
        const due = this.c.all<{ id: number; sid: string; kind: string }>(
          `SELECT m.id, ${SID_EXPR} AS sid, c.kind FROM messages m INDEXED BY messages_expiry
             JOIN chats c ON c.id = m.chat_id LEFT JOIN chats ck ON ck.id = c.merged_into
           WHERE m.expires_at IS NOT NULL AND m.deleted_at IS NULL AND m.expires_at <= ?+0 ORDER BY m.expires_at LIMIT ${sqlLimit(fetchLimit)}`,
          now
        );
        let done = 0;
        for (const row of due) {
          const released = this.tombstoneRow(row.id, now, row.kind === "status");
          if (released.length > 0) result.mediaPaths.push(...released);
          result.sids.push(row.sid);
          done++;
          if (performance.now() - started > this.c.chunkBudgetMs) break;
        }
        result.count += done;
        const more = due.length === fetchLimit || done < due.length;
        if (more) fetchLimit = Math.min(this.c.chunkSize, Math.max(8, done < due.length ? done * 2 : fetchLimit * 2));
        return more;
      });
      if (result.count > 0) this.c.checkpoint();
      return result;
    });
  }

  /**
   * Clear a chat through `throughTs`, inclusive: the barrier is stored first,
   * so nothing at or before it can come back, then the rows go in chunks.
   */
  clearChat(chatJid: string, throughTs: number): Promise<BulkDeleteResult> {
    const through = checkTimestamp(throughTs, "throughTs");
    // Raised now, not when the queued purge starts: from this call on nothing at or before it is accepted.
    const chat = this.raiseBarrier(chatJid, through);
    return this.c.bulk(() => this.purgeFamily(chat));
  }

  /**
   * Clear, and drop what made the chat a list entry: it leaves the chat list
   * until a new message arrives. The entry is reset with the barrier, in the
   * same transaction, so what arrives while the purge runs — a new message, its
   * unread count, a handled mark — is not wiped when the purge ends.
   */
  deleteChat(chatJid: string, throughTs: number): Promise<BulkDeleteResult> {
    const through = checkTimestamp(throughTs, "throughTs");
    const chat = this.c.write(() => {
      const raised = this.raiseBarrier(chatJid, through);
      for (const chatId of this.identity.chatIdsOf(raised)) {
        this.c.run("UPDATE chats SET archived = 0, pinned = NULL, unread = 0, proto = NULL, described_ts = NULL WHERE id = ?", chatId);
        this.c.run("DELETE FROM handled WHERE chat_id = ?", chatId);
      }
      return raised;
    });
    return this.c.bulk(() => this.purgeFamily(chat));
  }

  /** Purges cleared rows across the canonical chat and every sibling still folding into it. Runs inside bulk(). */
  private async purgeFamily(chat: ChatRecord): Promise<BulkDeleteResult> {
    const result: BulkDeleteResult = { count: 0, sids: [], mediaPaths: [] };
    for (const chatId of this.identity.chatIdsOf(chat)) {
      const purged = await this.purgeCleared(chatId);
      result.count += purged.count;
      result.sids.push(...purged.sids);
      result.mediaPaths.push(...purged.mediaPaths);
    }
    return result;
  }

  /**
   * Stores the barrier and hides everything under it in the same transaction:
   * the chat's last message is recomputed from what stays visible, and every
   * read filters on the barrier, so a purge that a crash interrupts leaves
   * nothing readable behind. `resumePurges()` finishes the physical delete.
   */
  private raiseBarrier(chatJid: string, through: number): ChatRecord {
    return this.c.write(() => {
      const chat = this.identity.ensureChat(chatJid);
      const ids = this.identity.chatIdsOf(chat);
      for (const chatId of ids) {
        this.c.run("UPDATE chats SET cleared_through_ts = max(coalesce(cleared_through_ts, 0), ?) WHERE id = ?", through, chatId);
      }
      // Recompute last_* only after every sibling's barrier is raised, because
      // RECOMPUTE_LAST reads each family member's cleared_through_ts.
      for (const chatId of ids) {
        this.c.run(RECOMPUTE_LAST, chatId);
      }
      return chat;
    });
  }

  /** Whether any chat still has rows at or before its stored barrier: one index probe per chat with a barrier. */
  purgePending(): boolean {
    return (
      this.c.get(
        `SELECT 1 FROM chats c WHERE c.cleared_through_ts IS NOT NULL AND EXISTS (
           SELECT 1 FROM messages m WHERE m.chat_id = c.id
             AND m.id < ((c.cleared_through_ts / 1000) + 1) * 1048576 AND m.ts <= c.cleared_through_ts)
         LIMIT 1`
      ) !== undefined
    );
  }

  /**
   * Physically removes every live message, in chunks, and keeps every
   * tombstone and every retraction record: what an account that does not keep
   * its history forgets between runs. No barrier is raised, so WhatsApp may
   * sync the same messages again; nothing deleted can come back.
   */
  purgeLive(): Promise<BulkDeleteResult> {
    this.c.assertWritable();
    return this.c.bulk(async () => {
      const result: BulkDeleteResult = { count: 0, sids: [], mediaPaths: [] };
      let fetchLimit = Math.min(this.c.chunkSize, 32);
      await this.c.chunked(() => {
        const rows = this.c.all<{ id: number; sid: string }>(
          `SELECT m.id, ${SID_EXPR} AS sid FROM messages m JOIN chats c ON c.id = m.chat_id
             LEFT JOIN chats ck ON ck.id = c.merged_into
           WHERE m.deleted_at IS NULL ORDER BY m.id LIMIT ${sqlLimit(fetchLimit)}`
        );
        const started = performance.now();
        let done = 0;
        while (done < rows.length) {
          const row = rows[done]!;
          this.deleteRow(row.id, row.sid, result);
          done++;
          if (performance.now() - started > this.c.chunkBudgetMs) break;
        }
        const more = rows.length === fetchLimit || done < rows.length;
        if (more) fetchLimit = Math.min(this.c.chunkSize, Math.max(8, done < rows.length ? done * 2 : fetchLimit * 2));
        return more;
      });
      if (result.count > 0) this.c.checkpoint();
      return result;
    });
  }

  /** Physically removes rows a stored barrier already hides, for every chat a crash or a close left mid-purge. */
  resumePurges(): Promise<BulkDeleteResult> {
    this.c.assertWritable();
    return this.c.bulk(async () => {
      const result: BulkDeleteResult = { count: 0, sids: [], mediaPaths: [] };
      const pending = this.c.all<{ id: number }>(
        `SELECT c.id FROM chats c WHERE c.cleared_through_ts IS NOT NULL AND EXISTS (
           SELECT 1 FROM messages m WHERE m.chat_id = c.id
             AND m.id < ((c.cleared_through_ts / 1000) + 1) * 1048576 AND m.ts <= c.cleared_through_ts)`
      );
      for (const chat of pending) {
        const purged = await this.purgeCleared(chat.id);
        result.count += purged.count;
        result.sids.push(...purged.sids);
        result.mediaPaths.push(...purged.mediaPaths);
      }
      return result;
    });
  }

  /** Deletes every row of the chat at or before its barrier, tombstones included. Runs inside bulk(). */
  async purgeCleared(chatId: number): Promise<BulkDeleteResult> {
    const result: BulkDeleteResult = { count: 0, sids: [], mediaPaths: [] };
    let fetchLimit = Math.min(this.c.chunkSize, 32);
    await this.c.chunked(() => {
      const chat = this.c.get<{ jid: string; through: number | null }>(
        `SELECT coalesce(ck.jid, c.jid) AS jid, c.cleared_through_ts AS through
         FROM chats c LEFT JOIN chats ck ON ck.id = c.merged_into WHERE c.id = ?+0`,
        chatId
      );
      if (chat === undefined || chat.through === null) return false;
      const rows = this.c
        .arrayStmt(
          `SELECT id, from_me, key_id FROM messages
           WHERE chat_id = ?+0 AND id < ?+0 AND ts <= ?+0 ORDER BY id LIMIT ${sqlLimit(fetchLimit)}`
        )
        .all(chatId, idUpperBound(chat.through), chat.through) as unknown as [number, number, string][];
      const started = performance.now();
      let done = 0;
      // One row per statement: the budget is checked between rows, because
      // one indexed row can cost milliseconds on a large account.
      while (done < rows.length) {
        const [id, fromMe, keyId] = rows[done]!;
        this.deleteRow(id, sidOf(fromMe === 1, chat.jid, keyId), result);
        done++;
        if (performance.now() - started > this.c.chunkBudgetMs) break;
      }
      const more = rows.length === fetchLimit || done < rows.length;
      if (more) fetchLimit = Math.min(this.c.chunkSize, Math.max(8, done < rows.length ? done * 2 : fetchLimit * 2));
      return more;
    });
    if (result.count > 0) this.c.checkpoint();
    return result;
  }

  /** Fast single-row physical delete without json_each overhead. */
  private deleteRow(id: number, sid: string, into: BulkDeleteResult): void {
    const paths = (this.c.arrayStmt("SELECT path FROM media WHERE message_id = ?+0").all(id) as unknown as [string][]).map((r) => r[0]);
    this.c.run("DELETE FROM messages WHERE id = ?+0", id);
    if (paths.length > 0) into.mediaPaths.push(...this.released(paths));
    into.count++;
    into.sids.push(sid);
  }

  /** Physically removes rows; cascades take reactions, votes, receipts, media rows and embeddings. */
  deleteRows(rows: ReadonlyArray<{ id: number; sid: string }>, into: BulkDeleteResult): void {
    if (rows.length === 0) return;
    if (rows.length === 1) {
      this.deleteRow(rows[0]!.id, rows[0]!.sid, into);
      return;
    }
    const ids = idsJson(rows.map((row) => row.id));
    const paths = this.c
      .all<{ path: string }>("SELECT path FROM media WHERE message_id IN (SELECT value FROM json_each(?))", ids)
      .map((row) => row.path);
    // A clear is not a retraction: quotes of cleared messages keep their copy, as they do on the phone.
    this.c.run("DELETE FROM messages WHERE id IN (SELECT value FROM json_each(?))", ids);
    if (paths.length > 0) into.mediaPaths.push(...this.released(paths));
    into.count += rows.length;
    for (const row of rows) into.sids.push(row.sid);
  }

  /**
   * The key of a message a reader may see, or null: unknown, a tombstone, past
   * its deadline, or at or before a stored clear barrier whose purge has not
   * reached it yet. Every accessor and write addressed by sid goes through this,
   * so a hidden row can neither be read nor gain reactions, files or words.
   */
  visibleKey(sid: string): MessageKey | null {
    const key = this.identity.findMessage(sid);
    if (key === null || key.deleted_at !== null) return null;
    if (key.ts <= Math.max(key.cleared_through_ts ?? 0, key.chat.clearedThroughTs ?? 0)) return null;
    if (key.expires_at !== null && key.expires_at <= this.c.now()) return null;
    return key;
  }

  /** A reaction, or its removal (empty emoji). An older event never overrides a newer one. */
  react(sid: string, reactorJid: string, emoji: string | null, ts: number): boolean {
    const at = checkTimestamp(ts, "ts");
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      const contactId = this.identity.ensureContact(reactorJid);
      this.c.run(
        `INSERT INTO reactions(message_id, contact_id, emoji, ts) VALUES (?, ?, ?, ?)
         ON CONFLICT(message_id, contact_id) DO UPDATE SET emoji = excluded.emoji, ts = excluded.ts
         WHERE excluded.ts >= reactions.ts`,
        key.id,
        contactId,
        emoji || "",
        at
      );
      return true;
    });
  }

  /** A poll vote: the voter's current choice (serialized by the caller), or its withdrawal (null). */
  vote(sid: string, voterJid: string, choice: string | null, ts: number): boolean {
    const at = checkTimestamp(ts, "ts");
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      const contactId = this.identity.ensureContact(voterJid);
      if (choice === null) {
        this.c.run("DELETE FROM votes WHERE message_id = ? AND contact_id = ? AND ts <= ?", key.id, contactId, at);
      } else {
        this.c.run(
          `INSERT INTO votes(message_id, contact_id, choice, ts) VALUES (?, ?, ?, ?)
           ON CONFLICT(message_id, contact_id) DO UPDATE SET choice = excluded.choice, ts = excluded.ts
           WHERE excluded.ts >= votes.ts`,
          key.id,
          contactId,
          choice,
          at
        );
      }
      return true;
    });
  }

  /**
   * Delivery, read and played times; each keeps the latest one seen, as the
   * service always has: a person who reads a message again is shown at the
   * newer time.
   */
  receipt(
    sid: string,
    contactJid: string,
    times: { deliveredAt?: number | null; readAt?: number | null; playedAt?: number | null }
  ): boolean {
    const delivered = checkInstant(times.deliveredAt, "deliveredAt");
    const read = checkInstant(times.readAt, "readAt");
    const played = checkInstant(times.playedAt, "playedAt");
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return false;
      const contactId = this.identity.ensureContact(contactJid);
      this.c.run(
        `INSERT INTO receipts(message_id, contact_id, delivered_at, read_at, played_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(message_id, contact_id) DO UPDATE SET
           delivered_at = coalesce(max(receipts.delivered_at, excluded.delivered_at), receipts.delivered_at, excluded.delivered_at),
           read_at = coalesce(max(receipts.read_at, excluded.read_at), receipts.read_at, excluded.read_at),
           played_at = coalesce(max(receipts.played_at, excluded.played_at), receipts.played_at, excluded.played_at)`,
        key.id,
        contactId,
        delivered,
        read,
        played
      );
      return true;
    });
  }

  reactions(sid: string): Reaction[] {
    const key = this.visibleKey(sid);
    if (key === null) return [];
    return this.c
      .all<{ contact_id: number; jid: string | null; emoji: string; ts: number }>(
        `SELECT r.contact_id, coalesce(k.phone_jid, k.lid) AS jid, r.emoji, r.ts
         FROM reactions r JOIN contacts k ON k.id = r.contact_id WHERE r.message_id = ? AND r.emoji <> '' ORDER BY r.ts, r.rowid`,
        key.id
      )
      .map((row) => ({ contactId: row.contact_id, jid: row.jid, emoji: row.emoji, ts: row.ts }));
  }

  votes(sid: string): Vote[] {
    const key = this.visibleKey(sid);
    if (key === null) return [];
    return this.c
      .all<{ contact_id: number; jid: string | null; choice: string; ts: number }>(
        `SELECT v.contact_id, coalesce(k.phone_jid, k.lid) AS jid, v.choice, v.ts
         FROM votes v JOIN contacts k ON k.id = v.contact_id WHERE v.message_id = ? ORDER BY v.ts, v.rowid`,
        key.id
      )
      .map((row) => ({ contactId: row.contact_id, jid: row.jid, choice: row.choice, ts: row.ts }));
  }

  receipts(sid: string): Receipt[] {
    const key = this.visibleKey(sid);
    if (key === null) return [];
    return this.c
      .all<{
        contact_id: number;
        jid: string | null;
        delivered_at: number | null;
        read_at: number | null;
        played_at: number | null;
      }>(
        `SELECT r.contact_id, coalesce(k.phone_jid, k.lid) AS jid, r.delivered_at, r.read_at, r.played_at
         FROM receipts r JOIN contacts k ON k.id = r.contact_id WHERE r.message_id = ? ORDER BY r.contact_id`,
        key.id
      )
      .map((row) => ({
        contactId: row.contact_id,
        jid: row.jid,
        deliveredAt: row.delivered_at,
        readAt: row.read_at,
        playedAt: row.played_at,
      }));
  }

  /**
   * The reactions, votes and receipts of many messages at once, keyed by
   * message id, in three queries: what a reader listing a page or a window of
   * messages uses instead of three lookups per message. The ids come from a
   * read that already checked they are visible.
   */
  marksOf(
    ids: readonly number[],
    options: { votes?: boolean; receiptsIds?: readonly number[] } = {}
  ): { reactions: Map<number, Reaction[]>; votes: Map<number, Vote[]>; receipts: Map<number, Receipt[]> } {
    const reactions = new Map<number, Reaction[]>();
    const votes = new Map<number, Vote[]>();
    const receipts = new Map<number, Receipt[]>();
    if (ids.length === 0) return { reactions, votes, receipts };
    const single = ids.length === 1;
    const list = single ? null : JSON.stringify(ids);
    const push = <T>(map: Map<number, T[]>, id: number, item: T): void => {
      const items = map.get(id);
      if (items === undefined) map.set(id, [item]);
      else items.push(item);
    };
    const reactionRows = single
      ? this.c.all<{ message_id: number; contact_id: number; jid: string | null; emoji: string; ts: number }>(
          `SELECT r.message_id, r.contact_id, coalesce(k.phone_jid, k.lid) AS jid, r.emoji, r.ts
           FROM reactions r JOIN contacts k ON k.id = r.contact_id
           WHERE r.message_id = ?+0 AND r.emoji <> '' ORDER BY r.ts, r.rowid`,
          ids[0]!
        )
      : this.c.all<{ message_id: number; contact_id: number; jid: string | null; emoji: string; ts: number }>(
          `SELECT r.message_id, r.contact_id, coalesce(k.phone_jid, k.lid) AS jid, r.emoji, r.ts
           FROM reactions r JOIN contacts k ON k.id = r.contact_id
           WHERE r.message_id IN (SELECT value FROM json_each(?)) AND r.emoji <> '' ORDER BY r.message_id, r.ts, r.rowid`,
          list!
        );
    for (const row of reactionRows) {
      push(reactions, row.message_id, { contactId: row.contact_id, jid: row.jid, emoji: row.emoji, ts: row.ts });
    }
    if (options.votes !== false) {
      const voteRows = single
        ? this.c.all<{ message_id: number; contact_id: number; jid: string | null; choice: string; ts: number }>(
            `SELECT v.message_id, v.contact_id, coalesce(k.phone_jid, k.lid) AS jid, v.choice, v.ts
             FROM votes v JOIN contacts k ON k.id = v.contact_id
             WHERE v.message_id = ?+0 ORDER BY v.ts, v.rowid`,
            ids[0]!
          )
        : this.c.all<{ message_id: number; contact_id: number; jid: string | null; choice: string; ts: number }>(
            `SELECT v.message_id, v.contact_id, coalesce(k.phone_jid, k.lid) AS jid, v.choice, v.ts
             FROM votes v JOIN contacts k ON k.id = v.contact_id
             WHERE v.message_id IN (SELECT value FROM json_each(?)) ORDER BY v.message_id, v.ts, v.rowid`,
            list!
          );
      for (const row of voteRows) {
        push(votes, row.message_id, { contactId: row.contact_id, jid: row.jid, choice: row.choice, ts: row.ts });
      }
    }
    const receiptIds = options.receiptsIds ?? ids;
    if (receiptIds.length > 0) {
      const receiptRows =
        receiptIds.length === 1
          ? this.c.all<{
              message_id: number;
              contact_id: number;
              jid: string | null;
              delivered_at: number | null;
              read_at: number | null;
              played_at: number | null;
            }>(
              `SELECT r.message_id, r.contact_id, coalesce(k.phone_jid, k.lid) AS jid, r.delivered_at, r.read_at, r.played_at
               FROM receipts r JOIN contacts k ON k.id = r.contact_id
               WHERE r.message_id = ?+0 ORDER BY r.contact_id`,
              receiptIds[0]!
            )
          : this.c.all<{
              message_id: number;
              contact_id: number;
              jid: string | null;
              delivered_at: number | null;
              read_at: number | null;
              played_at: number | null;
            }>(
              `SELECT r.message_id, r.contact_id, coalesce(k.phone_jid, k.lid) AS jid, r.delivered_at, r.read_at, r.played_at
               FROM receipts r JOIN contacts k ON k.id = r.contact_id
               WHERE r.message_id IN (SELECT value FROM json_each(?)) ORDER BY r.message_id, r.contact_id`,
              receiptIds === ids && list !== null ? list : JSON.stringify(receiptIds)
            );
      for (const row of receiptRows) {
        push(receipts, row.message_id, {
          contactId: row.contact_id,
          jid: row.jid,
          deliveredAt: row.delivered_at,
          readAt: row.read_at,
          playedAt: row.played_at,
        });
      }
    }
    return { reactions, votes, receipts };
  }

  /** Records a derived file; returns the path it replaced, which the caller unlinks. */
  setMedia(sid: string, kind: string, path: string): { stored: boolean; replaced: string | null } {
    return this.c.write(() => {
      const key = this.visibleKey(sid);
      if (key === null) return { stored: false, replaced: null };
      const previous = this.c.get<{ path: string }>(
        "SELECT path FROM media WHERE message_id = ? AND kind = ?",
        key.id,
        kind
      )?.path;
      this.c.run(
        `INSERT INTO media(message_id, kind, path, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(message_id, kind) DO UPDATE SET path = excluded.path, created_at = excluded.created_at`,
        key.id,
        kind,
        path,
        this.c.now()
      );
      const replaced = previous !== undefined && previous !== path ? this.released([previous]) : [];
      return { stored: true, replaced: replaced[0] ?? null };
    });
  }

  media(sid: string): MediaRecord[] {
    const key = this.visibleKey(sid);
    if (key === null) return [];
    return this.c
      .all<{ kind: string; path: string; created_at: number }>(
        "SELECT kind, path, created_at FROM media WHERE message_id = ? ORDER BY kind",
        key.id
      )
      .map((row) => ({ kind: row.kind, path: row.path, createdAt: row.created_at }));
  }

  /** Every file recorded under `kind`, oldest first: what a quota or an age limit walks. */
  mediaOfKind(kind: string): Array<{ path: string; createdAt: number }> {
    return this.c
      .all<{ path: string; created_at: number }>("SELECT path, created_at FROM media WHERE kind = ? ORDER BY created_at, path", kind)
      .map((row) => ({ path: row.path, createdAt: row.created_at }));
  }

  /** Paths of preview files currently attached to visible messages, in one query. */
  visiblePreviewPaths(): Set<string> {
    const out = new Set<string>();
    const rows = this.c
      .arrayStmt(
        `SELECT md.path FROM media md
         CROSS JOIN messages m ON m.id = md.message_id
         CROSS JOIN chats c ON c.id = m.chat_id
         WHERE md.kind = 'preview' AND ${VISIBLE}`
      )
      .all(this.c.now()) as unknown as [string][];
    for (const row of rows) out.add(row[0]);
    return out;
  }

  /**
   * Forgets these files' `kind` rows; a path no row references any more is
   * queued for unlinking in the same transaction (pending_unlinks). Returns
   * how many rows went.
   */
  dropMedia(kind: string, paths: readonly string[]): number {
    if (paths.length === 0) return 0;
    return this.c.write(() => {
      let dropped = 0;
      for (const path of new Set(paths)) {
        dropped += this.c.run("DELETE FROM media WHERE kind = ? AND path = ?", kind, path);
      }
      return dropped;
    });
  }

  /**
   * Points `kind` rows at `from` to `to` instead: the same file, reached by a
   * new path (the data dir moved). Nothing is released: the trigger's queueing
   * of `from` is taken back in the same transaction, since on a file system
   * that ignores case `from` can name the very file `to` does.
   */
  rehomeMedia(kind: string, from: string, to: string): number {
    return this.c.write(() => {
      const moved = this.c.run("UPDATE media SET path = ? WHERE kind = ? AND path = ?", to, kind, from);
      if (moved > 0 && this.c.get("SELECT 1 FROM media WHERE path = ?", from) === undefined) {
        this.c.run("DELETE FROM pending_unlinks WHERE path = ?", from);
      }
      return moved;
    });
  }

  /**
   * Visible messages of these types from `since` on (and below the id
   * `before`, for the next page), newest first, that carry
   * no file of `kind` yet: what arrived while nothing was there to keep it.
   */
  withoutMedia(kind: string, types: readonly string[], since: number, limit: number, before = NO_UPPER_BOUND): StoredMessage[] {
    if (types.length === 0) return [];
    const floor = Math.max(1, since);
    return this.c
      .all<MessageRow>(
        `SELECT ${MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
         WHERE m.id >= ? AND m.id < ? AND m.ts >= ? AND m.type IN (SELECT value FROM json_each(?)) AND ${VISIBLE}
           AND NOT EXISTS (SELECT 1 FROM media k WHERE k.message_id = m.id AND k.kind = ?)
         ORDER BY m.id DESC LIMIT ?`,
        idLowerBound(floor),
        before,
        floor,
        JSON.stringify(types),
        this.c.now(),
        kind,
        Math.max(1, Math.floor(limit))
      )
      .map(messageFromRow);
  }

  /** A message by any sid spelling; tombstones and expired rows only when asked for. */
  get(sid: string, options: { includeHidden?: boolean; light?: boolean } = {}): StoredMessage | null {
    const parsed = parseSid(sid);
    if (parsed === null) return null;
    const includeHidden = options.includeHidden === true;
    const light = options.light === true;
    if (parsed.fromMe !== null && !this.c.hasMergingChats()) {
      const normalized = normalizeJid(parsed.chatJid);
      const canonical = chatKindOf(normalized) === "direct" ? this.identity.canonicalJid(normalized) : normalized;
      const simpleContacts = !this.c.hasMergingContacts();
      const rawCol = light ? "NULL AS raw" : "m.raw";
      const cols = simpleContacts
        ? (light ? MESSAGE_COLUMNS_SIMPLE_LIGHT : MESSAGE_COLUMNS_SIMPLE)
        : `m.id, c.id AS chat_id, c.jid AS chat_jid,
           (CASE WHEN m.from_me = 1 THEN 'true' ELSE 'false' END) || '_' || c.jid || '_' || m.key_id AS sid,
           m.key_id, m.from_me, coalesce(sk.id, s.id) AS sender_id,
           coalesce(s.phone_jid, s.lid, sk.phone_jid, sk.lid) AS sender_jid, m.ts, m.type, m.quoted_sid, m.status, m.edited_at,
           m.expires_at, m.deleted_at, m.text, m.transcript, m.transcript_info, m.ocr_text, m.doc_text, m.map_text, ${rawCol}, m.flags`;
      const contactJoins = simpleContacts
        ? "LEFT JOIN contacts s ON s.id = m.sender_id"
        : "LEFT JOIN contacts s ON s.id = m.sender_id LEFT JOIN contacts sk ON sk.id = s.merged_into";
      const from = `chats c JOIN messages m ON m.chat_id = c.id AND m.from_me = ?+0 AND m.key_id = ?||'' ${contactJoins}`;
      const row = includeHidden
        ? this.c.get<MessageRow>(`SELECT ${cols} FROM ${from} WHERE c.jid = ?||''`, parsed.fromMe ? 1 : 0, parsed.keyId, canonical)
        : this.c.get<MessageRow>(
            `SELECT ${cols} FROM ${from} WHERE c.jid = ?||'' AND ${VISIBLE}`,
            parsed.fromMe ? 1 : 0,
            parsed.keyId,
            canonical,
            this.c.now()
          );
      if (row !== undefined) return messageFromRow(row);
      if (canonical === normalized) return null;
    }
    const key = this.identity.findMessage(sid);
    if (key === null) return null;
    const cols = light ? MESSAGE_COLUMNS_LIGHT : MESSAGE_COLUMNS;
    const row = includeHidden
      ? this.c.get<MessageRow>(`SELECT ${cols} FROM ${MESSAGE_FROM} WHERE m.id = ?+0`, key.id)
      : this.c.get<MessageRow>(`SELECT ${cols} FROM ${MESSAGE_FROM} WHERE m.id = ?+0 AND ${VISIBLE}`, key.id, this.c.now());
    return row === undefined ? null : messageFromRow(row);
  }

  private chatScope(chatJid: string): { chat: ChatMeta; family: number[] } | null {
    const chat = this.identity.chatMeta(chatJid);
    if (chat === null) return null;
    return { chat, family: this.identity.chatIdsOf(chat) };
  }

  private singleChatFrom(simpleContacts: boolean): string {
    return simpleContacts
      ? "messages m LEFT JOIN contacts s ON s.id = m.sender_id"
      : "messages m LEFT JOIN contacts s ON s.id = m.sender_id LEFT JOIN contacts sk ON sk.id = s.merged_into";
  }

  private messageReadParts(light: boolean): { cols: string; from: string } {
    const simple = !this.c.hasMergingChats() && !this.c.hasMergingContacts();
    if (simple) {
      return {
        cols: light ? MESSAGE_COLUMNS_SIMPLE_LIGHT : MESSAGE_COLUMNS_SIMPLE,
        from: MESSAGE_FROM_SIMPLE,
      };
    }
    return {
      cols: light ? MESSAGE_COLUMNS_LIGHT : MESSAGE_COLUMNS,
      from: MESSAGE_FROM,
    };
  }

  /** Visible messages by id, newest first. */
  byIds(ids: readonly number[], options: { chatJid?: string; light?: boolean } = {}): StoredMessage[] {
    if (ids.length === 0) return [];
    const { cols, from } = this.messageReadParts(options.light === true);
    if (ids.length === 1 && options.chatJid === undefined) {
      const row = this.c.get<MessageRow>(`SELECT ${cols} FROM ${from} WHERE m.id = ?+0 AND ${VISIBLE}`, ids[0]!, this.c.now());
      return row === undefined ? [] : [messageFromRow(row)];
    }
    let scope = { sql: "", params: [] as Array<number | string> };
    let once = { sql: "", params: [] as Array<number | string> };
    if (options.chatJid !== undefined) {
      const resolved = this.chatScope(options.chatJid);
      if (resolved === null) return [];
      const inChat = chatCondition(resolved.family);
      scope = { sql: `AND ${inChat.sql}`, params: inChat.params };
      once = foldTwinCondition(resolved.family, resolved.chat.id);
    }
    return this.c
      .all<MessageRow>(
        `SELECT ${cols} FROM ${from}
         WHERE m.id IN (SELECT value FROM json_each(?)) AND ${VISIBLE} ${scope.sql} ${once.sql} ORDER BY m.id DESC`,
        idsJson(ids),
        this.c.now(),
        ...scope.params,
        ...once.params
      )
      .map(messageFromRow);
  }

  /** Visible messages by id omitting raw protobuf blobs, newest first. */
  byIdsLight(ids: readonly number[], options: { chatJid?: string } = {}): StoredMessage[] {
    return this.byIds(ids, { ...options, light: true });
  }

  /** One page of a chat, newest first; `before` is the previous page's nextBefore. */
  chatPage(chatJid: string, options: { before?: number; limit: number; since?: number; light?: boolean }): Page<StoredMessage> {
    const limit = clampLimit(options.limit);
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return { items: [], hasMore: false, nextBefore: null };
    const { chat, family } = resolved;
    const since = options.since === undefined ? null : checkTimestamp(options.since, "since");
    const light = options.light === true;
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const lower = Math.max(since === null ? 0 : idLowerBound(since), cleared > 0 ? idLowerBound(cleared) : 0);
      const simpleContacts = !this.c.hasMergingContacts();
      const cols = simpleContacts
        ? (light ? SINGLE_CHAT_SIMPLE_COLUMNS_LIGHT : SINGLE_CHAT_SIMPLE_COLUMNS)
        : (light ? SINGLE_CHAT_COLUMNS_LIGHT : SINGLE_CHAT_COLUMNS);
      const rows = this.c.all<SingleChatMessageRow>(
        `SELECT ${cols} FROM ${this.singleChatFrom(simpleContacts)}
         WHERE m.chat_id = ?+0 AND m.id < ?+0 AND m.id >= ?+0 AND m.ts >= ?+0 AND m.ts > ?+0
           AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?+0)
         ORDER BY m.id DESC LIMIT ${sqlLimit(limit + 1)}`,
        chat.id,
        options.before ?? NO_UPPER_BOUND,
        lower,
        since ?? 0,
        cleared,
        this.c.now()
      );
      return pageOfSingleChatRows(rows, chat.id, chat.jid, limit);
    }
    const inChat = chatCondition(family);
    const once = foldTwinCondition(family, chat.id);
    const rows = this.c.all<MessageRow>(
      `SELECT ${light ? MESSAGE_COLUMNS_LIGHT : MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
       WHERE ${inChat.sql} AND m.id < ?+0 AND m.id >= ?+0 AND m.ts >= ?+0 AND ${VISIBLE} ${once.sql} ORDER BY m.id DESC LIMIT ${sqlLimit(limit + 1)}`,
      ...inChat.params,
      options.before ?? NO_UPPER_BOUND,
      since === null ? 0 : idLowerBound(since),
      since ?? 0,
      this.c.now(),
      ...once.params
    );
    return pageOfRows(rows, limit);
  }

  /** One page of a chat, oldest first; `after` is the exclusive lower id bound from the previous page. */
  chatPageForward(
    chatJid: string,
    options: { after?: number; before?: number; limit: number; since?: number; until?: number; light?: boolean }
  ): { items: StoredMessage[]; hasMore: boolean; nextAfter: number | null } {
    const limit = clampLimit(options.limit);
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return { items: [], hasMore: false, nextAfter: null };
    const { chat, family } = resolved;
    const since = options.since === undefined ? null : checkTimestamp(options.since, "since");
    const until = options.until === undefined ? null : checkTimestamp(options.until, "until");
    const upper = Math.min(options.before ?? NO_UPPER_BOUND, until === null ? NO_UPPER_BOUND : idUpperBound(until));
    const light = options.light === true;
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const lower = Math.max(since === null ? 0 : idLowerBound(since), cleared > 0 ? idLowerBound(cleared) : 0);
      const simpleContacts = !this.c.hasMergingContacts();
      const cols = simpleContacts
        ? (light ? SINGLE_CHAT_SIMPLE_COLUMNS_LIGHT : SINGLE_CHAT_SIMPLE_COLUMNS)
        : (light ? SINGLE_CHAT_COLUMNS_LIGHT : SINGLE_CHAT_COLUMNS);
      const rows = this.c.all<SingleChatMessageRow>(
        `SELECT ${cols} FROM ${this.singleChatFrom(simpleContacts)}
         WHERE m.chat_id = ?+0 AND m.id > ?+0 AND m.id >= ?+0 AND m.id < ?+0 AND m.ts >= ?+0 AND m.ts > ?+0 AND m.ts <= ?+0
           AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?+0)
         ORDER BY m.id ASC LIMIT ${sqlLimit(limit + 1)}`,
        chat.id,
        options.after ?? -1,
        lower,
        upper,
        since ?? 0,
        cleared,
        until ?? NO_UPPER_BOUND,
        this.c.now()
      );
      const hasMore = rows.length > limit;
      const items = (hasMore ? rows.slice(0, limit) : rows).map((row) => singleChatMessageFromRow(row, chat.id, chat.jid));
      return { items, hasMore, nextAfter: hasMore ? items[items.length - 1]!.id : null };
    }
    const inChat = chatCondition(family);
    const once = foldTwinCondition(family, chat.id);
    const lower = since === null ? 0 : idLowerBound(since);
    const rows = this.c.all<MessageRow>(
      `SELECT ${light ? MESSAGE_COLUMNS_LIGHT : MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
       WHERE ${inChat.sql} AND m.id > ?+0 AND m.id >= ?+0 AND m.id < ?+0 AND m.ts >= ?+0 AND m.ts <= ?+0 AND ${VISIBLE} ${once.sql} ORDER BY m.id ASC LIMIT ${sqlLimit(limit + 1)}`,
      ...inChat.params,
      options.after ?? -1,
      lower,
      upper,
      since ?? 0,
      until ?? NO_UPPER_BOUND,
      this.c.now(),
      ...once.params
    );
    const hasMore = rows.length > limit;
    const items = (hasMore ? rows.slice(0, limit) : rows).map(messageFromRow);
    return { items, hasMore, nextAfter: hasMore ? items[items.length - 1]!.id : null };
  }

  /** The other accounts' #private JIDs as the last reconcile (syncPrivateChanges) left them. */
  private storedPrivateOthers(): string[] {
    return JSON.parse(this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = 'change_private_others'")?.value ?? "[]") as string[];
  }

  /**
   * The other accounts' #private JIDs as a read applies them. When every account
   * answered, those; when one could not, those with the last reconciled set, so
   * an outage never lists private history with its words. Writes nothing.
   */
  privateOthers(others: readonly string[], complete = true): readonly string[] {
    return [...new Set(complete ? others : [...this.storedPrivateOthers(), ...others])].sort();
  }

  /**
   * Separate account files cannot trigger each other: when another account's
   * #private tag is added or removed, the people it names get new change numbers
   * here, and the set is kept so the next call sees only what moved. The caller
   * (reconcilePrivate in src/catchup.ts) runs it when a tag is written, when the
   * accounts start and when the roster changes, never on a read.
   */
  syncPrivateChanges(others: readonly string[]): void {
    const current = [...new Set(others)].sort();
    const value = JSON.stringify(current);
    this.c.write(() => {
      const previous = this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = 'change_private_others'")?.value ?? "[]";
      if (previous === value) return;
      const before = new Set(JSON.parse(previous) as string[]);
      const after = new Set(current);
      const changed = [...new Set([...before, ...after])].filter((jid) => before.has(jid) !== after.has(jid));
      const contacts = JSON.stringify([...new Set(changed.flatMap((jid) => this.identity.contactIdsOf(jid)))]);
      this.c.run(
        `UPDATE messages SET change_seq = (SELECT ${CHANGE_SEQ_TOP}) + numbered.n
         FROM (
           SELECT id, row_number() OVER (ORDER BY id) AS n FROM messages
           WHERE sender_id IN (SELECT value FROM json_each(?)) OR chat_id IN (
             SELECT id FROM chats WHERE kind = 'direct' AND
               (contact_id IN (SELECT value FROM json_each(?)) OR jid IN (SELECT value FROM json_each(?)))
           )
         ) AS numbered WHERE messages.id = numbered.id`,
        contacts, contacts, JSON.stringify(changed)
      );
      this.c.run("INSERT OR REPLACE INTO meta(key, value) VALUES ('change_private_others', ?)", value);
    });
  }

  /** The newest change_seq handed out; a new_since call fixes it first and reads no further. */
  changeTop(): number {
    return this.c.get<{ top: number }>(`SELECT ${CHANGE_SEQ_TOP} AS top`)?.top ?? 0;
  }

  /** Current message states and content-free physical expiry removals in (after, top], oldest first. */
  changedSince(after: number, top: number, limit: number): ChangedRow[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
      throw new StorageError("INVALID_INPUT", `A change page holds 1 to ${MAX_PAGE} messages, not ${limit}.`);
    }
    const canonical = "coalesce(c.merged_into, c.id)";
    const rank = (row: string): string => `((${row}.deleted_at IS NOT NULL) * 2 + (${row}.chat_id = ${canonical}))`;
    const rows = this.c.all<MessageRow & { change_seq: number; observed_expires_at: number | null }>(
      `SELECT ${MESSAGE_COLUMNS}, m.change_seq, m.observed_expires_at FROM ${CHANGED_FROM}
       WHERE m.change_seq > ? AND m.change_seq <= ?
         AND m.ts > coalesce(c.cleared_through_ts, 0) AND coalesce(ck.kind, c.kind) <> 'status'
         AND NOT EXISTS (SELECT 1 FROM messages t
           WHERE t.chat_id IN (SELECT id FROM chats WHERE id = ${canonical} OR merged_into = ${canonical})
             AND t.chat_id <> m.chat_id AND t.from_me = m.from_me AND t.key_id = m.key_id
             AND (${rank("t")} > ${rank("m")} OR (${rank("t")} = ${rank("m")} AND t.id < m.id)))
       ORDER BY m.change_seq LIMIT ?`,
      after,
      top,
      limit
    );
    // Folding can delete an expiring twin while the logical message survives in its canonical chat.
    const removals = this.c.all<{ seq: number; key: string; chatJid: string }>(
      `SELECT r.change_seq AS seq, r.key, r.chat_id AS chatJid FROM expired_removals r
       WHERE r.change_seq > ? AND r.change_seq <= ? AND r.chat_id <> 'status@broadcast'
         AND NOT EXISTS (SELECT 1 FROM messages m
           WHERE m.chat_id IN (SELECT c.id FROM chats c WHERE c.jid = r.chat_id
             OR c.merged_into = (SELECT id FROM chats WHERE jid = r.chat_id))
             AND m.from_me = CASE WHEN substr(r.key, 1, 5) = 'true_' THEN 1 ELSE 0 END
             AND m.key_id = substr(r.key, instr(r.key, '_') + 1))
       ORDER BY r.change_seq LIMIT ?`, after, top, limit
    );
    return [
      // Hide only what retention enforces, as the other reads do; an observed deadline is metadata.
      ...rows.map((row): ChangedRow => row.expires_at !== null && row.expires_at <= this.c.now()
        ? { seq: row.change_seq, key: `${row.from_me === 1}_${row.key_id}`, chatJid: row.chat_jid, expired: true }
        : { seq: row.change_seq, message: messageFromRow({ ...row, expires_at: row.observed_expires_at ?? row.expires_at }) }),
      ...removals.map((row) => ({ ...row, expired: true as const })),
    ].sort((a, b) => a.seq - b.seq).slice(0, limit);
  }

  /**
   * chatPage's messages without their content: what a cursor over them keeps
   * (id, key, direction, time, type), from the same rows in the same order,
   * without reading a word or a protobuf. get_recent_messages' first call
   * walks every chat active in its window this way.
   */
  chatRefs(chatJid: string, options: { before?: number; limit: number; since?: number }): Page<MessageRefRow> {
    const limit = clampLimit(options.limit);
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return { items: [], hasMore: false, nextBefore: null };
    const { chat, family } = resolved;
    const since = options.since === undefined ? null : checkTimestamp(options.since, "since");
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const lower = Math.max(since === null ? 0 : idLowerBound(since), cleared > 0 ? idLowerBound(cleared) : 0);
      const rows = this.c
        .arrayStmt(
          `SELECT id, key_id, from_me, ts, type FROM messages
           WHERE chat_id = ?+0 AND id < ?+0 AND id >= ?+0 AND ts >= ?+0 AND ts > ?+0
             AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?+0)
           ORDER BY id DESC LIMIT ${sqlLimit(limit + 1)}`
        )
        .all(chat.id, options.before ?? NO_UPPER_BOUND, lower, since ?? 0, cleared, this.c.now()) as unknown as [
        number,
        string,
        number,
        number,
        string,
      ][];
      const hasMore = rows.length > limit;
      const kept = hasMore ? rows.slice(0, limit) : rows;
      const items = kept.map(([id, keyId, fromMe, ts, type]) => ({ id, keyId, fromMe: fromMe === 1, ts, type }));
      return { items, hasMore, nextBefore: hasMore ? items[items.length - 1]!.id : null };
    }
    const inChat = chatCondition(family);
    const once = foldTwinCondition(family, chat.id);
    const rows = this.c
      .arrayStmt(
        `SELECT m.id, m.key_id, m.from_me, m.ts, m.type FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
         WHERE ${inChat.sql} AND m.id < ?+0 AND m.id >= ?+0 AND m.ts >= ?+0 AND ${VISIBLE} ${once.sql}
         ORDER BY m.id DESC LIMIT ${sqlLimit(limit + 1)}`
      )
      .all(
        ...inChat.params,
        options.before ?? NO_UPPER_BOUND,
        since === null ? 0 : idLowerBound(since),
        since ?? 0,
        this.c.now(),
        ...once.params
      ) as unknown as [number, string, number, number, string][];
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    const items = kept.map(([id, keyId, fromMe, ts, type]) => ({ id, keyId, fromMe: fromMe === 1, ts, type }));
    return { items, hasMore, nextBefore: hasMore ? items[items.length - 1]!.id : null };
  }

  /**
   * Batched recent-message cursor refs for eligible chats in `[since, ∞)`, newest first per chat.
   * Uses a single sequential PK scan when no chats are folding and the eligible set is broad,
   * falling back seamlessly to per-chat `(chat_id, id)` index scans if wasted rows exceed a cap
   * or the eligible set is tiny. Returns null when chats are mid-fold so the caller falls back to chatRefs.
   */
  recentRefsSince(
    chats: ReadonlyArray<{ id: number; jid: string; clearedThroughTs: number | null }>,
    since: number,
    perChatCap: number,
    options: { includeSystem: boolean; types: ReadonlySet<string> | null }
  ): Array<{ chatId: number; jid: string; lastTs: number; ids: Array<{ id: number; key: string; from_me: boolean }> }> | null {
    if (chats.length === 0) return [];
    if (this.c.hasMergingChats()) return null;
    const floorTs = checkTimestamp(since, "since");
    const floorId = idLowerBound(floorTs);
    const now = this.c.now();
    const includeSystem = options.includeSystem;
    const wanted = options.types;

    interface Bucket {
      chatId: number;
      jid: string;
      cleared: number;
      seen: number;
      lastTs: number;
      ids: Array<{ id: number; key: string; from_me: boolean }>;
    }
    const buckets = new Map<number, Bucket>();
    for (const chat of chats) {
      buckets.set(chat.id, {
        chatId: chat.id,
        jid: chat.jid,
        cleared: chat.clearedThroughTs ?? 0,
        seen: 0,
        lastTs: -1,
        ids: [],
      });
    }

    let remaining = buckets.size;
    let handoffBefore = NO_UPPER_BOUND;
    const usePkScan = buckets.size > 4;

    if (usePkScan) {
      let wasted = 0;
      const WASTED_LIMIT = 8_192;
      const stmt = this.c.arrayStmt(
        `SELECT chat_id, id, key_id, from_me, ts, type FROM messages
         WHERE id >= ?+0 AND ts >= ?+0 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?+0)
         ORDER BY id DESC`
      );
      for (const row of stmt.iterate(floorId, floorTs, now) as IterableIterator<
        [number, number, string, number, number, string]
      >) {
        const bucket = buckets.get(row[0]);
        if (bucket === undefined) {
          if (++wasted > WASTED_LIMIT) {
            handoffBefore = row[1];
            break;
          }
          continue;
        }
        const ts = row[4];
        if (bucket.seen >= perChatCap || ts <= bucket.cleared) {
          if (++wasted > WASTED_LIMIT) {
            handoffBefore = row[1];
            break;
          }
          continue;
        }
        bucket.seen++;
        if (bucket.seen === perChatCap) remaining--;
        const type = row[5];
        if ((includeSystem || type !== "system") && (wanted === null || wanted.has(type))) {
          if (bucket.lastTs === -1) bucket.lastTs = ts;
          bucket.ids.push({ id: row[1], key: row[2], from_me: row[3] === 1 });
        }
        if (remaining === 0) break;
      }
    }

    if (!usePkScan || (handoffBefore !== NO_UPPER_BOUND && remaining > 0)) {
      const cap = Math.max(1, Math.floor(perChatCap));
      const stmt = this.c.arrayStmt(
        `SELECT id, key_id, from_me, ts, type FROM messages
         WHERE chat_id = ?+0 AND id < ?+0 AND id >= ?+0 AND ts >= ?+0 AND ts > ?+0
           AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?+0)
         ORDER BY id DESC LIMIT ${sqlLimit(cap)}`
      );
      for (const bucket of buckets.values()) {
        if (bucket.seen >= perChatCap) continue;
        const lower = Math.max(floorId, bucket.cleared > 0 ? idLowerBound(bucket.cleared) : 0);
        for (const row of stmt.iterate(bucket.chatId, handoffBefore, lower, floorTs, bucket.cleared, now) as IterableIterator<
          [number, string, number, number, string]
        >) {
          bucket.seen++;
          const type = row[4];
          if ((includeSystem || type !== "system") && (wanted === null || wanted.has(type))) {
            if (bucket.lastTs === -1) bucket.lastTs = row[3];
            bucket.ids.push({ id: row[0], key: row[1], from_me: row[2] === 1 });
          }
          if (bucket.seen >= perChatCap) break;
        }
      }
    }

    const out: Array<{ chatId: number; jid: string; lastTs: number; ids: Array<{ id: number; key: string; from_me: boolean }> }> = [];
    for (const bucket of buckets.values()) {
      if (bucket.ids.length > 0) {
        out.push({ chatId: bucket.chatId, jid: bucket.jid, lastTs: bucket.lastTs, ids: bucket.ids });
      }
    }
    return out;
  }

  /**
   * Whether `chatJid` has any visible inbound message among its newest 200 messages,
   * without reading protobuf blobs or joining contacts.
   */
  hasInbound(chatJid: string, window = 200): boolean {
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return false;
    const { chat, family } = resolved;
    const cap = clampLimit(window);
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const lower = cleared > 0 ? idLowerBound(cleared) : 0;
      return (
        this.c.get(
          `SELECT 1 FROM (
             SELECT from_me FROM messages
             WHERE chat_id = ?+0 AND id >= ?+0 AND ts > ?+0 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?+0)
             ORDER BY id DESC LIMIT ${sqlLimit(cap)}
           ) WHERE from_me = 0 LIMIT 1`,
          chat.id,
          lower,
          cleared,
          this.c.now()
        ) !== undefined
      );
    }
    const inChat = chatCondition(family);
    const once = foldTwinCondition(family, chat.id);
    return (
      this.c.get(
        `SELECT 1 FROM (
           SELECT m.from_me FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
           WHERE ${inChat.sql} AND ${VISIBLE} ${once.sql}
           ORDER BY m.id DESC LIMIT ${sqlLimit(cap)}
         ) WHERE from_me = 0 LIMIT 1`,
        ...inChat.params,
        this.c.now(),
        ...once.params
      ) !== undefined
    );
  }

  /**
   * A small conversation window around a visible message, using the chat's
   * existing index. Never asks the phone or walks the rest of the history.
   * Folds, tombstones, expiry and clear barriers have the same meaning here
   * as on a chat page. The anchor is read again, not trusted from a search.
   */
  around(sid: string, options: { radius?: number; spanMs?: number; since?: number; until?: number; light?: boolean } = {}): StoredMessage[] {
    const light = options.light === true;
    const anchor = this.get(sid, { light });
    if (anchor === null) return [];
    const resolved = this.chatScope(anchor.chatJid);
    if (resolved === null) return [];
    const { chat, family } = resolved;
    const radius = Math.max(0, Math.min(3, Math.floor(options.radius ?? 3)));
    const span = Math.max(0, Math.min(30 * 60_000, options.spanMs ?? 15 * 60_000));
    const since = Math.max(options.since ?? 0, anchor.ts - span);
    const until = Math.min(options.until ?? NO_UPPER_BOUND, anchor.ts + span);
    if (anchor.ts < since || anchor.ts > until) return [];
    if (radius === 0) return [anchor];
    const now = this.c.now();
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const lower = Math.max(idLowerBound(since), cleared > 0 ? idLowerBound(cleared) : 0);
      const upper = idUpperBound(until);
      const simpleContacts = !this.c.hasMergingContacts();
      const cols = simpleContacts
        ? (light ? SINGLE_CHAT_SIMPLE_COLUMNS_LIGHT : SINGLE_CHAT_SIMPLE_COLUMNS)
        : (light ? SINGLE_CHAT_COLUMNS_LIGHT : SINGLE_CHAT_COLUMNS);
      const from = this.singleChatFrom(simpleContacts);
      const side = (older: boolean): StoredMessage[] =>
        this.c
          .all<SingleChatMessageRow>(
            `SELECT ${cols} FROM ${from}
             WHERE m.chat_id = ?+0 AND m.id ${older ? "<" : ">"} ?+0 AND m.id >= ?+0 AND m.id < ?+0
               AND m.ts >= ?+0 AND m.ts > ?+0 AND m.ts <= ?+0
               AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?+0)
             ORDER BY m.id ${older ? "DESC" : "ASC"} LIMIT ${sqlLimit(radius)}`,
            chat.id,
            anchor.id,
            lower,
            upper,
            since,
            cleared,
            until,
            now
          )
          .map((row) => singleChatMessageFromRow(row, chat.id, chat.jid));
      return [...side(true).reverse(), anchor, ...side(false)];
    }
    const inChat = chatCondition(family);
    const once = foldTwinCondition(family, chat.id);
    const side = (older: boolean): StoredMessage[] =>
      this.c
        .all<MessageRow>(
          `SELECT ${light ? MESSAGE_COLUMNS_LIGHT : MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
           WHERE ${inChat.sql} AND m.id ${older ? "<" : ">"} ?+0 AND m.id >= ?+0 AND m.id < ?+0
             AND m.ts >= ?+0 AND m.ts <= ?+0 AND ${VISIBLE} ${once.sql}
           ORDER BY m.id ${older ? "DESC" : "ASC"} LIMIT ${sqlLimit(radius)}`,
          ...inChat.params,
          anchor.id,
          idLowerBound(since),
          idUpperBound(until),
          since,
          until,
          now,
          ...once.params
        )
        .map(messageFromRow);
    return [...side(true).reverse(), anchor, ...side(false)];
  }

  /**
   * The newest visible messages of a visible message's chat after it, newest
   * first and at most `limit`: what a search hit's chat said later. Same
   * folds, tombstones and barriers as `around`; never asks the phone.
   */
  later(sid: string, options: { limit: number; since?: number; until?: number; light?: boolean }): StoredMessage[] {
    const light = options.light === true;
    const anchor = this.get(sid, { light });
    if (anchor === null) return [];
    const resolved = this.chatScope(anchor.chatJid);
    if (resolved === null) return [];
    const { chat, family } = resolved;
    const since = Math.max(options.since ?? 0, anchor.ts);
    const until = options.until ?? NO_UPPER_BOUND;
    if (since > until) return [];
    const limit = clampLimit(options.limit);
    const now = this.c.now();
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const simpleContacts = !this.c.hasMergingContacts();
      const cols = simpleContacts
        ? (light ? SINGLE_CHAT_SIMPLE_COLUMNS_LIGHT : SINGLE_CHAT_SIMPLE_COLUMNS)
        : (light ? SINGLE_CHAT_COLUMNS_LIGHT : SINGLE_CHAT_COLUMNS);
      return this.c
        .all<SingleChatMessageRow>(
          `SELECT ${cols} FROM ${this.singleChatFrom(simpleContacts)}
           WHERE m.chat_id = ?+0 AND m.id > ?+0 AND m.id < ?+0
             AND m.ts >= ?+0 AND m.ts > ?+0 AND m.ts <= ?+0
             AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?+0)
           ORDER BY m.id DESC LIMIT ${sqlLimit(limit)}`,
          chat.id,
          anchor.id,
          idUpperBound(until),
          since,
          cleared,
          until,
          now
        )
        .map((row) => singleChatMessageFromRow(row, chat.id, chat.jid));
    }
    const inChat = chatCondition(family);
    const once = foldTwinCondition(family, chat.id);
    return this.c
      .all<MessageRow>(
        `SELECT ${light ? MESSAGE_COLUMNS_LIGHT : MESSAGE_COLUMNS} FROM ${MESSAGE_FROM}
         WHERE ${inChat.sql} AND m.id > ?+0 AND m.id < ?+0
           AND m.ts >= ?+0 AND m.ts <= ?+0 AND ${VISIBLE} ${once.sql}
         ORDER BY m.id DESC LIMIT ${sqlLimit(limit)}`,
        ...inChat.params,
        anchor.id,
        idUpperBound(until),
        since,
        until,
        now,
        ...once.params
      )
      .map(messageFromRow);
  }

  /** Messages across every chat since a time, newest first, walked straight off the primary key. */
  recent(options: {
    since: number;
    until?: number;
    before?: number;
    limit: number;
    excludeKinds?: readonly ChatKind[];
  }): Page<StoredMessage> {
    const limit = clampLimit(options.limit);
    const upper = Math.min(options.before ?? NO_UPPER_BOUND, options.until === undefined ? NO_UPPER_BOUND : idUpperBound(options.until));
    const excluded = options.excludeKinds ?? [];
    const kindFilter =
      excluded.length === 0
        ? ""
        : excluded.length === 1
          ? "AND c.kind <> ?||''"
          : "AND c.kind NOT IN (SELECT value FROM json_each(?))";
    const kindParams = excluded.length === 0 ? [] : excluded.length === 1 ? [excluded[0]!] : [JSON.stringify(excluded)];
    const { cols, from } = this.messageReadParts(false);
    const rows = this.c.all<MessageRow>(
      `SELECT ${cols} FROM ${from}
       WHERE m.id >= ?+0 AND m.id < ?+0 AND m.ts >= ?+0 AND m.ts <= ?+0 AND ${VISIBLE} ${kindFilter}
       ORDER BY m.id DESC LIMIT ${sqlLimit(limit + 1)}`,
      idLowerBound(options.since),
      upper,
      options.since,
      options.until ?? NO_UPPER_BOUND,
      this.c.now(),
      ...kindParams
    );
    return pageOfRows(rows, limit);
  }

  /** The newest visible message of a chat, walked back from the end of its index range. */
  lastVisible(chatId: number): StoredMessage | null {
    const family = this.identity.chatIdsOf({ id: chatId });
    const inChat = chatCondition(family);
    const { cols, from } = this.messageReadParts(false);
    const row = this.c.get<MessageRow>(
      `SELECT ${cols} FROM ${from} WHERE ${inChat.sql} AND ${VISIBLE} ORDER BY m.id DESC LIMIT 1`,
      ...inChat.params,
      this.c.now()
    );
    return row === undefined ? null : messageFromRow(row);
  }

  /**
   * The denormalized last message, unless its deadline passed before the
   * sweep ran — then the chat's newest visible message instead.
   */
  private lastOf(chat: ChatRecord, row: MessageRow | undefined): StoredMessage | null {
    if (chat.lastMessageId === null) return null;
    if (row !== undefined && row.deleted_at === null && (row.expires_at === null || row.expires_at > this.c.now())) {
      return messageFromRow(row);
    }
    return this.lastVisible(chat.id);
  }

  /** Chats that have a message, most recent first. */
  listChats(options: { limit: number; before?: ChatCursor; includeArchived?: boolean }): {
    items: ChatListItem[];
    next: ChatCursor | null;
  } {
    const limit = clampLimit(options.limit);
    const cursor = options.before;
    const archived = options.includeArchived === false ? "AND ch.archived = 0" : "";
    const rows = this.c.all<ChatRow & { m_id: number | null }>(
      `SELECT ch.*, ch.last_message_id AS m_id FROM chats ch INDEXED BY chats_recent
       WHERE ch.last_ts IS NOT NULL AND ch.merged_into IS NULL AND (ch.last_ts, ch.id) < (?+0, ?+0) ${archived}
       ORDER BY ch.last_ts DESC, ch.id DESC LIMIT ${sqlLimit(limit + 1)}`,
      cursor?.lastTs ?? NO_UPPER_BOUND,
      cursor?.id ?? NO_UPPER_BOUND
    );
    const hasMore = rows.length > limit;
    const kept = hasMore ? rows.slice(0, limit) : rows;
    const mIds: number[] = [];
    for (const row of kept) if (row.m_id !== null) mIds.push(row.m_id);
    const lasts = new Map<number, MessageRow>();
    if (mIds.length > 0) {
      const { cols, from } = this.messageReadParts(false);
      for (const row of this.c.all<MessageRow>(
        `SELECT ${cols} FROM ${from} WHERE m.id IN (SELECT value FROM json_each(?))`,
        idsJson(mIds)
      )) {
        lasts.set(row.id, row);
      }
    }
    const items = kept.map((row) => {
      const chat = chatFromRow(row);
      return { chat, last: this.lastOf(chat, row.m_id === null ? undefined : lasts.get(row.m_id)) };
    });
    const tail = kept[kept.length - 1];
    return { items, next: hasMore && tail !== undefined ? { lastTs: tail.last_ts!, id: tail.id } : null };
  }

  /**
   * Chats whose last word is theirs, with that word between `since` and
   * `until`, oldest wait first, read off the denormalized columns and paged
   * with `after`. Everything that narrows the list happens in SQL before the
   * limit: the kinds of chat a person waits in (direct and group unless told
   * otherwise), archived chats (left out unless asked), and chats a handled
   * mark still covers — nothing from the other side has arrived after the
   * ask the mark names (or, naming none, after the mark itself). The user's
   * own messages and system notices do not reopen a chat. Whether a word asks
   * for something stays the caller's judgment, and so does a finer rule.
   *
   * The cursor is a chat's last_ts, which moves when a message arrives: a chat
   * that changes between two pages can appear twice or not at all. Paging is
   * best-effort, not a snapshot.
   */
  waiting(options: {
    since: number;
    until: number;
    limit: number;
    kinds?: readonly ChatKind[];
    includeArchived?: boolean;
    includeHandled?: boolean;
    after?: ChatCursor;
  }): { items: WaitingCandidate[]; next: ChatCursor | null } {
    const limit = clampLimit(options.limit);
    const kinds = options.kinds ?? ["direct", "group"];
    if (kinds.length === 0) return { items: [], next: null };
    const archived = options.includeArchived === true ? "" : "AND ch.archived = 0";
    const kindSql =
      kinds.length === 1
        ? "AND ch.kind = ?||''"
        : kinds.length === 2
          ? "AND ch.kind IN (?||'', ?||'')"
          : "AND ch.kind IN (SELECT value FROM json_each(?))";
    const kindParams: string[] = kinds.length <= 2 ? [...kinds] : [JSON.stringify(kinds)];
    const merging = this.c.hasMergingChats();
    // A mark covers the chat until the other side writes again after its ask:
    // walked up each chat's (chat_id, id) index from the ask, or from the
    // mark's own second when it names no message.
    const handled =
      options.includeHandled === true
        ? ""
        : merging
          ? `AND (h.chat_id IS NULL OR EXISTS (
               SELECT 1 FROM chats k CROSS JOIN messages m ON m.chat_id = k.id
               WHERE (k.id = ch.id OR k.merged_into = ch.id)
                 AND m.id > coalesce(h.ask_message_id, (h.at / 1000) * 1048576 - 1)
                 AND (h.ask_message_id IS NOT NULL OR m.ts > h.at)
                 AND m.from_me = 0 AND m.type <> 'system' AND m.deleted_at IS NULL
                 AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.ts > coalesce(k.cleared_through_ts, 0)))`
          : `AND (h.chat_id IS NULL OR EXISTS (
               SELECT 1 FROM messages m
               WHERE m.chat_id = ch.id
                 AND m.id > coalesce(h.ask_message_id, (h.at / 1000) * 1048576 - 1)
                 AND (h.ask_message_id IS NOT NULL OR m.ts > h.at)
                 AND m.from_me = 0 AND m.type <> 'system' AND m.deleted_at IS NULL
                 AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.ts > coalesce(ch.cleared_through_ts, 0)))`;
    type WaitingRow = ChatRow & {
      h_chat_id: number | null;
      h_ask_id: number | null;
      h_at: number | null;
      h_from_me: number | null;
      h_key_id: string | null;
    };
    const rows = this.c.all<WaitingRow>(
      `SELECT ch.*, h.chat_id AS h_chat_id, h.ask_message_id AS h_ask_id, h.at AS h_at,
         hm.from_me AS h_from_me, hm.key_id AS h_key_id
       FROM chats ch INDEXED BY chats_waiting
         LEFT JOIN handled h ON h.chat_id = ch.id
         LEFT JOIN messages hm ON hm.id = h.ask_message_id
       WHERE ch.last_from_me = 0 AND ch.last_ts >= ?+0 AND ch.last_ts <= ?+0 AND ch.merged_into IS NULL
         ${kindSql} ${archived} ${handled}
         AND (ch.last_ts, ch.id) > (?+0, ?+0)
       ORDER BY ch.last_ts ASC, ch.id ASC LIMIT ${sqlLimit(limit + 1)}`,
      options.since,
      options.until,
      ...kindParams,
      ...(options.includeHandled === true ? [] : [this.c.now()]),
      options.after?.lastTs ?? -1,
      options.after?.id ?? -1
    );
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const lasts = new Map<number, MessageRow>();
    if (page.length > 0) {
      const { cols, from } = this.messageReadParts(false);
      for (const row of this.c.all<MessageRow>(
        `SELECT ${cols} FROM ${from} WHERE m.id IN (SELECT value FROM json_each(?))`,
        idsJson(page.map((row) => row.last_message_id!))
      )) {
        lasts.set(row.id, row);
      }
    }
    const items: WaitingCandidate[] = [];
    for (const row of page) {
      const chat = chatFromRow(row);
      const last = this.lastOf(chat, lasts.get(row.last_message_id!));
      if (last === null || last.fromMe || last.ts < options.since || last.ts > options.until) continue;
      const handledRec =
        row.h_chat_id === null
          ? null
          : {
              askMessageId: row.h_ask_id,
              askSid: row.h_key_id === null ? null : sidOf(row.h_from_me === 1, row.jid, row.h_key_id),
              at: row.h_at!,
            };
      items.push({ chat, last, handled: handledRec });
    }
    const tail = page[page.length - 1];
    return { items, next: hasMore && tail !== undefined ? { lastTs: tail.last_ts!, id: tail.id } : null };
  }

  /**
   * When the newest visible message someone else sent arrived, stories
   * included: what status reports as the last sign of a live phone. Walks
   * the primary key back from the newest message to the first one that is not
   * the user's own.
   */
  lastInboundTs(): number | null {
    const row = this.c.get<{ ts: number }>(
      `SELECT m.ts FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
       WHERE m.from_me = 0 AND ${VISIBLE} ORDER BY m.id DESC LIMIT 1`,
      this.c.now()
    );
    return row?.ts ?? null;
  }

  /** The oldest and newest visible message, of one chat or of the account, read off an index. */
  coverage(chatJid?: string): Coverage {
    const now = this.c.now();
    type Edge = { id: number; sid: string; ts: number };
    if (chatJid !== undefined) {
      const resolved = this.chatScope(chatJid);
      if (resolved === null) return { oldest: null, newest: null };
      const { chat, family } = resolved;
      if (family.length === 1) {
        const cleared = chat.clearedThroughTs ?? 0;
        const lower = cleared > 0 ? idLowerBound(cleared) : 0;
        const edge = (order: "ASC" | "DESC"): Edge | null => {
          const row = this.c.get<{ id: number; from_me: number; key_id: string; ts: number }>(
            `SELECT id, from_me, key_id, ts FROM messages
             WHERE chat_id = ?+0 AND id >= ?+0 AND ts > ?+0 AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?+0)
             ORDER BY id ${order} LIMIT 1`,
            chat.id,
            lower,
            cleared,
            now
          );
          return row === undefined ? null : { id: row.id, sid: sidOf(row.from_me === 1, chat.jid, row.key_id), ts: row.ts };
        };
        return { oldest: edge("ASC"), newest: edge("DESC") };
      }
      const inChat = chatCondition(family);
      const edge = (order: "ASC" | "DESC"): Edge | null =>
        this.c.get<Edge>(
          `SELECT m.id, ${SID_EXPR} AS sid, m.ts FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
             LEFT JOIN chats ck ON ck.id = c.merged_into
           WHERE ${inChat.sql} AND ${VISIBLE} ORDER BY m.id ${order} LIMIT 1`,
          ...inChat.params,
          now
        ) ?? null;
      return { oldest: edge("ASC"), newest: edge("DESC") };
    }
    const edge = (order: "ASC" | "DESC"): Edge | null =>
      this.c.get<Edge>(
        `SELECT m.id, ${SID_EXPR} AS sid, m.ts FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
           LEFT JOIN chats ck ON ck.id = c.merged_into
         WHERE ${VISIBLE} ORDER BY m.id ${order} LIMIT 1`,
        now
      ) ?? null;
    return { oldest: edge("ASC"), newest: edge("DESC") };
  }

  /**
   * How the user writes in a chat: their own text messages there in the last
   * `days` (90), newest first, at most STYLE_SAMPLE of them; with fewer than
   * STYLE_MIN_OWN, their own messages across the account instead (`scope`
   * says which). `excludeViaWazap` (the default) leaves out what wazap sent,
   * so an assistant does not learn its own style back — and, from before
   * via_wazap was recorded (viaWazapKnownAfter: an upgrade to v5, an import),
   * every own message under a key shaped like Baileys' (WhatsApp Web's too),
   * keeping what was written on the phone. Null for a chat the account does
   * not know.
   */
  styleFor(chatJid: string, options: { days?: number; excludeViaWazap?: boolean; fallbackToAccount?: boolean } = {}): StyleStats | null {
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return null;
    const { chat, family } = resolved;
    const days = Math.max(1, Math.floor(options.days ?? STYLE_DAYS));
    const now = this.c.now();
    const lower = idLowerBound(Math.max(1, now - days * 86_400_000));
    const excludeWazap = options.excludeViaWazap !== false;
    const knownAfter = excludeWazap ? this.viaWazapKnownAfter() : 0;
    const unknownBefore = knownAfter === 0 ? "" : `AND (m.ts >= ?+0 OR NOT ${BAILEYS_KEY_SQL})`;
    const unknownParams = knownAfter === 0 ? [] : [knownAfter];
    const skipOwnSends = !excludeWazap ? "" : `AND (m.flags & ${MESSAGE_FLAGS.viaWazap}) = 0 ${unknownBefore}`;

    let inThisChat: string[];
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const chatLower = Math.max(lower, cleared > 0 ? idLowerBound(cleared) : 0);
      inThisChat = (
        this.c
          .arrayStmt(
            `SELECT m.text FROM messages m INDEXED BY messages_own
             WHERE m.chat_id = ?+0 AND m.from_me = 1 AND m.deleted_at IS NULL AND m.id >= ?+0
               AND m.type = 'text' AND m.text IS NOT NULL
               AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.ts > ?+0 ${skipOwnSends}
             ORDER BY m.id DESC LIMIT ${sqlLimit(STYLE_SAMPLE)}`
          )
          .all(chat.id, chatLower, now, cleared, ...unknownParams) as unknown as [string][]
      ).map((row) => row[0]);
    } else {
      const inChat = chatCondition(family);
      inThisChat = (
        this.c
          .arrayStmt(
            `SELECT m.text FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
             WHERE ${inChat.sql} AND m.from_me = 1 AND m.deleted_at IS NULL AND m.id >= ?+0
               AND m.type = 'text' AND m.text IS NOT NULL
               AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.ts > coalesce(c.cleared_through_ts, 0) ${skipOwnSends}
             ORDER BY m.id DESC LIMIT ${sqlLimit(STYLE_SAMPLE)}`
          )
          .all(...inChat.params, lower, now, ...unknownParams) as unknown as [string][]
      ).map((row) => row[0]);
    }
    if (inThisChat.length >= STYLE_MIN_OWN || options.fallbackToAccount === false) {
      return styleOf(inThisChat, { own_messages: inThisChat.length, days, scope: "chat" }, { oneToOne: chat.kind === "direct" });
    }
    const account = (
      this.c
        .arrayStmt(
          `SELECT m.text FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
           WHERE c.kind IN ('direct', 'group') AND m.from_me = 1 AND m.deleted_at IS NULL AND m.id >= ?+0
             AND m.type = 'text' AND m.text IS NOT NULL
             AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.ts > coalesce(c.cleared_through_ts, 0) ${skipOwnSends}
           ORDER BY m.id DESC LIMIT ${sqlLimit(STYLE_ACCOUNT_SAMPLE)}`
        )
        .all(lower, now, ...unknownParams) as unknown as [string][]
    ).map((row) => row[0]);
    return styleOf(account, { own_messages: account.length, days, scope: "account" });
  }

  /**
   * The other side's last `limit` text messages in this chat, newest first,
   * within `days`: what says which language they write in. styleFor answers
   * about the user, and falls back to the whole account when they have written
   * too little here — which says nothing about this one chat. What the other
   * side writes is the evidence left, and it is read only for its language.
   */
  theirTexts(chatJid: string, options: { days?: number; limit?: number } = {}): string[] {
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return [];
    const { chat, family } = resolved;
    const days = Math.max(1, Math.floor(options.days ?? STYLE_DAYS));
    const now = this.c.now();
    const lower = idLowerBound(Math.max(1, now - days * 86_400_000));
    const limit = Math.max(1, Math.floor(options.limit ?? STYLE_SAMPLE));
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const chatLower = Math.max(lower, cleared > 0 ? idLowerBound(cleared) : 0);
      return (
        this.c
          .arrayStmt(
            `SELECT text FROM messages
             WHERE chat_id = ?+0 AND from_me = 0 AND deleted_at IS NULL AND id >= ?+0
               AND type = 'text' AND text IS NOT NULL
               AND (expires_at IS NULL OR expires_at > ?+0) AND ts > ?+0
             ORDER BY id DESC LIMIT ${sqlLimit(limit)}`
          )
          .all(chat.id, chatLower, now, cleared) as unknown as [string][]
      ).map((row) => row[0]);
    }
    const inChat = chatCondition(family);
    return (
      this.c
        .arrayStmt(
          `SELECT m.text FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
           WHERE ${inChat.sql} AND m.from_me = 0 AND m.deleted_at IS NULL AND m.id >= ?+0 AND m.type = 'text' AND m.text IS NOT NULL
             AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.ts > coalesce(c.cleared_through_ts, 0)
           ORDER BY m.id DESC LIMIT ${sqlLimit(limit)}`
        )
        .all(...inChat.params, lower, now) as unknown as [string][]
    ).map((row) => row[0]);
  }

  /**
   * The last `limit` (8) messages a reader sees in a chat, both ways, oldest
   * first, each cut to `maxChars` (200): what a draft is written after. A
   * voice note or audio with a transcript reads as its transcript; any other
   * media as the placeholder it is stored with ("[image] caption"); system
   * notices are left out.
   *
   * It returns what the messages say, whatever the user filed about the chat:
   * the caller gates it — a contact tagged `#private` gets style statistics
   * only, and the account setting that turns the draft context off gets
   * nothing (design D4). The storage layer does not read tags for this.
   */
  recentExchange(chatJid: string, options: { limit?: number; maxChars?: number } = {}): RecentExchangeItem[] {
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return [];
    const { chat, family } = resolved;
    const limit = Math.max(1, Math.min(MAX_PAGE, Math.floor(options.limit ?? 8)));
    const maxChars = Math.max(2, Math.floor(options.maxChars ?? 200));
    type ExchangeRow = {
      id: number;
      sid: string;
      from_me: number;
      sender_jid: string | null;
      ts: number;
      type: string;
      text: string | null;
      transcript: string | null;
    };
    let rows: ExchangeRow[];
    if (family.length === 1) {
      const cleared = chat.clearedThroughTs ?? 0;
      const lower = cleared > 0 ? idLowerBound(cleared) : 0;
      const simpleContacts = !this.c.hasMergingContacts();
      const senderExpr = simpleContacts ? "coalesce(s.phone_jid, s.lid)" : "coalesce(s.phone_jid, s.lid, sk.phone_jid, sk.lid)";
      rows = this.c
        .all<{
          id: number;
          key_id: string;
          from_me: number;
          sender_jid: string | null;
          ts: number;
          type: string;
          text: string | null;
          transcript: string | null;
        }>(
          `SELECT m.id, m.key_id, m.from_me, ${senderExpr} AS sender_jid, m.ts, m.type, m.text, m.transcript
           FROM ${this.singleChatFrom(simpleContacts)}
           WHERE m.chat_id = ?+0 AND m.id >= ?+0 AND m.ts > ?+0
             AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.type <> 'system'
           ORDER BY m.id DESC LIMIT ${sqlLimit(limit)}`,
          chat.id,
          lower,
          cleared,
          this.c.now()
        )
        .map((r) => ({ ...r, sid: sidOf(r.from_me === 1, chat.jid, r.key_id) }));
    } else {
      const inChat = chatCondition(family);
      const once = foldTwinCondition(family, chat.id);
      rows = this.c.all<ExchangeRow>(
        `SELECT m.id, ${SID_EXPR} AS sid, m.from_me, coalesce(s.phone_jid, s.lid, sk.phone_jid, sk.lid) AS sender_jid, m.ts, m.type, m.text, m.transcript
         FROM messages m CROSS JOIN chats c ON c.id = m.chat_id LEFT JOIN chats ck ON ck.id = c.merged_into
           LEFT JOIN contacts s ON s.id = m.sender_id LEFT JOIN contacts sk ON sk.id = s.merged_into
         WHERE ${inChat.sql} AND ${VISIBLE} AND m.type <> 'system' ${once.sql}
         ORDER BY m.id DESC LIMIT ${sqlLimit(limit)}`,
        ...inChat.params,
        this.c.now(),
        ...once.params
      );
    }
    return rows.reverse().map((row) => {
      const spoken = (row.type === "voice" || row.type === "audio") && row.transcript !== null && row.transcript.trim() !== "";
      const full = spoken ? row.transcript!.trim() : (row.text ?? `[${row.type}]`);
      let truncated = false;
      let text = full;
      if (full.length > maxChars) {
        const chars = [...full];
        if (chars.length > maxChars) {
          truncated = true;
          text = `${chars.slice(0, maxChars - 1).join("")}…`;
        }
      }
      return {
        id: row.id,
        sid: row.sid,
        fromMe: row.from_me === 1,
        senderJid: row.sender_jid,
        ts: row.ts,
        type: row.type,
        text,
        transcribed: spoken,
        truncated,
      };
    });
  }

  /** Rows and tombstones of one chat above its clear barrier; what an import compares against its source. */
  countInChat(chatJid: string): { messages: number; tombstones: number } {
    const resolved = this.chatScope(chatJid);
    if (resolved === null) return { messages: 0, tombstones: 0 };
    const inChat = chatCondition(resolved.family);
    const row = this.c.get<{ total: number; tombstones: number }>(
      `SELECT count(*) AS total, count(m.deleted_at) AS tombstones FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
       WHERE ${inChat.sql} AND m.ts > coalesce(c.cleared_through_ts, 0)`,
      ...inChat.params
    )!;
    return { messages: row.total - row.tombstones, tombstones: row.tombstones };
  }
}
