/**
 * Visual image index over `media_visual` (schema v12). Stores 64-bit dHash and
 * peak-scaled int8 Apple Vision embeddings per image message and scores queries
 * against an in-memory cache invalidated on any write or delete.
 */
import type { Connection } from "./connection.js";
import type { Messages } from "./messages.js";
import { VISIBLE } from "./rows.js";
import type { Search } from "./search.js";
import type { MessageFilter, StoredMessage } from "./types.js";
import {
  hamming64,
  int8Cosine,
  int8Norm,
  parseHex64,
  scoreVisualCandidate,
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
  dhash: bigint | null;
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
  private cache: { model: string; count: number; latest: number; ids: number; rows: CachedRow[] } | null = null;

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
    const msg = this.messages.get(sid);
    if (msg === null) return false;
    const row = this.c.get<{ source_kind: string; dims: number }>(
      "SELECT source_kind, dims FROM media_visual WHERE message_id = ? AND model = ?",
      msg.id,
      model
    );
    if (row === undefined || row.dims <= 0) return false;
    if (sourceKind === "preview") return true;
    return row.source_kind !== "preview";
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
        const msg = this.messages.get(entry.sid);
        if (msg === null || msg.type !== "image") continue;
        // Never downgrade an original/opened visual row to a preview thumbnail.
        if (entry.sourceKind === "preview") {
          const existing = this.c.get<{ source_kind: string }>(
            "SELECT source_kind FROM media_visual WHERE message_id = ? AND model = ?",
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
       LEFT JOIN media_visual mv ON mv.message_id = m.id AND mv.model = ?
       WHERE m.type = 'image' AND ${VISIBLE} AND m.id < ?
         AND (
           (md.kind = 'original' AND (mv.message_id IS NULL OR mv.source_kind = 'preview'))
           OR (
             md.kind = 'preview'
             AND mv.message_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM media mo WHERE mo.message_id = m.id AND mo.kind = 'original')
           )
         )
       ORDER BY m.id DESC LIMIT ?`,
      model,
      this.c.now(),
      before ?? NO_UPPER_BOUND,
      cap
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
    const totalLocalImages = this.c.get<{ n: number }>(
      `SELECT count(DISTINCT m.id) AS n
       FROM media md
       CROSS JOIN messages m ON m.id = md.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       WHERE md.kind IN ('original', 'preview') AND m.type = 'image' AND ${VISIBLE}`,
      now
    )!.n;
    const indexed = this.c.get<{ n: number }>(
      `SELECT count(*) AS n
       FROM media_visual mv
       CROSS JOIN messages m ON m.id = mv.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       WHERE mv.dims > 0 AND (? = '' OR mv.model = ?) AND ${VISIBLE}`,
      resolvedModel,
      resolvedModel,
      now
    )!.n;
    const skipped = this.c.get<{ n: number }>(
      `SELECT count(*) AS n
       FROM media_visual mv
       CROSS JOIN messages m ON m.id = mv.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       WHERE mv.dims = 0 AND (? = '' OR mv.model = ?) AND ${VISIBLE}`,
      resolvedModel,
      resolvedModel,
      now
    )!.n;
    const pending = this.c.get<{ n: number }>(
      `SELECT count(DISTINCT m.id) AS n
       FROM media md
       CROSS JOIN messages m ON m.id = md.message_id
       CROSS JOIN chats c ON c.id = m.chat_id
       LEFT JOIN media_visual mv ON mv.message_id = m.id AND (? = '' OR mv.model = ?)
       WHERE md.kind IN ('original', 'preview') AND m.type = 'image' AND ${VISIBLE}
         AND (
           mv.message_id IS NULL
           OR (md.kind = 'original' AND mv.source_kind = 'preview')
         )`,
      resolvedModel,
      resolvedModel,
      now
    )!.n;
    return { model: resolvedModel, indexed, skipped, pending, totalLocalImages };
  }

  private loadCache(model: string): CachedRow[] {
    // The sum of message ids changes when a chat fold moves a row to another message, which keeps count and times.
    const sig = this.c.get<{ n: number; latest: number; ids: number }>(
      "SELECT count(*) AS n, coalesce(max(updated_at), 0) AS latest, coalesce(sum(message_id), 0) AS ids FROM media_visual WHERE model = ? AND dims > 0",
      model
    )!;
    if (
      this.cache !== null &&
      this.cache.model === model &&
      this.cache.count === sig.n &&
      this.cache.latest === sig.latest &&
      this.cache.ids === sig.ids
    ) {
      return this.cache.rows;
    }
    const rawRows = this.c.all<{
      message_id: number;
      dhash: string;
      full_vec: Uint8Array;
      animal_vec: Uint8Array | null;
      source_kind: string;
    }>("SELECT message_id, dhash, full_vec, animal_vec, source_kind FROM media_visual WHERE model = ? AND dims > 0", model);
    const rows: CachedRow[] = [];
    for (const row of rawRows) {
      if (row.full_vec.byteLength === 0) continue;
      const fullVec = asInt8(row.full_vec);
      const animalVec = row.animal_vec !== null && row.animal_vec.byteLength === fullVec.length ? asInt8(row.animal_vec) : null;
      rows.push({
        messageId: row.message_id,
        dhash: parseHex64(row.dhash),
        fullVec,
        fullNorm: int8Norm(fullVec),
        animalVec,
        animalNorm: animalVec === null ? 0 : int8Norm(animalVec),
        sourceKind: (row.source_kind === "preview" || row.source_kind === "opened" ? row.source_kind : "original"),
      });
    }
    this.cache = { model, count: sig.n, latest: sig.latest, ids: sig.ids, rows };
    return rows;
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
    const visibleIds = new Set<number>(
      this.c
        .all<{ id: number }>(
          `SELECT mv.message_id AS id
           FROM media_visual mv
           CROSS JOIN messages m ON m.id = mv.message_id
           CROSS JOIN chats c ON c.id = m.chat_id
           WHERE mv.model = ? AND mv.dims > 0 AND ${filter.where}`,
          input.model,
          ...filter.params
        )
        .map((r) => r.id)
    );
    if (visibleIds.size === 0) return [];

    const qHashes: bigint[] = [];
    const seenHash = new Set<bigint>();
    const addHash = (hex: string | undefined): void => {
      if (hex === undefined) return;
      const parsed = parseHex64(hex);
      if (parsed !== null && !seenHash.has(parsed)) {
        seenHash.add(parsed);
        qHashes.push(parsed);
      }
    };
    addHash(input.dhash);
    if (input.dhashRot !== undefined) {
      for (const h of input.dhashRot) addHash(h);
    }

    const qFullNorm = int8Norm(input.fullVec);
    const hasQAnimal = input.animalVec !== undefined && input.animalVec.length === input.fullVec.length;
    const qAnimalNorm = hasQAnimal ? int8Norm(input.animalVec!) : 0;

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

    for (const row of rows) {
      if (!visibleIds.has(row.messageId) || row.fullVec.length !== input.fullVec.length) continue;
      let minHam = 64;
      if (row.dhash !== null && qHashes.length > 0) {
        for (const qh of qHashes) {
          const d = hamming64(row.dhash, qh);
          if (d < minHam) minHam = d;
        }
      }
      const fullSim = int8Cosine(input.fullVec, qFullNorm, row.fullVec, row.fullNorm);
      const animalSim =
        hasQAnimal && row.animalVec !== null && row.animalNorm > 0
          ? int8Cosine(input.animalVec!, qAnimalNorm, row.animalVec, row.animalNorm)
          : undefined;
      const res = scoreVisualCandidate(input.mode, minHam, fullSim, animalSim, hasQAnimal);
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
