import { foldText } from "../db/fold.js";
import { adaptiveGroups, calendarHint } from "./adaptive.js";
import type { Evidence } from "./evidence.js";

const hour = 3600000;
const words = (s: string) => foldText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
const filler =
  /^(?:apoi|cand|unde|cum|cine|deja|spus|zicea|zis|confirmat|scris|trimis|intrebat|aveam|mai|iunie|iulie|august|octombrie|noiembrie|decembrie|ianuarie|februarie|martie|aprilie|septembrie|ziua|dupa|inainte|ceva|care|acolo|lui|din|pentru|raspuns|when|who|wrote|sent|told|asked|messenger|whatsapp)$/u;

// Pairing is deliberately stricter than lexical recall. Evaluate each
// clause against the *message* and, separately, a requested chat label.
// A contact, a shared word, or temporal proximity cannot join two chats.
export function questionParts(query: string, timezone?: string) {
  const q = foldText(query);
  if (
    /\b(?:altcineva|alta|altul|alt|diferit\w*|coincident\w*|separat\w*|fara legatura|versus|ambele|sau|in loc de|nelegat\w*|unrelated|instead|different)\b/u.test(
      q
    )
  )
    return;
  const dayHint = calendarHint(query, "2000-01-01", "2000-12-31")?.slice(-5);
  const localDay = dayHint
    ? new Intl.DateTimeFormat("en-CA", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: timezone })
    : undefined;
  const address = /\b(?:adres\w*|destinati\w*|cod\w* postal\w*|postcode|address|sediul)\b/u.test(q);
  const repeat =
    address && /\b(?:acela\w*|acee\w*|cea la care|corespund\w*|exact|se regases\w*|same|lista de coduri)\b/u.test(q);
  const calendar =
    /\b(?:[0-3]?\d (?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie)|a doua zi|minute mai tarziu|imediat|in aceeasi (?:zi|seara))\b/u.test(
      q
    );
  const parts = q.split(/, |\b(?:si|iar|apoi|inainte sa|dupa ce|and|then|before|after)\b/u);
  if (!repeat && parts.length < 2) return;
  const groups = adaptiveGroups(query);
  const ids = new Map<string, number>();
  const proper = new Set((query.match(/\p{Lu}\p{Ll}{2,}/gu) ?? []).map(foldText));
  const named = new Set<number>();
  groups.forEach((g, i) => {
    if (filler.test(g[0]) || g[0].length < 3 || /^\d+$/u.test(g[0])) return;
    if (proper.has(g[0])) named.add(i);
    for (const w of g) if (!ids.has(w)) ids.set(w, i);
  });
  const find = (text: string) => new Set(words(text).flatMap((w) => (ids.has(w) ? [ids.get(w)!] : [])));
  const sections = parts.map(find);
  const cuts = sections
    .slice(1)
    .map((_, i) => [
      new Set(sections.slice(0, i + 1).flatMap((s) => [...s])),
      new Set(sections.slice(i + 1).flatMap((s) => [...s])),
    ]);
  function profile(item: Evidence) {
    const literal = foldText(item.text ?? "")
      .replace(/\s+/gu, " ")
      .trim();
    const safe = (item.text ?? "").replace(/\S*(?:@|https?:|www\.)\S*/giu, " ");
    const body = find(safe);
    const labels = find((safe.match(/\p{Lu}\p{L}{2,}/gu) ?? []).join(" "));
    const chat = [...find(item.chat_name ?? "")].filter((i) => named.has(i));
    const date = localDay?.formatToParts(new Date(item.timestamp));
    const onDay =
      !!date && ["month", "day"].map((type) => date.find((p) => p.type === type)?.value).join("-") === dayHint;
    const places = [...literal.matchAll(/\b[a-z]{1,2}\d[a-z\d]?\s?\d[a-z]{2}\b/gu)].map((v) => v[0].replace(" ", ""));
    return { literal, body, chat, places, onDay, labels };
  }
  type Profile = ReturnType<typeof profile>;
  const cache = new Map<Evidence, Profile>();
  function get(item: Evidence) {
    if (!cache.has(item)) cache.set(item, profile(item));
    return cache.get(item)!;
  }
  function clause(x: Profile, y: Profile, delta: number) {
    return cuts.some(([left, right]) => {
      const a = x.chat.some((i) => left.has(i) && !right.has(i));
      const b = y.chat.some((i) => right.has(i) && !left.has(i));
      if (!a || !b) return false;
      const hits = (body: Set<number>, side: Set<number>, other: Set<number>) =>
        [...body].filter((i) => side.has(i) && !other.has(i) && !named.has(i)).length;
      const l = hits(x.body, left, right),
        r = hits(y.body, right, left);
      if (!l || !r || hits(x.body, right, left) > l || hits(y.body, left, right) > r) return false;
      const overlap = [...x.body].some((i) => y.body.has(i) && !named.has(i));
      return (
        (delta <= 12 * hour && (calendar || l + r >= 3 || overlap)) || (delta <= 40 * hour && calendar && l + r >= 3)
      );
    });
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
      a.ocr_text ||
      b.ocr_text ||
      a.doc_text ||
      b.doc_text ||
      a.transcript ||
      b.transcript
    )
      return;
    if (!repeat && delta > 30 * 24 * hour) return;
    const x = get(a),
      y = get(b);
    const shared = [...x.body].filter((i) => y.body.has(i));
    const sharedNames = shared.filter((i) => named.has(i) && x.labels.has(i) && y.labels.has(i));
    const bridge = x.chat.some((i) => y.labels.has(i)) || y.chat.some((i) => x.labels.has(i));
    const both = x.chat.some((i) => y.chat.some((j) => j !== i));
    const mentions = x.body.size + y.body.size;
    const field = /\b(?:cod\w* postal\w*|postcode|lista de coduri)\b/u.test(q);
    const exactPlace = x.places.length === 1 && y.places.length === 1 && x.places[0] === y.places[0];
    const requested = [...named].some(
      (i) => x.body.has(i) || y.body.has(i) || x.chat.includes(i) || y.chat.includes(i)
    );
    if (requested && !a.truncated && !b.truncated && delta <= 180 * 24 * hour) {
      if (repeat && exactPlace && x.literal === y.literal && x.literal.length >= 20 && words(x.literal).length >= 4)
        return "repeated_address";
      // Postal lists may contain several destinations. A shared district
      // does not establish a street address, house number or recipient.
      if (
        field &&
        repeat &&
        x.places.some((p) => y.places.includes(p)) &&
        x.body.size + x.chat.length > 0 &&
        y.body.size + y.chat.length > 0
      )
        return "postal_comparison";
      if (
        exactPlace &&
        (repeat || /\b(?:datel\w*|trimis mai departe)\b/u.test(q)) &&
        (bridge || sharedNames.length || both)
      ) {
        const ngrams = (text: string) =>
          words(text.replace(/\S*(?:@|https?:|www\.)\S*/giu, " "))
            .join(" ")
            .match(/\b\d{1,5}[a-z]? [a-z]{3,30} (?:road|avenue|lane|drive|close|street|way|crescent)\b/gu) ?? [];
        const xx = ngrams(x.literal),
          yy = ngrams(y.literal);
        if (xx.length === 1 && yy.length === 1 && xx[0] === yy[0]) return "postal_comparison";
      }
    }
    if (!cuts.length || x.literal === y.literal || delta > 30 * 24 * hour) return;
    const close = delta <= 12 * hour;
    const day = !dayHint || x.onDay || y.onDay;
    if (!day) return;
    // A name in one message can refer to the other participant, not
    // necessarily the same person. Require a second independent cue, and
    // present such results only for side-by-side inspection.
    const distinct = x.body.size > 0 && y.body.size > 0 && new Set([...x.body, ...y.body]).size >= 2;
    const negative = /\b(?:not|except|never|nu|nici) (?:for |pe |pentru )?[a-z]{3,}/gu;
    const excluded = (p: Profile) =>
      [...p.literal.matchAll(negative)].some((m) => [...find(m[0])].some((i) => named.has(i)));
    if (excluded(x) || excluded(y)) return;
    if (
      distinct &&
      sharedNames.length &&
      ((sharedNames.length >= 2 && (bridge || both || mentions >= 6)) ||
        (bridge && (close || shared.length >= 2) && mentions >= 3) ||
        (delta <= 24 * hour && mentions >= 4 && shared.length >= 2 && x.chat.length + y.chat.length > 0) ||
        (/\b(?:lista|certificat\w*|document\w*|test\w*|pasaport\w*)\b/u.test(q) &&
          mentions >= 3 &&
          x.chat.length + y.chat.length >= 1))
    )
      return "requested_subject";
    if (address || delta > 40 * hour) return;
    if (close && calendar && both && bridge && (distinct || (mentions >= 1 && delta <= hour))) return "two_clauses";
    if (
      close &&
      calendar &&
      distinct &&
      x.chat.length + y.chat.length &&
      mentions >= 3 &&
      dayHint &&
      x.onDay &&
      y.onDay &&
      (both || bridge || x.chat.length + y.chat.length === 1)
    )
      return "two_clauses";
    if (
      delta <= 10 * 60000 &&
      calendar &&
      a.from_me === true &&
      b.from_me === true &&
      !a.truncated &&
      !b.truncated &&
      x.chat.length + y.chat.length &&
      Math.min(x.literal.length, y.literal.length) >= 14 &&
      (x.literal.startsWith(y.literal) || y.literal.startsWith(x.literal)) &&
      mentions >= 2
    )
      return "parallel_updates";
    if (clause(x, y, delta) || clause(y, x, delta)) return "two_clauses";
  };
}
