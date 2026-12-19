import { timingModifier } from "./grouping-intent.js";
import { foldText } from "../db/fold.js";
import { adaptiveGroups } from "./adaptive.js";
import type { Evidence } from "./evidence.js";

const hour = 3600000;
const tokens = (s: string) => foldText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
const framing =
  /^(?:ora|ore|azi|ieri|maine|zile|saptamana|seara|dimineata|today|yesterday|tomorrow|hours|time|unde|dat|spus|mai|fost|deja|avem|lui|fac|vreau|avea|vedea|putea|ceva|care|prima|ultima|acolo|din|cand|acum|dupa|pentru|inainte|ziua|data|trebuia|raspuns|despre|imi|eram|spunea|zicea|zis|iar|apoi|foarte|acelasi|aceeasi|cati|cate|doua|cine|luna|luni|mesaj|trimis|scris|intrebat|ianuarie|februarie|martie|aprilie|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie|when|who|where|before|after|this|that|with|from|have|told|asked|sent|whatsapp|messenger)$/u;
const clean = (s: string) =>
  s
    .split(/\s+/u)
    .filter((w) => !/(?:@|https?:|www\.|[\\/])/iu.test(w))
    .join(" ");
const contrast =
  /\b(?:separat|independent|fara legatura|porecl\w*|ce insemna|se referea la|alta (?:discutie|conversatie|poveste|situatie)|discutii diferite|coincident\w*|nelegat\w*|unrelated|separately|different conversations?)\b/u;

// A civil day is a calendar label, not a 24h window. Check this before
// any of the reference, topic, or text matching shortcuts can join a pair.
export function chronology(query: string, timezone?: string) {
  const q = foldText(query);
  const same = /\b(?:aceeasi (?:zi|seara|dimineata|dupa-amiaza|noapte)|in ziua (?:aia|aceea|cand)|same day)\b/u.test(q);
  const next = /\b(?:a doua zi|ziua urmatoare|cu o zi (?:mai tarziu|inainte)|next day|day before)\b/u.test(q);
  const separate =
    contrast.test(q) ||
    (/\?\s+\p{L}/u.test(q) &&
      /\b(?:cati ani|cate luni|cate zile|cate ore|how many (?:years|days|months|hours))\b/u.test(q) &&
      !/\b(?:compara|comparatie|aceeasi|acelasi|apoi|ulterior|diferenta|compare|afterwards|same)\b/u.test(q));
  const format =
    same || next
      ? new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" })
      : undefined;
  const dates = new Map<string, number>();
  function day(t: string) {
    if (!dates.has(t)) {
      const parts = format!.formatToParts(new Date(t));
      dates.set(
        t,
        Date.parse(["year", "month", "day"].map((type) => parts.find((p) => p.type === type)?.value).join("-"))
      );
    }
    return dates.get(t)!;
  }
  return (a: Evidence, b: Evidence) => {
    if (separate && a.source !== b.source) return false;
    if (!format) return true;
    const gap = Math.abs(day(a.timestamp) - day(b.timestamp));
    return (same && gap === 0) || (next && gap === 24 * hour);
  };
}

// Extract answer shapes from the question. A short reply in a freshly
// verified window can clarify the answer, but cannot create an association.
export function answerIntent(query: string) {
  const q = foldText(query);
  const location = /\b(?:unde|locul|reper\w*|localitat\w*|gps\w*|adresa|where|location)\b/u.test(q);
  const price =
    /\b(?:cat (?:am|a|ma|era|trebuia|costa|plat)|suma|pret\w*|plata|cost\w*|tarif\w*|bani\w*|paid|price|how much)\b/u.test(
      q
    );
  const time = /\b(?:ora|cate ore|minute|what time|how long)\b/u.test(q);
  const action =
    /\b(?:comand\w*|iau|luat|cumpar\w*|ridic\w*|livr\w*|confirm\w*|trimis|plat\w*|primit|rezerv\w*|rezolv\w*|ordered|bought|confirmed|collected|received)\b/u.test(
      q
    );
  return (s: string) => {
    if (s.length > 240 || /(?:https?:|www\.|@|[\\/])/iu.test(s)) return false;
    const text = foldText(s).trim();
    if (!text || text.includes("?")) return false;
    return (
      (location &&
        /\b(?:suntem|sunt|am ajuns|ajungem|ne aflam|we(?:'re| are)|i(?:'m| am)|arrived|nous sommes) (?:in|la|pe|langa|at|near|a|by) [\p{L}\d]{3,}/u.test(
          text
        )) ||
      (price && /(?:[£€$]\s?\d|\b\d+(?:[.,]\d+)?\s?(?:eur|euro|lei|ron|pounds?|gbp|lire|euros|£|€))/u.test(text)) ||
      (time && /\b\d{1,2}(?::\d\d| ?(?:am|pm|ore|hours?|minute|minutes?))\b/u.test(text)) ||
      (action &&
        /\b(?:(?:am|a|au|e|este) (?:deja )?(?:comandat|luat|cumparat|ridicat|livrat|confirmat|trimis|platit|primit|rezervat|rezolvat)|ordered|bought|booked|paid|collected|delivered|confirmed|received)\b/u.test(
          text
        ))
    );
  };
}

type Hit = { item: Evidence; score: number };
// Second pass over the already admitted excerpts. Split the question into
// smaller searches. Learned terms can reorder candidates with independent
// support from the original question. They cannot establish a relationship.
export function followUp(query: string, ranked: Hit[], contrastRequested: boolean) {
  const groups = adaptiveGroups(query);
  const labels = new Set((query.match(/\p{Lu}\p{Ll}{2,}/gu) ?? []).map(foldText));
  const map = new Map<string, number>();
  const names = new Set<number>();
  for (const [i, [word, ...forms]] of groups.entries()) {
    if (framing.test(word) || timingModifier.test(word) || word.length < 3 || /^\d+$/u.test(word)) continue;
    if (labels.has(word)) names.add(i);
    for (const f of [word, ...forms]) map.set(f, i);
  }
  const find = (text: string) => new Set(tokens(text).flatMap((w) => (map.has(w) ? [map.get(w)!] : [])));
  const q = foldText(query);
  const pieces = q
    .split(/[,;?!]|\b(?:si|iar|apoi|inainte sa|dupa ce|and|then|before|after)\b/u)
    .map(find)
    .filter((v) => v.size)
    .slice(0, 8);
  const separate = contrastRequested || contrast.test(q);
  const order = q.split(/\b(?:apoi|ulterior|inainte sa|then|before)\b/u).map(find);
  const profile = (item: Evidence) => {
    const safe = clean(item.text ?? "").replace(/^\s*(?:hi|hello|hey|dear|salut|buna|bonjour)[,\s]+\p{L}+\b/iu, "");
    const content = find(safe);
    const chat = [...find(item.chat_name ?? "")].filter((i) => names.has(i));
    const subjects = [...content].filter((i) => !chat.includes(i));
    const clause = pieces.map((p) => subjects.filter((i) => p.has(i)));
    const direct = clause.some((words, k) => words.length && chat.some((i) => pieces[k].has(i)));
    const words = new Set(
      tokens(safe).filter((w) => w.length >= 5 && !framing.test(w) && !timingModifier.test(w) && !map.has(w))
    );
    return { content, chat, subjects, clause, direct, words };
  };
  const eligible = (item: Evidence) =>
    !!item.text &&
    !item.anchor_id &&
    !item.chat_kind &&
    !item.truncated &&
    !item.doc_text &&
    !item.ocr_text &&
    !item.transcript &&
    !item.map_text;
  const pool = ranked.filter((h) => eligible(h.item));
  const profiles = new Map(pool.map(({ item }) => [item, profile(item)]));
  const frequency = new Map<string, number>();
  for (const p of profiles.values()) for (const w of p.words) frequency.set(w, (frequency.get(w) ?? 0) + 1);
  const requestedChats = new Set([...profiles.values()].flatMap((p) => p.chat));
  const places = new Set(
    [...q.matchAll(/\b(?:spre|la|in|din|langa|via|towards|from|near) (\p{L}{3,})\b/gu)].map((m) => map.get(m[1]))
  );
  const chatsInClauses = pieces.filter((p) => [...requestedChats].some((i) => p.has(i))).length;
  const seeds = pool
    .filter((h) => {
      const p = profiles.get(h.item)!;
      return h.score >= 24 && (p.direct || p.subjects.length >= 2);
    })
    .slice(0, 6);
  const hints = new Map<Evidence, number>();
  for (const { item } of pool) {
    const p = profiles.get(item)!;
    if (!p.direct && p.subjects.length < 2) continue;
    let score = 0;
    for (const seed of seeds) {
      if (seed.item === item) continue;
      const s = profiles.get(seed.item)!;
      const span = Math.abs(Date.parse(seed.item.timestamp) - Date.parse(item.timestamp));
      if (span > 7 * 24 * hour) continue;
      const sameChat =
        item.source === seed.item.source &&
        item.chat_id === seed.item.chat_id &&
        item.account_id === seed.item.account_id;
      if (!sameChat && separate) continue;
      // Bounded one-hop reformulation: an uncommon term from the seed
      // plus new query evidence. Never pass a learned term to a backend.
      if (!p.subjects.some((i) => !s.content.has(i))) continue;
      const clue = [...s.words].some((w) => p.words.has(w) && frequency.get(w)! <= Math.max(3, pool.length / 25));
      if (clue) score = Math.max(score, sameChat || span <= 24 * hour ? 8 : 4);
    }
    if (score) hints.set(item, score);
  }
  const continuation =
    /\b(?:apoi|inainte|dupa|ulterior|mai tarziu|mai devreme|acelasi|aceeasi|in ordinea|in ce ordine|cate zile|imediat|la cat timp|in ziua|a evoluat|pana la|legatura|ambele|a doua zi|urmatoare|compar\w*|then|later|same|after|before|compare)\b/u.test(
      q
    );
  const explicit =
    /\b(?:compara|comparatie|comparand|compare|in ce ordine|la cat timp|cate zile|cu cat timp|ce diferenta)\b/u.test(q);
  const requiredDay =
    /\b(?:aceeasi (?:zi|seara|dimineata)|in ziua (?:aia|cand|aceea)|a doua zi|ziua urmatoare|same day|next day)\b/u.test(
      q
    );
  const subjectChange = /\b(?:cine|cand|unde|cui) .+\b(?:si|iar) (?:cine|cand|unde|cui)\b/u.test(q) && !continuation;
  const blocked =
    separate || subjectChange || /\b(?:sau|versus|omonim\w*|altcineva|altul|altceva|different|instead)\b/u.test(q);
  function comparison(a: Evidence, b: Evidence, delta: number) {
    if (blocked || a.source === b.source || pieces.length < 2 || a.text === b.text || delta > 366 * 24 * hour)
      return false;
    const x = profiles.get(a),
      y = profiles.get(b);
    if (!x || !y || !x.subjects.length || !y.subjects.length) return false;
    const distinct = x.chat.some((i) => y.chat.some((j) => j !== i));
    const both = distinct && x.direct && y.direct;
    const unique = (l: typeof x, r: typeof y) => l.subjects.some((i) => !r.content.has(i));
    const complementary = unique(x, y) && unique(y, x);
    const shared = x.subjects.filter((i) => y.subjects.includes(i) && !names.has(i) && groups[i][0].length >= 4);
    const commonName = x.subjects.filter(
      (i) => y.subjects.includes(i) && names.has(i) && !requestedChats.has(i) && !places.has(i)
    );
    const repeated = commonName.some((i) => pieces.filter((p) => p.has(i)).length >= 2);
    const total = x.subjects.length + y.subjects.length;
    const contacts = x.chat.length + y.chat.length;
    // A time constraint can veto a pairing. It cannot provide the common
    // subject for two otherwise independent questions.
    if (!shared.length && !explicit && !commonName.length) return false;
    const different = x.clause.some(
      (words, k) =>
        words.length &&
        y.clause.some(
          (other, j) =>
            j !== k && other.length && words.some((i) => !pieces[j].has(i)) && other.some((i) => !pieces[k].has(i))
        )
    );
    if (explicit && distinct && total >= 3 && (different || shared.length > 0)) return true;
    if (requiredDay && complementary && different && both && (shared.length || repeated)) return true;
    if (requiredDay && shared.length && total >= 3 && contacts && delta <= 36 * hour) return true;
    if (
      commonName.length &&
      delta <= 45 * 24 * hour &&
      (repeated || continuation) &&
      (both || (contacts && commonName.length === 1 && total >= 3)) &&
      (complementary || (repeated && total >= 3))
    )
      return true;
    if (
      shared.length >= 2 &&
      distinct &&
      total >= 5 &&
      (delta <= 45 * 24 * hour || explicit) &&
      (complementary || continuation || delta <= 24 * hour)
    )
      return true;
    if (!both || !complementary || !different) return false;
    if (
      shared.length &&
      (continuation ||
        (total >= 4 &&
          a.from_me === b.from_me &&
          (delta <= 45 * 24 * hour ||
            shared.some((i) => groups[i][0].length >= 7 && pieces.filter((p) => p.has(i)).length >= 2))))
    )
      return true;
    return false;
  }
  function fitsParticipants(a: Evidence, b: Evidence) {
    if ((!requiredDay && order.length !== 2) || requestedChats.size < 2 || chatsInClauses < 2 || a.source === b.source)
      return true;
    const x = profiles.get(a),
      y = profiles.get(b);
    if (!x || !y) return true;
    if (order.length === 2) {
      // Do not guess who came first for a shared or missing chat label.
      const side = (p: typeof x) => {
        const first = p.chat.some((i) => order[0].has(i));
        const last = p.chat.some((i) => order[1].has(i));
        return first === last ? 0 : first ? -1 : 1;
      };
      const left = side(x),
        right = side(y);
      if (left * right < 0 && (Date.parse(a.timestamp) - Date.parse(b.timestamp)) * left < 0) return false;
    }
    if (!requiredDay || (x.subjects.some((i) => y.subjects.includes(i) && !names.has(i)) && x.direct && y.direct))
      return true;
    return x.chat.some((i) => y.chat.some((j) => j !== i));
  }
  return { boost: (item: Evidence) => hints.get(item) ?? 0, comparison, fitsParticipants };
}
