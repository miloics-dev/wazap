/** Planning uses only the caller's words: it never invents a person or a date. */
import { requireTimeZone, resolveTime, serverTimeZone } from "./schedule-time.js";
import { WazapError } from "./errors.js";
import { foldText, hybridTokens } from "./db/index.js";
import { QUERY_STOPWORDS } from "./db/vectors.js";
import type { MessageView, RecallAnswer, SearchAssessment, SearchOptions } from "./wa-types.js";

/** Only the search tool opts into a ranked lexical answer. Direct recall callers still get the model error. */
export interface RankedSearchOptions extends SearchOptions {
  lexicalFallback?: boolean;
}
export interface RankedSearchAnswer extends RecallAnswer {
  unavailable?: WazapError;
}
export const MEANING_FAILURES: ReadonlySet<string> = new Set([
  "RECALL_UNAVAILABLE",
  "RECALL_FAILED",
  "RECALL_BAD_INPUT",
  "TIMEOUT",
]);

// Keep literal spans intact, including their punctuation. No name or request
// verb is extracted from inside a quote, email, URL, date or identifier.
const PART = /"[^"]+"|«[^»]+»|[„“][^”"]+[”"]|https?:\/\/\S+|[\p{L}\p{M}\p{N}]+(?:[-_@./:+'’][\p{L}\p{M}\p{N}]+)*/gu;
const FRAMING = new Set(
  "vezi verifica cauta cauti cautam gaseste gasesti poti rog arata arati spune spui zis zicea spus spusese zice zisese ceruse cerut intrebat trebuia aminte amintesti aminteste stii mesajul mesajele discutia conversatia vorbit scris scria odată ceva please find search check show tell told said asked remember remind recall mentioned about conversation messages message looking supposed"
    .split(" ")
    .map(foldText)
);
const KEEP = new Set(
  "nu fara nici niciodata not no never without nor dupa pana inainte intre before after from until since between".split(
    " "
  )
);

export function questionParts(query: string): string[] {
  return query.match(PART) ?? [];
}

/** Reduce conversational scaffolding only when there is a subject left.
 * The original request still governs visibility, literal search and display. */
export function simplifyQuestion(query: string, names?: ReadonlySet<string>, stripNames = false): string {
  // Common borrowed expressions can carry a Romanian definite ending.
  // Leave quoted literals, identifiers and URLs entirely alone.
  if (!/["«»„“”@:]/.test(query)) query = query.replace(/\b(check|log|sign)[ -](in|out)(?:-?ul(?:ui)?)\b/gi, "$1-$2");
  const parts = questionParts(query);
  // "Find" can be the event being asked about ("did they find …?").
  // Dropping it in that position reverses what a lost-property search seeks.
  const eventVerb = /\b(?:did|does|has|have|had|can|could|will|would|who)\b[^?!.]{0,80}\bfind\b/iu.test(query);
  const isFraming = (word: string) => FRAMING.has(word) && !(word === "find" && eventVerb);
  const framed = parts.some((part) => isFraming(foldText(part)));
  if (!stripNames && !framed) return query;
  const kept = parts.filter((part) => {
    const word = foldText(part);
    if (names?.has(word)) return !stripNames;
    if (KEEP.has(word) || /^\p{Lu}{2}/u.test(part)) return true;
    if (word === "lui" && stripNames) return false;
    return !framed || (!isFraming(word) && !QUERY_STOPWORDS.has(word) && !/^(?:mi|ti|i|s|m)-a(?:u)?$/.test(word));
  });
  const reduced = kept.join(" ");
  return stripNames || contentTokens(reduced).length > 0 ? reduced : query;
}

export type SearchMatch = "auto" | "hybrid" | "words";

/** Validate even for a request with only offset timestamps or no bounds. */
export function windowTimezone(value?: string): string | undefined {
  if (value === undefined) return undefined;
  // Recent Intl versions also accept fixed numeric offsets.
  if (/^[+-]/.test(value.trim()))
    throw new WazapError("INVALID_TIME", "timezone must be an IANA zone.", "Pass an IANA name such as Europe/Paris");
  return requireTimeZone(value);
}

/** Find the first (or last) instant bearing this date. Some zones even skip midnight. */
function dayEdge(day: string, zone: string, end: boolean): number {
  const utc = Date.parse(day + "T00:00:00Z");
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== day) {
    throw new WazapError("INVALID_TIME", `${day} is not a date.`, "Pass YYYY-MM-DD");
  }
  const calendar = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const dateAt = (ms: number) => {
    const parts = calendar.formatToParts(ms);
    const field = (name: string) => parts.find((p) => p.type === name)!.value;
    return field("year").padStart(4, "0") + "-" + field("month") + "-" + field("day");
  };
  let lo = utc - 86_400_000;
  let hi = utc + 2 * 86_400_000;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const date = dateAt(mid);
    if (date < day || (end && date === day)) lo = mid + 1;
    else hi = mid;
  }
  const at = end ? lo - 1 : lo;
  if (dateAt(at) !== day)
    throw new WazapError("INVALID_TIME", `${day} does not exist in ${zone}.`, "Check the date and timezone");
  return at;
}

/** Inclusive bounds. A timestamp's explicit offset always wins over the calendar zone. */
export function parseMoment(
  value: string | undefined,
  field: string,
  endOfDay = false,
  timezone?: string
): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  const bareDate = /^\d{4}-\d{2}-\d{2}$/.test(text);
  if (bareDate) return dayEdge(text, timezone ?? serverTimeZone(), endOfDay);
  if (timezone !== undefined) {
    // resolveTime checks skipped/repeated hours but schedules at second precision.
    const fraction = /\.(\d{1,3})(?=Z?$|[+-]\d{2}:?\d{2}$)/i.exec(text);
    const seconds = fraction ? text.replace(fraction[0], "") : text;
    return resolveTime(seconds, timezone).at + Number((fraction?.[1] ?? "").padEnd(3, "0"));
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms))
    throw new WazapError(
      "INVALID_ID",
      `${field} is not a date: "${value}".`,
      'Pass "2026-09-01" or an ISO timestamp like "2026-09-01T14:00:00+03:00"'
    );
  return ms;
}

/** Codes and quoted literals have an exact fast path; ordinary questions use both rankings. */
export function planSearch(
  query: string,
  match: SearchMatch,
  before?: string
): { query: string; match: "hybrid" | "words"; literal?: string } {
  if (before !== undefined && match === "hybrid")
    throw new WazapError("INVALID_ID", "A message cursor requires match words.");
  if (match !== "auto") return { query, match };
  const text = query.trim();
  const quoted = /^(?:"([^"]+)"|«([^»]+)»|“([^”]+)”)$/u.exec(text);
  if (quoted !== null) {
    const literal = quoted[1] ?? quoted[2] ?? quoted[3]!;
    return { query: literal, match: "words", literal };
  }
  const code =
    /^(?:https?:\/\/\S+|[^\s@]+@[^\s@]+\.[^\s@]+|(?=[\p{L}\p{N}:/._+-]*\d)[\p{L}\p{N}][\p{L}\p{N}:/._+-]{2,})$/u.test(
      text
    );
  return {
    query: code ? text : query,
    match: before !== undefined || code ? "words" : "hybrid",
    ...(code ? { literal: text } : {}),
  };
}

/** Precompiles a whole-value literal matcher once so callers scanning many rows avoid rebuilding RegExp per row. */
export function literalMatcher(literal: string): (text: string) => boolean {
  const value = foldText(literal);
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const left = /^[\p{L}\p{N}]/u.test(value) ? "(?<![\\p{L}\\p{N}])" : "";
  const right = /[\p{L}\p{N}]$/u.test(value) ? "(?![\\p{L}\\p{N}])" : "";
  const regex = new RegExp(left + escaped + right, "u");
  return (text: string): boolean => regex.test(foldText(text));
}

/** Automatic literals are whole values: INV-104 must not match INV-1040. Explicit words keeps substring search. */
export function literalMatches(text: string, literal: string): boolean {
  return literalMatcher(literal)(text);
}

/** Broad question nouns name a kind of answer, not which event/person it belongs to. */
const VAGUE = new Set(
  "adresa adresă address loc locul location ora hour time chestia thing aia ala acolo there trimis trimisa sent trebuia supposed ajung arrive era fost was cand unde care what where when"
    .split(" ")
    .map(foldText)
);

export function contentTokens(query: string): string[] {
  return hybridTokens(query).filter((token) => !QUERY_STOPWORDS.has(token));
}

/** A conservative ambiguity signal, never a probability or a claim that a candidate answers the question. */
export function assessSearch(
  query: string,
  messages: readonly Pick<MessageView, "chat_id" | "message_id">[],
  exact = false
): SearchAssessment {
  const chats = new Set(messages.map((m) => m.chat_id));
  const unanchored = contentTokens(query).every((token) => VAGUE.has(token));
  const question = /^(?:unde|cand|când|care|ce|cum|where|when|what|which|how)\b/iu.test(query.trim());
  if (!exact && question && unanchored && chats.size !== 1)
    return {
      state: "ambiguous",
      note: "This question does not identify an event or person. Use the user's conversation context; otherwise ask one short clarification before choosing an answer.",
    };
  if (messages.length === 0)
    return {
      state: "no_matches",
      note: "No candidates in the searched history; this does not establish absence from WhatsApp.",
    };
  return {
    state: "candidates",
    note: "Candidates, not verified answers. Read the context chronologically, check corrections and cite the actual supporting message. Clarify if several interpretations remain plausible.",
  };
}
