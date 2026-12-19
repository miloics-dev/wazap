import { createHash } from "node:crypto";
import { alignment } from "./alignment.js";
import { foldText } from "../db/fold.js";
import { body, keyOf, type Evidence } from "./evidence.js";

export type Continuation = { scope: string; cursor?: string; focus?: string };
const words = (s: string) => foldText(s).match(/[\p{L}\p{N}]+/gu) ?? [];

// Secondary search only. A matching chat label can help find a requested
// participant. It cannot grant access, join people or affect page one.
export function leadOrder(ranked: { item: Evidence; score: number }[], query: string, timezone?: string) {
  const names = new Set((query.match(/\p{Lu}\p{Ll}{2,}/gu) ?? []).map(foldText));
  const fit = alignment(query, timezone);
  return ranked
    .filter(({ item }) => !item.anchor_id && !item.chat_kind)
    .map(({ item, score }) => {
      const named = words(item.chat_name ?? "").some((t) => names.has(t));
      return { item, score: score + (fit?.score(item) ?? 0) + (named ? 25 : 0) };
    })
    .sort((a, b) => b.score - a.score)
    .map((h) => h.item);
}

// The cursor identifies a position, never authority. Rebuild the input under
// today's policy on each request. Bind only the request and previous page
// identities, so changes to excluded rows cannot be inferred from its value.
export function evidencePage(
  ranked: Evidence[],
  first: Evidence[],
  limit: number,
  { scope, cursor, focus }: Continuation
) {
  const previous = cursor ? Number(cursor.split(".")[0]) : 0;
  const terms = [...new Set(words(focus ?? ""))].sort();
  if (focus && (!cursor || !terms.length)) throw new Error("Missing cursor or focus terms");
  const shown = new Set(first.map(keyOf));
  const rest = ranked.filter((item) => {
    if (item.chat_kind || item.anchor_id || shown.has(keyOf(item))) return false;
    if (!terms.length) return true;
    const tokens = new Set(words([item.chat_name, body(item)].join(" ")));
    return terms.every((t) => tokens.has(t));
  });
  const offset = (previous - 1) * limit;
  function position(n: number) {
    const keys = rest.slice(0, (n - 1) * limit).map(keyOf);
    const id = createHash("sha256")
      .update(JSON.stringify([scope, limit, n, [...shown], n === 1 ? [] : terms, keys]))
      .digest("hex");
    return n + "." + id;
  }
  if (
    cursor &&
    (!Number.isSafeInteger(previous) || previous < 1 || offset > rest.length || position(previous) !== cursor)
  )
    throw new Error("Invalid or stale investigation cursor");
  const page = previous + 1;
  const items = cursor
    ? rest.slice(offset, offset + limit).sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    : undefined;
  return { page, items, ...(rest.length > previous * limit ? { next_cursor: position(page) } : {}) };
}
