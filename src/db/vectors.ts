import { answerSignals, answerPhrases, lengthWeight } from "../search-signals.js";
import { family } from "../search-vocabulary.js";
/**
 * Semantic search over stored embeddings, and the hybrid search that fuses
 * it with the trigram index.
 *
 * Vectors keep recall's conventions so an existing index imports without
 * re-embedding: L2-normalized, quantized to int8 as round(x * 127), so the
 * cosine similarity against a unit query is dot(query, vec) / 127. The
 * similarity floor applies to that cosine, weighed by the match's age when a
 * search asks for recency.
 *
 * The synchronous API and filtered scans read SQLite. The service uses the
 * asynchronous API for an exact worker scan over a shared int8 cache.
 */
import { createHash } from "node:crypto";
import { log } from "../logger.js";
import { VectorCache, cacheLimitBytes, type VectorCacheStatus } from "./vector-cache.js";
import { SimdDotScratch, simdIntCutoff } from "./vector-simd.js";
import { sqlLimit, type Connection } from "./connection.js";
import { StorageError } from "./errors.js";
import { secondOf, secondOfId } from "./ids.js";
import type { Identity } from "./identity.js";
import type { Messages } from "./messages.js";
import { diminutivesOf, inflectionForms, isKnownBase, isRealName, nameWords, splitFoldedWords } from "./names.js";
import {
  DEFAULT_SCAN_CAP,
  DEFAULT_TRIGRAM_CAP,
  foldText,
  ftsPhrase,
  type ExcludeChats,
  type ResolvedFilter,
  type Search,
} from "./search.js";
import type { SQLInputValue } from "./sqlite.js";
import type { MessageFilter, Page, StoredMessage } from "./types.js";

/** Reciprocal Rank Fusion's damping constant, the value from the original paper. */
export const RRF_K = 60;
const DEFAULT_CANDIDATES = 100;
/**
 * The least a match's age leaves of its similarity when recency weighs it: a
 * fresh match counts whole, one a half-life old halfway down to this, and none
 * less. Recency only orders: whether a match counts at all is its own
 * similarity against the floor, so an old message is as findable as a new one.
 */
const RECENCY_MIN_WEIGHT = 0.7;
const DEFAULT_BACKLOG_SCAN = 20_000;
/** A hybrid query word shorter than this names too much to be worth an index lookup. */
const MIN_TOKEN_CHARS = 4;
const MAX_TOKENS = 8;
/**
 * From this many content words of a query up, a hit the words alone vouch for
 * must carry LEXICAL_MIN_MATCHES of them: one shared word of a longer question
 * is the noise a long message picks up, not an answer.
 */
const LEXICAL_PAIR_FROM = 3;
const LEXICAL_MIN_MATCHES = 2;
/**
 * A hit carrying one content word of a two-word query still answers it ("când
 * ne vedem mâine" → "ne vedem la șapte"), but only with some of its meaning: at
 * least this share of the floor. Measured with EmbeddingGemma, such answers sit
 * at 0.42-0.50 and long messages that merely contain the word at 0.11-0.21.
 */
const LOOSE_FLOOR_SHARE = 0.7;
/**
 * Function words of English and Romanian — articles, pronouns, auxiliaries,
 * prepositions, conjunctions, question words — folded the way the trigram
 * index folds. A query word in this list is still looked up and still ranks
 * its matches, but it is not what the query asks about: the rule above counts
 * a query's words, and a hit's matches, without these, and a query made only
 * of them needs its hits' meaning. A function word that folds to a word with
 * meaning of its own stays out: „cât” is "cat", „mai” is also May, and "era"
 * and "ale" are English words.
 */
export const QUERY_STOPWORDS: ReadonlySet<string> = new Set(
  [
    // English
    "a",
    "an",
    "the",
    "this",
    "that",
    "these",
    "those",
    "some",
    "any",
    "i",
    "me",
    "my",
    "we",
    "us",
    "our",
    "you",
    "your",
    "he",
    "him",
    "his",
    "she",
    "her",
    "it",
    "its",
    "they",
    "them",
    "their",
    "am",
    "is",
    "are",
    "was",
    "were",
    "be",
    "been",
    "do",
    "does",
    "did",
    "have",
    "has",
    "had",
    "will",
    "would",
    "can",
    "could",
    "should",
    "what",
    "when",
    "where",
    "which",
    "who",
    "whom",
    "whose",
    "why",
    "how",
    "to",
    "of",
    "in",
    "on",
    "at",
    "for",
    "with",
    "from",
    "by",
    "about",
    "as",
    "and",
    "or",
    "but",
    "if",
    "so",
    "than",
    "then",
    "there",
    "not",
    // Romanian
    "o",
    "un",
    "unui",
    "unei",
    "cel",
    "cea",
    "cei",
    "cele",
    "al",
    "lui",
    "lor",
    "eu",
    "tu",
    "el",
    "ea",
    "noi",
    "voi",
    "ei",
    "ele",
    "mă",
    "mi",
    "te",
    "ți",
    "îl",
    "îi",
    "ne",
    "vă",
    "le",
    "se",
    "își",
    "meu",
    "mea",
    "tău",
    "ta",
    "său",
    "asta",
    "ăsta",
    "acest",
    "această",
    "acesta",
    "aceasta",
    "e",
    "este",
    "ești",
    "sunt",
    "fost",
    "fi",
    "ai",
    "au",
    "ați",
    "aș",
    "ar",
    "va",
    "vor",
    "să",
    "la",
    "de",
    "pe",
    "în",
    "cu",
    "din",
    "pentru",
    "despre",
    "după",
    "prin",
    "spre",
    "către",
    "fără",
    "până",
    "și",
    "sau",
    "dar",
    "că",
    "ca",
    "dacă",
    "nu",
    "ce",
    "când",
    "unde",
    "cine",
    "cum",
    "care",
  ].map(foldText)
);
const NO_UPPER_BOUND = Number.MAX_SAFE_INTEGER;
/** The model the embedding queue is kept for; the queue triggers test for this key. */
const FEED_MODEL_META = "embed_model";
/** The refill's descending id cursor, present while a refill is owed. */
const REFILL_META = "embed_refill_before";
const DEFAULT_QUEUE_SCAN = 2_000;

export function unitVector(vector: ArrayLike<number>): Float64Array {
  let norm = 0;
  for (let i = 0; i < vector.length; i++) {
    const x = vector[i]!;
    if (!Number.isFinite(x)) throw new StorageError("INVALID_INPUT", "An embedding holds a non-finite value.");
    norm += x * x;
  }
  if (norm === 0) throw new StorageError("INVALID_INPUT", "An embedding cannot be the zero vector.");
  const inv = 1 / Math.sqrt(norm);
  const unit = new Float64Array(vector.length);
  for (let i = 0; i < vector.length; i++) unit[i] = vector[i]! * inv;
  return unit;
}

/** The old recall index's quantization, byte for byte, so its vectors import as they are: normalize, clamp, round(x * 127). */
export function quantizeVector(vector: ArrayLike<number>): Int8Array {
  const unit = unitVector(vector);
  const out = new Int8Array(unit.length);
  for (let i = 0; i < unit.length; i++) out[i] = Math.round(Math.max(-1, Math.min(1, unit[i]!)) * 127);
  return out;
}

/**
 * The words an embedding is made from, as a short digest: text, transcript,
 * and non-empty OCR text, with null kept distinct from empty for text and
 * transcript. An empty or absent OCR string leaves the digest unchanged so
 * existing embeddings remain valid. The backlog hands it out with each item
 * and put() stores a vector only while the message still says exactly that.
 */
export function contentHash(
  text: string | null,
  transcript: string | null,
  ocrText?: string | null,
  docText?: string | null
): string {
  const part = (value: string | null): string => (value === null ? "\u0000" : `\u0001${value}`);
  const ocr = ocrText === undefined || ocrText === null || ocrText === "" ? "" : `\u0003${ocrText}`;
  const doc = docText === undefined || docText === null || docText === "" ? "" : `\u0004${docText}`;
  return createHash("sha256")
    .update(`${part(text)}\u0002${part(transcript)}${ocr}${doc}`)
    .digest("hex")
    .slice(0, 32);
}

/** What recency leaves of message `id`'s similarity: 1 without a half-life or when fresh, halving the way down to RECENCY_MIN_WEIGHT each half-life. */
function recencyWeight(id: number, now: number, halfLifeMs: number | undefined): number {
  if (halfLifeMs === undefined) return 1;
  return (
    RECENCY_MIN_WEIGHT + (1 - RECENCY_MIN_WEIGHT) * Math.pow(0.5, Math.max(0, now - secondOfId(id) * 1000) / halfLifeMs)
  );
}

/** The ranking tail shared by the SQLite scan and the workers: drops expired hits, weighs similarity by age, orders by it. */
function weighByAge(
  hits: Array<{ id: number; score: number }>,
  expired: Set<number> | null,
  now: number,
  halfLifeMs: number | undefined
): Array<{ id: number; similarity: number; score: number }> {
  const ranked = hits
    .filter((hit) => expired === null || !expired.has(hit.id))
    .map((hit) => ({ id: hit.id, similarity: hit.score, score: hit.score * recencyWeight(hit.id, now, halfLifeMs) }));
  return halfLifeMs === undefined ? ranked : ranked.sort((a, b) => b.score - a.score || b.id - a.id);
}

/** Cosine similarity of a unit query against a stored int8 vector. */
export function int8Similarity(unit: Float64Array, vec: Int8Array): number {
  let dot = 0;
  const n = unit.length;
  let i = 0;
  for (; i + 3 < n; i += 4) {
    dot += unit[i]! * vec[i]! + unit[i + 1]! * vec[i + 1]! + unit[i + 2]! * vec[i + 2]! + unit[i + 3]! * vec[i + 3]!;
  }
  for (; i < n; i++) dot += unit[i]! * vec[i]!;
  return dot / 127;
}

let sharedRankSimd: SimdDotScratch | null | undefined;
function getRankSimd(): SimdDotScratch | null {
  if (sharedRankSimd === undefined) sharedRankSimd = SimdDotScratch.create();
  return sharedRankSimd;
}

const RANK_DOT_OUT = new Float64Array(4);
const WS_RUN_RE = /\s+/g;
const HYBRID_WORD_RE = /[\p{L}\p{N}]+/gu;
const HAS_DIGIT_RE = /\p{N}/u;
const ALL_CAPS_RE = /^\p{Lu}{2,}$/u;

/** Exact 4-row batched raw dot product matching int8Similarity bit-for-bit. */
function dot4ArraysExact(
  unit: Float64Array,
  v0: Int8Array,
  v1: Int8Array,
  v2: Int8Array,
  v3: Int8Array,
  out: Float64Array
): void {
  let d0 = 0,
    d1 = 0,
    d2 = 0,
    d3 = 0;
  const n = unit.length;
  const n4 = n - 3;
  let i = 0;
  for (; i < n4; i += 4) {
    const u0 = unit[i]!,
      u1 = unit[i + 1]!,
      u2 = unit[i + 2]!,
      u3 = unit[i + 3]!;
    d0 += u0 * v0[i]! + u1 * v0[i + 1]! + u2 * v0[i + 2]! + u3 * v0[i + 3]!;
    d1 += u0 * v1[i]! + u1 * v1[i + 1]! + u2 * v1[i + 2]! + u3 * v1[i + 3]!;
    d2 += u0 * v2[i]! + u1 * v2[i + 1]! + u2 * v2[i + 2]! + u3 * v2[i + 3]!;
    d3 += u0 * v3[i]! + u1 * v3[i + 1]! + u2 * v3[i + 2]! + u3 * v3[i + 3]!;
  }
  for (; i < n; i++) {
    const u = unit[i]!;
    d0 += u * v0[i]!;
    d1 += u * v1[i]!;
    d2 += u * v2[i]!;
    d3 += u * v3[i]!;
  }
  out[0] = d0;
  out[1] = d1;
  out[2] = d2;
  out[3] = d3;
}

function codePointLen(text: string): number {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0xd800) return [...text].length;
  }
  return text.length;
}

/**
 * The words of a hybrid query worth looking up, folded and unique. Words of
 * four or more letters go to the trigram index; three-letter words join them
 * when there is nothing longer, or when they carry a digit or are an acronym
 * ("PIN"). Words under three characters cannot use the index: only digits and
 * acronyms ("42", "BT") are kept, and they go through the bounded short-query
 * scan — "e", "la" or "de" would only ever match everything.
 */
export function hybridWords(query: string): { trigram: string[]; short: string[] } {
  const seen = new Set<string>();
  const words: Array<{ folded: string; length: number; significant: boolean }> = [];
  let previous = "";
  for (const original of query.match(HYBRID_WORD_RE) ?? []) {
    const folded = foldText(original);
    const location =
      /^(?:to|from|in|din|spre|la|pentru)$/.test(previous) && /^[a-z]{2}$/.test(folded) && !QUERY_STOPWORDS.has(folded);
    previous = folded;
    if (seen.has(folded)) continue;
    seen.add(folded);
    words.push({
      folded,
      length: codePointLen(folded),
      significant: HAS_DIGIT_RE.test(original) || ALL_CAPS_RE.test(original) || location,
    });
  }
  const hasLong = words.some((word) => word.length >= MIN_TOKEN_CHARS);
  const eligible = words.filter(
    (word) => word.length >= MIN_TOKEN_CHARS || (word.length === 3 && !hasLong) || word.significant
  );
  // Spend the bounded lookup budget on codes, dates and topics before filler.
  if (eligible.length > MAX_TOKENS) {
    const priority = (word: (typeof eligible)[number]) =>
      word.significant ? 2 : QUERY_STOPWORDS.has(word.folded) ? 0 : 1;
    eligible.sort((a, b) => priority(b) - priority(a));
  }
  const chosen = eligible.slice(0, MAX_TOKENS);
  return {
    trigram: chosen.filter((word) => word.length >= 3).map((word) => word.folded),
    short: chosen.filter((word) => word.length < 3).map((word) => word.folded),
  };
}

/** Every word a hybrid query looks up, index words first. */
export function hybridTokens(query: string): string[] {
  const { trigram, short } = hybridWords(query);
  return [...trigram, ...short];
}

/** A fixed-size min-heap on score: the K best of a stream without sorting the stream. */
export class TopK {
  private readonly scores: number[] = [];
  private readonly ids: number[] = [];
  constructor(private readonly k: number) {}

  get floor(): number {
    return this.scores.length < this.k ? -Infinity : this.scores[0]!;
  }

  push(score: number, id: number): void {
    if (this.scores.length < this.k) {
      this.scores.push(score);
      this.ids.push(id);
      this.up(this.scores.length - 1);
    } else if (score > this.scores[0]!) {
      this.scores[0] = score;
      this.ids[0] = id;
      this.down(0);
    }
  }

  sorted(): Array<{ id: number; score: number }> {
    return this.ids.map((id, i) => ({ id, score: this.scores[i]! })).sort((a, b) => b.score - a.score || b.id - a.id);
  }

  private swap(a: number, b: number): void {
    [this.scores[a], this.scores[b]] = [this.scores[b]!, this.scores[a]!];
    [this.ids[a], this.ids[b]] = [this.ids[b]!, this.ids[a]!];
  }

  private up(i: number): void {
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.scores[parent]! <= this.scores[i]!) return;
      this.swap(parent, i);
      i = parent;
    }
  }

  private down(i: number): void {
    const n = this.scores.length;
    for (;;) {
      const left = 2 * i + 1;
      const right = left + 1;
      let least = i;
      if (left < n && this.scores[left]! < this.scores[least]!) least = left;
      if (right < n && this.scores[right]! < this.scores[least]!) least = right;
      if (least === i) return;
      this.swap(least, i);
      i = least;
    }
  }
}

export interface BacklogItem {
  id: number;
  sid: string;
  type: string;
  ts: number;
  text: string | null;
  transcript: string | null;
  ocrText: string | null;
  docText: string | null;
  /** Pass to put() with the vector made from this text, transcript, OCR text and document text. */
  contentHash: string;
}

export interface VectorSearchInput extends MessageFilter {
  model: string;
  vector: ArrayLike<number>;
  limit: number;
  /** Cosine, weighed by age when a half-life is given, a hit must reach; 0 keeps every positive match. */
  minSimilarity?: number;
  /** Weigh similarity by age for the floor and the order: similarity × recencyWeight. The `limit` kept are still the most similar. */
  recencyHalfLifeMs?: number;
}

export interface VectorHit {
  message: StoredMessage;
  similarity: number;
  score: number;
}

export interface HybridSearchInput extends MessageFilter {
  query: string;
  model: string;
  /** The embedded query; without it the search is lexical only and says so. */
  vector?: ArrayLike<number> | null;
  limit: number;
  /** Cosine, weighed by age when a half-life is given, a hit must reach to count by its meaning; lexical hits need none unless they are weak. */
  minSimilarity: number;
  lexicalCandidates?: number;
  /** A known contact already supplies one signal. Require another in the body itself. */
  contactTopic?: boolean;
  /** Original question, before dropping conversational framing for FTS. */
  question?: string;
  /** Direct recall requires meaning for translation-only hits. A contextual
   * search can corroborate a single translation in its visible window. */
  translationEvidence?: "meaning" | "context";
  /** How many of the most similar messages whose weighed similarity reaches the floor the semantic side ranks. */
  semanticCandidates?: number;
  /** FTS rows examined on the lexical side before it stops. */
  scanCap?: number;
  /** Weigh the semantic side's similarity by age, for the floor and the order: similarity × recencyWeight. Its candidates are still the most similar. */
  recencyHalfLifeMs?: number;
  /** Chat row ids skipped on the lexical side (e.g. #no-catchup bots) without bypassing the vector cache. */
  excludeChatIds?: readonly number[];
}

export interface HybridHit {
  message: StoredMessage;
  score: number;
  /** 1-based rank among lexical candidates, when it was one. */
  lexicalRank: number | null;
  /** 1-based rank among semantic candidates, when it was one. */
  semanticRank: number | null;
  similarity: number | null;
  /** Optional contextual refinement, leaving the original fused score intact. */
  contextScore?: number;
  /** The sole translated term to corroborate before showing the result. */
  translationOnly?: string;
}

export interface HybridResult {
  hits: HybridHit[];
  semantic: boolean;
  lexicalCapped: boolean;
  /** Matching message ids skipped on the lexical side due to `excludeChatIds`. */
  excludedLexical?: number;
  /** Chat row ids of lexical matches skipped due to `excludeChatIds`. */
  excludedLexicalChatIds?: number[];
}

/**
 * Lookup forms for a folded hybrid search token: the token itself plus safe
 * Romanian base forms ("angelei" → "angela", "inspectorului" → "inspector",
 * "contractul" → "contract"). Avoids cutting English `-le` words ("handle" →
 * "hand", "single" → "sing") by applying `-le` only to Romanian `-ele`/`-ile`.
 */
export function searchWordForms(token: string): string[] {
  const out = [token];
  for (const form of inflectionForms(token).slice(1)) {
    if (token.endsWith("le") && form === token.slice(0, -2) && !token.endsWith("ele") && !token.endsWith("ile"))
      continue;
    if (codePointLen(form) < 4 && !isKnownBase(form)) continue;
    if (!out.includes(form)) out.push(form);
  }
  // Whole-word alternatives only. Never promote a bare prefix ("handle" -> "hand").
  // Romanian plural articles and English plurals often change the final vowel.
  if (/^[a-z]{5,}$/.test(token) && !isKnownBase(token) && !QUERY_STOPWORDS.has(token)) {
    const base = token.replace(/(?:elor|ilor|ele|ile|uri(?:le|lor)?|ies|ii|ie|ei|e|s)$/, "");
    if (base.length >= 4 && base !== token) {
      const ending = token.slice(base.length);
      // Romanian genitives can also stand for a noun ending in -e.
      // Keep established name resolutions such as Elenei → Elena intact.
      if (ending === "ei" && out.some(isKnownBase)) return out;
      if (ending === "ies") out.push(base + "y");
      else if (ending === "s" || ending.startsWith("uri")) out.push(base);
      else if (ending === "ie") out.push(base + "ii", base + "iile");
      else if (ending.startsWith("i")) out.push(base + "i", base + "ie", base + "ia", base + "ii");
      else out.push(base + "a", base + "e");
    }
  }
  return [...new Set(out)];
}

export class Vectors {
  constructor(
    private readonly c: Connection,
    private readonly identity: Identity,
    private readonly messages: Messages,
    private readonly search: Search
  ) {}

  private cache: VectorCache | null = null;
  private readonly cacheOptIn = cacheLimitBytes() > 0;
  private cacheEnabled = this.cacheOptIn;

  /** Loads in small batches; searches use SQLite until the cache is ready. */
  async warmCache(model: string, dimensions?: number): Promise<void> {
    if (this.c.readOnly || !this.cacheEnabled) return;
    try {
      this.cache ??= new VectorCache(this.c);
    } catch (error) {
      // The cache is advisory: one that cannot be set up stays off, and searches use SQLite.
      this.cacheEnabled = false;
      log(`recall cache: ${error instanceof Error ? error.message : "setup failed"}; using SQLite`);
      return;
    }
    await this.cache.warm(model, dimensions);
  }

  /** Undefined unless WAZAP_RECALL_CACHE_MAX_MB opts in, so a default install reports nothing new. */
  cacheStatus(): VectorCacheStatus | undefined {
    if (!this.cacheOptIn) return undefined;
    return (
      this.cache?.status() ?? {
        state: this.cacheEnabled ? ("cold" as const) : ("disabled" as const),
        sharedBytes: 0,
        recoveries: 0,
        capFallbacks: 0,
      }
    );
  }

  close(): void {
    this.cache?.close();
  }

  async hybridAsync(input: HybridSearchInput): Promise<HybridResult> {
    this.c.assertOpen();
    const vecLen = input.vector?.length;
    const cache = this.cache;
    const readyNow = input.vector != null && cache !== null && cache.ready(input.model, vecLen);
    if (input.vector != null && !this.c.readOnly && !readyNow) {
      void this.warmCache(input.model, vecLen).catch(() => {});
    }
    if (cache === null || !readyNow) return this.hybrid(input);
    // The workers scan every embedding: any filter at all, even one added later, stays on SQLite.
    const filter = this.search.resolveFilter(input);
    const none = this.search.resolveFilter({})!;
    if (
      filter === null ||
      filter.where !== none.where ||
      filter.lower !== none.lower ||
      filter.upper !== none.upper ||
      filter.params.length !== none.params.length ||
      filter.narrowsRows ||
      this.c.db.isTransaction ||
      this.messages.purgePending()
    ) {
      return this.hybridWithRanked(input, undefined, filter);
    }
    const unit = unitVector(input.vector!);
    const ranked = await cache.rank(
      input.model,
      unit,
      input.semanticCandidates ?? DEFAULT_CANDIDATES,
      input.minSimilarity
    );
    this.c.assertOpen();
    // A clear barrier can be installed while workers scan, before its purge runs.
    if (ranked === null || this.messages.purgePending())
      return this.hybridWithRanked(input, undefined, undefined, unit);
    const now = this.c.now();
    return this.hybridWithRanked(
      input,
      weighByAge(ranked, this.expiredIds(now), now, input.recencyHalfLifeMs),
      undefined,
      unit
    );
  }

  /**
   * Stores a message's embedding. A float vector is normalized and quantized;
   * an Int8Array is taken as already quantized (the recall import path).
   * `hash` is the contentHash of the words the vector was made from — the
   * backlog item's — and the vector is stored only while the message still
   * says exactly those words. Returns false for an unknown, deleted, expired
   * or textless message, and for one edited or transcribed since.
   */
  put(sid: string, model: string, vector: ArrayLike<number> | Int8Array, hash: string): boolean {
    const vec = vector instanceof Int8Array ? vector : quantizeVector(vector);
    if (vec.length === 0) throw new StorageError("INVALID_INPUT", "An embedding cannot be empty.");
    return this.c.write(() => this.putQuantized(sid, model, vec, hash, this.meta(FEED_MODEL_META)));
  }

  /** Stores a batch of embeddings in one transaction, pre-quantizing outside the SQLite write lock. */
  putMany(
    model: string,
    entries: readonly { sid: string; vector: ArrayLike<number> | Int8Array; hash: string }[]
  ): number {
    if (entries.length === 0) return 0;
    const prepared = entries.map((entry) => {
      const vec = entry.vector instanceof Int8Array ? entry.vector : quantizeVector(entry.vector);
      if (vec.length === 0) throw new StorageError("INVALID_INPUT", "An embedding cannot be empty.");
      return { sid: entry.sid, vec, hash: entry.hash };
    });
    return this.c.write(() => {
      const fed = this.meta(FEED_MODEL_META);
      let stored = 0;
      for (const entry of prepared) {
        if (this.putQuantized(entry.sid, model, entry.vec, entry.hash, fed)) stored++;
      }
      return stored;
    });
  }

  private putQuantized(sid: string, model: string, vec: Int8Array, hash: string, fed: string | null): boolean {
    const key = this.messages.visibleKey(sid);
    if (key === null) return false;
    const words = this.c.get<{
      text: string | null;
      transcript: string | null;
      ocr_text: string | null;
      doc_text: string | null;
    }>("SELECT text, transcript, ocr_text, doc_text FROM messages WHERE id = ?+0", key.id)!;
    if (
      words.text === null &&
      words.transcript === null &&
      (words.ocr_text === null || words.ocr_text === "") &&
      (words.doc_text === null || words.doc_text === "")
    ) {
      return false;
    }
    if (contentHash(words.text, words.transcript, words.ocr_text, words.doc_text) !== hash) return false;
    this.c.run(
      `INSERT INTO embeddings(message_id, model, content_hash, vec) VALUES (?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET model = excluded.model, content_hash = excluded.content_hash, vec = excluded.vec`,
      key.id,
      model,
      hash,
      new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)
    );
    // Done for the fed model; a vector from another model leaves the message still owed one.
    if (fed === model) this.c.run("DELETE FROM embed_queue WHERE message_id = ?+0", key.id);
    else if (fed !== null) this.c.run("INSERT OR IGNORE INTO embed_queue(message_id) VALUES (?)", key.id);
    return true;
  }

  get(sid: string): { model: string; vector: Int8Array } | null {
    const key = this.messages.visibleKey(sid);
    if (key === null) return null;
    const row = this.c.get<{ model: string; vec: Uint8Array }>(
      "SELECT model, vec FROM embeddings WHERE message_id = ?+0",
      key.id
    );
    return row === undefined
      ? null
      : { model: row.model, vector: new Int8Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength) };
  }

  count(model?: string): number {
    const cached = model === undefined ? undefined : this.cache?.indexedCount(model);
    if (cached !== undefined) return cached;
    const row =
      model === undefined
        ? this.c.get<{ n: number }>("SELECT count(*) AS n FROM embeddings INDEXED BY embeddings_model")
        : this.c.get<{ n: number }>("SELECT count(*) AS n FROM embeddings WHERE model = ?||''", model);
    return row?.n ?? 0;
  }

  /**
   * Visible messages with text and no embedding from `model`, newest first.
   * At most `scanCap` messages are examined per call; `nextBefore` resumes.
   */
  backlog(options: { model: string; limit: number; before?: number; scanCap?: number }): Page<BacklogItem> {
    const limit = Math.max(1, Math.floor(options.limit));
    const cap = Math.max(1, Math.floor(options.scanCap ?? DEFAULT_BACKLOG_SCAN));
    const rows = this.c
      .stmt(
        `SELECT m.id, (CASE WHEN m.from_me = 1 THEN 'true' ELSE 'false' END) || '_' || coalesce(ck.jid, c.jid) || '_' || m.key_id AS sid,
           m.type, m.ts, m.text, m.transcript, m.ocr_text AS ocrText, m.doc_text AS docText,
           EXISTS (SELECT 1 FROM embeddings e WHERE e.message_id = m.id AND e.model = ?) AS embedded
         FROM messages m CROSS JOIN chats c ON c.id = m.chat_id LEFT JOIN chats ck ON ck.id = c.merged_into
         WHERE m.id < ? AND m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?)
           AND m.ts > coalesce(c.cleared_through_ts, 0)
           AND (m.text IS NOT NULL OR m.transcript IS NOT NULL OR (m.ocr_text IS NOT NULL AND m.ocr_text <> '') OR (m.doc_text IS NOT NULL AND m.doc_text <> ''))
         ORDER BY m.id DESC`
      )
      .iterate(options.model, options.before ?? NO_UPPER_BOUND, this.c.now()) as Iterable<
      Omit<BacklogItem, "contentHash"> & { embedded: number }
    >;
    const items: BacklogItem[] = [];
    let examined = 0;
    for (const row of rows) {
      examined++;
      if (row.embedded === 0) {
        if (items.length === limit) return { items, hasMore: true, nextBefore: items[items.length - 1]!.id };
        const { embedded: _embedded, ...item } = row;
        items.push({ ...item, contentHash: contentHash(item.text, item.transcript, item.ocrText, item.docText) });
      }
      if (examined >= cap) return { items, hasMore: true, nextBefore: row.id };
    }
    return { items, hasMore: false, nextBefore: null };
  }

  /**
   * Starts, or keeps, feeding `model`: from here on a message stored with
   * words, or whose words change, is queued for it. A model fed for the first
   * time — or instead of another — owes a refill of the messages already
   * stored; `refilling` says one is still owed, and refill() pays it in steps.
   */
  feed(model: string): { refilling: boolean } {
    if (this.cache === null && !this.c.readOnly) void this.warmCache(model).catch(() => {});
    return this.c.write(() => {
      const current = this.meta(FEED_MODEL_META);
      if (current !== model) {
        this.setMeta(FEED_MODEL_META, model);
        this.setMeta(REFILL_META, String(NO_UPPER_BOUND));
      }
      return { refilling: this.meta(REFILL_META) !== null };
    });
  }

  /** Stops keeping the queue: no model is fed, and nothing stays queued. */
  unfeed(): void {
    this.c.write(() => {
      if (this.meta(FEED_MODEL_META) === null && this.meta(REFILL_META) === null) return;
      this.setMeta(FEED_MODEL_META, null);
      this.setMeta(REFILL_META, null);
      this.c.run("DELETE FROM embed_queue");
    });
  }

  /**
   * One step of the refill: the next `scan` stored messages down from the
   * cursor, of which those with words and no vector from the fed model are
   * queued. The cursor is stored with the step, so a restart resumes below
   * it. True while more is owed.
   */
  refill(scan = DEFAULT_QUEUE_SCAN): boolean {
    const span = Math.max(1, Math.floor(scan));
    return this.c.write(() => {
      const cursor = this.meta(REFILL_META);
      const model = this.meta(FEED_MODEL_META);
      if (cursor === null) return false;
      if (model === null) {
        this.setMeta(REFILL_META, null);
        return false;
      }
      const before = Number(cursor);
      const boundary = this.c.get<{ id: number }>(
        "SELECT id FROM messages WHERE id < ? ORDER BY id DESC LIMIT 1 OFFSET ?",
        before,
        span - 1
      );
      const lower = boundary?.id ?? 0;
      this.c.run(
        `INSERT OR IGNORE INTO embed_queue(message_id)
           SELECT m.id FROM messages m
           WHERE m.id < ? AND m.id >= ? AND m.deleted_at IS NULL
             AND (m.text IS NOT NULL OR m.transcript IS NOT NULL OR (m.ocr_text IS NOT NULL AND m.ocr_text <> '') OR (m.doc_text IS NOT NULL AND m.doc_text <> ''))
             AND NOT EXISTS (SELECT 1 FROM embeddings e WHERE e.message_id = m.id AND e.model = ?)`,
        before,
        lower,
        model
      );
      if (boundary === undefined) {
        this.setMeta(REFILL_META, null);
        return false;
      }
      this.setMeta(REFILL_META, String(boundary.id));
      return true;
    });
  }

  /**
   * Queued messages to embed for `model`, newest first, each with the hash of
   * the words to embed. A queued row that needs nothing — its message gone,
   * hidden, expired, without words, or already holding a vector of these
   * words — leaves the queue on the way. At most `scanCap` rows are looked at
   * per call; `nextBefore` resumes below them.
   */
  queued(options: { model: string; limit: number; before?: number; scanCap?: number }): Page<BacklogItem> {
    const limit = Math.max(1, Math.floor(options.limit));
    const cap = Math.max(limit, Math.floor(options.scanCap ?? DEFAULT_QUEUE_SCAN));
    this.c.assertOpen();
    const dataVersionBefore = this.c.db.isTransaction
      ? null
      : this.c.get<{ data_version: number }>("PRAGMA data_version")!.data_version;
    const rows = this.c.all<
      Omit<BacklogItem, "contentHash" | "sid"> & {
        sid: string | null;
        live: number | null;
        embeddedHash: string | null;
      }
    >(
      `SELECT q.message_id AS id,
         (CASE WHEN m.from_me = 1 THEN 'true' ELSE 'false' END) || '_' || coalesce(ck.jid, c.jid) || '_' || m.key_id AS sid,
         m.type, m.ts, m.text, m.transcript, m.ocr_text AS ocrText, m.doc_text AS docText,
         (m.deleted_at IS NULL AND (m.expires_at IS NULL OR m.expires_at > ?+0) AND m.ts > coalesce(c.cleared_through_ts, 0)) AS live,
         (SELECT e.content_hash FROM embeddings e WHERE e.message_id = m.id AND e.model = ?||'') AS embeddedHash
       FROM embed_queue q LEFT JOIN messages m ON m.id = q.message_id
         LEFT JOIN chats c ON c.id = m.chat_id LEFT JOIN chats ck ON ck.id = c.merged_into
       WHERE q.message_id < ?+0 ORDER BY q.message_id DESC LIMIT ${sqlLimit(cap)}`,
      this.c.now(),
      options.model,
      options.before ?? NO_UPPER_BOUND
    );
    const items: BacklogItem[] = [];
    const done: number[] = [];
    for (const row of rows) {
      const hasWords =
        row.text !== null ||
        row.transcript !== null ||
        (row.ocrText !== null && row.ocrText !== "") ||
        (row.docText !== null && row.docText !== "");
      if (row.sid === null || row.live !== 1 || !hasWords) {
        done.push(row.id);
        continue;
      }
      const hash = contentHash(row.text, row.transcript, row.ocrText, row.docText);
      if (row.embeddedHash === hash) {
        done.push(row.id);
        continue;
      }
      if (items.length === limit) {
        if (done.length > 0) this.dequeueIfUnchanged(done, dataVersionBefore);
        return { items, hasMore: true, nextBefore: items[items.length - 1]!.id };
      }
      items.push({
        id: row.id,
        sid: row.sid,
        type: row.type,
        ts: row.ts,
        text: row.text,
        transcript: row.transcript,
        ocrText: row.ocrText,
        docText: row.docText,
        contentHash: hash,
      });
    }
    if (done.length > 0) this.dequeueIfUnchanged(done, dataVersionBefore);
    const hasMore = rows.length === cap;
    return { items, hasMore, nextBefore: hasMore ? rows[rows.length - 1]!.id : null };
  }

  /**
   * Dequeues stale rows only if no other WAL connection committed since the
   * lockless SELECT in `queued()`; if one did, skip cleanup so a concurrently
   * edited/enriched message is never removed from `embed_queue`.
   */
  private dequeueIfUnchanged(ids: readonly number[], dataVersionBefore: number | null): void {
    if (ids.length === 0) return;
    this.c.write(() => {
      if (dataVersionBefore !== null) {
        const current = this.c.get<{ data_version: number }>("PRAGMA data_version")!.data_version;
        if (current !== dataVersionBefore) return;
      }
      this.dequeueIds(ids);
    });
  }

  /** Takes messages off the queue for good, until their words change: nothing to embed, or words the server refuses. */
  dequeue(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.c.write(() => this.dequeueIds(ids));
  }

  /**
   * Removes queued rows whose current searchable words still hash to `hash`
   * (or whose message row no longer exists). A concurrent edit, transcript,
   * OCR or document-text update changes the hash so the row stays queued.
   */
  dequeueIfHashMatches(entries: ReadonlyArray<{ id: number; hash: string }>): void {
    if (entries.length === 0) return;
    this.c.write(() => {
      const toDelete: number[] = [];
      for (const { id, hash } of entries) {
        const row = this.c.get<{
          text: string | null;
          transcript: string | null;
          ocr_text: string | null;
          doc_text: string | null;
        }>("SELECT text, transcript, ocr_text, doc_text FROM messages WHERE id = ?+0", id);
        if (row === undefined || contentHash(row.text, row.transcript, row.ocr_text, row.doc_text) === hash) {
          toDelete.push(id);
        }
      }
      this.dequeueIds(toDelete);
    });
  }

  /** Messages queued and not yet looked at; the refill still owed is not counted. */
  queueSize(): number {
    return this.c.get<{ n: number }>("SELECT count(*) AS n FROM embed_queue")?.n ?? 0;
  }

  private dequeueIds(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.c.run("DELETE FROM embed_queue WHERE message_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
  }

  private meta(key: string): string | null {
    return this.c.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value ?? null;
  }

  private setMeta(key: string, value: string | null): void {
    if (value === null) this.c.run("DELETE FROM meta WHERE key = ?", key);
    else this.c.run("INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)", key, value);
  }

  /** Brute-force cosine over the filtered rows; the most similar `limit` whose weighed similarity reaches the floor, hydrated. */
  vectorSearch(input: VectorSearchInput): VectorHit[] {
    const limit = Math.max(1, Math.floor(input.limit));
    const filter = this.search.resolveFilter(input);
    if (filter === null) return [];
    const ranked = this.rank(
      filter,
      input.model,
      unitVector(input.vector),
      limit,
      input.minSimilarity ?? 0,
      input.recencyHalfLifeMs
    );
    const messages = new Map(this.messages.byIds(ranked.map((hit) => hit.id)).map((message) => [message.id, message]));
    return ranked
      .flatMap((hit) => {
        const message = messages.get(hit.id);
        return message === undefined ? [] : [{ message, similarity: hit.similarity, score: hit.score }];
      })
      .slice(0, limit);
  }

  private rank(
    filter: ResolvedFilter,
    model: string,
    unit: Float64Array,
    limit: number,
    floor: number,
    halfLifeMs: number | undefined
  ): Array<{ id: number; similarity: number; score: number }> {
    const now = this.c.now();
    // Kept and admitted by raw similarity, so fresh weak matches never crowd out an old close one; age only reorders.
    const top = new TopK(limit);
    // A scan of embeddings alone cannot see a clear barrier whose purge has not
    // run yet; while one is pending, the scan goes through messages and chats.
    const joined = filter.narrowsRows || this.messages.purgePending();
    const rows = this.scanRows(filter, model, joined);
    // Rows in the boundary seconds of since/until need their exact millisecond checked.
    const edgeLow = filter.since === undefined ? null : secondOf(filter.since);
    const edgeHigh = filter.until === undefined ? null : secondOf(filter.until);
    const dims = unit.length;
    const rawFloor = floor * 127 - 1e-9;
    let rawTop = -Infinity;
    const simd = getRankSimd();
    const simdQuery = simd !== null ? simd.prepareQuery(unit) : null;
    let intCutoff = simdQuery !== null ? simdIntCutoff(Math.max(0, rawFloor), simdQuery) : -2_147_483_648;

    const consider = (id: number, dot: number): void => {
      if (dot <= 0 || dot < rawFloor || dot <= rawTop) return;
      const similarity = dot / 127;
      if (similarity <= 0 || similarity < floor || similarity <= top.floor) return;
      if (!joined && (secondOfId(id) === edgeLow || secondOfId(id) === edgeHigh) && !this.inTimeRange(id, filter))
        return;
      top.push(similarity, id);
      const tf = top.floor;
      rawTop = tf === -Infinity ? -Infinity : tf * 127 - 1e-9;
      if (simdQuery !== null) intCutoff = simdIntCutoff(Math.max(0, rawFloor, rawTop), simdQuery);
    };

    if (simd !== null && simdQuery !== null) {
      const maxBatch = Math.min(simdQuery.maxBatch, 512);
      const scratchU8 = simd.u8;
      const scratchI8 = simd.i8;
      const out = simd.out;
      const vecBase = simd.vecOffset;
      const batchIds = new Float64Array(maxBatch);
      let buffered = 0;
      let dst = vecBase;
      const flush = (): void => {
        if (buffered === 0) return;
        simd.scoreBatch(dims, buffered);
        for (let k = 0; k < buffered; k++) {
          if (out[k]! <= intCutoff) continue;
          const off = vecBase + k * dims;
          let dot = 0;
          let j = 0;
          const n4 = dims - 3;
          for (; j < n4; j += 4) {
            const p = off + j;
            dot +=
              unit[j]! * scratchI8[p]! +
              unit[j + 1]! * scratchI8[p + 1]! +
              unit[j + 2]! * scratchI8[p + 2]! +
              unit[j + 3]! * scratchI8[p + 3]!;
          }
          for (; j < dims; j++) dot += unit[j]! * scratchI8[off + j]!;
          consider(batchIds[k]!, dot);
        }
        buffered = 0;
        dst = vecBase;
      };
      for (const row of rows) {
        const bytes = row[1] as Uint8Array;
        if (bytes.byteLength !== dims) continue;
        batchIds[buffered] = row[0] as number;
        scratchU8.set(bytes, dst);
        dst += dims;
        if (++buffered === maxBatch) flush();
      }
      flush();
      return weighByAge(top.sorted(), joined ? null : this.expiredIds(now), now, halfLifeMs);
    }

    const batchIds = [0, 0, 0, 0];
    const batchVecs: Array<Int8Array | null> = [null, null, null, null];
    let buffered = 0;
    for (const row of rows) {
      const bytes = row[1] as Uint8Array;
      if (bytes.byteLength !== dims) continue;
      batchIds[buffered] = row[0] as number;
      batchVecs[buffered] = new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (++buffered === 4) {
        dot4ArraysExact(unit, batchVecs[0]!, batchVecs[1]!, batchVecs[2]!, batchVecs[3]!, RANK_DOT_OUT);
        consider(batchIds[0]!, RANK_DOT_OUT[0]!);
        consider(batchIds[1]!, RANK_DOT_OUT[1]!);
        consider(batchIds[2]!, RANK_DOT_OUT[2]!);
        consider(batchIds[3]!, RANK_DOT_OUT[3]!);
        buffered = 0;
      }
    }
    for (let i = 0; i < buffered; i++) {
      const similarity = int8Similarity(unit, batchVecs[i]!);
      if (similarity <= 0 || similarity < floor || similarity <= top.floor) continue;
      const id = batchIds[i]!;
      if (!joined && (secondOfId(id) === edgeLow || secondOfId(id) === edgeHigh) && !this.inTimeRange(id, filter))
        continue;
      top.push(similarity, id);
    }
    return weighByAge(top.sorted(), joined ? null : this.expiredIds(now), now, halfLifeMs);
  }

  /**
   * The rows to score, as [id, vec] arrays. With only a time range the scan
   * reads embeddings alone — tombstones carry no embedding, and ids are
   * chronological — and expired rows are dropped afterwards; chat or sender
   * filters drive the scan from the messages index instead.
   */
  private scanRows(filter: ResolvedFilter, model: string, joined: boolean): Iterable<unknown[]> {
    if (!joined) {
      // `+model` keeps SQLite on the INTEGER PRIMARY KEY sequential scan instead
      // of 100k random secondary-index -> table B-tree lookups via embeddings_model.
      return this.c
        .arrayStmt(
          "SELECT message_id, vec FROM embeddings WHERE +model = ?||'' AND message_id >= ?+0 AND message_id < ?+0"
        )
        .iterate(model, filter.lower, filter.upper) as Iterable<unknown[]>;
    }
    const params: SQLInputValue[] = [model, filter.lower, filter.upper, ...filter.params];
    return this.c
      .arrayStmt(
        `SELECT e.message_id, e.vec FROM messages m CROSS JOIN chats c ON c.id = m.chat_id CROSS JOIN embeddings e ON e.message_id = m.id
         WHERE +e.model = ?||'' AND m.id >= ?+0 AND m.id < ?+0 AND ${filter.where}`
      )
      .iterate(...params) as Iterable<unknown[]>;
  }

  private inTimeRange(id: number, filter: ResolvedFilter): boolean {
    const row = this.c.get<{ ts: number }>("SELECT ts FROM messages WHERE id = ?+0", id);
    if (row === undefined) return false;
    return (
      (filter.since === undefined || row.ts >= filter.since) && (filter.until === undefined || row.ts <= filter.until)
    );
  }

  /** Messages past their deadline the sweep has not reached yet; normally none. */
  private expiredIds(now: number): Set<number> {
    return new Set(
      this.c
        .all<{ id: number }>(
          `SELECT id FROM messages INDEXED BY messages_expiry
           WHERE expires_at IS NOT NULL AND deleted_at IS NULL AND expires_at <= ?+0`,
          now
        )
        .map((row) => row.id)
    );
  }

  /**
   * Substring words and meaning in one call. The lexical side looks each
   * query word up in the trigram index and ranks the newest candidates by how
   * many words they carry; the semantic side takes the most similar messages
   * whose similarity, weighed by age, reaches `minSimilarity`, and orders them
   * by that weighed similarity. Reciprocal Rank Fusion merges the two, so a
   * meaning under the floor adds nothing: a question with no answer comes back
   * empty, and a word hit with a weak meaning ranks as a word hit. A word hit
   * the words alone do not vouch for stays only when its meaning clears the
   * floor: one carrying a single content word of a query of three content words
   * or more, or any of a query made only of function words, unless it holds the
   * whole query.
   */
  hybrid(input: HybridSearchInput): HybridResult {
    return this.hybridWithRanked(input);
  }

  private hybridWithRanked(
    input: HybridSearchInput,
    ranked?: Array<{ id: number; similarity: number; score: number }>,
    resolvedFilter?: ResolvedFilter | null,
    resolvedUnit?: Float64Array | null
  ): HybridResult {
    const limit = Math.max(1, Math.floor(input.limit));
    const filter = resolvedFilter !== undefined ? resolvedFilter : this.search.resolveFilter(input);
    const semantic = input.vector !== undefined && input.vector !== null;
    if (filter === null) return { hits: [], semantic, lexicalCapped: false };

    const unit = resolvedUnit !== undefined ? resolvedUnit : semantic ? unitVector(input.vector!) : null;
    const lexical = this.lexicalCandidates(
      input.query,
      filter,
      input.lexicalCandidates ?? DEFAULT_CANDIDATES,
      input.scanCap,
      input.excludeChatIds,
      input.contactTopic,
      input.question,
      input.translationEvidence
    );
    // Only a meaning at the floor ranks: a word hit whose meaning falls under it fuses as a word hit alone.
    const semanticRanked =
      unit === null
        ? []
        : (ranked ??
          this.rank(
            filter,
            input.model,
            unit,
            input.semanticCandidates ?? DEFAULT_CANDIDATES,
            input.minSimilarity,
            input.recencyHalfLifeMs
          ));

    const fused = new Map<
      number,
      { score: number; lexicalRank: number | null; semanticRank: number | null; similarity: number | null }
    >();
    lexical.ids.forEach((id, index) => {
      fused.set(id, { score: 1 / (RRF_K + index + 1), lexicalRank: index + 1, semanticRank: null, similarity: null });
    });
    semanticRanked.forEach((hit, index) => {
      const entry = fused.get(hit.id);
      const contribution = 1 / (RRF_K + index + 1);
      if (entry !== undefined) {
        entry.score += contribution;
        entry.semanticRank = index + 1;
        entry.similarity = hit.similarity;
      } else {
        fused.set(hit.id, {
          score: contribution,
          lexicalRank: null,
          semanticRank: index + 1,
          similarity: hit.similarity,
        });
      }
    });
    if (lexical.weak.length > 0) {
      // A weak lexical hit stays only on its meaning, held to a meaning-only hit's bar: a positive cosine at the
      // floor, which a ranked one has already cleared and an unranked one may clear outside the candidate count.
      const unranked = lexical.weak.filter((id) => fused.get(id)!.semanticRank === null);
      const cosines = unit === null ? new Map<number, number>() : this.similarities(unranked, input.model, unit);
      for (const id of unranked) {
        const similarity = cosines.get(id) ?? 0;
        if (similarity <= 0 || similarity < input.minSimilarity) fused.delete(id);
      }
    }
    if (lexical.loose.length > 0 && unit !== null) {
      // A loose hit needs part of a meaning; without a query vector its word is all there is to go on, and it stays.
      const unranked = lexical.loose.filter((id) => fused.get(id)!.semanticRank === null);
      const cosines = this.similarities(unranked, input.model, unit);
      for (const id of unranked) {
        const similarity = cosines.get(id);
        if (similarity !== undefined && similarity < input.minSimilarity * LOOSE_FLOOR_SHARE) fused.delete(id);
      }
    }
    const best = [...fused.entries()].sort((a, b) => b[1].score - a[1].score || b[0] - a[0]).slice(0, limit);
    const messages = new Map(this.messages.byIds(best.map(([id]) => id)).map((message) => [message.id, message]));
    const hits = best.flatMap(([id, entry]) => {
      const message = messages.get(id);
      return message === undefined
        ? []
        : [
            {
              message,
              ...entry,
              ...(lexical.translationOnly?.has(id) ? { translationOnly: lexical.translationOnly.get(id)! } : {}),
            },
          ];
    });
    return {
      hits,
      semantic,
      lexicalCapped: lexical.capped,
      ...(lexical.excluded > 0 ? { excludedLexical: lexical.excluded } : {}),
      ...(lexical.excludedChatIds.length > 0 ? { excludedLexicalChatIds: lexical.excludedChatIds } : {}),
    };
  }

  /**
   * The lexical side of hybrid search. Each query word brings its own newest
   * `want` matches, so a rare word's old match is not crowded out by newer
   * messages sharing only a common word; the messages carrying every index word
   * are one more source, so an old message made only of common words is found
   * too; digits and acronyms under three characters go through the bounded
   * short-query scan. Inflected Romanian forms (e.g. "Angelei" → "Angela")
   * widen lookup and matching, and chat/sender display names can supply a
   * person token once a content word already matched the message's own words.
   * Candidates are scored by the words they carry, each weighted by its rarity
   * among the matches seen, plus a bonus when the whole query appears verbatim;
   * ties go to the newest. `capped` says some source had more matches than were
   * examined. `weak` lists the returned candidates the words alone do not vouch
   * for, unless they hold the query verbatim: those carrying fewer than
   * LEXICAL_MIN_MATCHES distinct content words of a query of LEXICAL_PAIR_FROM
   * content words or more, and every one of a query whose words are all
   * QUERY_STOPWORDS. `loose` lists those carrying only some of a shorter
   * query's content words, which keep their place only with part of a meaning
   * (LOOSE_FLOOR_SHARE). A function word still counts toward the score, never
   * toward those matches.
   */
  private lexicalCandidates(
    query: string,
    filter: ResolvedFilter,
    want: number,
    scanCap: number | undefined,
    excludeChatIds: readonly number[] | undefined,
    contactTopic = false,
    question = query,
    translationEvidence?: HybridSearchInput["translationEvidence"]
  ): {
    ids: number[];
    weak: number[];
    translationOnly?: Map<number, string>;
    loose: number[];
    capped: boolean;
    excluded: number;
    excludedChatIds: number[];
  } {
    const { trigram, short } = hybridWords(query);
    const tokens = [...trigram, ...short];
    if (tokens.length === 0) return { ids: [], weak: [], loose: [], capped: false, excluded: 0, excludedChatIds: [] };
    const perWordCap = Math.max(1, Math.floor((scanCap ?? DEFAULT_TRIGRAM_CAP) / (trigram.length + 1)));
    const perShortCap = Math.max(
      1,
      Math.floor(Math.min(scanCap ?? DEFAULT_SCAN_CAP, DEFAULT_SCAN_CAP) / Math.max(1, short.length))
    );
    const tokenForms = new Map<string, string[]>();
    const questionFolded = foldText(question);
    const trigramExprs = new Map<string, string>();
    for (const token of tokens) {
      const forms = searchWordForms(token);
      if (tokens.length > 1 && token === "sare" && /\bfara sare\b/.test(questionFolded))
        forms.push("nesarat", "nesarata", "unsalted");
      if (tokens.length > 1 && token === "chat" && /\b(?:le|un|du|mon|son) chat\b/.test(questionFolded))
        forms.push("pisica", "cat", "katze");
      // Expand topic words only for multi-word hybrid questions. A quoted
      // literal, a one-word lookup and the caller's filters stay exact.
      const related = tokens.length > 1 && !QUERY_STOPWORDS.has(token) ? family(token) : undefined;
      tokenForms.set(
        token,
        related ? [...new Set([...forms, ...related.map(foldText).filter((t) => t.length >= 3)])] : forms
      );
    }
    const excludedIds = new Set<number>();
    const excludedChatIds = new Set<number>();
    const exclude: ExcludeChats | undefined =
      excludeChatIds !== undefined && excludeChatIds.length > 0
        ? { chatIds: new Set(excludeChatIds), excludedIds, excludedChatIds }
        : undefined;
    const candidates = new Set<number>();
    const weights = new Map<string, number>();
    const literalWeights = new Map<string, number>();
    let capped = false;
    const take = (found: { ids: number[]; cappedAt: number | null }): number => {
      if (found.ids.length > want || found.cappedAt !== null) capped = true;
      const takeCount = Math.min(want, found.ids.length);
      for (let i = 0; i < takeCount; i++) candidates.add(found.ids[i]!);
      return found.ids.length;
    };
    for (const token of trigram) {
      const forms = tokenForms.get(token)!.filter((form) => codePointLen(form) >= 3);
      const expr = forms.length <= 1 ? ftsPhrase(token) : forms.map(ftsPhrase).join(" OR ");
      trigramExprs.set(token, forms.length <= 1 ? expr : `(${expr})`);
      const count = take(this.search.trigramIds(token, filter, filter.upper, want + 1, perWordCap, expr, exclude));
      // A frequent synonym can crowd out even an exact occurrence in a
      // different language. Reserve a bounded pass for the original token.
      if (count > want && forms.length > 1 && !QUERY_STOPWORDS.has(token)) {
        const exact = take(
          this.search.trigramIds(token, filter, filter.upper, want + 1, perWordCap, ftsPhrase(token), exclude)
        );
        if (exact <= want) literalWeights.set(token, 1 / Math.log2(2 + exact));
      }
      // A token that overflowed `want` is high-frequency (often thousands of rows); weight it below genuinely rare topic terms.
      weights.set(token, 1 / Math.log2(2 + (count > want ? want * 20 : count)));
    }
    for (const token of short) {
      const count = take(this.search.scanIds(token, filter, filter.upper, want + 1, perShortCap, exclude));
      weights.set(token, 1 / Math.log2(2 + (count > want ? want * 20 : count)));
    }
    if (trigram.length > 1) {
      const everyWord = trigram.map((token) => trigramExprs.get(token)!).join(" AND ");
      take(this.search.trigramIds(query, filter, filter.upper, want + 1, perWordCap, everyWord, exclude));
    }
    const topics = trigram.filter((t) => !QUERY_STOPWORDS.has(t));
    if (topics.length >= 3) {
      // Only terms that individually filled their result window can
      // lose an intersection. Keep a separate bounded pass for pairs.
      const crowded = topics.filter((t) => weights.get(t)! < 1 / Math.log2(2 + want));
      for (const [i, topic] of crowded.slice(0, 3).entries()) {
        const rest = crowded.slice(i + 1);
        if (!rest.length) break;
        const expr = trigramExprs.get(topic)! + " AND (" + rest.map((t) => trigramExprs.get(t)!).join(" OR ") + ")";
        take(this.search.trigramIds(query, filter, filter.upper, want + 1, perWordCap, expr, exclude));
      }
    }
    if (topics.length >= 2) {
      const clues = answerPhrases(question);
      if (clues.length > 0) {
        const expr =
          "(" +
          clues.map(ftsPhrase).join(" OR ") +
          ") AND (" +
          topics.map((t) => trigramExprs.get(t)!).join(" OR ") +
          ")";
        take(this.search.trigramIds(query, filter, filter.upper, want + 1, perWordCap, expr, exclude));
      }
    }
    if (candidates.size === 0) {
      return {
        ids: [],
        weak: [],
        loose: [],
        capped,
        excluded: excludedIds.size,
        excludedChatIds: [...excludedChatIds],
      };
    }
    const phrase = foldText(query).replace(WS_RUN_RE, " ").trim();
    const signal = topics.length >= 2 ? answerSignals(question) : undefined;
    const scores = new Map<number, number>();
    const tokenInfos = tokens.map((token) => {
      const forms = tokenForms.get(token)!;
      const nameFormSet = new Set<string>(searchWordForms(token));
      for (const form of [...nameFormSet]) {
        for (const related of diminutivesOf(form)) nameFormSet.add(related);
      }
      return {
        token,
        weight: weights.get(token)!,
        literalWeight: literalWeights.get(token),
        stopword: QUERY_STOPWORDS.has(token),
        extraForms: forms.slice(1),
        nameForms: [...nameFormSet],
      };
    });
    const content = tokenInfos.filter((t) => !t.stopword).length;
    // Content words a hit must carry: two of a long question, one of a query of function words alone, else none.
    const required = contactTopic || content === 0 ? 1 : content >= LEXICAL_PAIR_FROM ? LEXICAL_MIN_MATCHES : 0;
    const weak = new Set<number>();
    const translationOnly = new Map<number, string>();
    const loose = new Set<number>();
    const nameSetCache = new Map<string, ReadonlySet<string>>();
    for (const row of this.c.all<{
      id: number;
      chat_id: number;
      sender_id: number | null;
      text: string | null;
      transcript: string | null;
      ocr_text: string | null;
      doc_text: string | null;
      map_text: string | null;
      chat_name: string | null;
      c_name: string | null;
      c_notify: string | null;
      c_push: string | null;
      c_verified: string | null;
      s_name: string | null;
      s_notify: string | null;
      s_push: string | null;
      s_verified: string | null;
    }>(
      `SELECT m.id, m.chat_id, m.sender_id, m.text, m.transcript, m.ocr_text, m.doc_text, m.map_text,
         coalesce(ck.name, c.name) AS chat_name,
         cc.name AS c_name, cc.notify AS c_notify, cc.push_name AS c_push, cc.verified_name AS c_verified,
         coalesce(sck.name, sc.name) AS s_name, coalesce(sck.notify, sc.notify) AS s_notify,
         coalesce(sck.push_name, sc.push_name) AS s_push, coalesce(sck.verified_name, sc.verified_name) AS s_verified
       FROM messages m
       JOIN chats c ON c.id = m.chat_id
       LEFT JOIN chats ck ON ck.id = c.merged_into
       LEFT JOIN contacts cc ON cc.id = coalesce(ck.contact_id, c.contact_id)
       LEFT JOIN contacts sc ON sc.id = m.sender_id
       LEFT JOIN contacts sck ON sck.id = sc.merged_into
       WHERE m.id IN (SELECT value FROM json_each(?))`,
      JSON.stringify([...candidates])
    )) {
      const rawText =
        row.transcript === null && row.ocr_text === null && row.doc_text === null && row.map_text === null
          ? (row.text ?? "")
          : `${row.text ?? ""}\n${row.transcript ?? ""}\n${row.ocr_text ?? ""}\n${row.doc_text ?? ""}\n${row.map_text ?? ""}`;
      const haystack = foldText(rawText);
      let haystackWords: Set<string> | null = null;
      const cacheKey = `${row.chat_id}:${row.sender_id ?? ""}`;
      let nameSet = nameSetCache.get(cacheKey);
      if (nameSet === undefined) {
        const set = new Set<string>();
        const rawNames = [
          row.chat_name,
          row.c_name,
          row.c_notify,
          row.c_push,
          row.c_verified,
          row.s_name,
          row.s_notify,
          row.s_push,
          row.s_verified,
        ];
        for (const n of rawNames) {
          if (isRealName(n)) {
            for (const w of nameWords(n)) set.add(w);
          }
        }
        nameSet = set;
        nameSetCache.set(cacheKey, set);
      }
      let score = 0;
      let matched = 0;
      let translatedTerm: string | undefined;
      let directTerm = false;
      let textMatched = 0;
      let allTokensLiteral = true;
      for (const info of tokenInfos) {
        let inText = haystack.includes(info.token);
        if (!inText) {
          allTokensLiteral = false;
          if (info.extraForms.length > 0) {
            haystackWords ??= new Set(splitFoldedWords(haystack));
            for (const form of info.extraForms) {
              if (haystackWords.has(form) || (row.ocr_text && form.length >= 4 && haystack.includes(form))) {
                inText = true;
                break;
              }
            }
          }
        }
        let inName = false;
        if (!contactTopic && !inText && nameSet.size > 0) {
          for (const form of info.nameForms) {
            if (nameSet.has(form)) {
              inName = true;
              break;
            }
          }
        }
        if (!inText && !inName) continue;
        if (inText && info.literalWeight !== undefined) haystackWords ??= new Set(splitFoldedWords(haystack));
        const exact = inText && info.literalWeight !== undefined && haystackWords?.has(info.token);
        score += exact ? info.literalWeight! : info.weight * (inText ? 1 : 0.9);
        if (!info.stopword) {
          matched++;
          if (inText) {
            textMatched++;
            if (haystack.includes(info.token) || info.nameForms.some((form) => haystackWords?.has(form)))
              directTerm = true;
            else translatedTerm = info.token;
          }
        }
      }
      // Two independent clues can include a typed answer (amount, time,
      // duration, etc.) as long as a topical term is present in the message.
      const cue = textMatched ? (signal?.(haystack, rawText) ?? 0) : 0;
      if (cue > 0) {
        matched++;
        score += Math.min(2, cue) * 0.26;
      }
      // A single translation must be corroborated by the meaning alone
      // or a second term in the caller's visibility-filtered context.
      const loneTranslation = matched < required ? translatedTerm : undefined;
      if (
        score === 0 ||
        (contactTopic && textMatched === 0) ||
        (loneTranslation && translationEvidence !== "context") ||
        (translationEvidence === "meaning" && translatedTerm && !directTerm)
      ) {
        candidates.delete(row.id);
        continue;
      }
      if (loneTranslation) translationOnly.set(row.id, loneTranslation);
      const effectiveMatched = textMatched > 0 ? matched : 0;
      const verbatim =
        tokens.length > 1 &&
        allTokensLiteral &&
        (haystack.includes(phrase) || haystack.replace(WS_RUN_RE, " ").includes(phrase));
      if (verbatim) score += 1;
      // Long transcripts and OCR have many chances to match by accident.
      // Keep verbatim hits and short replies intact. Cap the length penalty.
      if (content > 1 && !verbatim) score *= lengthWeight(rawText.length);
      scores.set(row.id, score);
      // A lone translation admitted for context is checked in
      // scoreAndFilterContexts, after filtering its neighbours for privacy.
      // The generic weak-hit gate would discard it here without a vector.
      if (effectiveMatched < required && !verbatim && !loneTranslation) weak.add(row.id);
      else if (!contactTopic && content > 1 && content < LEXICAL_PAIR_FROM && effectiveMatched < content && !verbatim)
        loose.add(row.id);
    }
    const ids = [...candidates].sort((a, b) => (scores.get(b) ?? 0) - (scores.get(a) ?? 0) || b - a).slice(0, want);
    return {
      ids,
      weak: ids.filter((id) => weak.has(id)),
      translationOnly,
      loose: ids.filter((id) => loose.has(id)),
      capped,
      excluded: excludedIds.size,
      excludedChatIds: [...excludedChatIds],
    };
  }

  /** Raw cosine of each message's stored vector from `model` against the unit query; a message without one is left out. */
  private similarities(ids: readonly number[], model: string, unit: Float64Array): Map<number, number> {
    const cosines = new Map<number, number>();
    if (ids.length === 0) return cosines;
    const rows = this.c
      .arrayStmt(
        "SELECT message_id, vec FROM embeddings WHERE +model = ?||'' AND message_id IN (SELECT value FROM json_each(?))"
      )
      .iterate(model, JSON.stringify(ids)) as Iterable<unknown[]>;
    for (const row of rows) {
      const bytes = row[1] as Uint8Array;
      if (bytes.byteLength !== unit.length) continue;
      cosines.set(
        row[0] as number,
        int8Similarity(unit, new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
      );
    }
    return cosines;
  }
}
