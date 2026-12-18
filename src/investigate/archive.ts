import { constants } from "node:fs";
import { copyFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sqlite } from "../db/sqlite.js";
import { digest, embedScript, endpoint } from "./embed.js";

async function stamp(path: string) {
  try {
    const file = await lstat(path, { bigint: true });
    if (!file.isFile()) throw new Error("Not an archive file");
    return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join("/");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

// Opening even read-only SQLite on a WAL archive can create -wal and -shm.
// Copy a quiescent main file and WAL, without opening SQLite on the source.
// Reject hot rollback journals, replacements and concurrent changes.
async function snapshot(db: string, copy: string, signal: AbortSignal) {
  const versions = () => Promise.all(["", "-wal", "-journal"].map((s) => stamp(db + s)));
  const before = await versions();
  if (!before[0] || before[2]) throw new Error("Archive not stable");
  for (const suffix of before[1] ? ["", "-wal"] : [""]) {
    signal.throwIfAborted();
    await copyFile(db + suffix, copy + suffix, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
  }
  const after = await versions();
  if (after.some((v, i) => v !== before[i])) throw new Error("Archive changed");
  signal.throwIfAborted();
}

// Go's HTTP embedder follows redirects. Only alias the exact HTTP model to
// our restricted command on the disposable copy. No vector is recomputed.
async function embedEnvironment(copy: string, query: string, signal: AbortSignal): Promise<Record<string, string>> {
  const url = process.env.INVESTIGATE_MEZZENGER_EMBED_URL;
  const model = process.env.INVESTIGATE_MEZZENGER_EMBED_MODEL;
  if (!url && !model) return { MEZZENGER_EMBED: "off" };
  const target = endpoint(url ?? "", model ?? "");
  if (/\s/u.test(process.execPath + embedScript)) throw new Error("Command path contains spaces");
  const command = process.execPath + " " + embedScript;
  const { DatabaseSync } = sqlite();
  const db = new DatabaseSync(copy);
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    const has = db.prepare("SELECT 1 FROM message_embeddings WHERE model=? LIMIT 1");
    if (has.get("cmd:" + command)) throw new Error("Unexpected command index");
    if (!has.get(target.key)) return { MEZZENGER_EMBED: "off" };
    const rekey = db.prepare(
      "UPDATE message_embeddings SET model=? WHERE rowid IN (SELECT rowid FROM message_embeddings WHERE model=? LIMIT 1024)"
    );
    do {
      await setImmediate(undefined, { signal });
    } while (rekey.run("cmd:" + command, target.key).changes);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return { MEZZENGER_EMBED_CMD: command, QUERY_DIGEST: digest(query), QUERY_URL: url!, QUERY_MODEL: target.model };
}

export async function archive(bin: string, db: string, dir: string, query: string, signal: AbortSignal) {
  const copy = join(dir, "archive.db");
  await snapshot(db, copy, signal);
  const embedding = await embedEnvironment(copy, query, signal);
  signal.throwIfAborted();
  return new StdioClientTransport({
    command: bin,
    args: ["serve", "-archive-only", "-db", copy],
    env: { MEZZENGER_ANSWER_FORMAT: "full", MEZZENGER_ALLOW_SEND: "0", ...embedding },
    stderr: "ignore",
  });
}
