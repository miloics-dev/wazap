/**
 * Substring search, newest first. A query of three or more characters goes
 * through the trigram index (case- and diacritic-insensitive, so "SEDINT"
 * finds "ședință"); a shorter one cannot, and walks recent messages instead.
 * Both stop after a bounded number of candidates and say so, because "no
 * hit within the cap" is not "no such message".
 */
import { sqlLimit, type Connection } from "./connection.js";
import { idLowerBound, idUpperBound } from "./ids.js";
import type { Identity } from "./identity.js";
import { foldedMatcher, foldSearchText, rarestSourcesOf } from "./fold.js";
import { chatCondition, type Messages } from "./messages.js";
import type { SQLInputValue } from "./sqlite.js";
import type { ChatKind, MessageFilter, SearchCoverage, TextSearchInput, TextSearchResult } from "./types.js";

/**
 * Messages the short-query scan matches in JavaScript before it stops and
 * reports scanCapped: about 40 ms at 100k messages, where 50k took 93 ms.
 */
export const DEFAULT_SCAN_CAP = 20_000;
/** FTS candidates the trigram path examines before it stops; each costs a fraction of a scanned row. */
export const DEFAULT_TRIGRAM_CAP = 50_000;
const FTS_BATCH = 256;
const MIN_TRIGRAM_CHARS = 3;
const SCOPED_SCAN_MAX = 4_096;
const NO_UPPER_BOUND = Number.MAX_SAFE_INTEGER;

export { foldText } from "./fold.js";

/** A filter turned into ids and one SQL condition over `m` and its chat `c`; null when it can match nothing. */
export interface ResolvedFilter {
  lower: number;
  upper: number;
  where: string;
  params: SQLInputValue[];
  /** Whether the filter needs more than an id range; a pure range lets the vector scan skip the join. */
  narrowsRows: boolean;
  chatSize?: number;
  since?: number;
  until?: number;
}

export function ftsPhrase(text: string): string {
  return `"${text.replace(/"/g, '""')}"`;
}

/** Chat row ids a lexical scan skips without spending its candidate budget on them. */
export interface ExcludeChats {
  chatIds: ReadonlySet<number>;
  /** Populated with matching message ids that were skipped, when supplied. */
  excludedIds?: Set<number>;
  /** Populated with chat row ids of skipped matches, when supplied. */
  excludedChatIds?: Set<number>;
}

export class Search {
  constructor(
    private readonly c: Connection,
    private readonly identity: Identity,
    private readonly messages: Messages
  ) {}

  resolveFilter(filter: MessageFilter): ResolvedFilter | null {
    const conditions = ["m.deleted_at IS NULL", "(m.expires_at IS NULL OR m.expires_at > ?+0)", "m.ts > coalesce(c.cleared_through_ts, 0)"];
    const params: SQLInputValue[] = [this.c.now()];
    let narrowsRows = false;
    let chatSize: number | undefined;
    if (filter.chat !== undefined || (filter.chats !== undefined && filter.chats.length > 0)) {
      const requested = filter.chats !== undefined && filter.chats.length > 0 ? filter.chats : [filter.chat!];
      const idSet = new Set<number>();
      for (const jid of requested) {
        const chat = this.identity.chatMeta(jid);
        if (chat === null) continue;
        for (const id of this.identity.chatIdsOf(chat)) idSet.add(id);
      }
      if (idSet.size === 0) return null;
      const chatIds = [...idSet];
      const inChat = chatCondition(chatIds);
      if (filter.from === undefined) {
        chatSize =
          chatIds.length === 1
            ? (this.c.get<{ n: number }>("SELECT visible AS n FROM chats WHERE id = ?+0", chatIds[0]!)?.n ?? 0)
            : this.c.get<{ n: number }>(
                "SELECT coalesce(sum(visible), 0) AS n FROM chats WHERE id IN (SELECT value FROM json_each(?))",
                JSON.stringify(chatIds)
              )!.n;
      }
      conditions.push(inChat.sql);
      params.push(...inChat.params);
      narrowsRows = true;
    }
    if (filter.from !== undefined) {
      if (filter.from === "me") {
        conditions.push("m.from_me = 1");
      } else {
        const contactIds = this.identity.contactIdsOf(filter.from);
        if (contactIds.length === 0) return null;
        if (contactIds.length === 1) {
          conditions.push("m.sender_id = ?+0");
          params.push(contactIds[0]!);
        } else {
          conditions.push("m.sender_id IN (SELECT value FROM json_each(?))");
          params.push(JSON.stringify(contactIds));
        }
      }
      narrowsRows = true;
    }
    if (filter.tag !== undefined) {
      const ids = this.identity.chatIdsTagged(filter.tag);
      if (ids.length === 0) return null;
      const tagged = chatCondition(ids);
      conditions.push(tagged.sql);
      params.push(...tagged.params);
      narrowsRows = true;
    }
    if (filter.since !== undefined) {
      conditions.push("m.ts >= ?+0");
      params.push(filter.since);
    }
    if (filter.until !== undefined) {
      conditions.push("m.ts <= ?+0");
      params.push(filter.until);
    }
    const lower = filter.since === undefined ? 0 : idLowerBound(filter.since);
    const upper = filter.until === undefined ? NO_UPPER_BOUND : idUpperBound(filter.until);
    if (upper <= lower) return null;
    return {
      lower,
      upper,
      where: conditions.join(" AND "),
      params,
      narrowsRows,
      ...(chatSize === undefined ? {} : { chatSize }),
      ...(filter.since === undefined ? {} : { since: filter.since }),
      ...(filter.until === undefined ? {} : { until: filter.until }),
    };
  }

  /**
   * What a search over `filter` runs across: how many visible messages, in how
   * many chats, from when to when, leaving out the kinds of chat named. Without
   * a time, sender or tag filter the counts are the ones the triggers keep on each
   * chat (less the few expired messages the sweep has not reached), and the
   * bounds are read off the primary key: no pass over the rows. With one, it
   * is one pass over the filtered rows. `exact` forces that pass, for checks.
   */
  coverage(filter: MessageFilter & { excludeKinds?: readonly ChatKind[]; exact?: boolean }): SearchCoverage {
    if (filter.exact !== true && filter.chats === undefined && filter.since === undefined && filter.until === undefined && filter.from === undefined && filter.tag === undefined) {
      return this.keptCoverage(filter.chat, filter.excludeKinds ?? []);
    }
    const resolved = this.resolveFilter(filter);
    const empty = { messages: 0, chats: 0, oldestTs: null, newestTs: null };
    if (resolved === null) return empty;
    const excluded = filter.excludeKinds ?? [];
    const kinds = excluded.length === 0 ? "" : "AND c.kind NOT IN (SELECT value FROM json_each(?))";
    const row = this.c.get<{ n: number; chats: number; oldest: number | null; newest: number | null }>(
      `SELECT count(*) AS n, count(DISTINCT coalesce(c.merged_into, c.id)) AS chats, min(m.ts) AS oldest, max(m.ts) AS newest
       FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
       WHERE m.id >= ? AND m.id < ? AND ${resolved.where} ${kinds}`,
      resolved.lower,
      resolved.upper,
      ...resolved.params,
      ...(excluded.length === 0 ? [] : [JSON.stringify(excluded)])
    );
    if (row === undefined || row.n === 0) return empty;
    return { messages: row.n, chats: row.chats, oldestTs: row.oldest, newestTs: row.newest };
  }

  private keptCoverage(chatJid: string | undefined, excluded: readonly ChatKind[]): SearchCoverage {
    const empty = { messages: 0, chats: 0, oldestTs: null, newestTs: null };
    let ids: number[] | null = null;
    if (chatJid !== undefined) {
      const chat = this.identity.chat(chatJid);
      if (chat === null || excluded.includes(chat.kind)) return empty;
      ids = this.identity.chatIdsOf(chat);
    }
    const scope =
      ids === null
        ? { sql: excluded.length === 0 ? "1" : "c.kind NOT IN (SELECT value FROM json_each(?))", params: excluded.length === 0 ? [] : [JSON.stringify(excluded)] }
        : { sql: "c.id IN (SELECT value FROM json_each(?))", params: [JSON.stringify(ids)] };
    const now = this.c.now();
    // Expired messages the sweep has not tombstoned yet still count on their chat; reads already hide them.
    const expired = new Map(
      this.c
        .all<{ chat: number; n: number }>(
          `SELECT m.chat_id AS chat, count(*) AS n FROM messages m INDEXED BY messages_expiry CROSS JOIN chats c ON c.id = m.chat_id
           WHERE m.expires_at IS NOT NULL AND m.deleted_at IS NULL AND m.expires_at <= ? AND m.ts > coalesce(c.cleared_through_ts, 0)
           GROUP BY m.chat_id`,
          now
        )
        .map((row) => [row.chat, row.n])
    );
    let messages = 0;
    const canonical = new Set<number>();
    for (const row of this.c.all<{ id: number; family: number; visible: number }>(
      `SELECT c.id, coalesce(c.merged_into, c.id) AS family, c.visible FROM chats c WHERE c.visible > 0 AND ${scope.sql}`,
      ...scope.params
    )) {
      const visible = row.visible - (expired.get(row.id) ?? 0);
      if (visible <= 0) continue;
      messages += visible;
      canonical.add(row.family);
    }
    if (messages === 0) return empty;
    // One chat walks its own index from either end; the account walks the primary key.
    const edgeOf = (where: string, params: SQLInputValue[], order: "ASC" | "DESC"): number | null =>
      this.c.get<{ ts: number }>(
        `SELECT m.ts FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
         WHERE ${where} AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?) AND m.ts > coalesce(c.cleared_through_ts, 0)
         ORDER BY m.id ${order} LIMIT 1`,
        ...params,
        now
      )?.ts ?? null;
    const edge = (order: "ASC" | "DESC"): number | null => {
      if (ids === null) return edgeOf(scope.sql, scope.params, order);
      const found = ids.map((id) => edgeOf("m.chat_id = ?", [id], order)).filter((ts): ts is number => ts !== null);
      if (found.length === 0) return null;
      return order === "ASC" ? Math.min(...found) : Math.max(...found);
    };
    return { messages, chats: canonical.size, oldestTs: edge("ASC"), newestTs: edge("DESC") };
  }

  text(input: TextSearchInput): TextSearchResult {
    const limit = Math.min(1_000, Math.max(1, Math.floor(input.limit)));
    const query = input.query.trim();
    const mode = [...query].length >= MIN_TRIGRAM_CHARS ? "trigram" : "scan";
    // A query of nothing but whitespace names nothing: it must not list every message.
    if (query === "") return { items: [], hasMore: false, nextBefore: null, mode, scanCapped: false };
    const cap = Math.max(1, Math.floor(input.scanCap ?? (mode === "trigram" ? DEFAULT_TRIGRAM_CAP : DEFAULT_SCAN_CAP)));
    const filter = this.resolveFilter(input);
    if (filter === null) return { items: [], hasMore: false, nextBefore: null, mode, scanCapped: false };
    const upper = Math.min(input.before ?? NO_UPPER_BOUND, filter.upper);
    const found = mode === "trigram" ? this.trigramIds(query, filter, upper, limit + 1, cap) : this.scanIds(query, filter, upper, limit + 1, cap);
    const hasMore = found.ids.length > limit;
    const ids = hasMore ? found.ids.slice(0, limit) : found.ids;
    const items = this.messages.byIds(ids);
    if (hasMore) return { items, hasMore, nextBefore: ids[ids.length - 1]!, mode, scanCapped: false };
    if (found.cappedAt !== null) return { items, hasMore: true, nextBefore: found.cappedAt, mode, scanCapped: true };
    return { items, hasMore: false, nextBefore: null, mode, scanCapped: false };
  }

  /**
   * Newest FTS matches in batches, each batch filtered against `messages`,
   * until `want` ids pass or `cap` candidates were examined. `cappedAt` is the
   * cursor to resume from when the cap stopped it.
   */
  trigramIds(
    match: string,
    filter: ResolvedFilter,
    upper: number,
    want: number,
    cap: number,
    matchExpression = ftsPhrase(match),
    exclude?: ExcludeChats
  ): { ids: number[]; cappedAt: number | null } {
    if (
      filter.chatSize !== undefined &&
      filter.chatSize <= SCOPED_SCAN_MAX &&
      matchExpression === ftsPhrase(match) &&
      [...foldSearchText(match)].length >= MIN_TRIGRAM_CHARS
    ) {
      return this.scanIds(match, filter, upper, want, cap, exclude);
    }
    const ids: number[] = [];
    let examined = 0;
    const omit = exclude !== undefined && exclude.chatIds.size > 0 ? exclude : undefined;
    // Keep one FTS5 cursor open across batches so SQLite does not restart the trigram merge every 256 rows.
    const iter = this.c
      .arrayStmt(
        `SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? AND rowid < ?+0 AND rowid >= ?+0
         ORDER BY rowid DESC LIMIT ${sqlLimit(cap + 1)}`
      )
      .iterate(matchExpression, upper, filter.lower) as IterableIterator<[number]>;
    const batch: number[] = [];
    const flush = (): boolean => {
      if (batch.length === 0) return false;
      if (omit === undefined) {
        const need = want - ids.length;
        const passing = this.c
          .arrayStmt(
            `SELECT m.id FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
             WHERE m.id IN (SELECT value FROM json_each(?)) AND ${filter.where}
             ORDER BY m.id DESC LIMIT ${sqlLimit(need)}`
          )
          .all(JSON.stringify(batch), ...filter.params) as unknown as [number][];
        for (let i = 0; i < passing.length; i++) ids.push(passing[i]![0]);
      } else {
        const passing = this.c
          .arrayStmt(
            `SELECT m.id, m.chat_id FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
             WHERE m.id IN (SELECT value FROM json_each(?)) AND ${filter.where}
             ORDER BY m.id DESC`
          )
          .all(JSON.stringify(batch), ...filter.params) as unknown as [number, number][];
        for (let i = 0; i < passing.length; i++) {
          const [id, chatId] = passing[i]!;
          if (omit.chatIds.has(chatId)) {
            omit.excludedIds?.add(id);
            omit.excludedChatIds?.add(chatId);
            continue;
          }
          ids.push(id);
          if (ids.length >= want) return true;
        }
      }
      return ids.length >= want;
    };

    let lastId = 0;
    try {
      for (;;) {
        const next = iter.next();
        if (next.done) {
          flush();
          return { ids, cappedAt: null };
        }
        const rowId = next.value[0];
        if (examined === cap) {
          // One extra row exists past `cap`: flush any remaining batch and report `cappedAt`.
          if (flush()) return { ids, cappedAt: null };
          return { ids, cappedAt: lastId };
        }
        batch.push(rowId);
        lastId = rowId;
        examined++;
        if (batch.length === FTS_BATCH) {
          if (flush()) return { ids, cappedAt: null };
          batch.length = 0;
        }
      }
    } finally {
      iter.return?.();
    }
  }

  /** The short-query path: recent messages newest first, matched in JavaScript, at most `cap` of them. */
  scanIds(
    query: string | readonly string[],
    filter: ResolvedFilter,
    upper: number,
    want: number,
    cap: number,
    exclude?: ExcludeChats
  ): { ids: number[]; cappedAt: number | null } {
    const terms = (typeof query === "string" ? [query] : query)
      .map((term) => foldSearchText(term))
      .filter((folded) => folded.length > 0);
    if (terms.length === 0) return { ids: [], cappedAt: null };
    const matchers = terms.map((folded) => foldedMatcher(folded));
    const matches =
      matchers.length === 1
        ? matchers[0]!
        : (value: string): boolean => {
            for (let i = 0; i < matchers.length; i++) if (matchers[i]!(value)) return true;
            return false;
          };
    const ids: number[] = [];
    const omit = exclude !== undefined && exclude.chatIds.size > 0 ? exclude : undefined;

    // Sound SQL `instr()` prefilter when all query terms have a small set of source chars for their rarest code point.
    let sqlHints: string[] | null = [];
    const seenHints = new Set<string>();
    for (const term of terms) {
      const sources = rarestSourcesOf(term, 4);
      if (sources === null) {
        sqlHints = null;
        break;
      }
      for (const s of sources) {
        if (!seenHints.has(s)) {
          seenHints.add(s);
          sqlHints.push(s);
        }
      }
      if (sqlHints.length > 4) {
        sqlHints = null;
        break;
      }
    }

    if (sqlHints !== null && sqlHints.length > 0) {
      const hintParts: string[] = [];
      const hintParams: string[] = [];
      for (const h of sqlHints) {
        hintParts.push("instr(m.text, ?||'') > 0 OR instr(m.transcript, ?||'') > 0 OR instr(m.ocr_text, ?||'') > 0 OR instr(m.doc_text, ?||'') > 0 OR instr(m.map_text, ?||'') > 0");
        hintParams.push(h, h, h, h, h);
      }
      const prefilterSql = hintParts.join(" OR ");
      let cursor = upper;
      let examined = 0;
      let chunkSize = Math.min(cap, 1024);
      while (examined < cap) {
        const take = Math.min(chunkSize, cap - examined);
        const bound = this.c.get<{ id: number }>(
          `SELECT m.id FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
           WHERE m.id < ?+0 AND m.id >= ?+0 AND ${filter.where}
           ORDER BY m.id DESC LIMIT 1 OFFSET ${sqlLimit(take - 1)}`,
          cursor,
          filter.lower,
          ...filter.params
        );
        const chunkLower = bound !== undefined ? bound.id : filter.lower;
        const rows = this.c
          .arrayStmt(
            `SELECT m.id, m.chat_id, m.text, m.transcript, m.ocr_text, m.doc_text, m.map_text
             FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
             WHERE m.id < ?+0 AND m.id >= ?+0 AND ${filter.where} AND (${prefilterSql})
             ORDER BY m.id DESC`
          )
          .iterate(cursor, chunkLower, ...filter.params, ...hintParams) as IterableIterator<
          [number, number, string | null, string | null, string | null, string | null, string | null]
        >;
        try {
          for (const row of rows) {
            const [id, chatId, text, transcript, ocrText, docText, mapText] = row;
            if (
              (text !== null && matches(text)) ||
              (transcript !== null && matches(transcript)) ||
              (ocrText !== null && ocrText !== "" && matches(ocrText)) ||
              (mapText !== null && matches(mapText)) ||
              (docText !== null && docText !== "" && matches(docText))
            ) {
              if (omit?.chatIds.has(chatId)) {
                omit.excludedIds?.add(id);
                omit.excludedChatIds?.add(chatId);
              } else {
                ids.push(id);
                if (ids.length >= want) return { ids, cappedAt: null };
              }
            }
          }
        } finally {
          rows.return?.();
        }
        if (bound === undefined) return { ids, cappedAt: null };
        examined += take;
        if (examined >= cap) return { ids, cappedAt: bound.id };
        cursor = bound.id;
        chunkSize = cap - examined;
      }
      return { ids, cappedAt: null };
    }

    let examined = 0;
    const rows = this.c
      .arrayStmt(
        `SELECT m.id, m.chat_id, m.text, m.transcript, m.ocr_text, m.doc_text, m.map_text FROM messages m CROSS JOIN chats c ON c.id = m.chat_id
         WHERE m.id < ?+0 AND m.id >= ?+0 AND ${filter.where} ORDER BY m.id DESC`
      )
      .iterate(upper, filter.lower, ...filter.params) as IterableIterator<
      [number, number, string | null, string | null, string | null, string | null, string | null]
    >;
    try {
      for (const row of rows) {
        const [id, chatId, text, transcript, ocrText, docText, mapText] = row;
        examined++;
        if (
          (text !== null && matches(text)) ||
          (transcript !== null && matches(transcript)) ||
          (ocrText !== null && ocrText !== "" && matches(ocrText)) ||
          (mapText !== null && matches(mapText)) ||
          (docText !== null && docText !== "" && matches(docText))
        ) {
          if (omit?.chatIds.has(chatId)) {
            omit.excludedIds?.add(id);
            omit.excludedChatIds?.add(chatId);
          } else {
            ids.push(id);
            if (ids.length >= want) return { ids, cappedAt: null };
          }
        }
        if (examined >= cap) return { ids, cappedAt: id };
      }
    } finally {
      rows.return?.();
    }
    return { ids, cappedAt: null };
  }
}
