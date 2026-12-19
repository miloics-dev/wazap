import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { entities, entityQuery, labelOf, sharedEntities } from "./entity-signals.js";
import { direct, restricted, type Evidence } from "./evidence.js";

export type MemoryConfig = { dir: string; scope: string };
export type MemoryRow = Pick<
  Evidence,
  | "source"
  | "account_id"
  | "chat_id"
  | "chat_name"
  | "message_id"
  | "timestamp"
  | "from_me"
  | "text"
  | "truncated"
  | "chat_kind"
>;
export type Memory = {
  matches(item: MemoryRow): boolean;
  score(item: MemoryRow): number;
  related(a: MemoryRow, b: MemoryRow): "same_burst" | "shared_entities" | undefined;
  kinds(item: MemoryRow): string[];
};

// A bounded fixed-width cache of keyed tags. There are no text, source IDs,
// timestamps, names, links or query strings to fetch. A match can affect
// ranking only after the caller reads the same row under current policy.
// Sorted by the row tag, followed by two chat-window tags and up to ten
// entity tags. The first 32 bytes authenticate the header and all records.
const width = 16,
  stride = 13 * width,
  header = 32 + 8;
const maxRows = 150000;
const maxAge = 24 * 3600000;
const windowMs = 30 * 60000;

function files({ dir, scope }: MemoryConfig, create: boolean) {
  if (!isAbsolute(dir) || !scope || !process.getuid) throw new Error("Missing private memory scope");
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o077) !== 0)
    throw new Error("Unsafe memory directory");
  return { seed: join(dir, "memory.key"), index: join(dir, "events.bin") };
}
function load(path: string, max: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > max || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0)
      throw new Error("Invalid memory cache");
    const result = readFileSync(fd);
    if (result.length !== st.size) throw new Error("Changed memory cache");
    return result;
  } finally {
    closeSync(fd);
  }
}
function scopedKey(path: string, scope: string, create = false) {
  if (create) {
    try {
      writeFileSync(path, randomBytes(32), { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const seed = load(path, 32);
  if (seed.length !== 32) throw new Error("Invalid memory key");
  return createHmac("sha256", seed).update("local-memory-v1\0").update(scope).digest();
}

function signals(key: Buffer) {
  function tag(kind: string, value: string) {
    return createHmac("sha256", key).update(kind).update(value).digest().subarray(0, width);
  }
  function row(r: MemoryRow) {
    if (
      !r.text ||
      r.truncated ||
      r.chat_kind ||
      restricted(r) ||
      !r.message_id ||
      !Number.isFinite(Date.parse(r.timestamp)) ||
      !direct(r.source, r.chat_id, "direct")
    )
      return;
    return tag(
      "row",
      JSON.stringify([
        r.source,
        r.account_id,
        r.chat_id,
        r.chat_name,
        r.message_id,
        Date.parse(r.timestamp),
        r.from_me,
        r.text,
      ])
    );
  }
  function burst(r: MemoryRow, offset: number) {
    const bucket = Math.floor((Date.parse(r.timestamp) + offset) / windowMs);
    return tag("window", JSON.stringify([r.source, r.account_id, r.chat_id, offset, bucket]));
  }
  function authenticate(data: Buffer) {
    return createHmac("sha256", key).update("index").update(data.subarray(32)).digest();
  }
  return { row, burst, authenticate, entity: (label: string) => tag("label", label) };
}

// Detect a replacement while the async readers were still running. In
// particular, an earlier slow scan must not replace a completed refresh.
function generation(index: string) {
  const file = lstatSync(index, { bigint: true, throwIfNoEntry: false });
  if (!file) return;
  if (!file.isFile() || file.nlink !== 1n || file.uid !== BigInt(process.getuid!()) || (file.mode & 0o077n) !== 0n)
    throw new Error("Unsafe memory cache");
  return [file.dev, file.ino, file.ctimeNs].join("/");
}

// Build off to the side. If either checked reader fails, do not publish a
// half-index. A full rebuild also drops deletions, edits and revoked chats.
export async function refreshMemory(config: MemoryConfig, rows: Iterable<MemoryRow> | AsyncIterable<MemoryRow>) {
  const { seed, index } = files(config, true);
  const previous = generation(index);
  const started = Date.now();
  const signing = scopedKey(seed, config.scope, true);
  const sign = signals(signing);
  const records: Buffer[] = [];
  const bursts = new Set<string>();
  const known = new Map<string, Buffer>();
  for await (const r of rows) {
    const id = sign.row(r);
    if (!id) continue;
    if (records.length >= maxRows) throw new Error("Memory index capacity exceeded");
    const buf = Buffer.alloc(stride);
    id.copy(buf);
    // Staggering windows avoids a hard split at the hour. A window's
    // existence never depends on any other (potentially revoked) message.
    const window = sign.burst(r, 0);
    bursts.add(window.toString("base64url"));
    window.copy(buf, width);
    sign.burst(r, windowMs / 2).copy(buf, width * 2);
    const hints = entities(r.text!, r.chat_name).slice(0, 10);
    hints.forEach((hint, i) => {
      const label = labelOf(hint);
      let token = known.get(label);
      if (!token) {
        token = sign.entity(label);
        if (known.size < 20000) known.set(label, token);
      }
      token.copy(buf, (3 + i) * width);
    });
    records.push(buf);
  }
  records.sort(Buffer.compare);
  const data = Buffer.concat([Buffer.alloc(header), ...records]);
  data.writeDoubleBE(started, 32);
  sign.authenticate(data).copy(data);
  files(config, false);
  if (!timingSafeEqual(signing, scopedKey(seed, config.scope))) throw new Error("Memory key changed");
  const tmp = index + "." + randomBytes(12).toString("hex");
  try {
    writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    if (generation(index) !== previous) throw new Error("Memory cache changed during refresh");
    renameSync(tmp, index);
  } finally {
    rmSync(tmp, { force: true });
  }
  return { messages: records.length, bursts: bursts.size };
}

export function openMemory(config: MemoryConfig, query: string): Memory | undefined {
  try {
    const { seed, index } = files(config, false);
    const sign = signals(scopedKey(seed, config.scope));
    const data = load(index, header + maxRows * stride);
    if (
      data.length < header ||
      (data.length - header) % stride !== 0 ||
      !timingSafeEqual(sign.authenticate(data), data.subarray(0, 32))
    )
      return;
    const age = Date.now() - data.readDoubleBE(32);
    if (!Number.isFinite(age) || age < 0 || age > maxAge) return;
    const requested = entityQuery(query);
    const weights = new Map<string, number>();
    for (const [label, weight] of requested.weights) weights.set(sign.entity(label).toString("base64url"), weight);

    function locate(item: MemoryRow) {
      const id = sign.row(item);
      if (!id) return;
      let lo = 0,
        hi = (data.length - header) / stride;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        const pos = header + mid * stride;
        const c = id.compare(data, pos, pos + width);
        if (!c) return pos;
        if (c < 0) hi = mid;
        else lo = mid + 1;
      }
    }
    // Only re-read typed values from the authorized pair when their
    // keyed entity tags intersect. A shared tag alone proves nothing.
    function overlaps(a: number, b: number) {
      for (let x = a + width * 3; x < a + stride; x += width) {
        const part = data.readUInt32BE(x);
        if (!part && !data.readUInt32BE(x + 4)) break;
        for (let y = b + width * 3; y < b + stride; y += width) {
          const other = data.readUInt32BE(y);
          if (!other && !data.readUInt32BE(y + 4)) break;
          if (part === other && data.compare(data, y, y + width, x, x + width) === 0) return true;
        }
      }
      return false;
    }
    function score(item: MemoryRow) {
      if (!weights.size) return 0;
      const pos = locate(item);
      if (!pos) return 0;
      let bonus = 0;
      for (let off = pos + width * 3; off < pos + stride; off += width) {
        if (!data.readUInt32BE(off) && !data.readUInt32BE(off + 4)) break;
        bonus = Math.max(bonus, weights.get(data.toString("base64url", off, off + width)) ?? 0);
      }
      return bonus;
    }
    return {
      score,
      matches: (item) => score(item) > 0,
      kinds(item) {
        if (!locate(item)) return [];
        return [...new Set(entities(item.text!, item.chat_name).map((e) => e.kind))];
      },
      related(a, b) {
        const x = locate(a),
          y = locate(b);
        if (!x || !y || x === y) return;
        const delta = Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp));
        if (a.source === b.source && a.account_id === b.account_id && a.chat_id === b.chat_id) {
          for (const off of [width, 2 * width])
            if (data.compare(data, y + off, y + off + width, x + off, x + off + width) === 0) return "same_burst";
          return;
        }
        if (overlaps(x, y) && sharedEntities(entities(a.text!), entities(b.text!), requested, delta))
          return "shared_entities";
      },
    };
  } catch {
    // Missing, stale, invalid or unavailable cache: use live search alone.
    return;
  }
}
