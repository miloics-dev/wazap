/**
 * Visual image index over `media_visual` (schema v12). Stores 64-bit dHash and
 * peak-scaled int8 Apple Vision embeddings per image message and scores queries
 * against an in-memory cache invalidated on any write or delete.
 */
import { sqlLimit, type Connection } from "./connection.js";
import type { Messages } from "./messages.js";
import { VISIBLE } from "./rows.js";
import type { Search } from "./search.js";
import type { MessageFilter, StoredMessage } from "./types.js";
import {
  hamming64Pair,
  int8Cosine,
  int8Norm,
  parseHex64Pair,
  scoreVisualCandidate,
  VISUAL_AUTO_MIN_SIMILARITY,
  VISUAL_EXACT_FULL_COS,
  VISUAL_EXACT_MAX_HAMMING,
  VISUAL_EXACT_MIN_FULL_COS,
  VISUAL_EXACT_WIDE_HAMMING,
  VISUAL_EXACT_WIDE_MIN_FULL_COS,
  VISUAL_FULL_WEIGHT,
  VISUAL_ANIMAL_WEIGHT,
  VISUAL_SIMILAR_MIN_SIMILARITY,
  type VisualSearchMode,
} from "../visual.js";

const SID_EXPR = `(CASE WHEN m.from_me = 1 THEN 'true' ELSE 'false' END) || '_' || coalesce(ck.jid, c.jid) || '_' || m.key_id`;
const NO_UPPER_BOUND = Number.MAX_SAFE_INTEGER;

export type VisualSourceKind = "original" | "opened" | "preview";

export interface VisualEntryInput {
  sid: string;
  model: string;
  sourceKind: VisualSourceKind;
  sourceHash: string;
  dhash: string;
  dims: number;
  fullVec: Int8Array;
  animalVec?: Int8Array | null;
}

export interface PendingVisualImage {
  id: number;
  sid: string;
  kind: "original" | "preview";
  path: string;
}

export interface VisualCounts {
  model: string;
  indexed: number;
  skipped: number;
  pending: number;
  totalLocalImages: number;
}

export interface VisualQueryInput extends MessageFilter {
  model: string;
  mode: VisualSearchMode;
  dhash: string;
  dhashRot?: readonly string[];
  fullVec: Int8Array;
  animalVec?: Int8Array;
  limit: number;
  /** Whether a ranked hit may be shown; a refused one takes no place in `limit` (#private, #no-catchup, stories). */
  accept?: (message: StoredMessage) => boolean;
}

export interface VisualDbHit {
  message: StoredMessage;
  matchKind: "exact" | "similar";
  score: number;
  fullSimilarity: number;
  animalSimilarity?: number;
  hamming: number;
  sourceKind: VisualSourceKind;
  rankScore: number;
}

interface CachedRow {
  messageId: number;
  hasDhash: boolean;
  dhashHi: number;
  dhashLo: number;
  fullVec: Int8Array;
  fullNorm: number;
  animalVec: Int8Array | null;
  animalNorm: number;
  sourceKind: VisualSourceKind;
}

function asInt8(bytes: Uint8Array): Int8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Int8Array(copy.buffer);
}

/** Ranked hits read per query when some may be refused (#private, #no-catchup, stories). */
const VISUAL_PAGE = 60;

function asUint8(vec: Int8Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

export class VisualIndex {
  private cache: { model: string; dataVersion: number; count: number; latest: number; rows: CachedRow[] } | null = null;

  constructor(
    private readonly c: Connection,
    private readonly messages: Messages,
    private readonly filterSearch: Search
  ) {}

  invalidateCache(): void {
    this.cache = null;
  }

  /** Whether a message already has a valid (dims > 0) visual row for `model` at equal or better quality (`original`/`opened` beats `preview`). */
  has(sid: string, model: string, sourceKind: VisualSourceKind = "original"): boolean {
    const msg = this.messages.get(sid, { light: true });
    if (msg === null) return false;
    const row = this.c.get<{ source_kind: string; dims: number }>(
      "SELECT source_kind, dims FROM media_visual WHERE message_id = ?+0 AND model = ?||''",
      msg.id,
      model
    );
    if (row === undefined || row.dims <= 0) return false;
    if (sourceKind === "preview") return true;
    return row.source_kind !== "preview";
  }

  /** A query example already checked for current message visibility by the service. */
  example(message: StoredMessage) {
    if (message.type !== "image") return null;
    const row = this.c.get<{ model: string; dhash: string; full_vec: Uint8Array; animal_vec: Uint8Array | null }>(
      "SELECT model, dhash, full_vec, animal_vec FROM media_visual WHERE message_id = ?+0 AND dims > 0 AND length(full_vec) = dims",
      message.id
    );
    if (!row?.model) return null;
    return {
      model: row.model,
      dhash: row.dhash,
      fullVec: asInt8(row.full_vec),
      ...(row.animal_vec?.byteLength === row.full_vec.byteLength ? { animalVec: asInt8(row.animal_vec) } : {}),
    };
  }

  /** Upserts one visual feature row for a live message. */
  put(entry: VisualEntryInput): boolean {
    return this.putBatch([entry]) > 0;
  }

  /** Upserts a batch of visual feature rows in one transaction. */
  putBatch(entries: readonly VisualEntryInput[]): number {
    if (entries.length === 0) return 0;
    const written = this.c.write(() => {
      const now = this.c.now();
      let count = 0;
      for (const entry of entries) {
        const msg = this.messages.get(entry.sid, { light: true });
        if (msg === null || msg.type !== "image") continue;
        // Never downgrade an original/opened visual row to a preview thumbnail.
        if (entry.sourceKind === "preview") {
          const existing = this.c.get<{ source_kind: string }>(
            "SELECT source_kind FROM media_visual WHERE message_id = ?+0 AND model = ?||''",
            msg.id,
            entry.model
          );
          if (existing !== undefined && existing.source_kind !== "preview") continue;
        }
        // A dims = 0 sentinel has no vector; node:sqlite binds an empty view as NULL, which full_vec refuses.
        const fullBytes = asUint8(entry.fullVec);
        const animalBytes = entry.animalVec != null && entry.animalVec.length > 0 ? asUint8(entry.animalVec) : null;
        this.c.run(
          `INSERT INTO media_visual(message_id, model, source_kind, source_hash, dhash, dims, full_vec, animal_vec, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, coalesce(?, zeroblob(0)), ?, ?)
           ON CONFLICT(message_id) DO UPDATE SET
             model = excluded.model,
             source_kind = excluded.source_kind,
             source_hash = excluded.source_hash,
             dhash = excluded.dhash,
             dims = excluded.dims,
             full_vec = excluded.full_vec,
             animal_vec = excluded.animal_vec,
             updated_at = excluded.updated_at`,
          msg.id,
          entry.model,
          entry.sourceKind,
          entry.sourceHash,
          entry.dhash,
          entry.dims,
          fullBytes,
          animalBytes,
          now
        );
        count++;
      }
      return count;
    });
    if (written > 0) this.cache = null;
    return written;
  }

  /**
   * Visible local images (kept originals first, plus preview-only images with no
   * original) that do not yet have a matching `media_visual` row for `model`,
   * newest first. Kept originals also upgrade earlier preview-only rows.
   */
  pendingImages(model: string, limit: number, before?: number): PendingVisualImage[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.c.all<PendingVisualImage>(
      `SELECT m.id, ${SID_EXPR} AS sid, md.kind, md.path
       FROM media md
       CROSS JOIN messages m ON m.id = md.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       LEFT JOIN chats ck ON ck.id = c.merged_into
       LEFT JOIN media_visual mv ON mv.message_id = m.id AND mv.model = ?||''
       WHERE m.type = 'image' AND ${VISIBLE} AND md.message_id < ?+0
         AND (
           (md.kind = 'original' AND (mv.message_id IS NULL OR mv.source_kind = 'preview'))
           OR (
             md.kind = 'preview'
             AND mv.message_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM media mo WHERE mo.message_id = m.id AND mo.kind = 'original')
           )
         )
       ORDER BY md.message_id DESC LIMIT ${sqlLimit(cap)}`,
      model,
      this.c.now(),
      before ?? NO_UPPER_BOUND
    );
  }

  /** Counts locally available image messages, indexed rows, skipped (dims=0), and pending. */
  stats(model?: string): VisualCounts {
    let resolvedModel = model ?? "";
    if (resolvedModel === "") {
      resolvedModel =
        this.c.get<{ model: string }>("SELECT model FROM media_visual WHERE dims > 0 ORDER BY updated_at DESC LIMIT 1")?.model ?? "";
    }
    const now = this.c.now();
    const visCounts = this.c.get<{ indexed: number; skipped: number }>(
      `SELECT coalesce(sum(CASE WHEN mv.dims > 0 THEN 1 ELSE 0 END), 0) AS indexed,
              coalesce(sum(CASE WHEN mv.dims = 0 THEN 1 ELSE 0 END), 0) AS skipped
       FROM media_visual mv
       CROSS JOIN messages m ON m.id = mv.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       WHERE (?||'' = '' OR mv.model = ?||'') AND ${VISIBLE}`,
      resolvedModel,
      resolvedModel,
      now
    )!;
    const mediaCounts = this.c.get<{ total: number; pending: number }>(
      `SELECT count(DISTINCT m.id) AS total,
              count(DISTINCT CASE
                WHEN mv.message_id IS NULL OR (md.kind = 'original' AND mv.source_kind = 'preview')
                THEN m.id
              END) AS pending
       FROM media md
       CROSS JOIN messages m ON m.id = md.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       LEFT JOIN media_visual mv ON mv.message_id = m.id AND (?||'' = '' OR mv.model = ?||'')
       WHERE md.kind IN ('original', 'preview') AND m.type = 'image' AND ${VISIBLE}`,
      resolvedModel,
      resolvedModel,
      now
    )!;
    return {
      model: resolvedModel,
      indexed: visCounts.indexed,
      skipped: visCounts.skipped,
      pending: mediaCounts.pending,
      totalLocalImages: mediaCounts.total,
    };
  }

  private loadCache(model: string): CachedRow[] {
    const readRows = (): CachedRow[] => {
      const rawRows = this.c.all<{
        message_id: number;
        dhash: string;
        full_vec: Uint8Array;
        animal_vec: Uint8Array | null;
        source_kind: string;
      }>("SELECT message_id, dhash, full_vec, animal_vec, source_kind FROM media_visual WHERE model = ?||'' AND dims > 0", model);
      const rows: CachedRow[] = [];
      for (const row of rawRows) {
        if (row.full_vec.byteLength === 0) continue;
        const fullVec = asInt8(row.full_vec);
        const animalVec = row.animal_vec !== null && row.animal_vec.byteLength === fullVec.length ? asInt8(row.animal_vec) : null;
        const pair = parseHex64Pair(row.dhash);
        rows.push({
          messageId: row.message_id,
          hasDhash: pair !== null,
          dhashHi: pair === null ? 0 : pair[0],
          dhashLo: pair === null ? 0 : pair[1],
          fullVec,
          fullNorm: int8Norm(fullVec),
          animalVec,
          animalNorm: animalVec === null ? 0 : int8Norm(animalVec),
          sourceKind: row.source_kind === "preview" || row.source_kind === "opened" ? row.source_kind : "original",
        });
      }
      return rows;
    };
    this.c.assertOpen();
    if (this.c.db.isTransaction) return readRows();
    // Read signature, data_version, and rows in one snapshot so separate connections
    // never reuse stale cache across external commits or split-snapshot reads.
    return this.c.read(() => {
      const sig = this.c.get<{ n: number; latest: number }>(
        "SELECT count(*) AS n, coalesce(max(updated_at), 0) AS latest FROM media_visual WHERE model = ?||''",
        model
      )!;
      const dataVersion = this.c.get<{ data_version: number }>("PRAGMA data_version")!.data_version;
      if (
        this.cache !== null &&
        this.cache.model === model &&
        this.cache.dataVersion === dataVersion &&
        this.cache.count === sig.n &&
        this.cache.latest === sig.latest
      ) {
        return this.cache.rows;
      }
      const rows = readRows();
      this.cache = { model, dataVersion, count: sig.n, latest: sig.latest, rows };
      return rows;
    });
  }

  /** Searches indexed images matching `input` under standard visibility and scope filters. */
  search(input: VisualQueryInput): VisualDbHit[] {
    if (input.model === "" || input.fullVec.length === 0) return [];
    const filter = this.filterSearch.resolveFilter(input);
    if (filter === null) return [];

    const rows = this.loadCache(input.model);
    if (rows.length === 0) return [];

    // Resolve visible & filter-matching message IDs in one indexed query so tombstones,
    // expired messages, clear barriers, chat/from/tag filters, and folded chats are respected.
    const visibleIds = new Set<number>();
    for (const r of this.c
      .arrayStmt(
        `SELECT mv.message_id
         FROM media_visual mv
         CROSS JOIN messages m ON m.id = mv.message_id
         CROSS JOIN chats c ON c.id = m.chat_id
         WHERE mv.model = ?||'' AND mv.dims > 0 AND m.id >= ?+0 AND m.id < ?+0 AND ${filter.where}`
      )
      .iterate(input.model, filter.lower, filter.upper, ...filter.params) as Iterable<unknown[]>) {
      visibleIds.add(r[0] as number);
    }
    if (visibleIds.size === 0) return [];

    const qHi: number[] = [];
    const qLo: number[] = [];
    const seenHash = new Set<string>();
    const addHash = (hex: string | undefined): void => {
      if (hex === undefined) return;
      const parsed = parseHex64Pair(hex);
      if (parsed === null) return;
      const key = `${parsed[0]}:${parsed[1]}`;
      if (!seenHash.has(key)) {
        seenHash.add(key);
        qHi.push(parsed[0]);
        qLo.push(parsed[1]);
      }
    };
    addHash(input.dhash);
    if (input.dhashRot !== undefined) {
      for (const h of input.dhashRot) addHash(h);
    }

    const qFullNorm = int8Norm(input.fullVec);
    const hasQAnimal = input.animalVec !== undefined && input.animalVec.length === input.fullVec.length;
    const qAnimalNorm = hasQAnimal ? int8Norm(input.animalVec!) : 0;
    const mode = input.mode;
    const simFloor = mode === "similar" ? VISUAL_SIMILAR_MIN_SIMILARITY : VISUAL_AUTO_MIN_SIMILARITY;
    const minFullForAnimal = (simFloor - VISUAL_ANIMAL_WEIGHT) / VISUAL_FULL_WEIGHT;

    const scored: Array<{
      messageId: number;
      matchKind: "exact" | "similar";
      score: number;
      fullSim: number;
      animalSim: number | undefined;
      hamming: number;
      sourceKind: VisualSourceKind;
      rankScore: number;
    }> = [];

    const qHashLen = qHi.length;
    for (const row of rows) {
      if (!visibleIds.has(row.messageId) || row.fullVec.length !== input.fullVec.length) continue;
      let minHam = 64;
      if (row.hasDhash && qHashLen > 0) {
        for (let h = 0; h < qHashLen; h++) {
          const d = hamming64Pair(row.dhashHi, row.dhashLo, qHi[h]!, qLo[h]!);
          if (d < minHam) {
            minHam = d;
            if (minHam === 0) break;
          }
        }
      }
      const fullSim = int8Cosine(input.fullVec, qFullNorm, row.fullVec, row.fullNorm);
      const isExact =
        (minHam <= VISUAL_EXACT_MAX_HAMMING && fullSim >= VISUAL_EXACT_MIN_FULL_COS) ||
        fullSim >= VISUAL_EXACT_FULL_COS ||
        (minHam <= VISUAL_EXACT_WIDE_HAMMING && fullSim >= VISUAL_EXACT_WIDE_MIN_FULL_COS);
      // Skip animal vector dot product when the candidate cannot qualify even with animalSim = 1.0.
      if (!isExact && (mode === "exact" || fullSim < minFullForAnimal - 1e-9)) continue;
      const animalSim =
        hasQAnimal && row.animalVec !== null && row.animalNorm > 0
          ? int8Cosine(input.animalVec!, qAnimalNorm, row.animalVec, row.animalNorm)
          : undefined;
      const res = scoreVisualCandidate(mode, minHam, fullSim, animalSim, hasQAnimal);
      if (res === null) continue;
      scored.push({
        messageId: row.messageId,
        matchKind: res.matchKind,
        score: res.score,
        fullSim,
        animalSim,
        hamming: minHam,
        sourceKind: row.sourceKind,
        rankScore: res.rankScore,
      });
    }

    if (scored.length === 0) return [];
    scored.sort((a, b) => b.rankScore - a.rankScore || b.messageId - a.messageId);
    const limit = Math.max(1, Math.min(60, input.limit));

    // Down the ranking a page at a time until `limit` hits are shown: a refused hit takes no place.
    const hits: VisualDbHit[] = [];
    for (let at = 0; at < scored.length && hits.length < limit; at += VISUAL_PAGE) {
      const page = scored.slice(at, at + VISUAL_PAGE);
      const byId = new Map(this.messages.byIds(page.map((item) => item.messageId)).map((m) => [m.id, m]));
      for (const item of page) {
        const message = byId.get(item.messageId);
        if (message === undefined) continue;
        if (input.accept !== undefined && !input.accept(message)) continue;
        hits.push({
          message,
          matchKind: item.matchKind,
          score: round4(item.score),
          fullSimilarity: round4(item.fullSim),
          ...(item.animalSim === undefined ? {} : { animalSimilarity: round4(item.animalSim) }),
          hamming: item.hamming,
          sourceKind: item.sourceKind,
          rankScore: item.rankScore,
        });
        if (hits.length >= limit) break;
      }
    }
    return hits;
  }
}
