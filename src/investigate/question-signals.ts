import { foldText } from "../db/fold.js";
import type { Evidence } from "./evidence.js";

// Score a requested action together with its object. These signals can only
// prioritize a visible hit, never authorize a chat or establish a link.
const cues: [RegExp, RegExp, RegExp][] = [
  [/\b(?:astept\w*|durata|cat timp)\b/u, /\b(?:min\w*|ore|luni|zile)\b/u, /\bastept\w*\b/u],
  [/\brenunt\w*\b/u, /\bgave up\b/u, /\blist\b/u],
  [/\bwhatsapp\b/u, /\b(?:grup|group|assistant)\b/u, /\bwhatsapp\b/u],
  [/\b(?:restitu\w*|refund\w*)\b/u, /\b(?:return|refund)\b/u, /\badoption fees?\b/u],
  [/\b(?:trecer\w*|cross\w*)\b/u, /\b(?:cross|crossing|trec\w*)\b/u, /\b(?:passport|pasaport\w*)\b/u],
  [/\b(?:separat\w*|together)\b/u, /\b(?:keep|kept|tinut\w*)\b/u, /\b(?:separate|apart|separat\w*)\b/u],
  [/\b(?:tren\w*|trains?)\b/u, /\b(?:tren\w*|trains?)\b/u, /\b(?:pay\w*|plat\w*|reimburs\w*|refund\w*)\b/u],
  [
    /\b(?:poza|photo|picture)\b/u,
    /\b(?:photo|picture|poza)\b/u,
    /\b(?:photo|picture|poza)\b.{0,20}\b(?:passport|pasaport\w*)\b/u,
  ],
];
export function questionSignals(query: string, originals: string[]) {
  const q = foldText(query);
  const anchors = new Set(originals.map(foldText));
  const forecast = /\b(?:impact\w*|estim\w*|prognoz\w*|predict\w*|estimate\w*)\b/u.test(q);
  const replacement = /\b(?:in locul|inlocui\w*|instead of|take over|cover for|replace\w*)\b/u.test(q);
  const concise = /\b(?:scurt\w*|succint\w*|brief|short)\b/u.test(q);
  const active = cues.filter(([request]) => request.test(q));
  const queryWords = new Set(q.match(/[\p{L}\p{N}]+/gu));
  return (item: Evidence, contributions: number) => {
    const raw = foldText(item.text ?? "");
    const literal = raw.match(/[\p{L}\p{N}]+/gu) ?? [];
    const specific = new Set(literal.filter((t) => anchors.has(t)));
    let score = Math.min(7, specific.size * 3) + (raw.length <= 130 && item.match === "keyword" ? 2 : 0);
    if (/^\[missed [a-z]+ call\]$/u.test(raw)) return score - 8;
    if (
      contributions >= 2 &&
      forecast &&
      /\b\d+(?:[-–]\d+)? (?:days?|hours?|weeks?|months?|zile|ore|luni|saptamani)\b/u.test(raw)
    )
      score += 8;
    if (
      contributions >= 2 &&
      replacement &&
      (/\b(?:instead|replace\w*|take over|cover for|in locul|inlocui\w*)\b/u.test(raw) ||
        /\b(?:not|won['’]t|ain['’]t|cannot|can['’]t)\b[^.!?]{1,60}[,;]\s*\p{L}+ will\b/u.test(raw))
    )
      score += 19;
    if (contributions && concise) score += raw.length <= 60 ? 12 : raw.length > 320 ? -8 : 0;
    if (contributions && active.some(([, a, b]) => a.test(raw) && b.test(raw))) score += 13;
    if (contributions && (foldText(item.chat_name ?? "").match(/\p{L}{4,}/gu) ?? []).some((t) => queryWords.has(t)))
      score += 4;
    if (/\b(?:prima|primul)\b/u.test(q) && /\b(?:prima|primul)\b/u.test(raw)) score += 5;
    if (/\b(?:caini|dogs)\b/u.test(q) && /^\d{1,2} (?:de la|from) /u.test(raw) && contributions) score += 16;
    if (literal.some((t) => t.length >= 8 && /isti?$/u.test(t) && queryWords.has(t.replace(/isti?$/u, ""))))
      score += 12;
    if (
      /\b(?:poza|foto|photo|picture)\b/u.test(q) &&
      /\b(?:cerut|cerere|asked|request)\b/u.test(q) &&
      /\b(?:is there|can (?:you|i)|send|ar fi|trimite)\b/iu.test(raw) &&
      /\b(?:picture|photo|poza) (?:of|cu) \p{Lu}\p{L}{2,}/u.test(item.text ?? "")
    )
      score += 16;
    return score;
  };
}

// Dates and quantities in natural-language requests are ranking hints. Only
// explicit since/until parameters may filter the archive. Keep numbers tied
// to their unit and month to avoid treating every price as a date.
const months =
  "ianuarie februarie martie aprilie mai iunie iulie august septembrie octombrie noiembrie decembrie".split(" ");
const numberWords = new Map(
  Object.entries({
    un: 1,
    o: 1,
    doi: 2,
    doua: 2,
    trei: 3,
    patru: 4,
    cinci: 5,
    sase: 6,
    sapte: 7,
    opt: 8,
    noua: 9,
    zece: 10,
    cincisprezece: 15,
    douazeci: 20,
    treizeci: 30,
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    ten: 10,
    fifteen: 15,
    thirty: 30,
  })
);
const units = new Map<string, string>();
for (const group of [
  "ora ore hour hours hrs hr h",
  "zi zile day days",
  "luna luni month months",
  "saptamana saptamani week weeks",
  "minute minut min mins minutes",
  "kg kilograme kilos",
]) {
  const [first, ...rest] = group.split(" ");
  for (const w of [first, ...rest]) units.set(w, first);
}
function quantities(s: string) {
  const out = new Set<string>();
  for (const match of s.matchAll(/(?<!\d[.,:])\b(?:(\d+)\s*|([a-z]+)\s+)(?:de )?(?=([a-z]+)\b)/gu)) {
    const unit = units.get(match[3]);
    const n = numberWords.get(match[2]) ?? Number(match[1]);
    if (unit && n > 0 && n < 100000) out.add(unit === "ora" ? n * 60 + "minute" : n + unit);
  }
  if (/\b(?:sfert de ora|quarter (?:of )?(?:an )?hour)\b/u.test(s)) out.add("15minute");
  if (/\b(?:jumatate de ora|half (?:an )?hour)\b/u.test(s)) out.add("30minute");
  return out;
}
const monthNumber = new Map<string, number>();
for (const list of [
  months,
  "january february march april may june july august september october november december".split(" "),
  "jan feb mar apr may jun jul aug sep oct nov dec".split(" "),
  "ian feb mar apr mai iun iul aug sept oct nov dec".split(" "),
])
  list.forEach((name, i) => monthNumber.set(name, i + 1));

// A day and a spelled month in the text may answer a calendar question.
// Keep this distinct from the original message timestamp and search range.
function writtenDate(text: string, requested: Set<number>) {
  for (const match of text.matchAll(
    /\b(?=(?:(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,})|([a-z]{3,})\s+(\d{1,2})(?:st|nd|rd|th)?)\b)/gu
  )) {
    const day = Number(match[1] ?? match[4]);
    const month = monthNumber.get(match[2] ?? match[3]);
    if (day > 0 && day <= 31 && month && (!requested.size || requested.has(month))) return true;
  }
  return false;
}
export function timeSignals(query: string, timezone: string) {
  const q = foldText(query);
  const numbers = quantities(q);
  const hyphens = q.match(/\b[a-z]{3,}-[a-z]{3,}\b/gu) ?? [];
  const days = [...q.matchAll(/\bpe (\d{1,2})\b/gu)].map((m) => Number(m[1])).filter((n) => n > 0 && n <= 31);
  const hints = [...q.matchAll(/\b(?:(\d{1,2}|inceput\w*|mijloc\w*|sfarsit\w*) (?:de |lui )?)?([a-z]+)\b/gu)].flatMap(
    (m) => {
      const month = months.indexOf(m[2]) + 1;
      if (!month || (month === 5 && !m[1] && !/\b(?:in|din|luna|lui) mai\b(?! (?:mult|putin))/u.test(q))) return [];
      return [{ month, when: m[1] }];
    }
  );
  // Carry a spelled month over a coordinated pair of explicit days, but
  // never infer it from unrelated numbers, message timestamps or wall time.
  for (const match of q.matchAll(/\bpe (\d{1,2}) (?:si|sau) (?:pe )?(\d{1,2}) ([a-z]+)\b/gu)) {
    const month = months.indexOf(match[3]) + 1;
    if (month && [Number(match[1]), Number(match[2])].every((n) => n >= 1 && n <= 31))
      hints.push({ month, when: match[1] });
  }
  const unqualified = days.filter((n) => !hints.some((h) => Number(h.when) === n));
  const dates = /\b(?:datele|date|interval|dates)\b/u.test(q);
  const written = /\b(?:ce (?:data|zi)|datele|intre ce date|what date|which day)\b/u.test(q);
  const requested = new Set(hints.map((h) => h.month));
  const date = hints.length
    ? new Intl.DateTimeFormat("en", { timeZone: timezone, day: "numeric", month: "numeric" })
    : undefined;
  return (item: Evidence, contributions: number) => {
    if (item.anchor_id || !item.text || !contributions) return 0;
    let score = 0;
    if (numbers.size || hyphens.length || unqualified.length || dates || written) {
      const text = foldText(item.text);
      if (numbers.size && [...quantities(text)].some((n) => numbers.has(n))) score += 15;
      if (written && writtenDate(text, requested)) score += 7;
      if (hyphens.some((p) => text.includes(p))) score += 10;
      if (dates && /\b\d{1,2}(?:st|nd|rd|th)\s*[-/]\s*\d{1,2}(?:st|nd|rd|th)\b/u.test(text)) score += 12;
      if (unqualified.some((n) => new RegExp("\\b" + n + "(?:st|nd|rd|th)\\b", "u").test(text))) score += 13;
    }
    if (date) {
      const parts = date.formatToParts(new Date(item.timestamp));
      const month = Number(parts.find((p) => p.type === "month")?.value);
      const d = Number(parts.find((p) => p.type === "day")?.value);
      const strength = hints.reduce((v, h) => {
        if (h.month !== month) return v;
        if (!h.when) return Math.max(v, 4);
        if (Number(h.when) === d) return Math.max(v, 14);
        if (
          (h.when.startsWith("inceput") && d <= 10) ||
          (h.when.startsWith("mijloc") && d > 10 && d <= 20) ||
          (h.when.startsWith("sfarsit") && d > 20)
        )
          return Math.max(v, 10);
        return v;
      }, 0);
      score += strength;
    }
    return score;
  };
}
