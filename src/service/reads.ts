/**
 * What the account's tools read: the chat list, a chat's messages and the
 * pages behind them, the recent conversations, search by words, a message,
 * the stories, the chats waiting on a reply and marking one handled, the
 * catch-up scan, and the context a draft is written against. Part of
 * WhatsAppService (src/whatsapp.ts), which lends its guards and connection
 * state through ReadsHost.
 */

import { withMapText } from "./views.js";
import type { ChangedRow } from "../db/messages.js";
import { WazapError } from "../errors.js";
import type { WAMessage, WASocket } from "baileys";
import { closesAsk, wordsAsk } from "../asks.js";
import {
  GROUP_META_MAX,
  GROUP_META_MS,
  quotesOf,
  scanCatchup,
  taggedJids,
  type CatchupHost,
  type CatchupQuote,
  type CatchupScan,
  type CatchupScanRequest,
  type CatchupTagJids,
  type CatchupWindow,
} from "../catchup-scan.js";
import { idLowerBound, idUpperBound, secondOfId, type AccountDb, type ActivityKey, type ActivityRow, type ChatKind, type MessageRefRow, type Page, type StoredMessage } from "../db/index.js";
import { draftContextFor, styleCheckFor, type DraftContext, type StyleCheck } from "../draft-style.js";
import { isGroupId, isNoiseJid, STATUS_JID } from "../ids.js";
import { decodeChatBytes } from "../wa-proto.js";
import { formatAge, fullMessageDetails, isoWithOffset, mediaViewOnce, mentionedJids, quotedSenderJid, viewText } from "../messages.js";
import { normalizeTag, withoutPrivateQuote, withoutWords } from "../private-contacts.js";
import { frozenReceiptText } from "../drafts.js";
import { STORY_TTL_MS } from "./ingest.js";
import { leftGroup, pageLimit } from "./util.js";
import type { SearchCoverage } from "../coverage.js";
import type {
  ChatFilter,
  ChatRead,
  ReadWindow,
  ChatSummary,
  ConnectionStatus,
  MessageType,
  MessageView,
  NewSinceResult,
  PrivateRule,
  RecentConversation,
  RecentMessagePage,
  RecentMessageRefs,
  RecentReadOptions,
  Synced,
  HandledResult,
  SearchAnswer,
  SearchOptions,
  SearchRefresh,
  SearchSource,
  SyncState,
  UnansweredChat,
  UnconfirmedSend,
} from "../wa-types.js";
import type { AccountRecord } from "../accounts.js";
import type { AccountGroups } from "./groups.js";
import type { AccountIdentity } from "./identity.js";
import type { AccountStorage } from "./storage.js";
import type { MessageViews } from "./views.js";
import type { AccountVoice } from "./voice.js";
import { CONTEXT_SHOWN, contextRows, laterOf, renderContexts } from "./search-context.js";
import { literalMatcher } from "../search-query.js";

/** Unknown sends a read of one chat lists at most. */
const UNCONFIRMED_SENDS_SHOWN = 20;

/** How many active groups one catch-up fetches metadata for, to name their senders. */
const RECENT_GROUP_META_MAX = 12;

/** Messages getRecentMessages returns per chat: the newest of its window, as many as main's per-chat ring held. */
const RECENT_PER_CHAT_MAX = 2_000;

/** How far back into a chat an open ask is looked for. */
const UNANSWERED_SCAN = 30;

/** Messages read_messages walks past a type filter before it answers with what it found. */
const TYPE_FILTER_SCAN = 10_000;

/** Where read_messages' bounded walk stopped, when it did: the id `before` goes on from. */
function scanStop(stoppedAt: StoredMessage | undefined): Pick<ChatRead, "scanStoppedAt"> {
  return stoppedAt === undefined ? {} : { scanStoppedAt: stoppedAt.sid };
}

/** Post-filters (private sources, literal prefixes, stories) must not turn small searches into full-history scans. */
const SEARCH_FILTER_SCAN = 2_000;
const SEARCH_FILTER_BATCH = 64;

/** Chat kinds a person can be waiting in: every one but the status feed. */
const WAITING_KINDS: readonly ChatKind[] = ["direct", "group", "newsletter", "broadcast"];

/** What the service lends the reads: its guards and connection state, read at each call. */
export interface ReadsHost {
  status(): ConnectionStatus;
  statusSince(): number;
  syncState(): SyncState;
  guarded<T>(work: () => Promise<T>): Promise<T>;
  ensureConnected(): WASocket;
  waitForSync(): Promise<void>;
  synced<T>(data: T): Synced<T>;
  /** The folds a pairing started, let land within a bound. */
  foldsSettled(): Promise<void>;
  /** Asks the phone for messages older than `anchor`, and waits a while for them. */
  fetchOlder(sock: WASocket, anchor: StoredMessage, limit: number): Promise<void>;
}

/** A location row's exact place for new_since: full precision, only when it decodes and is on the globe; name and address only when not blank. */
function exactLocation(raw: WAMessage): { location?: { latitude: number; longitude: number; live: boolean; name?: string; address?: string } } {
  const found = fullMessageDetails(raw).location;
  if (found?.latitude === undefined || found.longitude === undefined) return {};
  if (Math.abs(found.latitude) > 90 || Math.abs(found.longitude) > 180) return {};
  const { latitude, longitude, live, name, address } = found;
  return {
    location: {
      latitude,
      longitude,
      live,
      ...(name?.trim() ? { name } : {}),
      ...(address?.trim() ? { address } : {}),
    },
  };
}

export class AccountReads {
  private lidJidsCache: { db: AccountDb; writeVersion: number; jids: string[] } | null = null;

  constructor(
    private readonly host: ReadsHost,
    private readonly identity: AccountIdentity,
    private readonly views: MessageViews,
    private readonly storage: AccountStorage,
    private readonly groups: AccountGroups,
    private readonly voice: AccountVoice,
    private readonly accountRecord: AccountRecord
  ) {}

  listChats(filter: ChatFilter, limit: number, opts: { private?: PrivateRule; cursor?: string; tag?: string } = {}): Promise<Synced<ChatSummary[]> & { nextCursor?: string | null }> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      // The lookup can teach a pairing, and a pairing folds a lid chat into its
      // number's: it comes first, and the fold is let land before the list is read.
      const db = this.storage.db;
      const canCacheLids = !db.readOnly && !db.inTransaction;
      let lidJids: string[];
      if (canCacheLids && this.lidJidsCache !== null && this.lidJidsCache.db === db && this.lidJidsCache.writeVersion === db.writeVersion) {
        lidJids = this.lidJidsCache.jids;
      } else {
        lidJids = db.identity.listedLidJids().filter((jid) => !isNoiseJid(jid));
        if (canCacheLids) this.lidJidsCache = { db, writeVersion: db.writeVersion, jids: lidJids };
      }
      if (lidJids.length > 0) {
        await this.identity.learnLidPhones(lidJids);
      }
      await this.host.foldsSettled();
      const tag = opts.tag === undefined ? undefined : normalizeTag(opts.tag);
      const tagged = tag === undefined ? null : new Set(db.identity.chatIdsTagged(tag));
      // A cursor holds on to the list it came from: the filter, and the tag when there is one.
      const listing = tag === undefined ? filter : `${filter}#${tag}`;
      let after: ActivityKey | null = null;
      if (opts.cursor !== undefined) {
        try {
          if (!/^[A-Za-z0-9_-]{1,512}$/.test(opts.cursor)) throw new Error();
          const parsed: unknown = JSON.parse(Buffer.from(opts.cursor, "base64url").toString("utf8"));
          if (!Array.isArray(parsed) || parsed.length !== 4 || parsed[0] !== listing || !parsed.slice(1).every(n => typeof n === "number" && Number.isFinite(n) && n >= 0)) throw new Error();
          after = parsed.slice(1) as unknown as ActivityKey;
        } catch {
          throw new WazapError("INVALID_ID", "Invalid list_chats cursor, or its filter or tag changed.", "Start listing again without a cursor");
        }
      }
      // Newest first off chats_activity (what WhatsApp's description says the
      // chat's time is, else its newest message's), a batch at a time, until
      // the page and one more chat are found: only the page is decoded.
      const selected: ActivityRow[] = [];
      let more = false;
      const batch = Math.min(500, limit + 1 + 32);
      for (let from = after; ; ) {
        const rows = db.identity.chatsByActivity({
          after: from,
          limit: batch,
          ...(filter === "archived" ? { archived: true } : { archived: false }),
          ...(filter === "unread" ? { unread: true } : {}),
        });
        for (const row of rows) {
          if (!this.views.listed(row.chat) || !this.views.matchesChatFilter(row.chat, filter) || (tagged !== null && !tagged.has(row.chat.id))) continue;
          if (selected.length === limit) {
            more = true;
            break;
          }
          selected.push(row);
        }
        if (more || rows.length < batch) break;
        from = rows.at(-1)!.key;
      }
      const people = this.identity.privateScope(opts.private);
      const lastIds = selected.flatMap(({ chat }) => chat.lastMessageId === null ? [] : [chat.lastMessageId]);
      const lastMessages = new Map(db.messages.byIds(lastIds, { light: true }).map((message) => [message.id, message]));
      const now = Date.now();
      const chats = selected.map(({ chat }) =>
        this.views.chatSummary(chat, isGroupId(chat.jid) && chat.proto !== null ? decodeChatBytes(chat.proto) : null, people, lastMessages, now)
      );
      const nextCursor = more && selected.length > 0 ? Buffer.from(JSON.stringify([listing, ...selected.at(-1)!.key])).toString("base64url") : null;
      return { ...this.host.synced(chats), nextCursor };
    });
  }

  readMessages(chatId: string, limit: number, before?: string, types?: MessageType[], window: ReadWindow = {}): Promise<ChatRead> {
    return this.host.guarded(async () => {
      const sock = this.host.ensureConnected();
      const jid = this.identity.resolveId(chatId);
      await this.host.waitForSync();
      await this.groups.learnParticipants(jid);
      if (jid.endsWith("@lid")) await this.identity.learnLidPhones([jid]);
      const windowed = window.sinceMs !== undefined || window.untilMs !== undefined || window.afterId !== undefined || window.oldestFirst === true;
      let afterAnchorId: number | undefined;
      let effectiveWindow = window;
      let chatJidCanonical: string | undefined;
      const resolveChatCanonical = (): string | undefined => {
        if (chatJidCanonical === undefined) chatJidCanonical = this.storage.db.identity.chatMeta(jid)?.jid ?? "";
        return chatJidCanonical || undefined;
      };
      if (window.afterId !== undefined) {
        const afterMsg = this.views.storedOrThrow(window.afterId);
        if (resolveChatCanonical() === afterMsg.chatJid) afterAnchorId = afterMsg.id;
        else effectiveWindow = { ...window, sinceMs: Math.max(window.sinceMs ?? 0, afterMsg.ts + 1000) };
      }

      if (window.oldestFirst === true) {
        let beforeId: number | undefined;
        let inChat = true;
        if (before !== undefined) {
          const anchor = this.views.storedOrThrow(before);
          inChat = resolveChatCanonical() === anchor.chatJid;
          beforeId = anchor.id;
        }
        const walked = inChat ? this.walkForward(jid, limit, afterAnchorId, beforeId, types, effectiveWindow, true) : { page: [], hasMore: false };
        const facts = this.windowFactsForward(jid, walked.page, limit, beforeId, afterAnchorId, types, effectiveWindow, walked.stoppedAt, walked.hasMore);
        const read: ChatRead = {
          ...this.host.synced(this.views.viewsOfStored(walked.page)),
          ...scanStop(walked.stoppedAt),
          ...facts,
        };
        const unconfirmed =
          before === undefined && types === undefined && effectiveWindow.untilMs === undefined && !facts.window?.more
            ? this.unconfirmedSends(jid)
            : [];
        return unconfirmed.length === 0 ? read : { ...read, unconfirmedSends: unconfirmed };
      }

      if (before === undefined) {
        const walked = this.walk(jid, limit, undefined, types, effectiveWindow, afterAnchorId, windowed);
        const read: ChatRead = {
          ...this.host.synced(this.views.viewsOfStored(walked.page)),
          ...scanStop(walked.stoppedAt),
          ...(windowed ? this.windowFacts(jid, walked.page, limit, types, effectiveWindow, walked.stoppedAt, undefined, afterAnchorId, walked.hasMore) : {}),
        };
        // The newest page is where a send handed to WhatsApp would show: until its echo comes, say it may be on its way.
        const unconfirmed = types === undefined && effectiveWindow.untilMs === undefined ? this.unconfirmedSends(jid) : [];
        return unconfirmed.length === 0 ? read : { ...read, unconfirmedSends: unconfirmed };
      }

      const anchor = this.views.storedOrThrow(before);
      const inChat = resolveChatCanonical() === anchor.chatJid;
      const stored = inChat ? this.walk(jid, limit, anchor.id, types, effectiveWindow, afterAnchorId, windowed) : { page: [], hasMore: false };
      // A walk the scan bound stopped has not reached what is stored before it: the phone is not asked, the page says where to go on.
      if (stored.page.length > 0 || stored.stoppedAt !== undefined) {
        return {
          ...this.host.synced(this.views.viewsOfStored(stored.page)),
          ...scanStop(stored.stoppedAt),
          ...(windowed ? this.windowFacts(jid, stored.page, limit, types, effectiveWindow, stored.stoppedAt, undefined, afterAnchorId, stored.hasMore) : {}),
        };
      }
      let asked = anchor;
      if (inChat && windowed) {
        // A window whose start is already stored ends here: anything older than it is outside, and the phone is not asked for it.
        if (afterAnchorId !== undefined || (effectiveWindow.sinceMs !== undefined && this.storedBefore(jid, idLowerBound(effectiveWindow.sinceMs)))) {
          return { ...this.host.synced([]), window: { more: false, storedFrom: null } };
        }
        // What else the window holds is older than the chat's stored history, whichever id `before` named
        // (one newer than the window, or the oldest of a type): the phone is asked for what precedes that history.
        const first = this.storage.db.messages.coverage(jid).oldest;
        const oldest = first === null || first.id >= anchor.id ? null : this.storage.db.messages.get(first.sid);
        if (oldest !== null) asked = oldest;
      }
      await this.host.fetchOlder(sock, asked, limit);
      const fetched = inChat ? this.walk(jid, limit, anchor.id, types, effectiveWindow, afterAnchorId, windowed) : { page: [], hasMore: false };
      // The phone may hold more than it sent in time: an empty answer says it was asked, never that the chat starts here.
      return {
        ...this.host.synced(this.views.viewsOfStored(fetched.page)),
        older: { askedPhone: true, received: fetched.page.length },
        ...scanStop(fetched.stoppedAt),
        ...(windowed ? this.windowFacts(jid, fetched.page, limit, types, effectiveWindow, fetched.stoppedAt, asked.id, afterAnchorId, fetched.hasMore) : {}),
      };
    });
  }

  /** Whether the chat stores any message older than the id `before`. */
  private storedBefore(jid: string, before: number): boolean {
    return this.storage.db.messages.chatRefs(jid, { limit: 1, before }).items.length > 0;
  }

  /**
   * What a window read says beside its page: whether the window holds older
   * messages than the page showed, and, when the window reaches back past the
   * chat's stored history (nothing is stored before `since`, or there is no
   * `since`), where that history starts and the id it starts with, whatever
   * `types` kept: the phone may hold what came before. The id is left out
   * when the phone was just asked from it (`askedFrom`) and sent nothing older.
   * A walk the scan bound stopped (`stoppedAt`) has more of the window to
   * read, and so has a full page whose probe for one more was stopped by it.
   */
  private windowFacts(
    jid: string,
    page: readonly StoredMessage[],
    limit: number,
    types: MessageType[] | undefined,
    window: ReadWindow,
    stoppedAt: StoredMessage | undefined,
    askedFrom?: number,
    afterId?: number,
    knownMore?: boolean
  ): Pick<ChatRead, "window"> {
    const oldest = page[0];
    const probe = () => {
      const next = this.walk(jid, 1, oldest!.id, types, window, afterId);
      return next.page.length > 0 || next.stoppedAt !== undefined;
    };
    const more = stoppedAt !== undefined || (knownMore !== undefined ? knownMore : page.length >= limit && oldest !== undefined && probe());
    if (more || afterId !== undefined || (window.sinceMs !== undefined && this.storedBefore(jid, idLowerBound(window.sinceMs)))) {
      return { window: { more, storedFrom: null } };
    }
    const first = this.storage.db.messages.coverage(jid).oldest;
    const from = first === null || first.id === askedFrom ? {} : { storedFromId: first.sid };
    return { window: { more, storedFrom: first?.ts ?? null, ...from, startsInside: true } };
  }

  /** Window facts for forward (`oldest_first`) reading: whether newer messages remain in the window, and whether history starts after `since`. */
  private windowFactsForward(
    jid: string,
    page: readonly StoredMessage[],
    limit: number,
    beforeId: number | undefined,
    afterId: number | undefined,
    types: MessageType[] | undefined,
    window: ReadWindow,
    stoppedAt: StoredMessage | undefined,
    knownMore?: boolean
  ): Pick<ChatRead, "window"> {
    const newest = page.at(-1);
    const probe = () => {
      const next = this.walkForward(jid, 1, newest!.id, beforeId, types, window);
      return next.page.length > 0 || next.stoppedAt !== undefined;
    };
    const more = stoppedAt !== undefined || (knownMore !== undefined ? knownMore : page.length >= limit && newest !== undefined && probe());
    const nextAfter = more && stoppedAt === undefined && newest !== undefined ? { nextAfter: newest.sid } : {};
    const startsInside =
      afterId === undefined &&
      window.sinceMs !== undefined &&
      !this.storedBefore(jid, idLowerBound(window.sinceMs));
    if (!startsInside) return { window: { more, storedFrom: null, ...nextAfter, forward: true } };
    const first = this.storage.db.messages.coverage(jid).oldest;
    const from = first === null ? {} : { storedFromId: first.sid };
    return { window: { more, storedFrom: first?.ts ?? null, ...from, startsInside: true, ...nextAfter, forward: true } };
  }

  /**
   * confirm_send's sends to this chat that went unknown and have not echoed:
   * a read that does not show them yet has not shown they failed.
   */
  unconfirmedSends(jid: string): UnconfirmedSend[] {
    const db = this.storage.readyDb();
    if (db === null || !db.sends.hasAnyUnknown()) return [];
    const canonical = db.identity.chatMeta(jid)?.jid;
    const chats = canonical !== undefined && canonical !== jid ? [jid, canonical] : [jid];
    return db.sends.unknownIn(chats, UNCONFIRMED_SENDS_SHOWN).map((row) => ({
      draft_id: row.draftId,
      text: frozenReceiptText(row),
      handed_at: isoWithOffset(row.updatedAt),
      state: "unknown" as const,
    }));
  }

  /**
   * The newest `limit` messages of a chat older than `before`, oldest first.
   * A type filter pages on past what it leaves out, so `limit` counts
   * messages the caller asked for, up to a bounded walk; a walk that bound
   * stops short of `limit` with older messages still stored names the oldest
   * message it looked at (`stoppedAt`), which `before` goes on from.
   */
  private walk(
    jid: string,
    limit: number,
    before: number | undefined,
    types?: MessageType[],
    window: ReadWindow = {},
    afterId?: number,
    checkMore = false
  ): { page: StoredMessage[]; stoppedAt?: StoredMessage; hasMore?: boolean } {
    const db = this.storage.db;
    const wanted = types === undefined || types.length === 0 ? null : new Set<string>(types);
    // A window's end bounds the ids from above (a second at a time) and its exact millisecond below; its start is the store's own `since`.
    const top = window.untilMs === undefined ? undefined : idUpperBound(window.untilMs);
    let cursor = before === undefined ? top : top === undefined ? before : Math.min(before, top);
    let walked = 0;

    if (wanted !== null) {
      const matchedIds: number[] = [];
      let stoppedAtId: number | undefined;
      for (;;) {
        const page = db.messages.chatRefs(jid, {
          limit: Math.max(limit, 200),
          ...(cursor === undefined ? {} : { before: cursor }),
          ...(window.sinceMs === undefined ? {} : { since: window.sinceMs }),
        });
        let hitFloor = false;
        for (const message of page.items) {
          if (afterId !== undefined && message.id <= afterId) {
            hitFloor = true;
            break;
          }
          walked++;
          if (window.untilMs !== undefined && message.ts > window.untilMs) continue;
          if (!wanted.has(message.type)) continue;
          matchedIds.push(message.id);
          if (matchedIds.length >= limit) break;
        }
        if (matchedIds.length >= limit || hitFloor || page.nextBefore === null) break;
        if (walked >= TYPE_FILTER_SCAN) {
          stoppedAtId = page.items.at(-1)!.id;
          break;
        }
        cursor = page.nextBefore;
      }
      if (matchedIds.length === 0 && stoppedAtId === undefined) return { page: [], ...(checkMore ? { hasMore: false } : {}) };
      const toFetch = stoppedAtId === undefined ? matchedIds : [...matchedIds, stoppedAtId];
      const byId = new Map(db.messages.byIds(toFetch).map((m) => [m.id, m]));
      const out: StoredMessage[] = [];
      for (let i = matchedIds.length - 1; i >= 0; i--) {
        const msg = byId.get(matchedIds[i]!);
        if (msg !== undefined) out.push(msg);
      }
      const stoppedAt = stoppedAtId === undefined ? undefined : byId.get(stoppedAtId);
      return stoppedAt === undefined ? { page: out } : { page: out, stoppedAt };
    }

    const want = checkMore ? limit + 1 : limit;
    const out: StoredMessage[] = [];
    for (;;) {
      const page = db.messages.chatPage(jid, {
        limit: want,
        ...(cursor === undefined ? {} : { before: cursor }),
        ...(window.sinceMs === undefined ? {} : { since: window.sinceMs }),
      });
      let hitFloor = false;
      for (const message of page.items) {
        if (afterId !== undefined && message.id <= afterId) {
          hitFloor = true;
          break;
        }
        walked++;
        if (window.untilMs !== undefined && message.ts > window.untilMs) continue;
        out.push(message);
        if (out.length >= want) break;
      }
      if (out.length >= want || hitFloor || page.nextBefore === null) break;
      if (walked >= TYPE_FILTER_SCAN) {
        const kept = out.length > limit ? out.slice(0, limit) : out;
        return { page: kept.reverse(), stoppedAt: page.items.at(-1)!, ...(checkMore ? { hasMore: true } : {}) };
      }
      cursor = page.nextBefore;
    }
    if (checkMore) {
      const hasMore = out.length > limit;
      const kept = hasMore ? out.slice(0, limit) : out;
      return { page: kept.reverse(), hasMore };
    }
    return { page: out.reverse() };
  }

  /** The oldest `limit` messages of a chat after `afterId` / `sinceMs` and before `beforeId` / `untilMs`, oldest first. */
  private walkForward(
    jid: string,
    limit: number,
    afterId: number | undefined,
    beforeId: number | undefined,
    types?: MessageType[],
    window: ReadWindow = {},
    checkMore = false
  ): { page: StoredMessage[]; stoppedAt?: StoredMessage; hasMore?: boolean } {
    const db = this.storage.db;
    const wanted = types === undefined || types.length === 0 ? null : new Set<string>(types);
    let cursor = afterId;
    let walked = 0;

    if (wanted !== null) {
      const matchedIds: number[] = [];
      let stoppedAtId: number | undefined;
      for (;;) {
        const page = db.messages.chatPageForward(jid, {
          limit: Math.max(limit, 200),
          ...(cursor === undefined ? {} : { after: cursor }),
          ...(beforeId === undefined ? {} : { before: beforeId }),
          ...(window.sinceMs === undefined ? {} : { since: window.sinceMs }),
          ...(window.untilMs === undefined ? {} : { until: window.untilMs }),
          light: true,
        });
        for (const message of page.items) {
          walked++;
          if (!wanted.has(message.type)) continue;
          matchedIds.push(message.id);
          if (matchedIds.length >= limit) break;
        }
        if (matchedIds.length >= limit || page.nextAfter === null) break;
        if (walked >= TYPE_FILTER_SCAN) {
          stoppedAtId = page.items.at(-1)!.id;
          break;
        }
        cursor = page.nextAfter;
      }
      if (matchedIds.length === 0 && stoppedAtId === undefined) return { page: [], ...(checkMore ? { hasMore: false } : {}) };
      const toFetch = stoppedAtId === undefined ? matchedIds : [...matchedIds, stoppedAtId];
      const byId = new Map(db.messages.byIds(toFetch).map((m) => [m.id, m]));
      const out: StoredMessage[] = [];
      for (const id of matchedIds) {
        const msg = byId.get(id);
        if (msg !== undefined) out.push(msg);
      }
      const stoppedAt = stoppedAtId === undefined ? undefined : byId.get(stoppedAtId);
      return stoppedAt === undefined ? { page: out } : { page: out, stoppedAt };
    }

    const want = checkMore ? limit + 1 : limit;
    const out: StoredMessage[] = [];
    for (;;) {
      const page = db.messages.chatPageForward(jid, {
        limit: want,
        ...(cursor === undefined ? {} : { after: cursor }),
        ...(beforeId === undefined ? {} : { before: beforeId }),
        ...(window.sinceMs === undefined ? {} : { since: window.sinceMs }),
        ...(window.untilMs === undefined ? {} : { until: window.untilMs }),
      });
      for (const message of page.items) {
        walked++;
        out.push(message);
        if (out.length >= want) break;
      }
      if (out.length >= want || page.nextAfter === null) break;
      if (walked >= TYPE_FILTER_SCAN) {
        const kept = out.length > limit ? out.slice(0, limit) : out;
        return { page: kept, stoppedAt: page.items.at(-1)!, ...(checkMore ? { hasMore: true } : {}) };
      }
      cursor = page.nextAfter;
    }
    if (checkMore) {
      const hasMore = out.length > limit;
      return { page: hasMore ? out.slice(0, limit) : out, hasMore };
    }
    return { page: out };
  }

  getRecentMessages(
    hours: number,
    filter: Exclude<ChatFilter, "archived">,
    includeSystem = false,
    types?: MessageType[],
    opts: { private?: PrivateRule } = {}
  ): Promise<Synced<RecentConversation[]>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      const chosen = await this.recentStored(hours, filter, types);
      const filtered: Array<{ jid: string; stored: StoredMessage[] }> = [];
      const allStored: StoredMessage[] = [];
      for (const { jid, stored } of chosen) {
        const kept = includeSystem ? stored : stored.filter((message) => message.type !== "system");
        if (kept.length === 0) continue;
        filtered.push({ jid, stored: kept });
        for (const m of kept) allStored.push(m);
      }
      // One read of every chosen message's reactions, votes and receipts, and each name once.
      const lookups = this.views.viewLookups(allStored);
      const conversations: RecentConversation[] = [];
      const people = this.identity.privateScope(opts.private ?? { others: [] });
      for (const { jid, stored } of filtered) {
        const messages = stored
          .map((message) => this.views.viewOfStored(message, lookups))
          .filter((view) => includeSystem || view.type !== "system")
          .map((view) => people === null ? view : people.names(jid) || people.names(view.sender.id) ? withoutWords(view) : withoutPrivateQuote(view, people));
        if (messages.length === 0) continue;
        const note = this.identity.noteFor(jid);
        conversations.push({
          chat_id: jid,
          chat_name: this.identity.displayName(jid),
          ...(note && !people?.names(jid) ? { note } : {}),
          type: isGroupId(jid) ? "group" : "individual",
          last_activity: messages[messages.length - 1]!.timestamp,
          messages,
        });
      }

      conversations.sort((a, b) => b.last_activity.localeCompare(a.last_activity));
      return this.host.synced(conversations);
    });
  }

  /**
   * Messages that arrived or changed after the change_seq `after`, oldest change
   * first, across every chat but the stories. The top is fixed before anything
   * else is read, so a change that lands during the call waits for the next one.
   */
  newSince(after: number, limit: number, opts: { private?: PrivateRule } = {}): Promise<Synced<NewSinceResult>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      // A read: expired removals are pruned by the expiry sweep, and other accounts' #private tags are
      // reconciled when they are written (reconcilePrivate), so nothing is stored here.
      const db = this.storage.db;
      const privateRule = opts.private === undefined ? undefined : {
        ...opts.private, others: db.messages.privateOthers(opts.private.others, opts.private.complete),
      };
      const top = db.messages.changeTop();
      // The page, then the names it needs learned, then the page again: a pairing folds a lid chat into its number's.
      const page = (): ChangedRow[] => {
        const prunedThrough = Number(db.getMeta("expired_removals_pruned_through") ?? 0);
        if (after > 0 && after < prunedThrough) {
          throw new WazapError("CURSOR_EXPIRED", "The cursor predates pruned removal records.", "Restart from after 0");
        }
        const listed: ChangedRow[] = [];
        for (let cursor = after; cursor < top; ) {
          const rows = db.messages.changedSince(cursor, top, limit + 1);
          for (const row of rows) {
            cursor = row.seq;
            if (isNoiseJid("message" in row ? row.message.chatJid : row.chatJid)) continue;
            listed.push(row);
            if (listed.length > limit) return listed;
          }
          if (rows.length < limit + 1) break;
        }
        return listed;
      };
      const chats = [...new Set(page().map((row) => "message" in row ? row.message.chatJid : row.chatJid))];
      await this.identity.learnLidPhones(chats);
      await Promise.all(
        chats
          .filter((jid) => isGroupId(jid) && !this.groups.groupCache.has(jid) && !this.groups.unreadableGroups.has(jid))
          .slice(0, RECENT_GROUP_META_MAX)
          .map((jid) => this.groups.learnParticipants(jid))
      );
      const found = page();
      const more = found.length > limit;
      const rows = found.slice(0, limit);
      const stored = rows.flatMap((row) => "message" in row ? [row.message] : []);
      const lookups = this.views.viewLookups(stored);
      const people = this.identity.privateScope(privateRule);
      const messages = rows.map((row) => {
        if (!("message" in row)) return { key: row.key, chat_id: row.chatJid, expired: true as const };
        const message = row.message;
        const view = this.views.viewOfStored(message, lookups);
        const hidden = people !== null && people.message(message);
        const shown = people === null ? view : hidden ? withoutWords(view) : withoutPrivateQuote(view, people);
        // A tombstone keeps its type and has no words; the answer says it was deleted.
        const raw = this.views.rawOf(message);
        const key = `${message.fromMe}_${message.keyId}`;
        const viewOnce = message.type === "view_once" || (raw !== null && mediaViewOnce(raw));
        const metadata = {
          ...(message.expiresAt === null ? {} : { expires_at: isoWithOffset(message.expiresAt) }),
          ...(viewOnce ? { view_once: true as const } : {}),
          ...(raw === null || hidden || viewOnce || message.deletedAt !== null || view.type !== "location" ? {} : exactLocation(raw)),
        };
        return message.deletedAt === null ? { ...shown, key, ...metadata } : { ...shown, key, ...metadata, ...(hidden ? {} : { text: "[deleted]" }), deleted: true as const };
      });
      return this.host.synced({ epoch: db.getMeta("change_epoch") ?? "", after, through: more ? rows[rows.length - 1]!.seq : top, top, more, messages });
    });
  }

  /** Select the cursor's identities without constructing every message view. */
  recentMessageRefs(options: RecentReadOptions): Promise<Synced<RecentMessageRefs[]>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      const cutoff = Date.now() - options.hours * 3_600_000;
      const active = await this.prepareRecentActive(cutoff);
      const db = this.storage.db;
      const eligible = active.filter((chat) => chat.kind !== "status" && !isNoiseJid(chat.jid) && this.views.matchesChatFilter(chat, options.filter));
      const wanted = options.types === undefined || options.types.length === 0 ? null : new Set<string>(options.types);
      const batched = db.messages.recentRefsSince(eligible, cutoff, RECENT_PER_CHAT_MAX, {
        includeSystem: options.includeSystem,
        types: wanted,
      });
      if (batched !== null) {
        const refs: Array<RecentMessageRefs & { _chatId: number }> = batched.map((entry) => ({
          chat_id: entry.jid,
          last_activity: isoWithOffset(entry.lastTs),
          ids: entry.ids,
          _chatId: entry.chatId,
        }));
        refs.sort((a, b) => b.last_activity.localeCompare(a.last_activity) || a._chatId - b._chatId);
        return this.host.synced(refs.map(({ chat_id, last_activity, ids }) => ({ chat_id, last_activity, ids })));
      }
      // Fallback while chats are mid-fold (uses foldTwinCondition via chatRefs).
      const chosen = this.collectRecentRows(eligible, cutoff, options.types, (d, jid, page) => d.messages.chatRefs(jid, page));
      const refs: RecentMessageRefs[] = [];
      for (const { jid, stored } of chosen) {
        const visible = stored.filter((message) => options.includeSystem || message.type !== "system");
        if (visible.length) refs.push({ chat_id: jid, last_activity: isoWithOffset(visible.at(-1)!.ts),
          ids: visible.map((message) => ({ id: message.id, key: message.keyId, from_me: message.fromMe })).reverse() });
      }
      refs.sort((a, b) => b.last_activity.localeCompare(a.last_activity));
      return this.host.synced(refs);
    });
  }

  /** Revalidate only the requested page, filling gaps left by deletion, expiry or changed filters. */
  readRecentMessages(ref: RecentMessageRefs, limit: number, options: RecentReadOptions): Promise<Synced<RecentMessagePage>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      await this.host.foldsSettled();
      const db = this.storage.db;
      const jid = this.identity.resolveId(ref.chat_id);
      const chat = db.identity.chat(jid);
      const empty = (): Synced<RecentMessagePage> => this.host.synced({ conversation: null, remaining: null });
      if (chat === null || chat.kind === "status" || isNoiseJid(jid) || !this.views.matchesChatFilter(chat, options.filter)) return empty();
      const cutoff = Date.now() - options.hours * 3_600_000;
      const wanted = options.types?.length ? new Set<string>(options.types) : null;
      const people = this.identity.privateScope(options.private ?? { others: [] });
      const messages: MessageView[] = [];
      let offset = 0;
      while (offset < ref.ids.length && messages.length < limit) {
        const budget = limit - messages.length;
        // Skip long runs of removed messages in batches, without rendering or
        // consuming visible messages belonging to the following page.
        const ids = ref.ids.slice(offset, offset + Math.min(200, Math.max(32, budget)));
        const found = new Map(db.messages.byIds(ids.map((ref) => ref.id), { chatJid: jid }).map((message) => [message.id, message]));
        const stored = ids.flatMap((ref) => {
          const message = found.get(ref.id);
          return message !== undefined && message.keyId === ref.key && message.fromMe === ref.from_me && message.chatJid === jid && message.ts >= cutoff && (wanted === null || wanted.has(message.type)) && (options.includeSystem || message.type !== "system") ? [message] : [];
        }).slice(0, budget);
        offset += stored.length === budget ? ids.findIndex((ref) => ref.id === stored.at(-1)!.id) + 1 : ids.length;
        for (const view of this.views.viewsOfStored(stored)) {
          if (!options.includeSystem && view.type === "system") continue;
          messages.push(people === null ? view : people.names(jid) || people.names(view.sender.id) ? withoutWords(view) : withoutPrivateQuote(view, people));
        }
      }
      const note = this.identity.noteFor(jid);
      return this.host.synced({
        conversation: messages.length === 0 ? null : {
          chat_id: jid, chat_name: this.identity.displayName(jid),
          ...(note && !people?.names(jid) ? { note } : {}),
          type: isGroupId(jid) ? "group" : "individual",
          last_activity: ref.last_activity, messages: messages.reverse(),
        },
        remaining: offset < ref.ids.length ? { ...ref, ids: ref.ids.slice(offset) } : null,
      });
    });
  }

  private recentStored(hours: number, filter: Exclude<ChatFilter, "archived">, types?: MessageType[]): Promise<Array<{ jid: string; stored: StoredMessage[] }>> {
    return this.recentRows(hours, filter, types, (db, jid, page) => db.messages.chatPage(jid, page));
  }

  /** Active chats since `cutoff`, with LID phones and unknown group participants learned. */
  private async prepareRecentActive(cutoff: number) {
    await this.host.foldsSettled();
    const db = this.storage.db;
    const writeVerBefore = db.writeVersion;
    const active = db.digest.chatsActiveSince(cutoff);
    const lids: string[] = [];
    const activeGroups: string[] = [];
    for (const chat of active) {
      if (chat.jid.endsWith("@lid")) lids.push(chat.jid);
      else if (
        activeGroups.length < RECENT_GROUP_META_MAX &&
        isGroupId(chat.jid) &&
        !this.groups.groupCache.has(chat.jid) &&
        !this.groups.unreadableGroups.has(chat.jid)
      ) {
        activeGroups.push(chat.jid);
      }
    }
    if (lids.length > 0) await this.identity.learnLidPhones(lids);
    if (activeGroups.length > 0) {
      // A group's metadata is what names a sender the address book does not
      // know; fetch it for the groups that spoke in the window, once each.
      await Promise.all(activeGroups.map((jid) => this.groups.learnParticipants(jid)));
    }
    if (lids.length > 0 || activeGroups.length > 0) {
      await this.host.foldsSettled();
      const currentDb = this.storage.db;
      if (currentDb !== db || currentDb.writeVersion !== writeVerBefore || currentDb.readOnly) {
        return currentDb.digest.chatsActiveSince(cutoff);
      }
    }
    return active;
  }

  private collectRecentRows<T extends MessageRefRow>(
    eligible: readonly { jid: string }[],
    cutoff: number,
    types: MessageType[] | undefined,
    read: (db: AccountDb, jid: string, page: { limit: number; since: number; before?: number }) => Page<T>
  ): Array<{ jid: string; stored: T[] }> {
    const db = this.storage.db;
    const wanted = types === undefined || types.length === 0 ? null : new Set<string>(types);
    const chosen: Array<{ jid: string; stored: T[] }> = [];
    for (const chat of eligible) {
      // Each chat's newest messages in the window, at most as many as main's per-chat ring held.
      const newestFirst: T[] = [];
      for (let before: number | undefined; newestFirst.length < RECENT_PER_CHAT_MAX; ) {
        const limit = Math.min(500, RECENT_PER_CHAT_MAX - newestFirst.length);
        const page = read(db, chat.jid, { limit, since: cutoff, ...(before === undefined ? {} : { before }) });
        newestFirst.push(...page.items);
        if (page.nextBefore === null) break;
        before = page.nextBefore;
      }
      const stored = newestFirst.reverse().filter((message) => wanted === null || wanted.has(message.type));
      if (stored.length > 0) chosen.push({ jid: chat.jid, stored });
    }
    return chosen;
  }

  /**
   * Each chat active in the window, with its newest messages there (at most
   * RECENT_PER_CHAT_MAX), as `read` takes them: whole rows to render, or
   * only what a cursor keeps (chatRefs), which reads no words.
   */
  private async recentRows<T extends MessageRefRow>(
    hours: number,
    filter: Exclude<ChatFilter, "archived">,
    types: MessageType[] | undefined,
    read: (db: AccountDb, jid: string, page: { limit: number; since: number; before?: number }) => Page<T>
  ): Promise<Array<{ jid: string; stored: T[] }>> {
    const cutoff = Date.now() - hours * 3_600_000;
    const active = await this.prepareRecentActive(cutoff);
    const eligible = active.filter((chat) => chat.kind !== "status" && !isNoiseJid(chat.jid) && this.views.matchesChatFilter(chat, filter));
    return this.collectRecentRows(eligible, cutoff, types, read);
  }

  searchMessages(
    query: string,
    chatId: string | undefined,
    limit: number,
    opts: SearchOptions = {}
  ): Promise<SearchAnswer> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      limit = pageLimit(limit);
      const db = this.storage.db;
      const scope = chatId === undefined ? undefined : this.identity.resolveId(chatId);
      const scopes = opts.chatIds !== undefined && opts.chatIds.length > 0 ? opts.chatIds.map((id) => this.identity.resolveId(id)) : undefined;
      const scoped = scope !== undefined || scopes !== undefined;
      const from = this.identity.senderFilter(opts.from);
      const filter = {
        ...(scopes !== undefined ? { chats: scopes } : scope === undefined ? {} : { chat: scope }),
        ...(from === undefined ? {} : { from }),
        ...(opts.tag === undefined ? {} : { tag: normalizeTag(opts.tag) }),
        ...(opts.sinceMs === undefined ? {} : { since: opts.sinceMs }),
        ...(opts.untilMs === undefined ? {} : { until: opts.untilMs }),
      };
      const people = !scoped ? this.identity.privateScope(opts.private) : null;
      // from naming one of them asks for what they wrote; a quote of anyone else kept #private still loses its words.
      const author = people !== null && from !== undefined && people.names(from) ? from : undefined;
      const noCatchup = !scoped && from === undefined && opts.tag === undefined ? this.identity.noCatchupScope(opts.noCatchup, query) : null;
      const found: StoredMessage[] = [];
      let privateOmitted = 0;
      let noCatchupOmitted = 0;
      const noCatchupChatIds = new Set<number>();
      let capped: number | null = null;
      let examined = 0;
      const matchLiteral = opts.literal === undefined ? null : literalMatcher(opts.literal);
      const start = opts.before === undefined ? undefined : db.messages.get(opts.before, { light: true })?.id;
      if (opts.before !== undefined && start === undefined) throw new WazapError("MESSAGE_NOT_FOUND", "The search cursor message is no longer available.");
      for (let before: number | undefined = start; found.length < limit; ) {
        const batch = matchLiteral !== null || (people !== null && author === undefined) || noCatchup !== null ? Math.max(limit, SEARCH_FILTER_BATCH) : limit;
        const page = db.search.text({ query, limit: Math.min(batch, SEARCH_FILTER_SCAN - examined), ...filter, ...(before === undefined ? {} : { before }) });
        for (const message of page.items) {
          examined++;
          if (matchLiteral !== null && !matchLiteral(`${message.text ?? ""}\n${message.transcript ?? ""}\n${message.ocrText ?? ""}\n${message.docText ?? ""}\n${message.mapText ?? ""}`)) continue;
          // The status feed is not a chat: a story never answers a search.
          if (message.chatJid === STATUS_JID) continue;
          // Nor does someone kept #private, unless the call names them: counted, never an entry without its words.
          if (author === undefined && people?.message(message)) {
            privateOmitted++;
            continue;
          }
          // Direct chats tagged #no-catchup (bots, assistants) stay out of broad searches unless named.
          if (noCatchup?.message(message)) {
            noCatchupOmitted++;
            noCatchupChatIds.add(message.chatId);
            continue;
          }
          found.push(message);
          if (found.length >= limit) break;
        }
        // A page the scan limit stopped is the last one: another would scan as much again, and the answer says where it stopped.
        if (page.scanCapped) {
          if (found.length < limit) capped = page.nextBefore;
          break;
        }
        if (page.nextBefore === null) break;
        if (examined >= SEARCH_FILTER_SCAN && found.length < limit) { capped = page.nextBefore; break; }
        before = page.nextBefore;
      }
      const views = this.views.viewsOfStored(found).map((view, i) => withMapText(view, found[i]!));
      const answer: SearchAnswer = this.host.synced(people === null ? views : views.map((view) => withoutPrivateQuote(view, people, author)));
      if (opts.includeContext && !opts.deferContext) {
        const top = found.slice(0, CONTEXT_SHOWN);
        const rows = new Map(top.map((message) => [message.id, contextRows(db, message, opts, people, author)]));
        answer.contexts = renderContexts(top, rows, this.views, people, author, query, laterOf(db, top, rows, opts, people, author));
      }
      if (capped !== null) answer.scanCapped = { searchedBackTo: isoWithOffset(secondOfId(capped) * 1000) };
      if (privateOmitted > 0) answer.privateOmitted = privateOmitted;
      if (noCatchupOmitted > 0) {
        answer.noCatchupOmitted = noCatchupOmitted;
        const names = noCatchup?.namesFor(noCatchupChatIds) ?? [];
        if (names.length > 0) answer.noCatchupNames = names;
      }
      return answer;
    });
  }

  /** No await: privacy, visibility and returned words share the same final snapshot. */
  refreshSearch(messages: readonly SearchSource[], chatId: string | undefined, opts: SearchOptions, query: string): SearchRefresh {
    this.host.ensureConnected();
    const db = this.storage.db;
    const scoped = chatId !== undefined || (opts.chatIds !== undefined && opts.chatIds.length > 0);
    const people = !scoped ? this.identity.privateScope(opts.private) : null;
    const from = this.identity.senderFilter(opts.from);
    const author = people !== null && from !== undefined && people.names(from) ? from : undefined;
    const noCatchup = !scoped && from === undefined && opts.tag === undefined ? this.identity.noCatchupScope(opts.noCatchup, query) : null;
    const stored: StoredMessage[] = [];
    const rows: SearchRefresh["rows"] = [];
    const sources = new Map<number, SearchSource>();
    for (const source of messages) {
      const message = db.messages.get(source.message_id);
      if (message === null || message.chatJid === STATUS_JID
        || (author === undefined && people?.message(message))
        || noCatchup?.message(message)
        || message.ts < (opts.sinceMs ?? 0) || message.ts > (opts.untilMs ?? Number.MAX_SAFE_INTEGER)) continue;
      stored.push(message);
      sources.set(message.id, source);
    }
    const lookups = this.views.viewLookups(stored);
    const unchanged: StoredMessage[] = [];
    for (const message of stored) {
      const source = sources.get(message.id)!;
      // Only the top hit can promote an otherwise unrelated reply. A
      // retracted or changed anchor takes that reply out of the ranking.
      if (source.matched === "context" && rows[0]?.source_id !== messages[0]?.message_id) continue;
      const fresh = withMapText(this.views.viewOfStored(message, lookups), message);
      // An edit has invalidated the rank: leave it for a fresh search rather
      // than attaching yesterday's semantic score to today's words.
      if (fresh.text !== source.text || fresh.transcript !== source.transcript || fresh.ocr_text !== source.ocr_text || fresh.doc_text !== source.doc_text || fresh.map_text !== source.map_text) continue;
      unchanged.push(message);
      rows.push({ source_id: source.message_id, message: people === null ? fresh : withoutPrivateQuote(fresh, people, author) });
    }
    let contexts: SearchRefresh["contexts"];
    if (opts.includeContext) {
      const windows = new Map(unchanged.slice(0, CONTEXT_SHOWN).map((m) => [m.id, contextRows(db, m, opts, people, author)]));
      contexts = renderContexts(unchanged, windows, this.views, people, author, query, laterOf(db, unchanged, windows, opts, people, author));
    }
    return { rows, dropped: messages.length - rows.length, ...(contexts === undefined ? {} : { contexts }) };
  }

  /**
   * What a search by words ran across: every visible message of the account (or
   * of the chat) inside the time filters, the status feed left out. Null when
   * the database cannot say; a coverage miss never takes a search down.
   */
  searchCoverage(chatId: string | undefined, opts: { sinceMs?: number; untilMs?: number; tag?: string; chatIds?: readonly string[] } = {}): SearchCoverage | null {
    try {
      const db = this.storage.readyDb();
      if (db === null) return null;
      const scope = chatId === undefined ? undefined : this.identity.resolveId(chatId);
      const scopes = opts.chatIds !== undefined && opts.chatIds.length > 0 ? opts.chatIds.map((id) => this.identity.resolveId(id)) : undefined;
      const cov = db.search.coverage({
        excludeKinds: ["status"],
        ...(scopes !== undefined ? { chats: scopes } : scope === undefined ? {} : { chat: scope }),
        ...(opts.tag === undefined ? {} : { tag: normalizeTag(opts.tag) }),
        ...(opts.sinceMs === undefined ? {} : { since: opts.sinceMs }),
        ...(opts.untilMs === undefined ? {} : { until: opts.untilMs }),
      });
      return {
        searched: cov.messages,
        chats: cov.chats,
        oldest_at: cov.oldestTs === null ? null : isoWithOffset(cov.oldestTs),
        newest_at: cov.newestTs === null ? null : isoWithOffset(cov.newestTs),
        per_chat_cap: null,
      };
    } catch {
      return null;
    }
  }

  getMessage(messageId: string): Promise<MessageView> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      const stored = this.views.storedOrThrow(messageId);
      const raw = this.views.rawOf(stored);
      const view = withMapText(this.views.viewOfStored(stored, undefined, raw), stored);
      return raw === null ? view : { ...view, ...fullMessageDetails(raw) };
    });
  }

  draftContext(chatJid: string, options: { recent: boolean; private?: PrivateRule }): DraftContext | null {
    return draftContextFor(this.storage.db, chatJid, { recent: options.recent, others: options.private?.others, senderName: (jid) => this.identity.displayName(jid) });
  }

  /** send_message's style check on a text draft; null when the chat gives too little to judge or the database is not ready. */
  styleCheck(chatJid: string, text: string, options: { private?: PrivateRule } = {}): StyleCheck | null {
    const db = this.storage.readyDb();
    return db === null ? null : styleCheckFor(db, chatJid, text, { others: options.private?.others });
  }

  /** The stories of the last `hours`, newest first, each with its author as the sender. */
  getStories(hours: number, opts: { private?: PrivateRule } = {}): Promise<Synced<MessageView[]>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      const cutoff = Math.max(Date.now() - hours * 3_600_000, Date.now() - STORY_TTL_MS);
      const stories: StoredMessage[] = [];
      for (let before: number | undefined; ; ) {
        const page = this.storage.db.messages.chatPage(STATUS_JID, { limit: 200, ...(before === undefined ? {} : { before }) });
        const fresh = page.items.filter((message) => message.ts >= cutoff);
        stories.push(...fresh);
        if (fresh.length < page.items.length || page.nextBefore === null) break;
        before = page.nextBefore;
      }
      await this.identity.learnLidPhones(stories.flatMap((story) => (story.senderJid === null ? [] : [story.senderJid])));
      const views = this.views.viewsOfStored(stories);
      const people = this.identity.privateScope(opts.private);
      // Stories are never asked for by name: a #private person's keep who, when and what kind.
      return this.host.synced(people === null ? views : views.map((view, i) => (people.message(stories[i]!) ? withoutWords(view) : view)));
    });
  }

  /**
   * Chats where the last word is theirs and it asks for something: a question
   * mark, a request word, or a voice note nobody has heard yet. A closing
   * "ok, mersi" is not an ask, so the chat is left out. Groups count only when
   * the account was @-mentioned or replied to after its own last message.
   * People first, then the oldest wait first.
   */
  getUnanswered(minAgeHours: number, maxAgeHours: number, limit: number, opts: { private?: PrivateRule } = {}): Promise<Synced<UnansweredChat[]>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      await this.host.foldsSettled();
      const now = Date.now();
      const cutoff = now - minAgeHours * 3_600_000;
      const horizon = now - maxAgeHours * 3_600_000;
      const db = this.storage.db;
      const candidates: Array<{ jid: string; ask: StoredMessage; theirsCount: number; group: boolean; waitingSince: string }> = [];
      const people = this.identity.privateScope(opts.private ?? { others: [] });
      // The database narrows to chats whose newest word is theirs inside the
      // horizon and that no handled mark still covers; the ask is judged here.
      for (let after: { lastTs: number; id: number } | undefined; ; ) {
        const page = db.messages.waiting({ since: horizon, until: now, limit: 200, kinds: WAITING_KINDS, ...(after === undefined ? {} : { after }) });
        for (const { chat, handled } of page.items) {
          const jid = chat.jid;
          if (isNoiseJid(jid)) continue;
          const open = this.openAsk(jid);
          if (!open) continue;
          const { ask, theirs } = open;
          if (handled?.askSid === ask.sid) continue;
          if (ask.ts > cutoff || ask.ts < horizon) continue;
          candidates.push({ jid, ask, theirsCount: theirs.length, group: isGroupId(jid), waitingSince: isoWithOffset(ask.ts) });
        }
        if (page.next === null) break;
        after = page.next;
      }
      candidates.sort((a, b) => {
        if (a.group !== b.group) return a.group ? 1 : -1;
        return a.waitingSince.localeCompare(b.waitingSince);
      });
      const shown = candidates.slice(0, limit);
      const lookups = shown.length > 0 ? this.views.viewLookups(shown.map((c) => c.ask)) : undefined;
      const found: UnansweredChat[] = shown.map(({ jid, ask, theirsCount, group, waitingSince }) => {
        const note = this.identity.noteFor(jid);
        const view = this.views.viewOfStored(ask, lookups);
        return {
          chat_id: jid,
          name: this.identity.displayName(jid),
          type: group ? "group" : "individual",
          ask:
            people === null
              ? view
              : people.names(jid) || people.names(ask.senderJid ?? "")
                ? withoutWords(view)
                : withoutPrivateQuote(view, people),
          messages_since_you: theirsCount,
          business: !group && Boolean(db.identity.contact(jid)?.verifiedName),
          ...(note && !people?.names(jid) ? { note } : {}),
          waiting_since: waitingSince,
          age: formatAge(ask.ts, now),
        };
      });
      return this.host.synced(found);
    });
  }

  /**
   * The ask still open in a chat: their messages after the user's last one,
   * and among them the newest that asks for something. In a group only a
   * message addressed to the user counts.
   */
  private openAsk(jid: string): { ask: StoredMessage; theirs: StoredMessage[] } | null {
    const tail = this.storage.db.messages.chatPage(jid, { limit: UNANSWERED_SCAN }).items;
    const theirs: StoredMessage[] = [];
    for (const message of tail) {
      if (message.fromMe) break;
      if (message.type === "system") continue;
      theirs.unshift(message);
    }
    if (theirs.length === 0) return null;
    const group = isGroupId(jid);
    if (!group && closesAsk(this.views.viewTextOf(theirs[theirs.length - 1]!))) return null;
    const ask = [...theirs].reverse().find((message) => {
      const raw = this.views.rawOf(message);
      if (group && (raw === null || !this.addressesMe(raw))) return false;
      return this.readsAsAsk(message, raw);
    });
    return ask ? { ask, theirs } : null;
  }

  // ---- catch_up (F2-2): this account's side; the digest is src/catchup.ts ----

  /**
   * The account's catch-up entries over a window. It reads what the database
   * holds whether or not the socket is up, and says which: a digest of a
   * disconnected account is reported as such, not as "nothing new". An account
   * never linked has nothing to read.
   */
  catchUpScan(request: CatchupScanRequest): Promise<CatchupScan> {
    return this.host.guarded(async () => {
      if (this.host.status() === "not_linked" || this.host.status() === "linking") this.host.ensureConnected();
      await this.host.foldsSettled();
      return scanCatchup(this.storage.db, this.catchupHost(), request, { id: this.accountRecord.id, name: this.accountRecord.name });
    });
  }

  /** Renumbers what another account's #private tags moved, here (see AccountDb messages.syncPrivateChanges); skipped while the database is not ready. */
  reconcilePrivate(others: readonly string[]): Promise<void> {
    return this.host.guarded(async () => this.storage.readyDb()?.messages.syncPrivateChanges(others));
  }

  catchUpTags(): Promise<CatchupTagJids> {
    return this.host.guarded(async () => taggedJids(this.storage.db));
  }

  catchUpQuotes(ids: number[]): Promise<CatchupQuote[]> {
    return this.host.guarded(async () => quotesOf(this.storage.db, ids));
  }

  catchUpAdvance(client: string, window: CatchupWindow): Promise<{ advanced: boolean }> {
    return this.host.guarded(async () => ({
      advanced: this.storage.db.catchup.advance(client, window.untilSeq, {
        at: window.at,
        expectedThroughSeq: window.expected,
        // What the window read from: the mark, or a time when it read by time (a first run, a mark too old).
        from: { seq: window.afterSeq < 0 ? (window.basis === "first_run" ? null : -1) : window.afterSeq, at: window.sinceAt },
      }).advanced,
    }));
  }

  private catchupHost(): CatchupHost {
    return {
      now: () => Date.now(),
      ownJid: () => this.identity.ownJid(),
      nameOf: (jid) => this.identity.displayName(jid),
      noteOf: (jid) => this.identity.noteFor(jid),
      tagsOf: (jid) => this.identity.tagsFor(jid),
      isNoise: (jid) => isNoiseJid(jid),
      leftGroup: (chat) => {
        try {
          return chat.proto !== null && leftGroup(chat.proto);
        } catch {
          return false;
        }
      },
      // Names only: the lid table is a lookup, and group metadata is fetched for
      // at most a dozen groups, within a second, and only while connected — a
      // fetch that cannot run would mark the group unreadable for good.
      prepareNames: async (groups, people) => {
        await this.identity.learnLidPhones(people);
        if (this.host.status() !== "connected") return;
        const unknown = groups.filter((jid) => !this.groups.groupCache.has(jid) && !this.groups.unreadableGroups.has(jid)).slice(0, GROUP_META_MAX);
        if (unknown.length === 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(unknown.map((jid) => this.groups.learnParticipants(jid))),
          new Promise<void>((done) => {
            timer = setTimeout(done, GROUP_META_MS);
          }),
        ]);
        clearTimeout(timer);
      },
      connection: () => ({
        status: this.host.status(),
        since: isoWithOffset(this.host.statusSince()),
        sync: this.host.syncState(),
        mentionsIndexing: this.storage.readyDb()?.messages.flagsBackfillPending() ?? false,
      }),
    };
  }

  // ---- end catch_up -------------------------------------------------------------

  /**
   * "I dealt with that outside WhatsApp." The open ask is remembered as
   * handled, so it leaves the waiting list; the next message from them
   * makes a new ask and the chat comes back.
   */
  markHandled(chatId: string): Promise<HandledResult> {
    return this.host.guarded(async () => {
      const jid = this.identity.resolveId(chatId);
      const db = this.storage.db;
      const open = db.identity.chatMeta(jid) === null ? null : this.openAsk(jid);
      const last = db.messages.chatPage(jid, { limit: 1 }).items[0] ?? null;
      const ask = open?.ask ?? (last && !last.fromMe ? last : null);
      if (ask) db.identity.markHandled(jid, ask.sid);
      return {
        chat_id: jid,
        name: this.identity.displayName(jid),
        ask_id: ask?.sid ?? null,
        ask_text: ask ? this.views.viewTextOf(ask) : null,
      };
    });
  }

  private readsAsAsk(message: StoredMessage, raw: WAMessage | null): boolean {
    if (message.type === "call") return false;
    // A voice note nobody has heard is an ask until proven otherwise.
    if (message.type === "voice" && message.transcript === null) return true;
    return wordsAsk(raw === null ? this.views.viewTextOf(message) : viewText(raw, this.voice.transcriptOf(message)));
  }

  /** A group message that @-mentions the linked account or replies to one of its messages. */
  addressesMe(raw: WAMessage): boolean {
    if (mentionedJids(raw).some((jid) => this.identity.isMe(jid))) return true;
    const quoted = quotedSenderJid(raw);
    return quoted !== undefined && this.identity.isMe(quoted);
  }
}
