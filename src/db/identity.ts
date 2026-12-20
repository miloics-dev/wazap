/**
 * Who and where: contacts (one row per person, phone jid and lid together),
 * the lid -> number pairings learned, chats under the canonical jid of their
 * person, the resolution of any sid spelling to its stored message, and what
 * the user filed about people and threads (notes, tags, fields, handled marks).
 *
 * The pairing rules are main's LidRegistry, table for table: a lid answers for
 * the number it was last learned with; a lid that moves to a new number stops
 * answering for the old one; a number that gains a new lid leaves its older
 * lid answering for it. The canonical jid of a direct chat or contact is the
 * number once a pairing names one, the lid until then.
 */
import { BARE_KEY_ID } from "../ids.js";
import { sqlLimit, type Connection } from "./connection.js";
import { StorageError } from "./errors.js";
import { chatFromRow, contactFromRow, type ChatRow, type ContactRow } from "./rows.js";
import type {
  ChatInput,
  ChatKind,
  ChatRecord,
  ContactInput,
  ContactNotes,
  ContactRecord,
  FieldEdit,
  HandledRecord,
} from "./types.js";

export function isLidJid(jid: string): boolean {
  return jid.endsWith("@lid") || jid.endsWith("@hosted.lid");
}

export function chatKindOf(jid: string): ChatKind {
  if (jid === "status@broadcast") return "status";
  if (jid.endsWith("@g.us")) return "group";
  if (jid.endsWith("@newsletter")) return "newsletter";
  if (jid.endsWith("@broadcast")) return "broadcast";
  return "direct";
}

/**
 * The one spelling of a jid the store keys by, as main's resolveChatId writes
 * it: no device (`40700000001:12@s.whatsapp.net`), a lowercase server,
 * `@c.us` and `@hosted` as `@s.whatsapp.net`, and every lid server as `@lid`.
 */
export function normalizeJid(jid: string): string {
  const trimmed = jid.trim();
  const at = trimmed.lastIndexOf("@");
  if (at === -1) return trimmed;
  const user = trimmed.slice(0, at).split(":")[0]!;
  const server = trimmed.slice(at + 1).toLowerCase();
  const canonical = server === "hosted.lid" ? "lid" : server === "c.us" || server === "hosted" ? "s.whatsapp.net" : server;
  return `${user}@${canonical}`;
}

export function sidOf(fromMe: boolean, chatJid: string, keyId: string): string {
  return `${fromMe}_${chatJid}_${keyId}`;
}

/** Same grammar as message-ref.ts: `<true|false>_<chat jid>_<stanza id>`, or `<chat jid>_<stanza id>` with no direction. */
const FULL_SID = /^(true|false)_([^_\s]+@[^_\s]+)_(.+)$/s;
const BARE_SID = /^([^_\s]+@[^_\s]+)_(.+)$/s;

export function parseSid(sid: string): { fromMe: boolean | null; chatJid: string; keyId: string } | null {
  const full = FULL_SID.exec(sid);
  if (full !== null) return { fromMe: full[1] === "true", chatJid: full[2]!, keyId: full[3]! };
  const bare = BARE_SID.exec(sid);
  return bare === null ? null : { fromMe: null, chatJid: bare[1]!, keyId: bare[2]! };
}

/** Lightweight chat metadata without the `proto` BLOB, for hot internal DB paths. */
export interface ChatMeta {
  id: number;
  jid: string;
  kind: ChatKind;
  name: string | null;
  contactId: number | null;
  clearedThroughTs: number | null;
  readThroughId: number | null;
  hasProto: boolean;
}

interface ChatMetaRow {
  id: number;
  jid: string;
  kind: string;
  name: string | null;
  contact_id: number | null;
  cleared_through_ts: number | null;
  read_through_id: number | null;
  merged_into: number | null;
  has_proto: number;
}

const CHAT_META_COLUMNS = "id, jid, kind, name, contact_id, cleared_through_ts, read_through_id, merged_into, (proto IS NOT NULL) AS has_proto";

function chatMetaFromRow(row: ChatMetaRow): ChatMeta {
  return {
    id: row.id,
    jid: row.jid,
    kind: row.kind as ChatKind,
    name: row.name,
    contactId: row.contact_id,
    clearedThroughTs: row.cleared_through_ts,
    readThroughId: row.read_through_id,
    hasProto: row.has_proto === 1,
  };
}
/** The columns every write decision about an existing message needs, and no content. */
export interface MessageKey {
  id: number;
  /** The row's own chat, which differs from `chat.id` while that chat is folding into another. */
  chat_id: number;
  key_id: string;
  from_me: number;
  ts: number;
  edited_at: number | null;
  expires_at: number | null;
  deleted_at: number | null;
  /** The clear barrier of the row's own chat. */
  cleared_through_ts: number | null;
  /** The chat a reader sees the message in. */
  chat: ChatMeta;
  /** The sid over that chat's canonical jid. */
  sid: string;
}

const KEY_COLUMNS =
  "m.id, m.chat_id, m.key_id, m.from_me, m.ts, m.edited_at, m.expires_at, m.deleted_at, c.cleared_through_ts";
const KEY_COLUMNS_DIRECT = "id, chat_id, key_id, from_me, ts, edited_at, expires_at, deleted_at";

interface NotesRow {
  note: string | null;
  tags: string | null;
  fields: string | null;
  updated_at: number;
}

function notesFromRow(row: NotesRow): ContactNotes {
  return {
    note: row.note,
    tags: row.tags === null ? [] : (JSON.parse(row.tags) as string[]),
    fields: row.fields === null ? {} : (JSON.parse(row.fields) as Record<string, string>),
    updatedAt: row.updated_at,
  };
}

/**
 * The conversationTimestamp a stored chat protobuf states, in seconds; null
 * when it states none or does not decode. The service decodes it; the
 * database only keeps what it says (chats.described_ts, v7).
 */
export type ChatActivity = (proto: Uint8Array) => number | null;

/** Where a page of list_chats starts: after this (activity, last message id, chat id), newest first. */
export type ActivityKey = readonly [activity: number, lastMessageId: number, chatId: number];

export interface ActivityPageInput {
  /** The list's own key past which the page starts; null for the first page. */
  after: ActivityKey | null;
  /** Only archived chats (true), only chats that are not (false), or either. */
  archived?: boolean;
  /** Only chats with an unread count above zero. */
  unread?: boolean;
  limit: number;
}

export interface ActivityRow {
  chat: ChatRecord;
  key: ActivityKey;
}

const META_ACTIVITY_BACKFILL = "chat_activity_backfill";
/** Larger than any activity, message id or chat id: the top a first page starts under. */
const KEY_TOP = Number.MAX_SAFE_INTEGER;

export class Identity {
  constructor(
    private readonly c: Connection,
    private readonly chatActivity: ChatActivity | null = null
  ) {}

  /** What a chat protobuf says its time is, as chats.described_ts keeps it. */
  private describedTs(proto: Uint8Array | null): number | null {
    if (proto === null || this.chatActivity === null) return null;
    const seconds = this.chatActivity(proto);
    return seconds === null || !Number.isFinite(seconds) ? null : seconds;
  }

  /**
   * Reads the time out of every stored chat protobuf, once, for a file that
   * held them before v7 (meta chat_activity_backfill). Only with a decoder;
   * an open without one leaves it owed. Returns the chats it read.
   */
  backfillChatActivity(): number {
    if (this.c.readOnly || this.chatActivity === null) return 0;
    if (this.c.get("SELECT 1 FROM meta WHERE key = ?", META_ACTIVITY_BACKFILL) === undefined) return 0;
    return this.c.write(() => {
      const rows = this.c.all<{ id: number; proto: Uint8Array }>("SELECT id, proto FROM chats WHERE proto IS NOT NULL");
      for (const row of rows) this.c.run("UPDATE chats SET described_ts = ? WHERE id = ?", this.describedTs(row.proto), row.id);
      this.c.run("DELETE FROM meta WHERE key = ?", META_ACTIVITY_BACKFILL);
      return rows.length;
    });
  }

  /**
   * One page of the chat list, newest first, off chats_activity: chats not
   * folding into another, the status feed left out, that hold a visible
   * message or a description. The caller filters further and asks again
   * from the last key when it kept too few.
   */
  chatsByActivity(input: ActivityPageInput): ActivityRow[] {
    const after = input.after ?? [KEY_TOP, KEY_TOP, KEY_TOP];
    const where = [
      "merged_into IS NULL",
      "kind <> 'status'",
      "(last_message_id IS NOT NULL OR proto IS NOT NULL)",
      ...(input.archived === undefined ? [] : [`archived = ${input.archived ? 1 : 0}`]),
      ...(input.unread === true ? ["unread > 0"] : []),
      "(activity, coalesce(last_message_id, 0), id) < (?+0, ?+0, ?+0)",
    ];
    return this.c
      .all<ChatRow>(
        `SELECT * FROM chats INDEXED BY chats_activity WHERE ${where.join(" AND ")}
         ORDER BY activity DESC, coalesce(last_message_id, 0) DESC, id DESC LIMIT ${sqlLimit(Math.max(1, Math.floor(input.limit)))}`,
        ...after
      )
      .map((row) => ({ chat: chatFromRow(row), key: [row.activity, row.last_message_id ?? 0, row.id] as const }));
  }

  /** Lid chats not folding into another: the ones a list may still learn the number of. */
  lidChats(): ChatRecord[] {
    return this.c.all<ChatRow>("SELECT * FROM chats WHERE merged_into IS NULL AND kind = 'direct' AND jid GLOB '*@lid'").map(chatFromRow);
  }

  /** Jids of listed lid chats not folding into another (omits proto BLOBs). */
  listedLidJids(): string[] {
    return (
      this.c
        .arrayStmt(
          "SELECT jid FROM chats WHERE merged_into IS NULL AND kind = 'direct' AND jid GLOB '*@lid' AND (last_message_id IS NOT NULL OR proto IS NOT NULL)"
        )
        .all() as unknown as [string][]
    ).map((row) => row[0]);
  }

  /** The number a lid was last learned with, or null. */
  phoneOfLid(lid: string): string | null {
    return this.c.get<{ phone_jid: string }>("SELECT phone_jid FROM lid_phones WHERE lid = ?||''", normalizeJid(lid))?.phone_jid ?? null;
  }

  /** The id wazap hands out: the number once a pairing names it, the lid until then, anything else as it is. */
  canonicalJid(jid: string): string {
    const normalized = normalizeJid(jid);
    return isLidJid(normalized) ? (this.phoneOfLid(normalized) ?? normalized) : normalized;
  }

  /** Every lid -> number pairing, in the order it was learned: what an in-memory registry replays. */
  lidPairs(): Array<[lid: string, phoneJid: string]> {
    return this.c
      .all<{ lid: string; phone_jid: string }>("SELECT lid, phone_jid FROM lid_phones ORDER BY learned_at, lid")
      .map((row) => [row.lid, row.phone_jid]);
  }

  /**
   * Every person, with what the user filed about them, in the address book's
   * order (then everyone else, by when they were first seen); a merging row
   * is not listed twice. Bounded by people, not messages.
   */
  listContacts(): Array<{ contact: ContactRecord; notes: ContactNotes | null }> {
    return this.c
      .all<ContactRow & { note: string | null; tags: string | null; fields: string | null; notes_updated_at: number | null }>(
        `SELECT k.*, n.note, n.tags, n.fields, n.updated_at AS notes_updated_at
         FROM contacts k LEFT JOIN contact_notes n ON n.contact_id = k.id
         WHERE k.merged_into IS NULL ORDER BY k.listed IS NULL, k.listed, k.id`
      )
      .map((row) => ({
        contact: contactFromRow(row),
        notes:
          row.notes_updated_at === null
            ? null
            : notesFromRow({ note: row.note, tags: row.tags, fields: row.fields, updated_at: row.notes_updated_at }),
      }));
  }

  /** Lean scan of saved contact names (excludes groups and merging rows), for namedContacts(). */
  namedContactNames(): string[] {
    return (
      this.c
        .arrayStmt(
          `SELECT name FROM contacts
           WHERE merged_into IS NULL AND name IS NOT NULL AND name <> ''
             AND (phone_jid IS NOT NULL OR (lid IS NOT NULL AND lid NOT GLOB '*@g.us'))`
        )
        .all() as unknown as [string][]
    ).map((row) => row[0]);
  }

  /** Contacts filed under `tag`, with their notes and newest direct chat timestamp, in one query. */
  listContactsByTag(tag: string): Array<{ contact: ContactRecord; notes: ContactNotes; lastTs: number }> {
    const needle = JSON.stringify(tag);
    const out: Array<{ contact: ContactRecord; notes: ContactNotes; lastTs: number }> = [];
    for (const row of this.c.all<
      ContactRow & {
        note: string | null;
        tags: string | null;
        fields: string | null;
        notes_updated_at: number;
        last_ts: number | null;
      }
    >(
      `SELECT k.*, n.note, n.tags, n.fields, n.updated_at AS notes_updated_at,
         (SELECT max(c.last_ts) FROM chats c WHERE c.contact_id = k.id AND c.kind = 'direct' AND c.merged_into IS NULL) AS last_ts
       FROM contact_notes n
       CROSS JOIN contacts k ON k.id = n.contact_id
       WHERE k.merged_into IS NULL AND n.tags IS NOT NULL AND instr(n.tags, ?||'') > 0
       ORDER BY k.listed IS NULL, k.listed, k.id`,
      needle
    )) {
      const notes = notesFromRow({ note: row.note, tags: row.tags, fields: row.fields, updated_at: row.notes_updated_at });
      if (!notes.tags.includes(tag)) continue;
      out.push({ contact: contactFromRow(row), notes, lastTs: row.last_ts ?? 0 });
    }
    return out;
  }

  /** Every chat that is not folding into another, with or without messages. Bounded by chats, not messages. */
  listChats(): ChatRecord[] {
    return this.c.all<ChatRow>("SELECT * FROM chats WHERE merged_into IS NULL ORDER BY id").map(chatFromRow);
  }

  /** Direct chats that hold at least one message, with all stored name spellings of their person, in one query. */
  directChatNames(): Array<{ id: number; jid: string; names: string[] }> {
    return this.c
      .all<{
        id: number;
        jid: string;
        chat_name: string | null;
        name: string | null;
        notify: string | null;
        push_name: string | null;
        verified_name: string | null;
      }>(
        `SELECT c.id, c.jid, c.name AS chat_name, k.name, k.notify, k.push_name, k.verified_name
         FROM chats c LEFT JOIN contacts k ON k.id = c.contact_id
         WHERE c.merged_into IS NULL AND c.kind = 'direct' AND c.last_message_id IS NOT NULL`
      )
      .map((row) => ({
        id: row.id,
        jid: row.jid,
        names: [row.chat_name, row.name, row.notify, row.push_name, row.verified_name].filter(
          (value): value is string => value !== null && value !== ""
        ),
      }));
  }

  contactById(id: number): ContactRecord | null {
    const row = this.c.get<ContactRow>("SELECT * FROM contacts WHERE id = ?+0", id);
    return row === undefined ? null : contactFromRow(row);
  }

  contactIdOf(jid: string): number | null {
    const canonical = this.canonicalJid(jid);
    const row = isLidJid(canonical)
      ? this.c.get<{ id: number }>("SELECT id FROM contacts WHERE lid = ?||'' AND phone_jid IS NULL", canonical)
      : this.c.get<{ id: number }>("SELECT id FROM contacts WHERE phone_jid = ?||''", canonical);
    return row?.id ?? null;
  }

  /** The contact and every row still merging into it: what a sender filter must match. */
  contactIdsOf(jid: string): number[] {
    const id = this.contactIdOf(jid);
    if (id === null) return [];
    if (!this.c.hasMergingContacts()) return [id];
    const merging = this.c.arrayStmt("SELECT id FROM contacts WHERE merged_into = ?+0").all(id) as unknown as [number][];
    if (merging.length === 0) return [id];
    const ids = [id];
    for (const row of merging) ids.push(row[0]);
    return ids;
  }

  /** The direct chats of the people filed under `tag`, with every chat still folding into one of them. */
  chatIdsTagged(tag: string): number[] {
    return (
      this.c
        .arrayStmt(
          `SELECT c.id FROM chats c CROSS JOIN chats p ON p.id = coalesce(c.merged_into, c.id)
           CROSS JOIN contacts k ON k.id = p.contact_id
           WHERE p.kind = 'direct' AND coalesce(k.merged_into, k.id) IN
             (SELECT n.contact_id FROM contact_notes n, json_each(n.tags) t WHERE t.value = ?||'')`
        )
        .all(tag) as unknown as [number][]
    ).map((row) => row[0]);
  }

  contact(jid: string): ContactRecord | null {
    const canonical = this.canonicalJid(jid);
    const row = isLidJid(canonical)
      ? this.c.get<ContactRow>("SELECT * FROM contacts WHERE lid = ?||'' AND phone_jid IS NULL", canonical)
      : this.c.get<ContactRow>("SELECT * FROM contacts WHERE phone_jid = ?||''", canonical);
    return row === undefined ? null : contactFromRow(row);
  }

  /** Lightweight single-column push_name read; undefined when the contact row does not exist. */
  contactPushName(jid: string): string | null | undefined {
    const canonical = this.canonicalJid(jid);
    const row = isLidJid(canonical)
      ? this.c.get<{ push_name: string | null }>("SELECT push_name FROM contacts WHERE lid = ?||'' AND phone_jid IS NULL", canonical)
      : this.c.get<{ push_name: string | null }>("SELECT push_name FROM contacts WHERE phone_jid = ?||''", canonical);
    return row === undefined ? undefined : row.push_name;
  }

  ensureContact(jid: string): number {
    const canonical = this.canonicalJid(jid);
    const isLid = isLidJid(canonical);
    const found = isLid
      ? this.c.get<{ id: number }>("SELECT id FROM contacts WHERE lid = ?||'' AND phone_jid IS NULL", canonical)
      : this.c.get<{ id: number }>("SELECT id FROM contacts WHERE phone_jid = ?||''", canonical);
    if (found !== undefined) return found.id;
    const column = isLid ? "lid" : "phone_jid";
    this.c.namesChanged();
    return this.c.write(
      () =>
        this.c.get<{ id: number }>(`INSERT INTO contacts(${column}, updated_at) VALUES (?, ?) RETURNING id`, canonical, this.c.now())!
          .id
    );
  }

  upsertContact(input: ContactInput): ContactRecord {
    return this.c.write(() => {
      const canonical = this.canonicalJid(input.jid);
      const isLid = isLidJid(canonical);
      let current = isLid
        ? this.c.get<ContactRow>("SELECT * FROM contacts WHERE lid = ?||'' AND phone_jid IS NULL", canonical)
        : this.c.get<ContactRow>("SELECT * FROM contacts WHERE phone_jid = ?||''", canonical);
      if (current === undefined) {
        const column = isLid ? "lid" : "phone_jid";
        this.c.namesChanged();
        current = this.c.get<ContactRow>(
          `INSERT INTO contacts(${column}, updated_at) VALUES (?, ?) RETURNING *`,
          canonical,
          this.c.now()
        )!;
      }
      const sets: string[] = [];
      const values: Array<string | number | null> = [];
      const assign = (column: string, value: string | number | null | undefined): void => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        values.push(value);
      };
      assign("name", input.name);
      assign("notify", input.notify);
      assign("push_name", input.pushName);
      assign("verified_name", input.verifiedName);
      assign("is_business", input.isBusiness === undefined ? undefined : input.isBusiness === null ? null : input.isBusiness ? 1 : 0);
      if (input.listed === true) {
        if (current.listed === null) {
          sets.push("listed = coalesce((SELECT max(listed) FROM contacts WHERE listed IS NOT NULL), 0) + 1");
        }
      } else if (typeof input.listed === "number") {
        sets.push("listed = min(coalesce(listed, ?), ?)");
        values.push(input.listed, input.listed);
      }
      if (sets.length === 0) return contactFromRow(current);
      const updated = this.c.get<ContactRow>(
        `UPDATE contacts SET ${sets.join(", ")}, updated_at = ? WHERE id = ?+0 RETURNING *`,
        ...values,
        this.c.now(),
        current.id
      )!;
      this.c.namesChanged();
      return contactFromRow(updated);
    });
  }

  chatById(id: number): ChatRecord | null {
    const row = this.c.get<ChatRow>("SELECT * FROM chats WHERE id = ?+0", id);
    return row === undefined ? null : chatFromRow(row);
  }

  private chatMetaById(id: number): ChatMeta | null {
    const row = this.c.get<ChatMetaRow>(`SELECT ${CHAT_META_COLUMNS} FROM chats WHERE id = ?+0`, id);
    return row === undefined ? null : chatMetaFromRow(row);
  }

  /** Lightweight chat lookup omitting the `proto` BLOB, using the same resolution rules as `chat()`. */
  chatMeta(jid: string): ChatMeta | null {
    const normalized = normalizeJid(jid);
    const canonical = chatKindOf(normalized) === "direct" ? this.canonicalJid(normalized) : normalized;
    const row = this.c.get<ChatMetaRow>(`SELECT ${CHAT_META_COLUMNS} FROM chats WHERE jid = ?||''`, canonical);
    if (row !== undefined) return row.merged_into === null ? chatMetaFromRow(row) : this.chatMetaById(row.merged_into);
    if (canonical === normalized) return null;
    const spelled = this.c.get<ChatMetaRow>(
      `SELECT ${CHAT_META_COLUMNS} FROM chats WHERE jid = ?||'' AND merged_into IS NULL`,
      normalized
    );
    return spelled === undefined ? null : chatMetaFromRow(spelled);
  }

  /** Lightweight single-column name read for a chat (no `proto` BLOB). */
  chatName(jid: string): string | null {
    const normalized = normalizeJid(jid);
    const canonical = chatKindOf(normalized) === "direct" ? this.canonicalJid(normalized) : normalized;
    const row = this.c.get<{ name: string | null; merged_into: number | null }>(
      "SELECT name, merged_into FROM chats WHERE jid = ?||''",
      canonical
    );
    if (row !== undefined) {
      if (row.merged_into === null) return row.name;
      return this.c.get<{ name: string | null }>("SELECT name FROM chats WHERE id = ?+0", row.merged_into)?.name ?? null;
    }
    if (canonical === normalized) return null;
    return this.c.get<{ name: string | null }>("SELECT name FROM chats WHERE jid = ?||'' AND merged_into IS NULL", normalized)?.name ?? null;
  }

  /**
   * A chat by any spelling: the canonical jid first, then the jid as given. A
   * chat folding into another answers as the chat it folds into — but only
   * under its own canonical jid: a lid that moved to another number while its
   * old chat was still folding into the old number's chat no longer answers
   * for that chat, so its new messages start the new number's chat instead.
   */
  chat(jid: string): ChatRecord | null {
    const normalized = normalizeJid(jid);
    const canonical = chatKindOf(normalized) === "direct" ? this.canonicalJid(normalized) : normalized;
    const row = this.c.get<ChatRow>("SELECT * FROM chats WHERE jid = ?||''", canonical);
    if (row !== undefined) return row.merged_into === null ? chatFromRow(row) : this.chatById(row.merged_into);
    if (canonical === normalized) return null;
    const spelled = this.c.get<ChatRow>("SELECT * FROM chats WHERE jid = ?||'' AND merged_into IS NULL", normalized);
    return spelled === undefined ? null : chatFromRow(spelled);
  }

  /** The chat and every chat still folding into it: where its messages may sit right now. */
  chatIdsOf(chat: Pick<ChatMeta, "id">): number[] {
    if (!this.c.hasMergingChats()) return [chat.id];
    const merging = this.c.arrayStmt("SELECT id FROM chats WHERE merged_into = ?+0").all(chat.id) as unknown as [number][];
    if (merging.length === 0) return [chat.id];
    const ids = [chat.id];
    for (const row of merging) ids.push(row[0]);
    return ids;
  }

  /** Lightweight ensureChat returning ChatMeta (avoids reading `proto` BLOB on existing chats). */
  ensureChatMeta(jid: string, kind?: ChatKind): ChatMeta {
    const normalized = normalizeJid(jid);
    const chatKind = kind ?? chatKindOf(normalized);
    const canonical = chatKind === "direct" ? this.canonicalJid(normalized) : normalized;
    const row = this.c.get<ChatMetaRow>(`SELECT ${CHAT_META_COLUMNS} FROM chats WHERE jid = ?||''`, canonical);
    if (row !== undefined) {
      const resolved = row.merged_into === null ? chatMetaFromRow(row) : this.chatMetaById(row.merged_into);
      if (resolved !== null) return resolved;
    }
    if (canonical !== normalized) {
      const spelled = this.c.get<ChatMetaRow>(
        `SELECT ${CHAT_META_COLUMNS} FROM chats WHERE jid = ?||'' AND merged_into IS NULL`,
        normalized
      );
      if (spelled !== undefined) return chatMetaFromRow(spelled);
    }
    return this.c.write(() => {
      const contactId = chatKind === "direct" ? this.ensureContact(canonical) : null;
      this.c.namesChanged();
      const inserted = this.c.get<ChatMetaRow>(
        `INSERT INTO chats(jid, kind, contact_id) VALUES (?, ?, ?) RETURNING ${CHAT_META_COLUMNS}`,
        canonical,
        chatKind,
        contactId
      )!;
      return chatMetaFromRow(inserted);
    });
  }

  /** The chat for `jid`, created under its canonical jid when unknown. */
  ensureChat(jid: string, kind?: ChatKind): ChatRecord {
    const normalized = normalizeJid(jid);
    const chatKind = kind ?? chatKindOf(normalized);
    const canonical = chatKind === "direct" ? this.canonicalJid(normalized) : normalized;
    const row = this.c.get<ChatRow>("SELECT * FROM chats WHERE jid = ?||''", canonical);
    if (row !== undefined) {
      const resolved = row.merged_into === null ? chatFromRow(row) : this.chatById(row.merged_into);
      if (resolved !== null) return resolved;
    }
    if (canonical !== normalized) {
      const spelled = this.c.get<ChatRow>("SELECT * FROM chats WHERE jid = ?||'' AND merged_into IS NULL", normalized);
      if (spelled !== undefined) return chatFromRow(spelled);
    }
    return this.c.write(() => {
      const contactId = chatKind === "direct" ? this.ensureContact(canonical) : null;
      this.c.namesChanged();
      const inserted = this.c.get<ChatRow>(
        "INSERT INTO chats(jid, kind, contact_id) VALUES (?, ?, ?) RETURNING *",
        canonical,
        chatKind,
        contactId
      )!;
      return chatFromRow(inserted);
    });
  }

  upsertChat(input: ChatInput): ChatRecord {
    return this.c.write(() => {
      const chat = this.ensureChat(input.jid, input.kind);
      const sets: string[] = [];
      const values: Array<string | number | Uint8Array | null> = [];
      const assign = (column: string, value: string | number | Uint8Array | null | undefined): void => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        values.push(value);
      };
      assign("name", input.name);
      assign("archived", input.archived === undefined ? undefined : input.archived ? 1 : 0);
      assign("pinned", input.pinned);
      assign("muted_until", input.mutedUntil);
      assign("unread", input.unread);
      assign("proto", input.proto);
      if (input.proto !== undefined) assign("described_ts", this.describedTs(input.proto));
      if (sets.length === 0) return chat;
      const updated = this.c.get<ChatRow>(`UPDATE chats SET ${sets.join(", ")} WHERE id = ?+0 RETURNING *`, ...values, chat.id)!;
      if (input.name !== undefined) this.c.namesChanged();
      return chatFromRow(updated);
    });
  }

  /**
   * The stored message with this chat, direction and key, wherever a fold has
   * it right now. While a fold is still moving rows, one message can sit under
   * both spellings; a tombstone on either side is the one that answers, as
   * the fold itself will decide, so a delete reads as done before it lands.
   */
  findByKey(chat: ChatMeta, fromMe: boolean, keyId: string, family?: readonly number[]): MessageKey | null {
    const ids = family ?? this.chatIdsOf(chat);
    const dir = fromMe ? 1 : 0;
    let found: MessageKey | null = null;
    for (const chatId of ids) {
      let key: MessageKey;
      if (chatId === chat.id) {
        const row = this.c.get<Omit<MessageKey, "chat" | "sid" | "cleared_through_ts">>(
          `SELECT ${KEY_COLUMNS_DIRECT} FROM messages WHERE chat_id = ?+0 AND from_me = ?+0 AND key_id = ?||''`,
          chatId,
          dir,
          keyId
        );
        if (row === undefined) continue;
        key = { ...row, cleared_through_ts: chat.clearedThroughTs, chat, sid: sidOf(fromMe, chat.jid, keyId) };
      } else {
        const row = this.c.get<Omit<MessageKey, "chat" | "sid">>(
          `SELECT ${KEY_COLUMNS} FROM messages m JOIN chats c ON c.id = m.chat_id
           WHERE m.chat_id = ?+0 AND m.from_me = ?+0 AND m.key_id = ?||''`,
          chatId,
          dir,
          keyId
        );
        if (row === undefined) continue;
        key = { ...row, chat, sid: sidOf(fromMe, chat.jid, keyId) };
      }
      if (key.deleted_at !== null) return key;
      found ??= key;
    }
    return found;
  }

  /**
   * The stored message a sid names, in any spelling: the chat part resolves
   * through the pairings to the chat, and the message is that chat's
   * direction and key. A sid without a direction tries both.
   */
  findMessage(sid: string): MessageKey | null {
    const parsed = parseSid(sid);
    if (parsed === null) return null;
    const chat = this.chatMeta(parsed.chatJid);
    if (chat === null) return null;
    if (parsed.fromMe !== null) return this.findByKey(chat, parsed.fromMe, parsed.keyId);
    const family = this.chatIdsOf(chat);
    return this.findByKey(chat, true, parsed.keyId, family) ?? this.findByKey(chat, false, parsed.keyId, family);
  }

  /** Return up to two stored matches for a bare stanza id. */
  findByKeyId(keyId: string): MessageKey[] {
    if (!BARE_KEY_ID.test(keyId)) return [];
    const rows = this.c.all<Omit<MessageKey, "chat" | "sid"> & { merged_into: number | null }>(
      `SELECT ${KEY_COLUMNS}, c.merged_into FROM messages m JOIN chats c ON c.id = m.chat_id
       WHERE m.key_id = ? GROUP BY coalesce(c.merged_into, c.id), m.from_me LIMIT 2`,
      keyId
    );
    return rows.flatMap(({ merged_into: mergedInto, ...row }) => {
      const chat = this.chatMetaById(mergedInto ?? row.chat_id);
      return chat === null ? [] : [{ ...row, chat, sid: sidOf(row.from_me === 1, chat.jid, keyId) }];
    });
  }

  notes(jid: string): ContactNotes | null {
    const canonical = this.canonicalJid(jid);
    const row = isLidJid(canonical)
      ? this.c.get<NotesRow>(
          "SELECT n.note, n.tags, n.fields, n.updated_at FROM contacts k JOIN contact_notes n ON n.contact_id = k.id WHERE k.lid = ?||'' AND k.phone_jid IS NULL",
          canonical
        )
      : this.c.get<NotesRow>(
          "SELECT n.note, n.tags, n.fields, n.updated_at FROM contacts k JOIN contact_notes n ON n.contact_id = k.id WHERE k.phone_jid = ?||''",
          canonical
        );
    return row === undefined ? null : notesFromRow(row);
  }

  /** An empty note clears it; a contact left with no note, tags or fields loses the row. */
  setNote(jid: string, note: string): ContactNotes | null {
    return this.c.write(() => {
      const trimmed = note.trim();
      const current = this.notes(jid);
      return this.saveNotes(jid, trimmed === "" ? null : trimmed, current?.tags ?? [], current?.fields ?? {});
    });
  }

  updateFields(jid: string, edit: FieldEdit): ContactNotes | null {
    return this.c.write(() => {
      const current = this.notes(jid);
      const tags = new Set(current?.tags ?? []);
      for (const tag of edit.removeTags ?? []) tags.delete(tag);
      for (const tag of edit.addTags ?? []) tags.add(tag);
      const fields = { ...(current?.fields ?? {}) };
      for (const key of edit.removeFields ?? []) delete fields[key];
      Object.assign(fields, edit.set ?? {});
      return this.saveNotes(jid, current?.note ?? null, [...tags], fields);
    });
  }

  private saveNotes(jid: string, note: string | null, tags: string[], fields: Record<string, string>): ContactNotes | null {
    const id = this.ensureContact(jid);
    return this.writeNotes(id, note, tags, fields);
  }

  /** Stores notes on a contact row; the merge path writes through here too. Call inside write(). */
  writeNotes(contactId: number, note: string | null, tags: string[], fields: Record<string, string>): ContactNotes | null {
    this.c.namesChanged();
    if (note === null && tags.length === 0 && Object.keys(fields).length === 0) {
      this.c.run("DELETE FROM contact_notes WHERE contact_id = ?", contactId);
      return null;
    }
    const at = this.c.now();
    this.c.run(
      `INSERT INTO contact_notes(contact_id, note, tags, fields, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(contact_id) DO UPDATE SET note = excluded.note, tags = excluded.tags, fields = excluded.fields,
         updated_at = excluded.updated_at`,
      contactId,
      note,
      tags.length === 0 ? null : JSON.stringify(tags),
      Object.keys(fields).length === 0 ? null : JSON.stringify(fields),
      at
    );
    return { note, tags, fields, updatedAt: at };
  }

  notesById(contactId: number): ContactNotes | null {
    const row = this.c.get<NotesRow>("SELECT note, tags, fields, updated_at FROM contact_notes WHERE contact_id = ?+0", contactId);
    return row === undefined ? null : notesFromRow(row);
  }

  /**
   * "I dealt with that": the ask open now is handled. A message from them after
   * the ask reopens the chat; the user's own and system notices do not.
   */
  markHandled(chatJid: string, askSid: string | null, at: number = this.c.now()): HandledRecord {
    return this.c.write(() => {
      const chat = this.ensureChatMeta(chatJid);
      const ask = askSid === null ? null : this.findMessage(askSid);
      if (askSid !== null && ask === null) {
        throw new StorageError("INVALID_INPUT", `No stored message is filed under ${askSid}.`);
      }
      this.c.run(
        `INSERT INTO handled(chat_id, ask_message_id, at) VALUES (?, ?, ?)
         ON CONFLICT(chat_id) DO UPDATE SET ask_message_id = excluded.ask_message_id, at = excluded.at`,
        chat.id,
        ask?.id ?? null,
        at
      );
      return { askMessageId: ask?.id ?? null, askSid: ask?.sid ?? null, at };
    });
  }

  handled(chatJid: string): HandledRecord | null {
    const chat = this.chatMeta(chatJid);
    return chat === null ? null : this.handledByChatId(chat.id);
  }

  handledByChatId(chatId: number): HandledRecord | null {
    const row = this.c.get<{ ask_message_id: number | null; from_me: number | null; key_id: string | null; jid: string; at: number }>(
      `SELECT h.ask_message_id, m.from_me, m.key_id, c.jid, h.at
       FROM handled h JOIN chats c ON c.id = h.chat_id LEFT JOIN messages m ON m.id = h.ask_message_id WHERE h.chat_id = ?+0`,
      chatId
    );
    if (row === undefined) return null;
    const askSid = row.key_id === null ? null : sidOf(row.from_me === 1, row.jid, row.key_id);
    return { askMessageId: row.ask_message_id, askSid, at: row.at };
  }
}
