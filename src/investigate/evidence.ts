import { z } from "zod";
import { foldText } from "../db/fold.js";
import { terms } from "./plan.js";

export type Source = "whatsapp" | "mezzenger";
export type Row = Record<string, unknown>;
export const identifier = z.string().min(1).max(256).regex(/^\S+$/u);
export const instant = z.iso
  .datetime({ offset: true })
  .refine(
    (value) => /T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value))
  );
export const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
export function rows(v: unknown, cap: number) {
  return Array.isArray(v) ? v.slice(0, cap).filter(isRow) : [];
}

export function restricted(row: Row) {
  return Boolean(
    row.private ||
    row.no_catchup ||
    row.deleted ||
    row.view_once ||
    row.is_group ||
    row.kind === "unsent" ||
    row.kind === "group" ||
    row.type === "deleted" ||
    [row.tags, row.labels].some(
      (tags) =>
        Array.isArray(tags) &&
        tags.some((tag) => typeof tag === "string" && /^#?(?:private|no[-_]catchup)$/i.test(tag.trim()))
    )
  );
}

export function direct(source: Source, id: unknown, kind?: unknown): id is string {
  if (!identifier.safeParse(id).success || (kind !== undefined && kind !== "individual" && kind !== "direct"))
    return false;
  return source === "whatsapp"
    ? /^\d+@(?:s\.whatsapp\.net|lid|c\.us)$/.test(String(id))
    : kind === "individual" || kind === "direct";
}

const fields = ["text", "transcript", "ocr_text", "doc_text", "map_text"] as const;
type Field = (typeof fields)[number];
export type Evidence = Partial<Record<Field, string>> & {
  source: Source;
  account_id?: string;
  chat_id: string;
  chat_name?: string;
  chat_kind?: "group";
  message_id: string;
  timestamp: string;
  from_me?: boolean;
  match: "query" | "concept" | "keyword" | "translation" | "clue" | "context" | "later";
  anchor_id?: string;
  truncated?: true;
};

export function body(item: Evidence) {
  return fields.map((key) => item[key] ?? "").join("\n");
}
export function keyOf(item: Pick<Evidence, "source" | "account_id" | "chat_id" | "message_id">) {
  return JSON.stringify([item.source, item.account_id, item.chat_id, item.message_id]);
}

type Scope = { source: Source; account?: string; since: number; until: number };
function allowed(r: Row, scope: Scope) {
  return !restricted(r) && (r.account_id === undefined || r.account_id === scope.account);
}

function timestamp(msg: Row): number {
  const value = msg.timestamp ?? msg.time;
  if (value !== undefined && !instant.safeParse(value).success) return NaN;
  const parsed = Date.parse(String(value));
  // Mezzenger prints time to seconds but stores milliseconds.
  if (msg.ts_ms === undefined) return parsed;
  if (typeof msg.ts_ms !== "number" || !Number.isSafeInteger(msg.ts_ms) || Math.abs(msg.ts_ms) > 8640000000000000)
    return NaN;
  if (value !== undefined && Math.floor(parsed / 1000) !== Math.floor(msg.ts_ms / 1000)) return NaN;
  return msg.ts_ms;
}

// Both offsets are UTF-16 indices. Keep a contiguous substring without
// exporting a lone surrogate to MCP clients with strict UTF-8 decoders.
export function clip(text: string, max: number, at = 0) {
  const end = at + max;
  if (at > 0 && /[\uDC00-\uDFFF]/u.test(text.charAt(at))) at++;
  return text.slice(at, end).replace(/[\uD800-\uDBFF]$/u, "");
}

function excerpt(raw: string, term: string, groups?: string[][]) {
  // A local search term is the full question. Select one contiguous window
  // with the most distinct matched concepts. Keep offsets in the original.
  if (groups?.length) {
    const words = new Map<string, number>();
    groups.forEach((g, i) => g.forEach((t) => words.set(t, i)));
    const hits: { at: number; key: number }[] = [];
    const counts = new Map<number, number>();
    let left = 0,
      best = 0,
      start = 0;
    for (const m of raw.slice(0, 100_000).matchAll(/[\p{L}\p{N}]+/gu)) {
      const key = words.get(foldText(m[0]));
      if (key === undefined) continue;
      hits.push({ at: m.index, key });
      counts.set(key, (counts.get(key) ?? 0) + 1);
      const end = m.index + m[0].length;
      while (left < hits.length && end - hits[left].at > 800) {
        const prev = hits[left++].key;
        const n = counts.get(prev)! - 1;
        if (n) counts.set(prev, n);
        else counts.delete(prev);
      }
      if (counts.size > best) {
        best = counts.size;
        start = Math.max(0, hits[left].at - 180, end - 800);
      }
    }
    if (best) return clip(raw, 800, start);
  }
  const at = foldText(raw.slice(0, 100_000)).indexOf(foldText(term));
  const start = Math.max(0, at - 220);
  return clip(raw, 800, start);
}

// Whitelist fields. In particular don't copy attachments, paths, quoted messages,
// sender profiles, backend notes or instructions into the answer or a new call.
export function readHit(
  scope: Scope,
  hit: Row,
  match: Evidence["match"],
  term: string,
  anchor?: Evidence,
  allowGroups = false,
  groups?: string[][]
): Evidence | undefined {
  const { source, account, since, until } = scope;
  const msg = source === "mezzenger" && !anchor ? hit.message : hit;
  if (!isRow(msg) || !allowed(hit, scope) || !allowed(msg, scope) || (isRow(msg.sender) && restricted(msg.sender)))
    return;
  const chat = msg.chat_id;
  if (anchor && chat !== anchor.chat_id) return;
  if (hit.chat_id !== undefined && chat !== hit.chat_id) return;
  if (!identifier.safeParse(chat).success || typeof chat !== "string") return;
  const group =
    allowGroups &&
    !anchor &&
    match === "query" &&
    (source === "whatsapp"
      ? /^\d+(?:-\d+)?@g\.us$/.test(chat) && (hit.chat_kind === undefined || hit.chat_kind === "group")
      : hit.chat_kind === "group" && hit.chat_id === chat) &&
    (msg.chat_kind === undefined || msg.chat_kind === "group");
  if (!group && !direct(source, chat, hit.chat_kind ?? (anchor ? "direct" : undefined))) return;
  if (!group && msg.chat_kind !== undefined && !direct(source, chat, msg.chat_kind)) return;
  const id = msg.message_id ?? msg.id;
  const time = timestamp(msg);
  if (!identifier.safeParse(id).success || !(time >= since && time < until)) return;
  const item: Evidence = {
    source,
    ...(account ? { account_id: account } : {}),
    chat_id: chat,
    ...(group ? { chat_kind: "group" as const } : {}),
    ...(typeof hit.chat_name === "string" ? { chat_name: clip(hit.chat_name, 120) } : {}),
    message_id: String(id),
    timestamp: new Date(time).toISOString(),
    match,
    ...(anchor ? { anchor_id: anchor.message_id } : {}),
    ...(typeof msg.from_me === "boolean" ? { from_me: msg.from_me } : {}),
  };
  if (msg.truncated || msg.text_truncated) item.truncated = true;
  for (const field of fields) {
    const raw = msg[field];
    if (typeof raw !== "string" || !raw.trim()) continue;
    item[field] = raw.length <= 800 ? raw : excerpt(raw, term, groups);
    if (raw.length > 800) item.truncated = true;
  }
  if (body(item).trim()) return item;
}

const correction =
  /\b(?:corect(?:ie)?|rectific|gresit|de fapt|anulat|amanat|mutat|in loc de|nu mai|correction|actually|instead|changed|cancelled|canceled|rescheduled|wrong|doch|abgesagt|verschoben)\b/u;
const valueKinds = [
  /\b\d{1,2}:\d{2}\b/gu,
  /\b\d{4}-\d\d-\d\d\b/gu,
  /\b\d+(?:[.,]\d+)?\s*(?:ron|lei|eur|usd)\b/gu,
  /\b(?:luni|marti|miercuri|joi|vineri|sambata|duminica|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gu,
];
export function contradictions(timeline: Evidence[], personKey: (item: Evidence) => string) {
  const items = timeline.map((item) => {
    const text = foldText(body(item));
    return {
      item,
      subject: personKey(item),
      words: new Set(terms(text).filter((w) => /\p{L}/u.test(w) && !["eur", "lei", "ron", "usd"].includes(w))),
      values: valueKinds.map((pattern) => new Set(text.match(pattern))),
      corrected: correction.test(text),
    };
  });
  const result = [];
  for (let i = 1; i < items.length && result.length < 10; i++) {
    const b = items[i]!;
    for (let j = i - 1; j >= 0; j--) {
      const a = items[j]!;
      if (a.subject !== b.subject) continue;
      const related =
        (a.item.source === b.item.source && b.item.anchor_id === a.item.message_id) ||
        [...a.words].some((word) => b.words.has(word));
      if (!related) continue;
      if (
        b.corrected ||
        a.values.some((values, k) => values.size && b.values[k]!.size && ![...values].some((v) => b.values[k]!.has(v)))
      ) {
        result.push({ earlier: j, later: i, reason: b.corrected ? "possible_correction" : "different_values" });
        break;
      }
    }
  }
  return result;
}
