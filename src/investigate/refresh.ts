import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { searchDirect, verifyOwner } from "./direct.js";
import { isRow, readHit, type Evidence } from "./evidence.js";
import { refreshMemory } from "./memory-index.js";

export function memorySettings() {
  const {
    INVESTIGATE_WAZAP_ACCOUNT: account,
    WAZAP_DATA_DIR: root,
    INVESTIGATE_WAZAP_OWNER_SHA256: pin,
    INVESTIGATE_MEZZENGER_DB: db,
    INVESTIGATE_MEMORY_READER: reader,
    INVESTIGATE_MEMORY_DIR: dir,
  } = process.env;
  if (
    !account ||
    !pin ||
    !root ||
    !db ||
    !reader ||
    !dir ||
    !isAbsolute(db) ||
    !isAbsolute(reader) ||
    !isAbsolute(dir) ||
    process.env.INVESTIGATE_MEZZENGER_READ_ONLY !== "1" ||
    process.env.INVESTIGATE_MEZZENGER_CONCEPTS !== "1"
  )
    return;
  return { root, account, pin, db, reader, dir, scope: JSON.stringify([root, account, pin, db]) };
}
type Settings = NonNullable<ReturnType<typeof memorySettings>>;
export async function messengerRows({ db, reader }: Settings, since: number, until: number, signal: AbortSignal) {
  if (!lstatSync(reader).isFile() || !lstatSync(db).isFile()) throw new Error("Missing reader");
  const lo = Math.max(0, since);
  if (until <= lo) return { entries: [], capped: false };
  const { stdout } = await promisify(execFile)(reader, [db, String(lo), String(Number.isFinite(until) ? until : 0)], {
    encoding: "utf8",
    signal,
    timeout: 8500,
    maxBuffer: 64 * 1024 * 1024,
    env: { LANG: "en_US.UTF-8" },
  });
  const value: unknown = JSON.parse(stdout);
  if (!isRow(value) || typeof value.capped !== "boolean" || !Array.isArray(value.rows) || value.rows.length > 50000)
    throw new Error("Invalid memory records");
  const entries: Evidence[] = [];
  const scope = { source: "mezzenger" as const, since, until };
  for (const row of value.rows) {
    if (!isRow(row) || typeof row.text !== "string" || !row.text.trim() || typeof row.from_me !== "boolean") continue;
    const item = readHit(
      scope,
      { chat_id: row.chat_id, chat_kind: "individual", chat_name: row.chat_name, message: row },
      "concept",
      ""
    );
    if (item) {
      // Keep the full row only in this request, then apply readHit again to
      // every selected primary and cap context separately before display.
      item.text = row.text;
      delete item.truncated;
      entries.push(item);
    }
  }
  return { entries, capped: value.capped };
}

export async function refresh(signal: AbortSignal) {
  const cfg = memorySettings();
  if (!cfg) throw new Error("Missing memory configuration");
  const { root, account, pin } = cfg;
  let whatsapp: Evidence[] = [];
  const scan = searchDirect(
    root,
    account,
    pin,
    [],
    0,
    Number.MAX_SAFE_INTEGER,
    signal,
    performance.now() + 8000,
    (rows) => {
      whatsapp = rows;
    }
  );
  const { entries, capped } = await messengerRows(cfg, 0, Infinity, signal);
  signal.throwIfAborted();
  verifyOwner(root, account, pin);
  function* checked() {
    yield* whatsapp;
    yield* entries;
    signal.throwIfAborted();
    verifyOwner(root, account, pin);
  }
  return { ...(await refreshMemory(cfg, checked())), capped: capped || scan.scan_capped };
}
