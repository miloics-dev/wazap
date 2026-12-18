/**
 * Semantic recall for one account: search by words and meaning at once, the
 * feed that embeds what the database holds, the embedding sidecar, and what
 * get_status says about the index. Part of WhatsAppService (src/whatsapp.ts),
 * which lends the database and its guards through RecallHost.
 */

import type { Config } from "../config.js";
import { type AccountDb, type HybridHit, type StoredMessage } from "../db/index.js";
import { asWazapError, WazapError } from "../errors.js";
import { STATUS_JID } from "../ids.js";
import { log, logError } from "../logger.js";
import { searchableText } from "../messages.js";
import { normalizeTag, withoutPrivateQuote } from "../private-contacts.js";
import { CHAT_SLOT_CAP, diversify } from "../recall/variety.js";
import {
  EMBED_MODELS,
  EmbedEngine,
  EmbedFeed,
  embedReady,
  RECALL_TEXT_CAP,
  readRecallSettings,
  type RecallSettings,
  type RecallStatus,
} from "../recall/index.js";
import type { TranscriptRecord } from "../transcribe/index.js";
import {
  contentTokens,
  MEANING_FAILURES,
  simplifyQuestion,
  type RankedSearchAnswer,
  type RankedSearchOptions,
} from "../search-query.js";
import type { RecallAnswer, RecallHit, SearchContext, Synced } from "../wa-types.js";
import type { AccountIdentity } from "./identity.js";
import { pageLimit } from "./util.js";
import { withMapText, type MessageViews } from "./views.js";
import {
  CONTEXT_CANDIDATES,
  CONTEXT_SHOWN,
  contextRows,
  extractPersonBoost,
  followUp,
  hasNamedEvidence,
  laterOf,
  renderContexts,
  scoreAndFilterContexts,
} from "./search-context.js";

/** Hybrid hits recall ranks for variety before it cuts the list to the limit. */
const RECALL_RERANK_WINDOW = 100;
/** Person-scoped semantic boost hits merged per broad query naming a known contact. */
const PERSON_BOOST_LIMIT = 15;

/** A match found by meaning loses half its way down to 70% each month: recency orders close matches, never buries a clearly closer old one. */
const RECALL_RECENCY_HALF_LIFE_MS = 30 * 86_400_000;

/** How long a search waits for its query's embedding (a sidecar starting cold takes longer) before it answers by words. */
const RECALL_QUERY_WAIT_MS = 1_500;

/** How long the recall status reuses its count of stored vectors. */
const VECTOR_COUNT_TTL_MS = 10_000;

/** Query embeddings kept, newest last: the next page of a search, or the same question again, skips the model. */
const QUERY_VECTORS_KEPT = 32;

/** Same rule as transcribe: a wrong WAZAP_RECALL_* value degrades to feature-off, never a crash. */
function readRecallConfig(dataDir: string): RecallSettings | WazapError {
  try {
    return readRecallSettings(process.env, dataDir);
  } catch (err) {
    const fault = asWazapError(err);
    logError("recall settings", fault);
    return fault;
  }
}

/** What the service lends recall: the database, its guards, and a note's transcript, read at each call. */
export interface RecallHost {
  db(): AccountDb;
  readyDb(): AccountDb | null;
  stopped(): boolean;
  /** `preparing` while the legacy files are being imported. */
  storageState(): "ready" | "preparing" | "failed";
  guarded<T>(work: () => Promise<T>): Promise<T>;
  ensureConnected(): void;
  waitForSync(): Promise<void>;
  synced<T>(data: T): Synced<T>;
  transcriptRecordOf(message: StoredMessage): TranscriptRecord;
}

export class AccountRecall {
  /** The recall environment, or the complaint about it. Same rule as transcribe: a bad env is a line, not a crash. */
  private readonly recallEnv: RecallSettings | WazapError;
  /** Embeds what the database holds; null when recall is off. */
  readonly embedFeed: EmbedFeed | null;
  vectorCount: { at: number; count: number } | null = null;
  /** The last QUERY_VECTORS_KEPT query embeddings, by query text; the model never changes while the service runs. */
  private readonly queryVectors = new Map<string, number[]>();
  /** Identical simultaneous questions share one model request, including after a caller times out. */
  private readonly queryFlights = new Map<string, Promise<number[] | undefined>>();
  /** The sidecar starts on the first embedding call, never at boot. */
  private recallEngineP: Promise<EmbedEngine> | null = null;
  /** RECALL_QUERY_WAIT_MS; a field so a test can shorten the budget. */
  private recallQueryWaitMs = RECALL_QUERY_WAIT_MS;

  constructor(
    private readonly host: RecallHost,
    private readonly identity: AccountIdentity,
    private readonly views: MessageViews,
    private readonly config: Config
  ) {
    this.recallEnv = readRecallConfig(config.dataDir);
    const recall = this.recallEnv;
    this.embedFeed =
      recall instanceof WazapError || !recall.enabled || !config.persistHistory
        ? null
        : new EmbedFeed({
            db: () => this.host.readyDb(),
            model: recall.model,
            words: (message) => this.recallWords(message),
            embed: (texts) => this.recallEmbed(texts, "document"),
          });
  }

  /**
   * Words and meaning in one search: the query is embedded, then matched
   * against the account's stored vectors and its trigram index under the
   * same filters a search by words takes, and the two rankings are fused. A hit
   * found only by meaning must clear the similarity floor. A row the database
   * holds only as text (imported from the old recall index) answers with that
   * text, marked `from_index`.
   */
  recall(
    query: string,
    chatId: string | undefined,
    limit: number,
    opts: RankedSearchOptions = {}
  ): Promise<Synced<RankedSearchAnswer>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      limit = pageLimit(limit);
      const scope = chatId === undefined ? undefined : this.identity.resolveId(chatId);
      const scopes =
        opts.chatIds !== undefined && opts.chatIds.length > 0
          ? opts.chatIds.map((id) => this.identity.resolveId(id))
          : undefined;
      const scoped = scope !== undefined || scopes !== undefined;
      const from = this.identity.senderFilter(opts.from);
      const db = this.host.db();
      let namesVerBefore = db.namesVersion;
      const writeVerBefore = db.writeVersion;
      const hasOtherAccounts = (opts.private?.others.length ?? 0) > 0 || (opts.noCatchup?.others.length ?? 0) > 0;
      let people = !scoped ? this.identity.privateScope(opts.private) : null;
      let author = people !== null && from !== undefined && people.names(from) ? from : undefined;
      const broad = !scoped && from === undefined && opts.tag === undefined;
      let noCatchup = broad ? this.identity.noCatchupScope(opts.noCatchup, query) : null;
      // Extract person boost before embedding so uncached [query, strippedQuery] share one HTTP round-trip.
      let personBoost = broad ? extractPersonBoost(db, this.identity, query, noCatchup, people) : null;
      const preEmbedStrippedQuery = personBoost?.strippedQuery;
      let settings: RecallSettings | undefined;
      let initialStatus: RecallStatus;
      let vector: number[] | undefined;
      let strippedVector: number[] | undefined;
      let unavailable: WazapError | undefined;
      try {
        ({ settings, status: initialStatus } = this.readyRecall());
        // A framing verb can still carry meaning across languages. Simplify
        // only for lexical matching and the optional person-specific pass.
        ({ vector, strippedVector } = await this.embedQueryPair(query, preEmbedStrippedQuery));
      } catch (err) {
        if (!opts.lexicalFallback || !(err instanceof WazapError) || !MEANING_FAILURES.has(err.code)) throw err;
        unavailable = err;
        initialStatus = this.recallStatus();
      }
      if (hasOtherAccounts || db.readOnly || db.namesVersion !== namesVerBefore) {
        namesVerBefore = db.namesVersion;
        people = !scoped ? this.identity.privateScope(opts.private) : null;
        author = people !== null && from !== undefined && people.names(from) ? from : undefined;
        noCatchup = broad ? this.identity.noCatchupScope(opts.noCatchup, query) : null;
        if (broad) personBoost = extractPersonBoost(db, this.identity, query, noCatchup, people);
      } else if (broad && db.writeVersion !== writeVerBefore) {
        personBoost = extractPersonBoost(db, this.identity, query, noCatchup, people);
      }
      const cacheOn = db.vectors.cacheStatus() !== undefined;
      // Wide enough that the variety rules below have something to promote, and as wide again when #private or #no-catchup hits may take slots.
      const window = Math.max(limit + 5, RECALL_RERANK_WINDOW);
      const widen = (people !== null && author === undefined) || noCatchup !== null;
      const terms = simplifyQuestion(query, personBoost?.names);
      // Without a vector the SQLite lexical path does not read a model.
      // Direct recall has no lexical fallback. Synonyms alone must not
      // bypass the caller's semantic threshold, even if several match.
      const translationEvidence = !opts.lexicalFallback
        ? ("meaning" as const)
        : opts.includeContext && from === undefined && opts.tag === undefined && contentTokens(terms).length >= 2
          ? ("context" as const)
          : undefined;
      const ranking = {
        ...(translationEvidence === undefined ? {} : { translationEvidence }),
        question: query,
        model: settings?.model ?? "",
        minSimilarity: settings?.minSimilarity ?? 0,
        recencyHalfLifeMs: RECALL_RECENCY_HALF_LIFE_MS,
        ...(opts.sinceMs === undefined ? {} : { since: opts.sinceMs }),
        ...(opts.untilMs === undefined ? {} : { until: opts.untilMs }),
      };
      const result = await db.vectors.hybridAsync({
        ...ranking,
        query: terms,
        vector: vector ?? null,
        limit: widen ? 2 * window : window,
        ...(widen ? { semanticCandidates: 2 * window } : {}),
        ...(noCatchup === null ? {} : { excludeChatIds: [...noCatchup.chatIds] }),
        ...(scopes !== undefined ? { chats: scopes } : scope === undefined ? {} : { chat: scope }),
        ...(from === undefined ? {} : { from }),
        ...(opts.tag === undefined ? {} : { tag: normalizeTag(opts.tag) }),
      });
      // A hit with no query word in it answers on its meaning alone, held to the model's higher bar for that.
      const ranked: HybridHit[] = result.hits.filter(
        (hit) =>
          hit.message.chatJid !== STATUS_JID &&
          (hit.lexicalRank !== null || (hit.similarity ?? 0) >= (settings?.meaningOnlyMinSimilarity ?? Infinity))
      );
      // A global term's newest matches can all be in other chats. Give each
      // candidate a bounded lexical pass, even with no embeddings. The name
      // is a hint, never a sender filter or permission to read a private chat.
      if (personBoost !== null) {
        const byId = new Map(ranked.map((hit) => [hit.message.id, hit]));
        for (const chat of personBoost.chats) {
          const scopedHits = db.vectors.hybrid({
            ...ranking,
            chat,
            query: personBoost.strippedQuery,
            contactTopic: true,
            vector: personBoost.strippedQuery === preEmbedStrippedQuery ? strippedVector : undefined,
            limit: PERSON_BOOST_LIMIT,
            lexicalCandidates: 40,
            semanticCandidates: PERSON_BOOST_LIMIT,
            scanCap: 8_000,
          });
          result.lexicalCapped ||= scopedHits.lexicalCapped;
          for (const hit of scopedHits.hits) {
            if (hit.message.chatJid === STATUS_JID) continue;
            // A second independent lexical pass locates older hits in a named
            // conversation even when a group floods the global results.
            if (hit.lexicalRank !== null) hit.score += 0.006;
            const existing = byId.get(hit.message.id);
            if (existing === undefined) {
              ranked.push(hit);
              byId.set(hit.message.id, hit);
              continue;
            }
            existing.score += hit.score;
            existing.lexicalRank ??= hit.lexicalRank;
            existing.semanticRank ??= hit.semanticRank;
            if (hit.similarity !== null && (existing.similarity === null || hit.similarity > existing.similarity)) {
              existing.similarity = hit.similarity;
            }
          }
        }
        ranked.sort((a, b) => b.score - a.score || b.message.id - a.message.id);
      }
      // A #private or #no-catchup tag added while a worker ran must still hide.
      if (cacheOn || hasOtherAccounts || db.readOnly || db.namesVersion !== namesVerBefore) {
        people = !scoped ? this.identity.privateScope(opts.private) : null;
        author = people !== null && from !== undefined && people.names(from) ? from : undefined;
        noCatchup = broad ? this.identity.noCatchupScope(opts.noCatchup, query) : null;
      }
      const hidden = new Set(
        people === null || author !== undefined ? [] : ranked.filter((hit) => people!.message(hit.message))
      );
      const hiddenNoCatchup = new Set(
        noCatchup === null ? [] : ranked.filter((hit) => !hidden.has(hit) && noCatchup!.message(hit.message))
      );
      // The window the variety rules walk stays as wide as without anyone #private or #no-catchup, so the rest rank as they would.
      const shown = ranked.filter((hit) => !hidden.has(hit) && !hiddenNoCatchup.has(hit)).slice(0, window);
      const contexts = new Map<number, StoredMessage[]>();
      const candidates = opts.includeContext ? shown.slice(0, Math.max(limit, CONTEXT_CANDIDATES)) : shown;
      const needsContextRanking =
        opts.includeContext === true &&
        (contentTokens(terms).length >= 2 || hasNamedEvidence(query, personBoost?.names));
      const authorIds = author === undefined ? [] : db.identity.contactIdsOf(author);
      if (needsContextRanking) {
        for (const hit of candidates) {
          contexts.set(hit.message.id, contextRows(db, hit.message, opts, people, author, true, authorIds));
        }
      }
      const rankedContexts = needsContextRanking
        ? scoreAndFilterContexts(candidates, query, contexts, this.identity, personBoost?.names, terms, settings)
        : candidates;
      const boostChats = personBoost === null ? null : new Set(personBoost.chats);
      const boostCap = Math.max(CHAT_SLOT_CAP, Math.ceil(limit / 2));
      const kept = diversify(
        rankedContexts,
        (hit) => ({
          chat: hit.message.chatJid,
          text: `${hit.message.text ?? ""} ${hit.message.transcript ?? ""} ${hit.message.ocrText ?? ""} ${hit.message.docText ?? ""} ${hit.message.mapText ?? ""}`,
        }),
        boostChats === null ? undefined : (chat) => (boostChats.has(chat) ? boostCap : CHAT_SLOT_CAP),
        limit
      ).slice(0, limit);
      // Surface a direct reply or immediate correction with a distinct
      // label. Dates and visibility are already applied
      // to the context. Rehydrate only the selected neighbour for rendering.
      const first = kept[0]?.message;
      let replyId: number | undefined;
      if (
        first &&
        limit > 1 &&
        opts.includeContext &&
        from === undefined &&
        opts.tag === undefined &&
        /@(?:s\.whatsapp\.net|lid|c\.us)$/.test(first.chatJid) &&
        first.text?.trim()
      ) {
        const window = contexts.get(first.id) ?? contextRows(db, first, opts, people, author, true, authorIds);
        const row = followUp(query, first, window);
        if (row) {
          const index = kept.findIndex((h) => h.message.id === row.id);
          if (index >= 1) kept.splice(1, 0, ...kept.splice(index, 1));
          else {
            const full = db.messages.get(row.sid);
            if (full) {
              replyId = full.id;
              kept.splice(1, 0, { message: full, score: 0, lexicalRank: null, semanticRank: null, similarity: null });
              if (kept.length > limit) kept.pop();
            }
          }
          if (!contexts.has(row.id)) contexts.set(row.id, window);
        }
      }
      // The #private hits that would have been among these: ranked at or above the lowest one kept, or all of them when fewer came.
      const floor = kept.length < limit ? -Infinity : Math.min(...kept.map((hit) => hit.score));
      const privateOmitted = [...hidden].filter((hit) => hit.score >= floor).length;
      const noCatchupOmitted = Math.max(
        [...hiddenNoCatchup].filter((hit) => hit.score >= floor).length,
        result.excludedLexical ?? 0
      );
      const omittedChatIds = new Set<number>(result.excludedLexicalChatIds ?? []);
      for (const hit of hiddenNoCatchup) if (hit.score >= floor) omittedChatIds.add(hit.message.chatId);
      const noCatchupNames =
        noCatchupOmitted > 0 && noCatchup !== null
          ? noCatchup.namesFor(omittedChatIds, people === null ? undefined : (jid) => people!.names(jid))
          : [];
      const views = this.views
        .viewsOfStored(kept.map((hit) => hit.message))
        .map((view, i) =>
          withMapText(people === null ? view : withoutPrivateQuote(view, people, author), kept[i]!.message)
        );
      const hits = kept.map((hit, i) => ({
        score: hit.score,
        ...(hit.contextScore === undefined ? {} : { rank_score: hit.contextScore }),
        similarity: hit.similarity,
        matched: (hit.message.id === replyId
          ? "context"
          : hit.lexicalRank !== null && hit.semanticRank !== null
            ? "both"
            : hit.lexicalRank !== null
              ? "words"
              : "meaning") as RecallHit["matched"],
        message: views[i]!,
        from_index: hit.message.raw === null,
      })) satisfies RecallAnswer["hits"];
      let renderedContexts: SearchContext[] | undefined;
      if (opts.includeContext && !opts.deferContext) {
        const topKept = kept.slice(0, CONTEXT_SHOWN).map((hit) => hit.message);
        if (!needsContextRanking) {
          for (const message of topKept) {
            contexts.set(message.id, contextRows(db, message, opts, people, author, false, authorIds));
          }
        } else {
          const fullById = new Map<number, StoredMessage>(kept.map((hit) => [hit.message.id, hit.message]));
          const needIds: number[] = [];
          const seenNeed = new Set<number>();
          for (const anchor of topKept) {
            const win = contexts.get(anchor.id);
            if (win === undefined) continue;
            for (const row of win) {
              if (!fullById.has(row.id) && !seenNeed.has(row.id)) {
                seenNeed.add(row.id);
                needIds.push(row.id);
              }
            }
          }
          if (needIds.length > 0) {
            for (const row of db.messages.byIds(needIds)) fullById.set(row.id, row);
          }
          for (const anchor of topKept) {
            const win = contexts.get(anchor.id);
            if (win === undefined) continue;
            contexts.set(
              anchor.id,
              win.flatMap((row) => {
                const full = fullById.get(row.id);
                return full === undefined ? [] : [full];
              })
            );
          }
        }
        renderedContexts = renderContexts(
          topKept,
          contexts,
          this.views,
          people,
          author,
          query,
          laterOf(db, topKept, contexts, opts, people, author)
        );
      }
      const cacheAfter = db.vectors.cacheStatus();
      const indexStatus = cacheAfter === undefined ? initialStatus : { ...initialStatus, cache: cacheAfter };
      return this.host.synced({
        hits,
        index: indexStatus,
        lexicalCapped: result.lexicalCapped,
        ...(unavailable === undefined ? {} : { unavailable }),
        ...(privateOmitted > 0 ? { privateOmitted } : {}),
        ...(noCatchupOmitted > 0 ? { noCatchupOmitted } : {}),
        ...(noCatchupNames.length > 0 ? { noCatchupNames } : {}),
        ...(renderedContexts === undefined ? {} : { contexts: renderedContexts }),
      });
    });
  }

  /**
   * The settings a recall query may run on, or the refusal the tool reports.
   * "off" splits by cause: the feature disabled, or the history it derives
   * from not persisted; "degraded" carries the line the status already found.
   */
  private readyRecall(): { settings: RecallSettings; status: RecallStatus } {
    const status = this.recallStatus();
    if (status.state === "degraded") {
      throw new WazapError("RECALL_UNAVAILABLE", status.detail ?? "Semantic recall is unavailable.", status.fix);
    }
    if (status.state === "off" || this.recallEnv instanceof WazapError) {
      if (this.recallEnv instanceof WazapError || !this.recallEnv.enabled) {
        throw new WazapError("RECALL_UNAVAILABLE", "Semantic recall is off.", "Run `wazap config recall local`");
      }
      throw new WazapError(
        "RECALL_UNAVAILABLE",
        "Semantic recall needs message history kept on disk, which is off.",
        "Set WAZAP_PERSIST_HISTORY=1 and restart the server"
      );
    }
    return { settings: this.recallEnv, status };
  }

  /** What the index embeds for a message: the words a person chose (plus OCR text on images), capped to the model's window. */
  private recallWords(message: StoredMessage): string | null {
    const maxChars =
      this.recallEnv instanceof WazapError ? RECALL_TEXT_CAP : EMBED_MODELS[this.recallEnv.model].maxChars;
    const raw = this.views.rawOf(message);
    let words: string | null;
    if (raw === null) {
      words = message.transcript === null ? message.text : `${message.text ?? ""} "${message.transcript}"`;
    } else {
      words = searchableText(raw, message.transcript === null ? undefined : this.host.transcriptRecordOf(message));
    }
    const ocr = message.ocrText?.trim() ?? "";
    if (ocr !== "") {
      words = words === null || words.trim() === "" ? ocr : `${words}\n${ocr}`;
    }
    const doc = message.docText?.trim() ?? "";
    if (doc !== "") {
      words = words === null || words.trim() === "" ? doc : `${words}\n${doc}`;
    }
    return words === null || words.trim() === "" ? null : words.slice(0, maxChars);
  }

  /**
   * Resolves when the embedding feed has nothing left to embed. Same rule as
   * transcribeIdle: off the public API, here so tests can wait on it.
   */
  async recallIdle(): Promise<void> {
    await this.embedFeed?.idle();
    this.vectorCount = null;
  }

  /**
   * The sidecar, started on the first embedding request and shared with every
   * other account in the process on the same binary and model. A failed start
   * is not cached — the next queued batch tries again.
   */
  private recallEngine(): Promise<EmbedEngine> {
    if (this.host.stopped()) return Promise.reject(new WazapError("RECALL_UNAVAILABLE", "the service is stopping"));
    if (this.recallEnv instanceof WazapError || !this.recallEnv.enabled) {
      return Promise.reject(
        new WazapError("RECALL_UNAVAILABLE", "Semantic recall is off.", "Run `wazap config recall local`")
      );
    }
    if (this.recallEngineP === null) {
      const settings = this.recallEnv;
      this.recallEngineP = (async () => {
        const spec = EMBED_MODELS[settings.model];
        const readiness = await embedReady(settings, spec);
        if (!readiness.ok) throw new WazapError("RECALL_UNAVAILABLE", readiness.detail, readiness.fix);
        return EmbedEngine.start(settings, spec, log);
      })();
      this.recallEngineP.catch(() => (this.recallEngineP = null));
    }
    return this.recallEngineP;
  }

  private cacheQueryVector(key: string, vector: number[] | undefined): number[] | undefined {
    if (vector === undefined || this.host.stopped()) return undefined;
    this.queryVectors.set(key, vector);
    if (this.queryVectors.size > QUERY_VECTORS_KEPT) this.queryVectors.delete(this.queryVectors.keys().next().value!);
    return vector;
  }

  /** Embeds `query` and an optional person-stripped variant in one request when neither is cached or in flight. */
  private async embedQueryPair(
    query: string,
    strippedQuery?: string
  ): Promise<{ vector: number[] | undefined; strippedVector: number[] | undefined }> {
    const keys = strippedQuery && strippedQuery !== query ? [query, strippedQuery] : [query];
    const missing = keys.filter((key) => !this.queryVectors.has(key) && !this.queryFlights.has(key));
    // The optional variant must never displace a pending primary request.
    const batch = missing.slice(0, QUERY_VECTORS_KEPT - this.queryFlights.size);
    if (batch.length > 0) {
      const request = this.recallEmbed(batch, "query");
      batch.forEach((key, index) => {
        const flight = request
          .then((vectors) => this.cacheQueryVector(key, vectors[index]))
          .finally(() => this.queryFlights.delete(key));
        this.queryFlights.set(key, flight);
      });
    }
    const lookup = (key: string) => {
      const vector = this.queryVectors.get(key);
      if (vector === undefined) return this.queryFlights.get(key);
      this.queryVectors.delete(key);
      this.queryVectors.set(key, vector);
      return Promise.resolve(vector);
    };
    const main = lookup(query);
    if (main === undefined)
      throw new WazapError("RECALL_UNAVAILABLE", "The meaning search is busy; these results use words only.");
    const extra = keys[1] === undefined ? undefined : lookup(keys[1])?.catch(() => undefined);
    // One deadline across warm, cold and in-flight combinations. A late
    // success still populates the bounded cache for the next search.
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.recallQueryWaitMs);
      timer.unref();
    });
    try {
      const vector = await Promise.race([main, late]);
      if (vector === undefined) {
        const seconds = Math.round(this.recallQueryWaitMs / 100) / 10;
        throw new WazapError(
          "TIMEOUT",
          `Meaning search did not answer within ${seconds} s; the embedding model may still be starting.`,
          "Search again in a minute for meaning too"
        );
      }
      return { vector, strippedVector: extra === undefined ? undefined : await Promise.race([extra, late]) };
    } finally {
      clearTimeout(timer);
    }
  }

  private async recallEmbed(texts: string[], kind: "query" | "document"): Promise<number[][]> {
    const engine = await this.recallEngine();
    return engine.embed(texts, kind);
  }

  recallStatus(): RecallStatus {
    if (this.recallEnv instanceof WazapError) {
      return { state: "degraded", indexed: 0, pending: 0, detail: this.recallEnv.message, fix: this.recallEnv.fix };
    }
    if (!this.recallEnv.enabled || !this.config.persistHistory || this.embedFeed === null) {
      return { state: "off", indexed: 0, pending: 0 };
    }
    const db = this.host.readyDb();
    const indexed = this.indexedCount(db, this.recallEnv.model);
    const pending = this.embedFeed.pending;
    if (this.embedFeed.failing !== null) {
      return {
        state: "degraded",
        indexed,
        pending,
        detail: this.embedFeed.failing,
        fix: "Check that the embedding server answers; indexing resumes on its own, with nothing lost",
      };
    }
    if (db === null) {
      if (this.host.storageState() === "preparing") return { state: "indexing", indexed, pending };
      return { state: "degraded", indexed, pending, detail: "the account database is not open" };
    }
    const cache = db.vectors.cacheStatus();
    return {
      state: this.embedFeed.busy ? "indexing" : "ready",
      indexed,
      pending,
      ...(cache === undefined ? {} : { cache }),
    };
  }

  /** Stored vectors of the model, counted at most every few seconds: the count walks the table. */
  private indexedCount(db: AccountDb | null, model: string): number {
    if (db === null) return this.vectorCount?.count ?? 0;
    const now = Date.now();
    if (this.vectorCount === null || now - this.vectorCount.at > VECTOR_COUNT_TTL_MS) {
      this.vectorCount = { at: now, count: db.vectors.count(model) };
    }
    return this.vectorCount.count;
  }

  /**
   * The feed first, then the engine — releasing its claim on the shared
   * sidecar unblocks an embedding call in flight. An engine still coming up is
   * released whenever its start resolves.
   */
  async stopRecall(): Promise<void> {
    this.queryVectors.clear();
    const feedStop = this.embedFeed?.stop() ?? Promise.resolve();
    if (this.recallEngineP !== null) {
      void this.recallEngineP.then((engine) => engine.stop()).catch(() => {});
    }
    await feedStop;
  }
}
