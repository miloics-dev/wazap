/// <reference lib="es2024.sharedmemory" />
/** The queue owns mutable buffers; workers only read an immutable dispatch. */
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import { log } from "../logger.js";
import type { Connection } from "./connection.js";
import { TopK } from "./vectors.js";

export const ADMISSION_CAP = 4096;
const TOTAL_ADMISSION_CAP = ADMISSION_CAP * 4;
const DIRTY_THRESHOLD = 4096;
const EXTERNAL_LIMIT = 10; // Warms in a row undone by another connection's writes before the cache gives up.
const BOOKKEEPING_BYTES = 56; // IDs plus three reusable (ID, slot) indexes.
export interface ScanRequest {
  vectors: SharedArrayBuffer;
  vectorsByteLength: number;
  order: SharedArrayBuffer;
  orderLength: number;
  dimensions: number;
  start: number;
  end: number;
  unit: Float64Array;
  limit: number;
  floor: number;
}
export interface ScoredId {
  id: number;
  score: number;
}
export interface ScanResult {
  /** Interleaved [id0, score0, id1, score1, ...] transferred zero-copy from the worker. */
  admissions: Float64Array;
  count: number;
  capped: boolean;
}
export interface VectorCacheStatus {
  state: "cold" | "loading" | "reconciling" | "ready" | "recovering" | "failed" | "disabled";
  reason?: string;
  sharedBytes: number;
  recoveries: number;
  capFallbacks: number;
}
interface Row {
  message_id: number;
  model: string;
  vec: Uint8Array;
}
class CacheLimit extends Error {}
class CacheCancelled extends Error {}

/** Opt-in: unset or 0 keeps every search on SQLite, with no cache or workers. */
export function cacheLimitBytes(): number {
  const raw = process.env.WAZAP_RECALL_CACHE_MAX_MB?.trim() || "0";
  const n = Number(raw);
  if (Number.isSafeInteger(n) && n >= 0 && n <= 1048576) return n * 1048576;
  log("recall cache: invalid WAZAP_RECALL_CACHE_MAX_MB; using SQLite");
  return 0;
}

export class VectorCache {
  private model = "";
  private dimensions = 0;
  private loaded = false;
  private generation = 0;
  private completeDimensions = true;
  private closed = false;
  private vectors = new Int8Array(new SharedArrayBuffer(0));
  private ids = new Float64Array(new SharedArrayBuffer(0));
  private order = new Float64Array(new SharedArrayBuffer(0));
  private incoming = new Float64Array(new SharedArrayBuffer(0));
  private scratch = new Float64Array(new SharedArrayBuffer(0));
  private orderCount = 0;
  private orderDirty = false;
  private orderStale = false; // A slot was freed: the sorted index holds an entry that no longer counts.
  private incomingCount = 0;
  private readonly slots = new Map<number, number>();
  private readonly free: number[] = [];
  private used = 0;
  private capacity = 0;
  private tail: Promise<unknown> = Promise.resolve();
  private warming: Promise<void> | null = null;
  private working = false;
  private state: VectorCacheStatus["state"] = "cold";
  private reason: string | undefined;
  private blocked = false;
  private recoveries = 0;
  private externals = 0; // Consecutive warms undone by another connection's write: they back off, spend no attempt, and EXTERNAL_LIMIT of them fail the cache.
  private attempting = false; // A recovery warm is under way: an external change that ends it gives its attempt back.
  private capFallbacks = 0;
  private retryAt = 0;
  private version = 0;
  private maxBytes = cacheLimitBytes();
  private recoveryDelayMs = 1000;
  private scanTimeoutMs = 15000;
  private warmTimeoutMs = 60000;
  // Slowest read-and-load rate a warm must still finish at. Measured on a desktop NVMe, a 526,297 x 3,072 byte warm
  // (1.6 GB) loads at 100-300 MiB/s; the 60 s budget failed four times on a slower host. 4 MiB/s leaves a wide margin
  // and bounds each pass over a 2048 MiB table at about 9.5 minutes.
  private warmBytesPerSec = 4 * 1048576;
  private workers: Worker[] = [];
  private readonly pending = new Map<
    Worker,
    { resolve: (hits: ScanResult) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly c: Connection) {
    if (this.maxBytes > 0)
      try {
        c.db.exec(`CREATE TEMP TABLE vector_cache_dirty(id INTEGER PRIMARY KEY);
      CREATE TEMP TRIGGER vector_cache_insert AFTER INSERT ON main.embeddings BEGIN
        INSERT INTO vector_cache_dirty VALUES (new.message_id) ON CONFLICT(id) DO NOTHING; END;
      CREATE TEMP TRIGGER vector_cache_update AFTER UPDATE ON main.embeddings BEGIN
        INSERT INTO vector_cache_dirty VALUES (old.message_id) ON CONFLICT(id) DO NOTHING;
        INSERT INTO vector_cache_dirty VALUES (new.message_id) ON CONFLICT(id) DO NOTHING; END;
      CREATE TEMP TRIGGER vector_cache_delete AFTER DELETE ON main.embeddings BEGIN
        INSERT INTO vector_cache_dirty VALUES (old.message_id) ON CONFLICT(id) DO NOTHING; END;`);
      } catch (error) {
        this.dropTracking();
        throw error;
      }
    this.timer = setInterval(() => this.maintain(), 250);
    this.timer.unref();
  }

  status(): VectorCacheStatus {
    return {
      state: this.state,
      ...(this.reason === undefined ? {} : { reason: this.reason }),
      sharedBytes: this.sharedBytes(),
      recoveries: this.recoveries,
      capFallbacks: this.capFallbacks,
    };
  }

  indexedCount(model: string): number | undefined {
    try {
      if (
        this.state !== "ready" ||
        model !== this.model ||
        !this.completeDimensions ||
        this.dataVersion() !== this.version ||
        this.c.get("SELECT id FROM vector_cache_dirty LIMIT 1") !== undefined
      )
        return undefined;
      return this.slots.size;
    } catch (error) {
      this.failQuietly(error);
      return undefined;
    }
  }

  private sharedBytes(): number {
    return (
      this.vectors.byteLength +
      this.ids.byteLength +
      this.order.byteLength +
      this.incoming.byteLength +
      this.scratch.byteLength
    );
  }

  private dataVersion(): number {
    return this.c.get<{ data_version: number }>("PRAGMA data_version")!.data_version;
  }
  private largeBacklog(): boolean {
    return this.c.get(`SELECT id FROM vector_cache_dirty LIMIT 1 OFFSET ${DIRTY_THRESHOLD}`) !== undefined;
  }

  ready(model: string, dimensions: number | undefined): boolean {
    if (
      this.closed ||
      this.blocked ||
      this.state !== "ready" ||
      !this.loaded ||
      model !== this.model ||
      dimensions !== this.dimensions
    )
      return false;
    try {
      if (this.dataVersion() !== this.version) {
        this.loaded = false;
        this.state = "cold";
        void this.warm(this.model, this.dimensions);
        return false;
      }
      if (this.largeBacklog()) {
        this.state = "reconciling";
        this.maintain();
        return false;
      }
      return true;
    } catch (error) {
      this.failQuietly(error);
      return false;
    }
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work);
    this.tail = run.catch(() => {});
    return run;
  }

  private maintain(): void {
    try {
      if (this.closed || this.blocked || this.working || this.warming !== null || this.c.db.isTransaction) return;
      if (this.state === "recovering") {
        if (Date.now() < this.retryAt) return;
        // A write from another connection is not the cache's fault: it spends no attempt, and fail() gives back
        // a counted one it ends. An attempt after an external change was never counted, so it has none to give back.
        this.attempting = this.reason !== "external_change";
        if (this.attempting) this.recoveries++;
        this.state = "cold";
        void this.warm(this.model, this.dimensions);
      } else if (
        this.loaded &&
        (this.state === "reconciling" || this.c.get("SELECT id FROM vector_cache_dirty LIMIT 1") !== undefined)
      ) {
        this.state = "reconciling";
        this.working = true;
        const generation = this.generation;
        void this.enqueue(async () => {
          try {
            this.checkGeneration(generation);
            await this.sync();
            this.checkGeneration(generation);
            if (this.dataVersion() !== this.version) {
              this.loaded = false;
              this.state = "cold";
              void this.warm(this.model, this.dimensions);
            } else if (this.loaded && this.state === "reconciling") {
              this.state = this.largeBacklog() ? "reconciling" : "ready";
            }
          } catch (error) {
            if (!(error instanceof CacheCancelled)) this.failQuietly(error);
          } finally {
            this.working = false;
          }
        });
      }
    } catch (error) {
      this.failQuietly(error);
    }
  }

  warm(model: string, dimensions?: number): Promise<void> {
    if (this.closed || this.blocked || this.state === "recovering") return Promise.resolve();
    if (this.warming !== null) return this.warming;
    if (this.loaded && model === this.model && (dimensions === undefined || dimensions === this.dimensions)) {
      this.maintain();
      return Promise.resolve();
    }
    const requestedGeneration = this.generation;
    this.warming = this.enqueue(async () => {
      if (this.closed || this.blocked || requestedGeneration !== this.generation || this.state === "recovering") return;
      const previousGeneration = this.generation;
      this.state = "loading";
      let deadline = Date.now() + this.warmTimeoutMs;
      try {
        await this.stopWorkers();
        if (this.closed) return;
        this.checkGeneration(previousGeneration);
        this.model = model;
        this.release();
        const generation = this.generation;
        if (this.maxBytes === 0) throw new CacheLimit("disabled");
        this.version = this.dataVersion();
        let after = 0,
          count = 0,
          scanned = 0;
        this.completeDimensions = true;
        this.dimensions = dimensions ?? 0;
        // Count bounded primary-key pages, not a synchronous full-table COUNT.
        for (;;) {
          this.checkDeadline(deadline);
          const rows = this.c.all<{ message_id: number; model: string; dimensions: number }>(
            "SELECT message_id, model, length(vec) AS dimensions FROM embeddings WHERE message_id > ?+0 ORDER BY message_id LIMIT 1024",
            after
          );
          if (rows.length === 0) break;
          for (const row of rows) {
            // The count pass reads every vector page too, so a slow disk earns time for what it has read.
            deadline += (row.dimensions * 1000) / this.warmBytesPerSec;
            scanned += row.dimensions;
            if (row.model === model) {
              if (this.dimensions === 0) this.dimensions = row.dimensions;
              if (row.dimensions === this.dimensions) count++;
              else this.completeDimensions = false;
            }
          }
          // Stop as soon as the compatible vectors cannot fit; the rest of the archive cannot change that.
          if (this.dimensions > 0 && count > Math.floor(this.maxBytes / (this.dimensions + BOOKKEEPING_BYTES)))
            throw new CacheLimit("size_limit");
          after = rows[rows.length - 1]!.message_id;
          await this.checkedYield(generation);
        }
        const maximum = Math.floor(this.maxBytes / (this.dimensions + BOOKKEEPING_BYTES));
        if (count > maximum) throw new CacheLimit("size_limit");
        // The load pass reads every BLOB, other models included, so its budget grows with all the bytes scanned.
        deadline = Math.max(
          deadline,
          Date.now() + this.warmTimeoutMs + Math.ceil((scanned * 1000) / this.warmBytesPerSec)
        );
        await this.allocate(Math.min(maximum, count + Math.max(1024, Math.ceil(count / 10))));
        this.checkGeneration(generation);
        after = 0;
        for (;;) {
          this.checkDeadline(deadline);
          const rows = this.c.all<Row>(
            "SELECT message_id, model, vec FROM embeddings WHERE message_id > ?+0 ORDER BY message_id LIMIT 1024",
            after
          );
          if (rows.length === 0) break;
          let additions = 0;
          for (const row of rows) {
            if (row.model === model && row.vec.length === this.dimensions && !this.slots.has(row.message_id)) {
              additions++;
            }
          }
          await this.capacityFor(additions);
          this.checkGeneration(generation);
          for (const row of rows) if (row.model === model && row.vec.length === this.dimensions) this.put(row);
          after = rows[rows.length - 1]!.message_id;
          await this.checkedYield(generation);
        }
        await this.mergeOrder();
        this.checkGeneration(generation);
        this.checkDeadline(deadline);
        await this.sync();
        this.checkGeneration(generation);
        this.checkDeadline(deadline);
        if (this.dataVersion() !== this.version) throw new Error("external_change");
        this.loaded = true;
        this.reason = undefined;
        this.attempting = false;
        this.externals = 0; // A warm that finished breaks the run of external changes.
        this.state = "ready";
      } catch (error) {
        if (!(error instanceof CacheCancelled)) this.failQuietly(error);
      }
    }).finally(() => {
      this.warming = null;
    });
    return this.warming;
  }

  private checkDeadline(deadline: number): void {
    if (this.closed || this.state === "recovering" || this.blocked) throw new Error("cancelled");
    if (Date.now() > deadline) throw new Error("warm_timeout");
  }
  private checkGeneration(generation: number): void {
    if (this.closed || generation !== this.generation || this.blocked || this.state === "recovering") {
      throw new CacheCancelled();
    }
  }

  private async checkedYield(generation: number): Promise<void> {
    await this.yield();
    this.checkGeneration(generation);
  }

  private yield(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  private async allocate(capacity: number): Promise<void> {
    const generation = this.generation;
    this.checkGeneration(generation);
    const maximum = Math.floor(this.maxBytes / (this.dimensions + BOOKKEEPING_BYTES));
    if (capacity > maximum) throw new CacheLimit("size_limit");
    const sizes = [capacity * this.dimensions, capacity * 8, capacity * 16, capacity * 16, capacity * 16];
    const maxSizes = [maximum * this.dimensions, maximum * 8, maximum * 16, maximum * 16, maximum * 16];
    const current = [this.vectors, this.ids, this.order, this.incoming, this.scratch];
    const buffers: SharedArrayBuffer[] = [];
    for (let i = 0; i < current.length; i++) {
      const source = current[i]!;
      // Only the empty placeholders are not growable (engines: Node 22.16+ grows shared buffers): nothing to copy.
      if (source.buffer.growable) {
        source.buffer.grow(sizes[i]);
        buffers.push(source.buffer);
      } else {
        buffers.push(new SharedArrayBuffer(sizes[i], { maxByteLength: maxSizes[i] }));
      }
    }
    this.checkGeneration(generation);
    // Fixed-length views on the growable SAB avoid V8's GSAB length-tracking slow path.
    this.vectors = new Int8Array(buffers[0]!, 0, sizes[0]);
    this.ids = new Float64Array(buffers[1]!, 0, capacity);
    this.order = new Float64Array(buffers[2]!, 0, capacity * 2);
    this.incoming = new Float64Array(buffers[3]!, 0, capacity * 2);
    this.scratch = new Float64Array(buffers[4]!, 0, capacity * 2);
    this.capacity = capacity;
  }

  private async capacityFor(rows: number): Promise<void> {
    const generation = this.generation;
    this.checkGeneration(generation);
    const needed = Math.max(this.used + Math.max(0, rows - this.free.length), this.incomingCount + rows);
    if (needed <= this.capacity) return;
    const maximum = Math.floor(this.maxBytes / (this.dimensions + BOOKKEEPING_BYTES));
    if (needed > maximum) throw new CacheLimit("size_limit");
    await this.allocate(
      Math.min(maximum, Math.max(needed, this.capacity + Math.max(1024, Math.ceil(this.capacity / 10))))
    );
    this.checkGeneration(generation);
  }

  private put(row: { message_id: number; vec: Uint8Array }): void {
    let slot = this.slots.get(row.message_id);
    if (slot === undefined) {
      slot = this.free.pop() ?? this.used++;
      this.slots.set(row.message_id, slot);
      this.orderDirty = true;
      this.incoming[2 * this.incomingCount] = row.message_id;
      this.incoming[2 * this.incomingCount++ + 1] = slot;
    }
    this.ids[slot] = row.message_id;
    this.vectors.set(new Int8Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength), slot * this.dimensions);
  }

  private async mergeOrder(): Promise<void> {
    const generation = this.generation;
    this.checkGeneration(generation);
    if (!this.orderDirty) return;
    // The usual case, newer messages only: nothing to interleave or drop, so append.
    if (!this.orderStale && (this.orderCount === 0 || this.incoming[0]! > this.order[2 * this.orderCount - 2]!)) {
      this.order.set(this.incoming.subarray(0, 2 * this.incomingCount), 2 * this.orderCount);
      this.orderCount += this.incomingCount;
      this.incomingCount = 0;
      this.orderDirty = false;
      return;
    }
    let a = 0,
      b = 0,
      n = 0;
    while (a < this.orderCount || b < this.incomingCount) {
      const oldId = this.order[2 * a]!,
        newId = this.incoming[2 * b]!;
      const takeOld = b === this.incomingCount || (a < this.orderCount && oldId < newId);
      if (!takeOld && a < this.orderCount && oldId === newId) a++;
      const id = takeOld ? oldId : newId,
        slot = takeOld ? this.order[2 * a++ + 1]! : this.incoming[2 * b++ + 1]!;
      if (this.ids[slot] === id) {
        this.scratch[2 * n] = id;
        this.scratch[2 * n++ + 1] = slot;
      }
      if ((a + b) % 2048 === 0) await this.checkedYield(generation);
    }
    [this.order, this.scratch] = [this.scratch, this.order];
    this.orderCount = n;
    this.incomingCount = 0;
    this.orderDirty = false;
    this.orderStale = false;
  }

  private async sync(): Promise<void> {
    const generation = this.generation;
    this.checkGeneration(generation);
    const last = this.c.get<{ id: number }>("SELECT id FROM vector_cache_dirty ORDER BY id DESC LIMIT 1")?.id ?? 0;
    let after = 0;
    while (!this.closed && after < last) {
      const rows = this.c.all<{ id: number; model: string | null; vec: Uint8Array | null }>(
        `SELECT d.id,e.model,e.vec FROM vector_cache_dirty d LEFT JOIN embeddings e ON e.message_id=d.id WHERE d.id>?+0 AND d.id<=?+0 ORDER BY d.id LIMIT 512`,
        after,
        last
      );
      if (rows.length === 0) break;
      let additions = 0;
      for (const row of rows) {
        if (
          row.model === this.model &&
          row.vec !== null &&
          row.vec.length === this.dimensions &&
          !this.slots.has(row.id)
        ) {
          additions++;
        }
      }
      if (
        Math.max(this.used + Math.max(0, additions - this.free.length), this.incomingCount + additions) > this.capacity
      ) {
        await this.capacityFor(additions);
        continue; // Re-read after a yielding growth, before consuming any IDs.
      }
      // Capacity growth may yield: consume only once the cache can apply this
      // batch synchronously; a later write reinserts the ID for the next pass.
      for (const row of rows) {
        const slot = this.slots.get(row.id);
        if (row.model === this.model && row.vec !== null && row.vec.length !== this.dimensions)
          this.completeDimensions = false;
        if (row.model === this.model && row.vec !== null && row.vec.length === this.dimensions)
          this.put({ message_id: row.id, vec: row.vec });
        else if (slot !== undefined) {
          this.ids[slot] = 0;
          this.slots.delete(row.id);
          this.free.push(slot);
          this.orderDirty = this.orderStale = true;
        }
      }
      this.c.run(
        "DELETE FROM vector_cache_dirty WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(rows.map((row) => row.id))
      );
      after = rows[rows.length - 1]!.id;
      await this.checkedYield(generation);
    }
    this.checkGeneration(generation);
    await this.mergeOrder();
    this.checkGeneration(generation);
  }

  private startWorkers(): void {
    const cap = this.orderCount >= 16_384 ? 8 : 4;
    const target = Math.max(1, Math.min(cap, availableParallelism() - 1));
    for (let i = this.workers.length; i < target; i++) {
      const worker = new Worker(new URL("./vector-worker.js", import.meta.url));
      worker.on("message", (hits: ScanResult) => {
        const task = this.pending.get(worker);
        this.pending.delete(worker);
        worker.unref();
        if (task) {
          clearTimeout(task.timer);
          task.resolve(hits);
        }
      });
      const failed = () => {
        if (this.workers.includes(worker)) this.fail(new Error("worker_failure"));
      };
      worker.on("error", failed);
      worker.on("exit", failed);
      worker.unref();
      this.workers.push(worker);
    }
  }

  private scan(worker: Worker, request: ScanRequest): Promise<ScanResult> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error("scan_timeout")), this.scanTimeoutMs);
      this.pending.set(worker, { resolve, reject, timer });
      worker.ref();
      worker.postMessage(request);
    });
  }

  rank(model: string, unit: Float64Array, limit: number, floor: number): Promise<ScoredId[] | null> {
    if (!this.ready(model, unit.length) || this.c.db.isTransaction) return Promise.resolve(null);
    return this.enqueue(async () => {
      if (!this.ready(model, unit.length) || this.c.db.isTransaction) return null;
      this.working = true;
      const generation = this.generation;
      try {
        await this.sync();
        this.checkGeneration(generation);
        if (this.closed || !this.loaded) return null;
        this.startWorkers();
        const k = Math.max(1, Math.floor(limit));
        if (k > ADMISSION_CAP) {
          this.capFallbacks++;
          return null;
        }
        const span = Math.ceil(this.orderCount / this.workers.length);
        const vectorsByteLength = this.vectors.byteLength;
        const orderLength = this.orderCount * 2;
        const parts = await Promise.all(
          this.workers.map((worker, i) =>
            this.scan(worker, {
              vectors: this.vectors.buffer,
              vectorsByteLength,
              order: this.order.buffer,
              orderLength,
              dimensions: this.dimensions,
              start: i * span,
              end: Math.min(this.orderCount, (i + 1) * span),
              unit,
              limit: k,
              floor,
            })
          )
        );
        this.checkGeneration(generation);
        let totalAdmissions = 0;
        let capped = false;
        for (const part of parts) {
          if (part.capped) {
            capped = true;
            break;
          }
          totalAdmissions += part.count;
        }
        if (capped || totalAdmissions > TOTAL_ADMISSION_CAP) {
          this.capFallbacks++;
          return null;
        }
        if (this.closed || this.dataVersion() !== this.version) {
          this.loaded = false;
          this.state = "cold";
          if (!this.closed) void this.warm(this.model, this.dimensions);
          return null;
        }
        // Every locally rejected score is below the global prefix's floor.
        // Worker shards partition `order` in ascending ID order, so walking parts
        // in shard order replays all local admissions in exact ascending ID order.
        const top = new TopK(k);
        for (const part of parts) {
          const admissions = part.admissions;
          for (let j = 0; j < part.count; j++) {
            const id = admissions[2 * j]!;
            const score = admissions[2 * j + 1]!;
            if (score > top.floor) top.push(score, id);
          }
        }
        const hits = top.sorted();
        // A hit edited or deleted during the scan scored old content, and dropping it would leave the list short of
        // what SQLite ranks from current data: the whole search goes to SQLite instead.
        if (
          hits.length > 0 &&
          this.c.get<{ id: number }>(
            "SELECT id FROM vector_cache_dirty WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1",
            JSON.stringify(hits.map((hit) => hit.id))
          ) !== undefined
        ) {
          return null;
        }
        // A search served from the recovered cache closes the incident.
        this.recoveries = this.externals = 0;
        this.attempting = false;
        return hits;
      } catch (error) {
        if (!(error instanceof CacheCancelled)) this.failQuietly(error);
        return null;
      } finally {
        this.working = false;
      }
    });
  }

  /** The cache is advisory: an error in it fails the cache, never the caller. */
  private failQuietly(error: unknown): void {
    if (!this.closed && this.state !== "recovering" && !this.blocked) this.fail(error);
  }

  private fail(error: unknown): void {
    const permanent = error instanceof CacheLimit || error instanceof RangeError;
    const code =
      error instanceof Error &&
      ["scan_timeout", "warm_timeout", "worker_failure", "external_change"].includes(error.message)
        ? error.message
        : "worker_or_warm_failure";
    this.reason =
      error instanceof CacheLimit ? error.message : error instanceof RangeError ? "allocation_failed" : code;
    if (this.attempting && this.reason === "external_change" && this.recoveries > 0) this.recoveries--;
    this.attempting = false;
    const streak = this.reason === "external_change" ? this.externals++ : this.recoveries;
    // A writer that never pauses would keep the cache warming forever: after EXTERNAL_LIMIT in a row it stays on SQLite.
    const exhausted = this.recoveries >= 3 || this.externals >= EXTERNAL_LIMIT;
    this.state = error instanceof CacheLimit ? "disabled" : permanent || exhausted ? "failed" : "recovering";
    this.blocked = permanent || exhausted;
    if (this.blocked) {
      clearInterval(this.timer);
      this.dropTracking();
    }
    this.retryAt = Date.now() + this.recoveryDelayMs * 2 ** Math.min(streak, 6);
    void this.stopWorkers();
    this.release();
    log(`recall cache: ${this.reason}; using SQLite${this.state === "recovering" ? " until bounded recovery" : ""}`);
  }

  /** Once blocked nothing reads the dirty table, so its triggers must not keep writing inside message writes. */
  private dropTracking(): void {
    try {
      this.c.db.exec(`DROP TRIGGER IF EXISTS temp.vector_cache_insert; DROP TRIGGER IF EXISTS temp.vector_cache_update;
        DROP TRIGGER IF EXISTS temp.vector_cache_delete; DROP TABLE IF EXISTS temp.vector_cache_dirty;`);
    } catch (error) {
      log(`recall cache: could not drop change tracking: ${error instanceof Error ? error.message : "unknown"}`);
    }
  }

  private stopWorkers(): Promise<void> {
    const workers = this.workers;
    this.workers = [];
    for (const task of this.pending.values()) {
      clearTimeout(task.timer);
      task.reject(new Error("Vector worker stopped"));
    }
    this.pending.clear();
    return Promise.all(workers.map((worker) => worker.terminate().catch(() => 0))).then(() => {});
  }
  private release(): void {
    this.generation++;
    this.loaded = false;
    this.used = 0;
    this.capacity = 0;
    this.orderCount = 0;
    this.incomingCount = 0;
    this.orderDirty = this.orderStale = false;
    this.slots.clear();
    this.free.length = 0;
    this.vectors = new Int8Array(new SharedArrayBuffer(0));
    this.ids = new Float64Array(new SharedArrayBuffer(0));
    this.order = new Float64Array(new SharedArrayBuffer(0));
    this.incoming = new Float64Array(new SharedArrayBuffer(0));
    this.scratch = new Float64Array(new SharedArrayBuffer(0));
  }
  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    void this.stopWorkers();
    this.release();
  }
}
