import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { sqlite, type DatabaseSync } from "../db/sqlite.js";
import { foldText } from "../db/fold.js";
import { clip, direct, type Row, type Evidence } from "./evidence.js";

// Optional, local-only lexical pass. Require a live, pinned account at the
// caller as well. This reader deliberately supports only one account:
// a tag from another account would otherwise have to be resolved here.
function owner(root: string, account: string, pin: string) {
  const path = join(root, "accounts.json");
  if (!lstatSync(path).isFile()) throw new Error("Missing local account policy");
  const registry = JSON.parse(readFileSync(path, "utf8"));
  const [entry] = registry.accounts;
  if (
    registry.v !== 2 ||
    registry.default !== account ||
    !Array.isArray(registry.accounts) ||
    registry.accounts.length !== 1 ||
    entry.id !== account ||
    entry.enabled !== true ||
    !direct("whatsapp", entry.owner) ||
    createHash("sha256").update(entry.owner).digest("hex") !== pin
  )
    throw new Error("Local account changed");
  return entry.owner;
}

// Conservative subset of broad search. Admit only an unmerged direct chat
// with an unambiguous canonical phone JID. Exclude the entire family on a
// merge or a contact note, regardless of tag or explicit name in the query.
// Do not look at raw payloads, quoted text, attachments or disappearing rows.
const query = `
SELECT c.jid, coalesce(x.name,x.notify,x.push_name,c.name,'') as name,
  m.from_me, m.key_id, m.ts, substr(m.text,1,8193) as text
FROM messages m JOIN chats c ON c.id=m.chat_id JOIN contacts x ON x.id=c.contact_id
WHERE c.kind='direct' AND c.visible>0 AND c.merged_into IS NULL
  AND x.phone_jid=c.jid AND x.merged_into IS NULL
  AND NOT EXISTS (SELECT 1 FROM contacts k WHERE k.merged_into=x.id)
  AND NOT EXISTS (SELECT 1 FROM contact_notes n WHERE n.contact_id=x.id)
  AND (m.sender_id=c.contact_id OR (m.from_me=1 AND m.sender_id IS NULL))
  AND m.type='text' AND m.deleted_at IS NULL AND m.expires_at IS NULL
  AND m.observed_expires_at IS NULL AND m.ts>coalesce(c.cleared_through_ts,0)
  AND m.ts>=? AND m.ts<? AND m.text IS NOT NULL
ORDER BY m.id DESC LIMIT 50001`;

function select(
  db: DatabaseSync,
  groups: string[][],
  since: number,
  until: number,
  signal: AbortSignal,
  deadline: number,
  capture?: Row[]
) {
  const forms = new Map<string, number>();
  groups.forEach((g, i) =>
    g.forEach((t) => {
      if (!forms.has(t)) forms.set(t, i);
    })
  );
  const counts = groups.map(() => 0);
  const hits: { row: Row; keys: Set<number>; score: number }[] = [];
  let scanned = 0,
    size = 0,
    capped = false;
  for (const row of db.prepare(query).iterate(since, until)) {
    if ((scanned & 255) === 0 && (signal.aborted || performance.now() > deadline))
      throw new Error("Local search timed out");
    const text = String(row.text);
    size += text.length;
    if (++scanned > 50000 || size > 16 * 1024 * 1024) {
      capped = true;
      break;
    }
    if (text.length > 8192) {
      capped = true;
      continue;
    }
    if (capture) capture.push(row);
    if (!groups.length) continue;
    const keys = new Set<number>();
    for (const word of foldText(text).match(/[\p{L}\p{N}]+/gu) ?? []) {
      const id = forms.get(word);
      if (id !== undefined) keys.add(id);
    }
    if (forms.has("contact") && /^\s*\+?\d{9,14}[ \t]+\p{L}{3,30}(?: \p{L}{2,30})?\s*$/u.test(text))
      keys.add(forms.get("contact")!);
    if (!keys.size) continue;
    for (const key of keys) counts[key]++;
    hits.push({
      row,
      keys,
      score:
        /^\s*\d{1,2} (?:de la|from) \p{Lu}/u.test(text) && keys.has(forms.get(text.trim().split(" ")[0]) ?? -1)
          ? 15
          : 0,
    });
  }
  for (const hit of hits) {
    for (const key of hit.keys) hit.score += 4 + Math.min(11, Math.log2((scanned + 1) / (counts[key] + 1)));
  }
  hits.sort((a, b) => b.score - a.score);
  const covered = new Set<number>();
  const first: Row[] = [],
    rest: Row[] = [];
  for (const { row, keys } of hits) {
    const novel = [...keys].some((k) => !covered.has(k));
    for (const key of keys) covered.add(key);
    if (novel || rest.length < 50) (novel ? first : rest).push(row);
  }
  return {
    scan_capped: capped,
    has_more: hits.length > 50,
    messages: [...first, ...rest].slice(0, 50).map(message),
  };
}
function message(r: Row) {
  return {
    chat_id: r.jid,
    chat_name: r.name,
    from_me: r.from_me === 1,
    message_id: String(r.from_me === 1) + "_" + r.jid + "_" + r.key_id,
    timestamp: new Date(Number(r.ts)).toISOString(),
    text: r.text,
  };
}

function readArchive<T>(root: string, account: string, pin: string, action: (db: DatabaseSync) => T) {
  if (!isAbsolute(root) || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(account)) throw new Error("Invalid account");
  const dir = join(root, "accounts", account);
  const file = join(dir, "wazap.sqlite");
  if (![root, join(root, "accounts"), dir].every((p) => lstatSync(p).isDirectory()) || !lstatSync(file).isFile())
    throw new Error("Invalid local archive");
  const expected = owner(root, account, pin);
  const db = new (sqlite().DatabaseSync)(file, { readOnly: true, timeout: 100 });
  try {
    db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    const version = () => db.prepare("PRAGMA data_version").get()?.data_version;
    const initial = version();
    db.exec("BEGIN");
    const v = db.prepare("PRAGMA user_version").get()?.user_version;
    if (
      (v !== 12 && v !== 13 && v !== 14) ||
      db.prepare("SELECT value FROM meta WHERE key='owner'").get()?.value !== expected
    )
      throw new Error("Unsupported archive or account mismatch");
    const result = action(db);
    db.exec("COMMIT");
    if (initial !== version()) throw new Error("Archive changed during read");
    if (owner(root, account, pin) !== expected) throw new Error("Changed account");
    return result;
  } finally {
    db.close();
  }
}

export function verifyOwner(root: string, account: string, pin: string) {
  return readArchive(root, account, pin, () => true);
}
export function searchDirect(
  root: string,
  account: string,
  pin: string,
  groups: string[][],
  since: number,
  until: number,
  signal: AbortSignal,
  deadline: number,
  consume?: (rows: Evidence[]) => void
) {
  const capture = consume ? ([] as Row[]) : undefined;
  const result = readArchive(root, account, pin, (db) => select(db, groups, since, until, signal, deadline, capture));
  if (signal.aborted || performance.now() > deadline) throw new Error("Local search timed out");
  // Do not hand out any rows before the account and snapshot checks finish.
  if (capture && consume)
    consume(
      capture.flatMap((raw) => {
        const row = message(raw);
        if (!direct("whatsapp", row.chat_id) || typeof row.text !== "string" || !row.text.trim()) return [];
        return [
          {
            ...row,
            chat_id: row.chat_id,
            text: row.text,
            chat_name: typeof row.chat_name === "string" ? clip(row.chat_name, 120) : undefined,
            source: "whatsapp",
            account_id: account,
            match: "concept",
          },
        ];
      })
    );
  return { account_id: account, mode: "words", ...result };
}
