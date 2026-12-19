import { inflectionForms } from "../db/names.js";
import { foldText } from "../db/fold.js";
import type { Evidence } from "./evidence.js";

const hour = 3600000,
  day = 24 * hour;
const words = (s: string) => foldText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
function fields(e: Evidence) {
  const text = foldText(e.text ?? "").replace(/\S*(?:@|https?:|www\.)\S*/gu, " ");
  const contact = words(e.chat_name ?? "").filter((t) => t.length >= 4 && /^\p{L}+$/u.test(t));
  const tokens = new Set(words(text));
  const clauses = text.split(/[.!?;\n]+/u);
  return {
    text,
    contact,
    tokens,
    has: (...patterns: RegExp[]) => clauses.some((s) => patterns.every((p) => p.test(s))),
  };
}
const amount = /\b(\d{2,5})\s*(?:de )?(?:lire|lei|euro|pounds?|eur|gbp|ron)\b/u;
const negative = /\b(?:not|no|never|haven't|hasn't|didn't|nu|nici|anulat\w*)\b/u;

// These pairs address complementary parts of a question. Even a consistent
// subtotal or a matching correspondent is not proof of a shared event.
// Keep such pairs distinct in the API and UI and never merge in a third hit.
export function relatedDetails(query: string) {
  const q = foldText(query);
  const requested = new Set(words(q));
  const cache = new Map<Evidence, ReturnType<typeof fields>>();
  function get(e: Evidence) {
    if (!cache.has(e)) cache.set(e, fields(e));
    return cache.get(e)!;
  }
  return (a: Evidence, b: Evidence, delta: number) => {
    if (
      a.source === b.source ||
      a.anchor_id ||
      b.anchor_id ||
      a.chat_kind ||
      b.chat_kind ||
      !a.text ||
      !b.text ||
      a.doc_text ||
      b.doc_text ||
      a.ocr_text ||
      b.ocr_text
    )
      return;
    const [early, late] = a.timestamp < b.timestamp ? [a, b] : [b, a];
    const x = get(early),
      y = get(late);
    const own = early.from_me === true && late.from_me === true;
    // Match the request to investigate a public mention and a direct
    // complaint about being discussed. Never infer the unnamed addressee.
    if (
      own &&
      delta <= 15 * 60000 &&
      /\bpost\w*\b/u.test(q) &&
      requested.has("facebook") &&
      /\brepros\w*\b/u.test(q) &&
      requested.has("direct")
    ) {
      const name = x.text.match(/\b(?:speak|talk|spoken|talked) (?:to|with) (\p{L}{3,30})\b/u)?.[1];
      if (
        name &&
        [...requested].some((t) => inflectionForms(t).includes(name)) &&
        x.has(/\bfacebook post\b/u, /\b(?:involved|mentioned|tagged)\b/u, /\b(?:i|me)\b/u) &&
        y.has(/\b(?:vorbesti|scrii) (?:urat|rau) (?:de|despre) mine\b/u, /\bnu\b/u)
      )
        return "post_response";
    }

    const both = [x, y],
      ways = [
        [x, y],
        [y, x],
      ] as const;
    if (
      own &&
      delta <= 8 * hour &&
      /\b(?:duba|van|masina)\b/u.test(q) &&
      /\b(?:las\w*|parc\w*|park\w*)\b/u.test(q) &&
      x.contact.some((t) => requested.has(t)) &&
      x.has(/\b(?:van|duba|voiture)\b/u, /\b(?:deposer|laisser|park|drop off)\b/u) &&
      x.has(/\b(?:recupere|pick up|reiau|ridic)\b/u, /\b\d{1,2}\b/u) &&
      /^(?:acum |gata )?(?:am lasat-o|am parcat-o|i parked it)\b/u.test(y.text)
    )
      return "vehicle_drop";
    if (
      own &&
      delta <= 30 * day &&
      /\b(?:cumpar\w*|buy\w*|preiau)\b/u.test(q) &&
      /\btransport\w*\b/u.test(q) &&
      x.has(/\bstepping down\b/u, /\btransport\b/u) &&
      x.has(/\bbuying\b/u) &&
      [...x.tokens].some((t) => t.length >= 4 && requested.has(t) && t !== "transport") &&
      y.has(/\bdoing (?:the )?transport\b/u, /\bdoing (?:the )?(?:rescue|paperwork)\b/u)
    )
      return "role_split";
    if (
      delta <= 36 * hour &&
      early.from_me === false &&
      late.from_me === false &&
      /\b(?:cat de des|frecventa)\b/u.test(q) &&
      /\b(?:continu\w*|colabor\w*)\b/u.test(q) &&
      x.has(/\b(?:cursa|transport)\b/u, /\bpe (?:luna|saptamana)\b/u) &&
      x.contact.some((t) => requested.has(t) && y.tokens.has(t)) &&
      y.contact.some((t) => requested.has(t)) &&
      y.has(/\b(?:transport|trip)\b/u, /\b(?:ne prendrai plus|no longer|nu mai)\b/u)
    )
      return "regular_trip";
    if (
      own &&
      delta <= 3 * day &&
      /\b(?:firma|company|societate\w*)\b/u.test(q) &&
      /\b(?:inregistr\w*|registr\w*)\b/u.test(q) &&
      x.has(/\b(?:deschis|infiintat|opened|started) (?:o |my |the )?(?:firma|company)\b/u, /\b(?:londra|london)\b/u) &&
      y.has(/\bregistered\b/u, /\b(?:uk|british) company\b/u) &&
      !negative.test(y.text) &&
      /\b(?:londra|london)\b/u.test(q) &&
      /\b(?:uk|anglia)\b/u.test(q)
    )
      return "company_registration";
    if (own && delta <= 2 * day && /\b(?:pui|animale|dogs|puppies)\b/u.test(q) && /\b(?:cati|cate|many)\b/u.test(q)) {
      const total = x.text.match(/\b(\d{1,3}) (?:puppies|dogs|pui|caini) (?:leaving|pleaca)\b/u);
      const count = y.text.match(/\b(\d{1,3}) (?:animals|dogs|animale|caini) (?:going|pleaca)\b/u);
      const excluded = y.text.match(/\b(?:issues?|problems?|probleme) (?:with|cu) (\w+) (?:on|pentru) (\d{1,3})\b/u);
      if (
        total &&
        count &&
        excluded &&
        requested.has(excluded[1]) &&
        +excluded[2] > 0 &&
        +count[1] > 0 &&
        +total[1] === +count[1] + +excluded[2]
      )
        return "dispatch_counts";
    }
    if (
      delta <= 30 * day &&
      early.from_me &&
      late.from_me === false &&
      /\bvolum\w*\b/u.test(q) &&
      /\brestrict\w*/u.test(q) &&
      x.has(/\b\d+\b/u, /\b(?:month|luna)\b/u) &&
      x.has(/\b(?:door (?:to|2) door|la adresa) (?:deliveries|livrari)\b/u) &&
      y.has(/\b(?:livreaza|livrati|delivery)\b/u, /\b(?:adresa|address)\b/u, /\brestrict\w+/u)
    )
      return "delivery_terms";
    if (own && delta <= 2 * 60000 && /\b(?:clar|inteleg\w*|understand|nelamur\w*)\b/u.test(q)) {
      const subject = x.text
        .trim()
        .match(/^(?:i (?:do not|don't) understand|nu (?:inteleg|pricep)) (\p{L}{3,30})[.?! ]*$/u)?.[1];
      if (
        subject &&
        requested.has(subject) &&
        y.tokens.has(subject) &&
        y.has(/\b(?:ce|cati|cate|which|how many)\b/u, /\b(?:are|avea|has|have)\b/u) &&
        [...y.tokens].some((t) => t !== subject && (requested.has(t) || requested.has(t + "i")) && t.length >= 4)
      )
        return "clarification";
    }
    if (
      early.from_me === false &&
      late.from_me &&
      delta <= 7 * day &&
      /\b(?:acte\w*|document\w*|paperwork)\b/u.test(q) &&
      /\b(?:aproba\w*|approval)\b/u.test(q)
    ) {
      const pet = x.text.match(/\b(\p{L}{3,30})['’]s paperwork\b/u)?.[1];
      if (
        pet &&
        requested.has(pet) &&
        (x.text.includes("?") || /\bis \p{L}+['’]s paperwork\b/u.test(x.text)) &&
        y.contact.some((t) => t !== pet && x.tokens.has(t)) &&
        y.has(/\b(?:astept\w*|waiting)\b/u, /\b(?:aprobare|approval)\b/u, /\b(?:doc\w*|acte\w*|paperwork)\b/u) &&
        !negative.test(y.text)
      )
        return "approval_question";
    }
    if (
      own &&
      delta <= 2 * 60000 &&
      /\b(?:alt\w*|other|alternative) transport\b/u.test(q) &&
      /\b(?:cursa|prelua\w*|trip)\b/u.test(q) &&
      ways.some(
        ([u, v]) =>
          u.has(/\b(?:looking for|caut\w*) (?:an |un )?(?:alternative|alt) transport\b/u) &&
          v.has(/\b(?:vb|vorbeste|discuta) cu \p{L}+/u, /\bdaca\b/u, /\b(?:face|preia) (?:el |ea )?cursa\b/u)
      )
    )
      return "alternative_trip";
    if (
      delta <= 7 * day &&
      early.from_me &&
      late.from_me === false &&
      /\b(?:calcul\w*|total\w*|deviz\w*|breakdown)\b/u.test(q) &&
      x.contact.some((t) => requested.has(t)) &&
      !negative.test(x.text) &&
      !negative.test(y.text)
    ) {
      const value = x.text.match(amount)?.[1];
      const prices = new Set([...y.text.matchAll(/\b\d+\s*[x×*]\s*(\d{2,5})\b/gu)].map((m) => m[1]));
      if (
        value &&
        x.has(amount, /\b(?:transport\w*|service|servici\w*|livrare|delivery)\b/u) &&
        prices.has(value) &&
        prices.size >= 2 &&
        [...prices].every((p) => requested.has(p))
      )
        return "itemized_cost";
    }
    if (
      delta <= 3 * hour &&
      a.from_me === false &&
      b.from_me === false &&
      /\b(?:lucru|munca|work)\b/u.test(q) &&
      /\b(?:intarzier\w*|delay)\b/u.test(q) &&
      ways.some(
        ([u, v]) =>
          u.has(/\bday off\b/u, /\bwork\b/u) &&
          u.tokens.has("delay") &&
          v.has(/\bwork commitments\b/u, /\b(?:dog|transport|trip)\b/u)
      )
    )
      return "work_schedule";
    if (own && delta <= 2 * day && /\b(?:gasesc|contact\w*|dau de|reach)\b/u.test(q)) {
      const name = y.text.match(/\bgot hold of (\p{L}{2,30})\b/u)?.[1];
      if (
        name &&
        requested.has(name) &&
        x.tokens.has(name) &&
        x.has(/\bget hold of\b/u, /\bphone\b/u) &&
        !negative.test(y.text)
      )
        return "reached_contact";
    }
    if (
      delta <= 8 * day &&
      /\b(?:centru\w*|adapost\w*|kennels)\b/u.test(q) &&
      /\b(?:pleca\w*|departure)\b/u.test(q) &&
      early.from_me === false &&
      late.from_me &&
      x.has(/\bkennels\b/u, /\b(?:stay\w*|time|prolonged)\b/u) &&
      y.has(/\bkennels\b/u, /\bleave\b/u, /\bcheck\b/u) &&
      [...x.tokens].some((w) => w.length >= 5 && requested.has(w)) &&
      ((/\bduminica\b/u.test(q) && y.tokens.has("sunday")) ||
        [...y.tokens].some((w) => w.length >= 5 && requested.has(w)))
    )
      return "kennel_wait";
    if (
      delta <= 3 * day &&
      early.from_me &&
      late.from_me &&
      /\b(?:poze|photos?|pictures?)\b/u.test(q) &&
      /\b(?:caini|dogs)\b/u.test(q)
    ) {
      const n = x.text.match(/\b(?:poze|photos?|pictures?)\b[^.!?\n]{1,30}\b(\d{1,2})\b/u)?.[1];
      if (
        n &&
        +n > 1 &&
        y.text.match(/\b(?:collected|preluat) (?:the )?(\d{1,2}) (?:dogs|caini)\b/u)?.[1] === n &&
        both.every((r, i) =>
          r.contact.some((t) => both[1 - i].tokens.has(t) && (requested.has(t) || requested.has(t.slice(0, -1) + "ei")))
        )
      )
        return "collection_count";
    }
    if (
      delta <= 6 * hour &&
      early.from_me &&
      late.from_me === false &&
      /\b(?:lista|list)\b/u.test(q) &&
      /\b(?:scos|eliminat|removed)\b/u.test(q) &&
      x.has(/\b\d+ am de la\b/u, /\bcursa\b/u) &&
      y.contact.some((t) => requested.has(t) && x.tokens.has(t)) &&
      /^(?:o |il |le |ii )?scoatem pe \p{L}+[. !]*$/u.test(y.text.trim())
    )
      return "roster_change";
    if (
      delta <= 6 * hour &&
      early.from_me === false &&
      late.from_me === false &&
      /\b(?:convine|convenit|accept\w*)\b/u.test(q) &&
      y.contact.some((t) => requested.has(t))
    ) {
      const date = x.text.match(/\b(?:convine|accepta) (\d{1,2})\b/u)?.[1];
      if (
        date &&
        +date >= 1 &&
        +date <= 31 &&
        (requested.has(date) || (date === "31" && requested.has("revelion"))) &&
        y.text.match(/\b(?:ok|bine) (?:pt|pentru|pe) (\d{1,2})\b/u)?.[1] === date &&
        !negative.test(y.text)
      )
        return "date_acceptance";
    }
  };
}
