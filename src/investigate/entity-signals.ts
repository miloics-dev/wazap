import { family } from "../search-vocabulary.js";
import { foldText } from "../db/fold.js";
import { diminutivesOf, inflectionForms, isFirstName, nameWords } from "../db/names.js";

// Local retrieval hints only. These labels must never become contact links,
// broad search terms, or evidence in their own right.
type Kind =
  "vehicle" | "contact" | "place" | "postcode" | "plate" | "invoice" | "booking" | "document" | "date" | "money";
export type Entity = { kind: Kind; value: string };
export const labelOf = (e: Entity) => e.kind + ":" + e.value;
const unique = new Set<Kind>(["plate", "invoice", "booking", "document"]);
const mention = /^(?:la|din|in|langa|spre|from|near|towards|at|rue|strada|str|via|avenue|bd|bulevardul)$/u;
const places = new Map(
  [
    "london londra londres",
    "paris parigi",
    "france franta",
    "germany germania deutschland allemagne",
    "romania roumanie",
    "bucharest bucuresti",
    "brussels bruxelles brussel",
    "munich munchen",
    "vienna wien viena",
  ].flatMap((line) => {
    const words = line.split(" ");
    return words.map((word) => [word, words[0]] as const);
  })
);
const ignored =
  /^(?:buna|hello|dear|please|salut|care|unde|cand|cine|what|when|where|with|from|pentru|asta|this|acum|maine|azi|luni|marti|miercuri|joi|vineri|sambata|duminica|monday|tuesday|wednesday|thursday|friday|saturday|sunday|whatsapp|messenger)$/u;
const vehicles = new Map<string, string>();
for (const [term, base] of [
  ["dubă", "van"],
  ["mașină", "car"],
  ["mașini", "car"],
]) {
  for (const word of family(term) ?? []) vehicles.set(foldText(word), base);
}
const money = new Map(
  ["gbp £ lire pounds pound", "eur € euro euros", "ron lei leu", "usd $ dollars dolari"].flatMap((line) => {
    const words = line.split(" ");
    return words.map((word) => [word, words[0]] as const);
  })
);

export function entities(raw: string, chatName?: string) {
  const values = new Map<string, Entity>();
  function add(kind: Kind, value: string) {
    const e = { kind, value };
    values.set(labelOf(e), e);
  }
  // Do not turn IDs in URLs, mail addresses, or local paths into references.
  const text = raw
    .split(/\s+/u)
    .filter((t) => !/(?:@|https?:|www\.|\\|^\/)/iu.test(t))
    .join(" ");
  const lower = foldText(text);
  // A typed reference must include digits. A word like "confirmed" after
  // "booking" cannot turn two unrelated confirmations into one reservation.
  for (const [, type, marker, value] of lower.matchAll(
    /\b(factur[a-z]*|invoice|rezervar[a-z]*|booking|reservation|document[a-z]*|contract[a-z]*|polita|awb)\b\s*(?:(nr|no|cod|ref|id|number|#)\.?\s*)?[:#-]?\s*([a-z0-9][a-z0-9_-]{3,30})\b/gu
  )) {
    if (
      !/\d/u.test(value) ||
      (!/[a-z]/u.test(value) && !(marker && /^\d{4,}$/u.test(value))) ||
      money.has(value.replace(/^\d+|\d+$/gu, ""))
    )
      continue;
    add(/^(?:fact|inv)/u.test(type) ? "invoice" : /^(?:rez|res|boo)/u.test(type) ? "booking" : "document", value);
  }
  for (const [plate] of text.matchAll(/\b(?:B|[A-Z]{2})[ -]?\d{2,3}[ -]?[A-Z]{3}\b/gu)) {
    if (!/^(?:EUR|USD|RON|GBP|LEI)$/u.test(plate.slice(-3))) add("plate", plate.replace(/[ -]/gu, "").toLowerCase());
  }
  for (const [code] of lower.matchAll(/\b[a-z]{1,2}\d[a-z\d]?\s?\d[a-z]{2}\b/gu))
    add("postcode", code.replace(" ", ""));
  for (const [, code] of lower.matchAll(/\b(?:cod postal|postcode|postal code|zip)[: ]+(\d{5,6})\b/gu))
    add("postcode", code);
  for (const [, prefix, before, after, suffix] of lower.matchAll(
    /(?:([£€$])\s*(\d{1,8}(?:[.,]\d{1,2})?)(?![\d.,]\d|\d)|(?<![\d.,])(\d{1,8}(?:[.,]\d{1,2})?)\s*(gbp|lei|lire|ron|leu|usd|eur|euros?|pounds?|dollars|dolari|[€£$])(?!\p{L}))/gu
  )) {
    add("money", money.get(prefix ?? suffix) + "/" + Number((before ?? after).replace(",", ".")));
  }
  for (const [, iso, m1, d1, d2, m2, y] of lower.matchAll(
    /\b(?:(20\d\d)-(\d\d)-(\d\d)|(\d{1,2})[./](\d{1,2})[./](20\d\d))\b/gu
  )) {
    const year = Number(iso ?? y),
      month = Number(m1 ?? m2),
      day = Number(d1 ?? d2);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (month >= 1 && month <= 12 && day > 0 && date.getUTCDate() === day) add("date", date.toISOString().slice(0, 10));
  }
  for (const [, prefix, name] of text.matchAll(/(\p{L}{2,16})\.?\s+(\p{Lu}\p{L}{2,36})(?!\p{L})/gu)) {
    const word = foldText(name);
    if (mention.test(foldText(prefix)) && !isFirstName(word) && !ignored.test(word))
      add("place", places.get(word) ?? word);
  }
  for (const [, name] of text.matchAll(/\b(\p{Lu}\p{L}{2,36}) (?:Street|St|Road|Rd|Avenue|Lane|Close|Drive)\b/gu))
    add("place", foldText(name));
  for (const word of nameWords(lower)) {
    const vehicle = vehicles.get(word);
    if (vehicle) add("vehicle", vehicle);
  }
  for (const word of nameWords(chatName?.slice(0, 120)))
    if (/^\p{L}{3,36}$/u.test(word) && !ignored.test(word)) add("contact", word);
  for (const name of text.match(/\p{Lu}\p{Ll}{2,36}(?!\p{L})/gu) ?? []) {
    const word = foldText(name);
    if (places.has(word)) add("place", places.get(word)!);
    else if (isFirstName(word) && !ignored.test(word)) add("contact", word);
  }
  return [...values.values()];
}

export function entityQuery(query: string) {
  const weights = new Map<string, number>();
  const references = new Set<string>();
  for (const e of entities(query)) {
    if (unique.has(e.kind)) references.add(labelOf(e));
    weights.set(labelOf(e), unique.has(e.kind) ? 5 : e.kind === "contact" || e.kind === "vehicle" ? 1 : 3);
  }
  const proper = new Set(query.match(/\p{Lu}\p{Ll}{2,36}/gu)?.map(foldText));
  for (const word of nameWords(query)) {
    if (ignored.test(word) || !/^\p{L}{3,36}$/u.test(word)) continue;
    const base = inflectionForms(word).find(isFirstName);
    // Allow a single nickname substitution ("Sandu" for "Alexandru").
    // Never chain aliases ("Sandu" -> "Alexandru" -> "Alex").
    if (base || proper.has(word)) {
      for (const name of [word, ...(base ? [base, ...diminutivesOf(base)] : [])]) weights.set("contact:" + name, 1);
    }
    if (!base && (proper.has(word) || places.has(word))) weights.set("place:" + (places.get(word) ?? word), 2);
  }
  return { weights, references };
}

// Conservative cross-chat hypothesis. Names/aliases never contribute to
// this test. Require independent typed corroboration or a unique reference
// explicitly present in the question. Reject conflicting typed values.
export function sharedEntities(a: Entity[], b: Entity[], requested: ReturnType<typeof entityQuery>, delta: number) {
  if (delta > 7 * 86400000) return false;
  const shared = new Set<Kind>();
  let asked = false;
  const { references, weights } = requested;
  for (const kind of ["plate", "invoice", "booking", "document", "postcode", "date", "money", "place"] as const) {
    const x = a.filter((e) => e.kind === kind),
      y = b.filter((e) => e.kind === kind);
    if (!x.length || !y.length) continue;
    if (x.length !== 1 || y.length !== 1 || x[0].value !== y[0].value) return false;
    shared.add(kind);
    asked ||= weights.has(labelOf(x[0]));
  }
  if (references.size)
    return [...references].every((ref) => a.some((e) => labelOf(e) === ref) && b.some((e) => labelOf(e) === ref));
  return (
    asked &&
    delta <= 24 * 3600000 &&
    shared.size >= 2 &&
    ((shared.has("money") && (shared.has("date") || shared.has("postcode"))) || [...shared].some((k) => unique.has(k)))
  );
}
