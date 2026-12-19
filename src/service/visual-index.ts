/**
 * Opt-in background visual image indexing and `search_by_image` execution for
 * one account (WAZAP_VISUAL_INDEX=local).
 *
 * Indexes kept image originals (and preview-only images until an original is
 * kept or opened via `get_media`) in batches of 32 through the local
 * `vision-embed` helper (visual.ts). Off by default, and never downloads media on its own.
 */
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { visualIndexOn, type AccountPaths, type Config } from "../config.js";
import type { AccountDb, StoredMessage, VisualEntryInput, VisualSourceKind } from "../db/index.js";
import { WazapError } from "../errors.js";
import { STATUS_JID } from "../ids.js";
import { log, logError } from "../logger.js";
import { normalizeTag, withoutPrivateQuote } from "../private-contacts.js";
import {
  extractVisualBuffer,
  VISUAL_HELPER_MISSING,
  visualAvailable,
  type VisualBackendInfo,
  type VisualBatchRunner,
  type VisualExtract,
  type VisualInfoRunner,
  type VisualQueryRunner,
  type VisualSearchMode,
} from "../visual.js";
import type {
  Synced,
  VisualHit,
  VisualSearchAnswer,
  VisualSearchOptions,
  VisualStatus,
} from "../wa-types.js";
import type { AccountIdentity } from "./identity.js";
import { CONTEXT_SHOWN, contextRows, renderContexts } from "./search-context.js";
import { pageLimit } from "./util.js";
import { withMapText, type MessageViews } from "./views.js";

const KEPT_NAME = /^\d+-[0-9a-f]{8}\.[a-z0-9]{1,16}$/i;
const PREVIEW_NAME = /^[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]{2,239}$/;
const VISUAL_BATCH = 32;
const STOP_WAIT_MS = 3_000;
const DEFAULT_PACE_MS = 50;
/** How long a helper that failed to start is left alone before it is asked again. */
const HELPER_RETRY_MS = 10 * 60_000;
const STATUS_CACHE_TTL_MS = 10_000;
const MAX_VISUAL_LIMIT = 30;
const MAX_QUERY_FILE_BYTES = 25 * 1024 * 1024;

export interface VisualHost {
  db(): AccountDb;
  readyDb(): AccountDb | null;
  stopped(): boolean;
  guarded<T>(work: () => Promise<T>): Promise<T>;
  ensureConnected(): void;
  waitForSync(): Promise<void>;
  synced<T>(data: T): Synced<T>;
  infoRunner(): VisualInfoRunner;
  queryRunner(): VisualQueryRunner;
  batchRunner(): VisualBatchRunner;
  customRunner(): boolean;
}

function isAborted(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || (err as NodeJS.ErrnoException).code === "ABORT_ERR");
}

function sourceHashOf(kind: VisualSourceKind, filePath: string, size: number): string {
  return createHash("sha256").update(`${kind}|${basename(filePath)}|${size}`).digest("hex").slice(0, 16);
}

interface QueuedVisual {
  sid: string;
  kind: "original" | "preview";
  path: string;
}

export class AccountVisualIndex {
  private readonly queue: QueuedVisual[] = [];
  private readonly queued = new Set<string>();
  private worker: Promise<void> | null = null;
  private backlogPending = false;
  private stopping = false;
  private warnedMissing = false;
  private activeAbort: AbortController | null = null;
  private readonly openedTasks = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private activeModel: string | null = null;
  /** Until when a helper that failed to start is not asked again (Date.now() ms); 0 when it is fine. */
  private retryAt = 0;
  /** Work came in while the helper was failing: the backlog scan picks it up once it may be asked again. */
  private backlogAfterRetry = false;
  /** Wakes the worker when the pause ends, so deferred work does not wait for the next photo. */
  private retryTimer: NodeJS.Timeout | null = null;
  private cachedStats: { db: AccountDb; at: number; writeVersion: number; status: VisualStatus } | null = null;
  /** Delay between batches so visual indexing stays polite on CPU; tests set 0. */
  paceMs = DEFAULT_PACE_MS;
  /** How long a helper that failed to start is left alone; tests shorten it. */
  retryMs = HELPER_RETRY_MS;

  constructor(
    private readonly host: VisualHost,
    private readonly identity: AccountIdentity,
    private readonly views: MessageViews,
    private readonly config: Config,
    private readonly paths: AccountPaths
  ) {}

  get enabled(): boolean {
    return visualIndexOn(this.config) && this.config.command === "serve";
  }

  private available(): boolean {
    if (!this.enabled || this.stopping || this.host.stopped()) return false;
    if (this.host.customRunner()) return true;
    if (visualAvailable(this.config.dataDir)) return true;
    if (!this.warnedMissing) {
      this.warnedMissing = true;
      log(`visual: WAZAP_VISUAL_INDEX=local is set, but ${VISUAL_HELPER_MISSING}`);
    }
    return false;
  }

  private located(kind: "original" | "preview", storedPath: string): string | null {
    const name = basename(storedPath);
    if (name.includes("..")) return null;
    if (kind === "original") return KEPT_NAME.test(name) ? join(this.paths.keptDir, name) : null;
    return PREVIEW_NAME.test(name) ? join(this.paths.previewsDir, name) : null;
  }

  private async resolveModel(signal?: AbortSignal): Promise<string | null> {
    if (this.activeModel !== null) return this.activeModel;
    if (Date.now() < this.retryAt) return null;
    try {
      const info: VisualBackendInfo = await this.host.infoRunner()(signal);
      this.activeModel = info.model;
      return info.model;
    } catch (err) {
      if (!isAborted(err)) {
        logError("visual", err);
        // A helper that cannot start is asked again only after a pause, not once per photo that arrives.
        this.retryAt = Date.now() + this.retryMs;
      }
      return null;
    }
  }

  /** While the helper is failing, new work waits for the backlog scan instead of queueing. */
  private waiting(): boolean {
    if (Date.now() >= this.retryAt) return false;
    this.deferToBacklog();
    return true;
  }

  /** Leaves work to the backlog scan, and makes sure one runs when the pause ends. */
  private deferToBacklog(): void {
    this.backlogAfterRetry = true;
    if (this.retryTimer !== null || this.stopping) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.kick();
    }, Math.max(0, this.retryAt - Date.now()));
    this.retryTimer.unref();
  }

  /** Called once after storage and kept-media boot: schedules backlog visual indexing, newest first. */
  boot(): void {
    if (!this.available()) return;
    this.backlogPending = true;
    this.kick();
  }

  /** A kept image original was just stored: enqueue it ahead of older backlog items. */
  noteKept(sid: string, path: string): void {
    if (!this.available() || this.waiting() || this.queued.has(sid)) return;
    this.queued.add(sid);
    this.queue.unshift({ sid, kind: "original", path });
    this.kick();
  }

  /** A photo's preview was just made (read_messages): index it until its original is kept or opened. */
  notePreview(sid: string, path: string): void {
    if (!this.available() || this.waiting() || this.queued.has(sid)) return;
    this.queued.add(sid);
    this.queue.push({ sid, kind: "preview", path });
    this.kick();
  }

  /** An image was opened on demand (get_media): index it visually if not yet indexed as original/opened. */
  noteOpened(sid: string, buffer: Buffer, mime: string): void {
    if (!this.available() || this.waiting() || !/^image\//i.test(mime) || /^image\/svg/i.test(mime)) return;
    if (this.openedTasks.has(sid)) return;
    const abort = new AbortController();
    const done = (async () => {
      try {
        const model = await this.resolveModel(abort.signal);
        if (model === null || this.stopping || this.host.stopped()) return;
        const db = this.host.readyDb();
        if (db === null || !db.isOpen) return;
        if (db.visual.has(sid, model, "opened")) return;
        const extracted = await extractVisualBuffer(buffer, mime, this.host.queryRunner(), abort.signal);
        if (this.stopping || this.host.stopped()) return;
        const liveDb = this.host.readyDb();
        if (liveDb === null || !liveDb.isOpen) return;
        const hash = createHash("sha256").update(buffer).digest("hex").slice(0, 16);
        if (extracted.ok && extracted.fullVec !== undefined && extracted.dims !== undefined && extracted.dims > 0) {
          liveDb.visual.put({
            sid,
            model: extracted.model ?? model,
            sourceKind: "opened",
            sourceHash: hash,
            dhash: extracted.dhash ?? "",
            dims: extracted.dims,
            fullVec: extracted.fullVec,
            animalVec: extracted.animalVec ?? null,
          });
          this.cachedStats = null;
        }
      } catch (err) {
        if (!isAborted(err)) logError("visual", err);
      } finally {
        this.openedTasks.delete(sid);
      }
    })();
    this.openedTasks.set(sid, { abort, done });
  }

  clearStatusCache(): void {
    this.cachedStats = null;
  }

  status(): VisualStatus {
    const now = Date.now();
    const db = this.host.readyDb();
    const canCache = db !== null && db.isOpen && !db.readOnly && !db.inTransaction;
    const writeVer = canCache ? db.writeVersion : -1;
    if (
      canCache &&
      this.cachedStats !== null &&
      this.cachedStats.db === db &&
      this.cachedStats.writeVersion === writeVer &&
      (this.activeModel === null || this.cachedStats.status.model === this.activeModel) &&
      now - this.cachedStats.at < STATUS_CACHE_TTL_MS
    ) {
      return this.cachedStats.status;
    }
    const counts = db !== null && db.isOpen ? db.visual.stats(this.activeModel ?? undefined) : null;
    const ready = this.host.customRunner() || visualAvailable(this.config.dataDir);
    const enabled = visualIndexOn(this.config);
    const state: VisualStatus["state"] = !enabled
      ? "off"
      : !ready
        ? "unavailable"
        : (counts?.pending ?? 0) > 0
          ? "indexing"
          : "ready";
    const status: VisualStatus = {
      enabled,
      state,
      ...(this.activeModel !== null ? { model: this.activeModel } : counts?.model ? { model: counts.model } : {}),
      indexed: counts?.indexed ?? 0,
      pending: counts?.pending ?? 0,
      total_local_images: counts?.totalLocalImages ?? 0,
    };
    if (canCache) this.cachedStats = { db, at: now, writeVersion: writeVer, status };
    return status;
  }

  /**
   * Searches this account's visually indexed images against a local file or
   * inline image buffer, applying standard `#private`, `#no-catchup`, chat,
   * sender, tag, and date filters plus nearby source contexts.
   */
  searchByImage(
    query: { filePath?: string; buffer?: Buffer; mime?: string; messageId?: string },
    mode: VisualSearchMode,
    chatId: string | undefined,
    limit: number,
    opts: VisualSearchOptions = {}
  ): Promise<Synced<VisualSearchAnswer>> {
    return this.host.guarded(async () => {
      this.host.ensureConnected();
      await this.host.waitForSync();
      const boundedLimit = Math.min(MAX_VISUAL_LIMIT, pageLimit(limit));

      const scope = chatId === undefined ? undefined : this.identity.resolveId(chatId);
      const scopes =
        opts.chatIds !== undefined && opts.chatIds.length > 0
          ? opts.chatIds.map((id) => this.identity.resolveId(id))
          : undefined;
      const scoped = scope !== undefined || scopes !== undefined;

      let referenceId: number | undefined;
      let verifyReference: VisualSearchAnswer["verifyReference"];
      let extracted: VisualExtract;
      try {
        if (query.messageId !== undefined) {
          const sid = query.messageId;
          const missing = () => new WazapError(
            "INVALID_ID", "No visible indexed query image.", "Pass an indexed photo message_id on this account"
          );
          if (!visualIndexOn(this.config)) throw missing();
          // Constraining the results to another chat never grants access to a private example.
          const visible = (rules: Pick<VisualSearchOptions, "private" | "noCatchup">) => {
            const message = this.host.db().messages.get(sid, { light: true });
            if (!message || message.type !== "image" || message.chatJid === STATUS_JID) throw missing();
            if (scope !== message.chatJid && !scopes?.includes(message.chatJid)) {
              if (this.identity.privateScope(rules.private ?? { others: [] })?.message(message) ||
                  this.identity.noCatchupScope(rules.noCatchup ?? { others: [] }, "")?.message(message)) throw missing();
            }
            return message;
          };
          const reference = visible(opts);
          const features = this.host.db().visual.example(reference);
          if (!features) throw missing();
          referenceId = reference.id;
          verifyReference = (rules) => {
            if (visible(rules).id !== reference.id) throw missing();
          };
          extracted = { path: "", ok: true, ...features };
        } else if (query.buffer !== undefined) {
          extracted = await extractVisualBuffer(
            query.buffer,
            query.mime ?? "image/jpeg",
            this.host.queryRunner(),
            opts.signal
          );
        } else if (query.filePath !== undefined) {
          if (!isAbsolute(query.filePath)) {
            throw new WazapError(
              "INVALID_ID",
              "file_path must be an absolute path.",
              "Pass an absolute path to a local image file, or pass data_base64"
            );
          }
          const info = await stat(query.filePath).catch(() => {
            throw new WazapError(
              "INVALID_ID",
              "Query image file is not accessible.",
              "Pass a readable absolute path to an image file, or pass data_base64"
            );
          });
          if (!info.isFile()) {
            throw new WazapError("INVALID_ID", "file_path must point to a regular image file.", "Pass a path to an image file");
          }
          if (info.size === 0) {
            throw new WazapError("INVALID_ID", "Query image file is empty.", "Pass a valid image file");
          }
          if (info.size > MAX_QUERY_FILE_BYTES) {
            throw new WazapError("FILE_TOO_LARGE", "Query image exceeds 25 MB.", "Resize the query image and try again");
          }
          extracted = await this.host.queryRunner()(query.filePath, opts.signal);
        } else {
          throw new WazapError("INVALID_ID", "Pass either file_path or data_base64.", "Provide one query image");
        }
      } catch (err) {
        if (err instanceof WazapError) throw err;
        throw new WazapError(
          "SERVICE_ERROR",
          `Visual extractor failed: ${err instanceof Error ? err.message : String(err)}`,
          "Check that the file is a valid image; on macOS the visual helper needs the Xcode Command Line Tools (`xcode-select --install`)"
        );
      }

      if (!extracted.ok || extracted.fullVec === undefined || extracted.model === undefined) {
        throw new WazapError(
          "INVALID_ID",
          `Could not analyze query image: ${extracted.error ?? "unsupported or corrupt image"}.`,
          "Pass a valid JPEG, PNG, WebP, HEIC or GIF image"
        );
      }
      if (referenceId === undefined) this.activeModel = extracted.model;
      // The helper answers again: work left during its pause need not wait for the pause to end.
      if (referenceId === undefined && this.retryAt !== 0) {
        this.retryAt = 0;
        this.kick();
      }

      const from = this.identity.senderFilter(opts.from);
      const people = !scoped ? this.identity.privateScope(opts.private) : null;
      const author = people !== null && from !== undefined && people.names(from) ? from : undefined;
      const broad = !scoped && from === undefined && opts.tag === undefined;
      const noCatchup = broad ? this.identity.noCatchupScope(opts.noCatchup, "") : null;

      const db = this.host.db();
      const now = Date.now();
      const canCache = db.isOpen && !db.readOnly && !db.inTransaction;
      const writeVer = canCache ? db.writeVersion : -1;
      let statsIndexed: number;
      let statsPending: number;
      let statsTotal: number;
      if (
        canCache &&
        this.cachedStats !== null &&
        this.cachedStats.db === db &&
        this.cachedStats.writeVersion === writeVer &&
        this.cachedStats.status.model === extracted.model &&
        now - this.cachedStats.at < STATUS_CACHE_TTL_MS
      ) {
        statsIndexed = this.cachedStats.status.indexed;
        statsPending = this.cachedStats.status.pending;
        statsTotal = this.cachedStats.status.total_local_images;
      } else {
        const fresh = db.visual.stats(extracted.model);
        statsIndexed = fresh.indexed;
        statsPending = fresh.pending;
        statsTotal = fresh.totalLocalImages;
        const freshState: VisualStatus["state"] =
          !visualIndexOn(this.config)
            ? "off"
            : statsPending > 0
              ? "indexing"
              : "ready";
        if (canCache && referenceId === undefined) {
          this.cachedStats = {
            db,
            at: now,
            writeVersion: writeVer,
            status: {
              enabled: visualIndexOn(this.config),
              state: freshState,
              model: extracted.model,
              indexed: statsIndexed,
              pending: statsPending,
              total_local_images: statsTotal,
            },
          };
        }
      }
      // Refused hits are counted here and take no place in the limit (db.visual.search keeps reading down the ranking).
      let privateOmitted = 0;
      let noCatchupOmitted = 0;
      const noCatchupChatIds = new Set<number>();
      const accept = (message: StoredMessage): boolean => {
        if (message.chatJid === STATUS_JID || message.id === referenceId) return false;
        if (people !== null && author === undefined && people.message(message)) {
          privateOmitted++;
          return false;
        }
        if (noCatchup !== null && noCatchup.chatIds.has(message.chatId)) {
          noCatchupOmitted++;
          noCatchupChatIds.add(message.chatId);
          return false;
        }
        return true;
      };
      const kept = db.visual.search({
        model: extracted.model,
        mode,
        dhash: extracted.dhash ?? "",
        ...(extracted.dhashRot === undefined ? {} : { dhashRot: extracted.dhashRot }),
        fullVec: extracted.fullVec,
        ...(extracted.animalVec === undefined ? {} : { animalVec: extracted.animalVec }),
        limit: boundedLimit,
        accept,
        ...(scopes !== undefined ? { chats: scopes } : scope === undefined ? {} : { chat: scope }),
        ...(from === undefined ? {} : { from }),
        ...(opts.tag === undefined ? {} : { tag: normalizeTag(opts.tag) }),
        ...(opts.sinceMs === undefined ? {} : { since: opts.sinceMs }),
        ...(opts.untilMs === undefined ? {} : { until: opts.untilMs }),
      });

      const noCatchupNames =
        noCatchupOmitted > 0 && noCatchup !== null
          ? noCatchup.namesFor(noCatchupChatIds, people === null ? undefined : (jid) => people.names(jid))
          : [];

      const renderedViews = this.views
        .viewsOfStored(kept.map((hit) => hit.message))
        // As search does: a quote by another #private person keeps no words, even when `from` names one of them.
        .map((view, i) => withMapText(people === null ? view : withoutPrivateQuote(view, people, author), kept[i]!.message));
      const messages: VisualHit[] = kept.map((hit, i) => ({
        message: renderedViews[i]!,
        match_kind: hit.matchKind,
        score: hit.score,
        full_similarity: hit.fullSimilarity,
        ...(hit.animalSimilarity === undefined ? {} : { animal_similarity: hit.animalSimilarity }),
        hamming: hit.hamming,
        source_kind: hit.sourceKind,
      }));

      let contexts = undefined;
      if (opts.includeContext !== false && kept.length > 0) {
        const topStored: StoredMessage[] = kept.slice(0, CONTEXT_SHOWN).map((h) => h.message);
        const rows = new Map<number, StoredMessage[]>(
          topStored.map((m) => [m.id, contextRows(db, m, opts, people, author)])
        );
        contexts = renderContexts(topStored, rows, this.views, people, author);
      }

      const indexState: VisualStatus["state"] =
        !visualIndexOn(this.config)
          ? "off"
          : statsPending > 0
            ? "indexing"
            : "ready";

      return this.host.synced<VisualSearchAnswer>({
        ...(verifyReference === undefined ? {} : { verifyReference }),
        mode,
        hits: messages,
        ...(contexts === undefined || contexts.length === 0 ? {} : { contexts }),
        ...(extracted.animalLabel === undefined ? {} : { query_animal: extracted.animalLabel }),
        index: {
          enabled: visualIndexOn(this.config),
          state: indexState,
          model: extracted.model,
          indexed: statsIndexed,
          pending: statsPending,
          total_local_images: statsTotal,
        },
        ...(privateOmitted === 0 ? {} : { privateOmitted }),
        ...(noCatchupOmitted === 0 ? {} : { noCatchupOmitted }),
        ...(noCatchupNames === undefined || noCatchupNames.length === 0 ? {} : { noCatchupNames }),
      });
    });
  }

  private kick(): void {
    if (this.worker !== null || this.stopping || this.host.stopped()) return;
    if (Date.now() < this.retryAt) {
      // A timer can fire a moment before the clock reaches the pause's end: deferred work keeps its wakeup.
      if (this.backlogAfterRetry) this.deferToBacklog();
      return;
    }
    if (this.backlogAfterRetry) {
      this.backlogAfterRetry = false;
      this.backlogPending = true;
    }
    this.worker = this.drain()
      .catch((err: unknown) => logError("visual", err))
      .finally(() => {
        this.worker = null;
        if (!this.stopping && !this.host.stopped() && (this.queue.length > 0 || this.backlogPending || this.backlogAfterRetry)) {
          this.kick();
        }
      });
  }

  private async drain(): Promise<void> {
    const abort = new AbortController();
    this.activeAbort = abort;
    try {
      const model = await this.resolveModel(abort.signal);
      if (model === null) {
        // Nothing can be indexed now: what was queued is left to the backlog scan, which finds every image not yet indexed.
        if (this.queue.length > 0 || this.backlogPending) this.deferToBacklog();
        this.queue.length = 0;
        this.queued.clear();
        this.backlogPending = false;
        return;
      }
      let cursor: number | undefined;
      for (;;) {
        if (this.stopping || this.host.stopped()) return;
        if (this.queue.length > 0) {
          const batch = this.queue.splice(0, 16);
          for (const item of batch) this.queued.delete(item.sid);
          await this.indexBatch(model, batch, abort.signal);
          if (this.paceMs > 0 && !this.stopping) await sleep(this.paceMs);
          continue;
        }
        if (!this.backlogPending) return;
        const db = this.host.readyDb();
        if (db === null || !db.isOpen) {
          this.backlogPending = false;
          return;
        }
        const page = db.visual.pendingImages(model, VISUAL_BATCH, cursor);
        if (page.length === 0) {
          this.backlogPending = false;
          return;
        }
        await this.indexBatch(model, page, abort.signal);
        cursor = page[page.length - 1]!.id;
        if (page.length < VISUAL_BATCH) {
          this.backlogPending = false;
          return;
        }
        if (this.paceMs > 0 && !this.stopping) await sleep(this.paceMs);
      }
    } finally {
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  private async indexBatch(model: string, items: readonly QueuedVisual[], signal: AbortSignal): Promise<void> {
    if (items.length === 0 || this.stopping || this.host.stopped()) return;
    const db = this.host.readyDb();
    if (db === null || !db.isOpen) return;

    const toExtract: Array<{ item: QueuedVisual; fullPath: string; hash: string }> = [];
    const skipped: VisualEntryInput[] = [];

    for (const item of items) {
      if (db.visual.has(item.sid, model, item.kind)) continue;
      const fullPath = this.located(item.kind, item.path);
      if (fullPath === null) {
        skipped.push({
          sid: item.sid,
          model,
          sourceKind: item.kind,
          sourceHash: sourceHashOf(item.kind, item.path, 0),
          dhash: "",
          dims: 0,
          fullVec: new Int8Array(0),
          animalVec: null,
        });
        continue;
      }
      try {
        const st = await stat(fullPath);
        if (!st.isFile() || st.size === 0) {
          skipped.push({
            sid: item.sid,
            model,
            sourceKind: item.kind,
            sourceHash: sourceHashOf(item.kind, fullPath, 0),
            dhash: "",
            dims: 0,
            fullVec: new Int8Array(0),
            animalVec: null,
          });
          continue;
        }
        toExtract.push({ item, fullPath, hash: sourceHashOf(item.kind, fullPath, st.size) });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          // Missing file on disk: record sentinel so backlog does not spin on deleted files.
          skipped.push({
            sid: item.sid,
            model,
            sourceKind: item.kind,
            sourceHash: sourceHashOf(item.kind, fullPath, 0),
            dhash: "",
            dims: 0,
            fullVec: new Int8Array(0),
            animalVec: null,
          });
        } else {
          logError("visual", err);
        }
      }
    }

    const toSave: VisualEntryInput[] = [...skipped];
    if (toExtract.length > 0) {
      try {
        const extracted = await this.host.batchRunner()(
          toExtract.map((e) => e.fullPath),
          signal
        );
        if (this.stopping || this.host.stopped()) return;
        const byPath = new Map(extracted.map((r) => [r.path, r]));
        for (const entry of toExtract) {
          const res = byPath.get(entry.fullPath);
          if (res === undefined) continue;
          if (!res.ok || res.fullVec === undefined || res.dims === undefined || res.dims <= 0) {
            toSave.push({
              sid: entry.item.sid,
              model,
              sourceKind: entry.item.kind,
              sourceHash: entry.hash,
              dhash: "",
              dims: 0,
              fullVec: new Int8Array(0),
              animalVec: null,
            });
            continue;
          }
          toSave.push({
            sid: entry.item.sid,
            model: res.model ?? model,
            sourceKind: entry.item.kind,
            sourceHash: entry.hash,
            dhash: res.dhash ?? "",
            dims: res.dims,
            fullVec: res.fullVec,
            animalVec: res.animalVec ?? null,
          });
        }
      } catch (err) {
        if (!isAborted(err)) logError("visual", err);
        return;
      }
    }

    if (toSave.length > 0) {
      const liveDb = this.host.readyDb();
      if (liveDb !== null && liveDb.isOpen) {
        liveDb.visual.putBatch(toSave);
        this.cachedStats = null;
      }
    }
  }

  /** Settles once the active visual indexing pass and any in-flight noteOpened tasks finish (test helper). */
  async idle(): Promise<void> {
    while (this.worker !== null || this.openedTasks.size > 0) {
      if (this.worker !== null) await this.worker;
      if (this.openedTasks.size > 0) {
        await Promise.allSettled([...this.openedTasks.values()].map((task) => task.done));
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.backlogPending = false;
    this.queue.length = 0;
    this.queued.clear();
    this.activeAbort?.abort();
    const pending: Array<Promise<unknown>> = [];
    if (this.worker !== null) pending.push(this.worker.catch(() => {}));
    for (const task of this.openedTasks.values()) {
      task.abort.abort();
      pending.push(task.done.catch(() => {}));
    }
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<void>((done) => {
      timer = setTimeout(done, STOP_WAIT_MS);
      timer.unref();
    });
    await Promise.race([Promise.allSettled(pending), waited]);
    if (timer !== undefined) clearTimeout(timer);
  }
}
