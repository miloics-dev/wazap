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
  const active = cues.filter(([request]) => request.test(q));
  const queryWords = new Set(q.match(/[\p{L}\p{N}]+/gu));
  return (item: Evidence, contributions: number) => {
    const raw = foldText(item.text ?? "");
    const literal = raw.match(/[\p{L}\p{N}]+/gu) ?? [];
    const specific = new Set(literal.filter((t) => anchors.has(t)));
    let score = Math.min(7, specific.size * 3) + (raw.length <= 130 && item.match === "keyword" ? 2 : 0);
    if (/^\[missed [a-z]+ call\]$/u.test(raw)) return score - 8;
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
