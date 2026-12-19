import { timingModifier } from "./grouping-intent.js";
import { foldText } from "../db/fold.js";
import { adaptiveGroups, calendarHint } from "./adaptive.js";
import type { Evidence } from "./evidence.js";

const hour = 3600000;
const tokens = (s: string) => foldText(s).match(/\p{L}{3,}/gu) ?? [];
const skip =
  /^(?:unde|cine|cum|cand|care|mai|cati|cate|cat|lui|apoi|acolo|alta|dupa|despre|pentru|inainte|deja|zis|spus|dat|scris|intrebat|avea|facut|urma|trebuia|raspuns|acelasi|aceeasi|whatsapp|messenger|octombrie|decembrie|ianuarie|februarie|martie|aprilie|iunie|iulie|august|septembrie|noiembrie|what|when|who|where|before|after|said|told|asked|wrote)$/u;
const common =
  /^(?:azi|maine|ieri|merge|merg|ajunge|ajunga|ajuns|ajung|venit|venea|vine|gone|going|come|marti|miercuri|joi|vineri|sambata|duminica|trei|doi|doua|seara|ziua|dimineata|ora|ore|luni|minute|prima|urmatoare|trimis|data|datele|timp|foarte|bine|doar|nou|noua|aveam|altcineva|altul|alt|aici|there|today|date|first|time|sent|hours|minutes)$/u;
function sender(text: string) {
  const outgoing =
    /\b(?:i-am|le-am|l-am|i-as|(?:ii |i-)?(?:ziceam|spuneam|scriam|explicam|promiteam|cerusem|ceream|verificam|estimam|anuntam)|am (?:spus|zis|scris|cerut|promis|trimis|explicat)|i (?:told|said|asked|sent))\b/u.test(
      text
    );
  const incoming =
    /\b(?:mi-a|m-a|mi-au|m-au|(?:imi )?(?:zicea|spunea|scria|explica|cerea|promitea|astepta|estima|voia|m-a intrebat|intreba|credea|punea|avea|oscila)|(?:told|asked|sent) me)\b/u.test(
      text
    );
  return incoming === outgoing ? undefined : outgoing;
}

// Fit each side of a compound question independently. These features depend
// only on the user's wording and the already admitted, visible text. They
// never change source queries, identities, or scope.
export function alignment(query: string, timezone?: string) {
  const q = foldText(query);
  const parts = q.split(/\b(?:si|iar|apoi|fata de|and|then)\b|[,.?]/u).filter((text) => text.trim());
  if (parts.length < 2) return;
  const lookup = new Map<string, string>();
  const capitals = new Set((query.match(/\p{Lu}\p{L}{2,}/gu) ?? []).map(foldText));
  const names = new Map<string, string>();
  for (const [label, ...forms] of adaptiveGroups(query)) {
    if (skip.test(label) || timingModifier.test(label) || !/^\p{L}{3,}$/u.test(label)) continue;
    for (const word of [label, ...forms]) lookup.set(word, label);
    // Do not infer named subjects from arbitrary synonyms. Accept only
    // whole forms from the same group with a common stem.
    if (capitals.has(label)) {
      names.set(label, label);
      for (const form of forms)
        if (form.startsWith(label.slice(0, Math.max(3, label.length - 2)))) names.set(form, label);
    }
  }
  const find = (s: string, table = lookup) => new Set(tokens(s).flatMap((w) => (table.has(w) ? [table.get(w)!] : [])));
  const sections = parts.map((text) => ({ words: find(text), from: sender(text) })).filter((s) => s.words.size);
  const continuation =
    /\b(?:apoi|ulterior|mai tarziu|dupa aceea|de acolo|deja acolo|cu el|in ea|in el|despre el|despre ea|despre ei|aceeasi|acelasi|la fel|urmatoarea|a doua zi|later|same|next day|afterwards)\b/u.test(
      q
    );
  const contrast =
    /\b(?:sau|versus|era vorba|altcineva|separat|diferit\w*|coincident\w*|nelegat\w*|fara legatura|unrelated|instead|different|or)\b/u.test(
      q
    );
  const locative = new Set(
    [...q.matchAll(/\b(?:in|din|la|spre|langa|via|near|towards|from) (\p{L}{3,})\b/gu)].map((m) => m[1])
  );
  const elsewhere = /\b(?:de acolo|deja acolo|mai departe|from there)\b/u.test(q);
  const locations = [...q.matchAll(/\b(?:spre|din|langa|in|via|towards|from) (\p{L}{3,})\b/gu)].map((m) => m[1]);
  const placeContrast = new Set(locations.filter((w, i) => locations.indexOf(w) !== i));
  const interrogative = /\b(?:care|cand|unde|cat|cine|cum|ce|what|who|when|how)\b/u.test(q);
  const nextDay = /\b(?:cu o zi inainte|a doua zi|ziua urmatoare|next day|day before)\b/u.test(q);
  const sameDay = /\b(?:aceeasi (?:zi|seara|dimineata)|same day)\b/u.test(q);
  const dayHint = calendarHint(query) ?? calendarHint(query, "2000-01-01", "2000-12-31")?.slice(-5);
  const civil =
    nextDay || sameDay || dayHint
      ? new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" })
      : undefined;
  const repeated = new Set([...names.values()].filter((n) => sections.filter((s) => s.words.has(n)).length >= 2));
  function describe(item: Evidence) {
    const text = (item.text ?? "").replace(/\S*(?:@|https?:|www\.)\S*/giu, " ");
    const content = find(text);
    const chats = find(item.chat_name ?? "", names);
    const labels = find((text.match(/\p{Lu}\p{L}{2,}/gu) ?? []).join(" "), names);
    const literal = find(text, names);
    const denied = [
      ...foldText(text).matchAll(
        /\b(?:nu|nici|not|never|except) (?:(?:este|e|era|sunt|is) )?(?:pe |pentru |for )?(\p{L}{3,})\b/gu
      ),
    ].some((m) => names.has(m[1]));
    let score = 0;
    let matched = false;
    for (const section of sections) {
      const terms = [...content].filter((w) => section.words.has(w));
      if (!terms.length) continue;
      const chat = [...chats].some((w) => section.words.has(w) && terms.some((t) => t !== w && !common.test(t)));
      const direction =
        item.from_me === undefined || section.from === undefined ? 0 : item.from_me === section.from ? 5 : -5;
      if (chat) matched = true;
      const focus = terms.length >= 2 ? 4 : 0;
      score = Math.max(score, focus + (chat ? 10 : 0) + direction);
    }
    const parts = civil?.formatToParts(new Date(item.timestamp));
    // When the user asks who wrote, an explicit introduction can break
    // a tie with an incidental mention. It never allows an association.
    if (
      item.from_me === false &&
      /\b(?:cine|who)\b/u.test(q) &&
      chats.size &&
      [
        ...foldText(text).matchAll(/\b(?:(?:eu sunt|sunt|this is|i am|c['’]est) (\p{L}{3,})|(\p{L}{3,}) sunt)\b/gu),
      ].some((m) => chats.has(names.get(m[1] ?? m[2]) ?? ""))
    )
      score += 5;
    const day = parts
      ? ["year", "month", "day"].map((type) => parts.find((p) => p.type === type)?.value).join("-")
      : undefined;
    // Keep a salutation, a negated recipient and a subject in an unrelated
    // sentence from independently licensing a cross-conversation match.
    const mentions = new Set<string>();
    const connected = new Set<string>();
    for (const sentence of text
      .replace(/^\s*(?:(?:hi|hello|salut|hey|dear|bonjour|buna)[, ]+)?\p{Lu}\p{L}{2,}\s*[,!:]/u, "")
      .split(/[.!?;]|\n\s*\n/u)) {
      const subjects = find(sentence, names);
      if (!subjects.size) continue;
      const terms = find(sentence);
      for (const name of subjects) {
        mentions.add(name);
        if ([...terms].some((w) => w !== name && !common.test(w))) connected.add(name);
      }
    }
    return { content, chats, labels, literal, denied, score, matched, day, mentions, connected };
  }
  const cache = new Map<Evidence, ReturnType<typeof describe>>();
  function profile(item: Evidence) {
    if (!cache.has(item)) cache.set(item, describe(item));
    return cache.get(item)!;
  }
  type Profile = ReturnType<typeof profile>;
  const alignedDays = (x: Profile, y: Profile) =>
    x.day !== undefined &&
    y.day !== undefined &&
    Math.abs(Date.parse(x.day) - Date.parse(y.day)) === (nextDay ? 24 * hour : 0);
  // A pair covering both clauses and distinct requested participants
  // outranks repeated versions answering just one side of the question.
  function bonus(a: Evidence, b: Evidence, delta: number) {
    const x = profile(a),
      y = profile(b);
    const distinct = [...x.chats].some((w) => [...y.chats].some((v) => w !== v));
    const extra = (u: Profile, v: Profile) =>
      [...u.content].some((w) => !v.content.has(w) && !common.test(w) && !v.chats.has(w));
    let score = x.matched && y.matched ? (distinct ? 16 : 8) : 0;
    if (x.chats.size && y.chats.size && distinct) score += 5;

    if (extra(x, y) && extra(y, x)) score += 10;
    if (
      continuation &&
      (x.chats.size || y.chats.size) &&
      x.content.size === y.content.size &&
      [...x.content].every((w) => y.content.has(w))
    )
      score -= 10;
    // Reciprocal mentions support a handoff, even if neither chat
    // repeats the full subject line of the other side.
    const bridge = (u: Profile, v: Profile) => [...u.chats].some((w) => v.mentions.has(w));
    if (distinct && bridge(x, y) && bridge(y, x)) score += 12;
    if ([...x.content].some((w) => repeated.has(w) && y.content.has(w))) score += 10;
    if ([...x.labels].some((w) => y.labels.has(w))) score += 8;
    if (nextDay || sameDay) score += alignedDays(x, y) ? 14 : -16;
    if ([...x.content].some((w) => y.content.has(w) && !names.has(w) && !common.test(w))) score += 8;
    if (delta <= 48 * hour) score += 8;
    if (delta > 30 * 24 * hour && !continuation) score -= 16;
    return score;
  }
  function complementary(a: Evidence, b: Evidence) {
    const x = profile(a),
      y = profile(b);
    for (const w of repeated) {
      if (!x.chats.has(w) && !y.chats.has(w) && (!x.literal.has(w) || !y.literal.has(w))) return false;
    }
    const detail = (u: Profile, v: Profile) =>
      [...u.content].some((w) => !common.test(w) && !u.chats.has(w) && !v.content.has(w));
    if (!detail(x, y) || !detail(y, x)) return false;
    const topic = [...x.content].some(
      (w) => y.content.has(w) && !common.test(w) && ((!names.has(w) && w.length >= 6) || repeated.has(w))
    );
    return !contrast && !x.denied && !y.denied && topic && x.chats.size + y.chats.size > 0;
  }
  function supportsSubject(a: Evidence, b: Evidence) {
    const x = profile(a),
      y = profile(b);
    if (x.denied || y.denied) return false;
    const shared = [...x.literal].filter((w) => y.literal.has(w));
    if (!elsewhere && shared.length === 1 && placeContrast.has(shared[0])) return false;
    return (
      !shared.length ||
      shared.some((w) => x.mentions.has(w) && y.mentions.has(w) && (x.connected.has(w) || y.connected.has(w)))
    );
  }
  function comparison(a: Evidence, b: Evidence, delta: number) {
    if (
      contrast ||
      delta > 45 * 24 * hour ||
      a.source === b.source ||
      [a, b].some(
        (i) =>
          !i.text || i.truncated || i.chat_kind || i.anchor_id || i.doc_text || i.ocr_text || i.transcript || i.map_text
      )
    )
      return;
    const x = profile(a),
      y = profile(b);
    if (x.denied || y.denied) return;
    if (dayHint && !x.day?.endsWith(dayHint) && !y.day?.endsWith(dayHint)) return;
    if ((nextDay || sameDay) && !alignedDays(x, y)) return;
    const shared = [...x.content].filter((w) => y.content.has(w) && !common.test(w));
    if (!shared.length) return;
    const both = x.chats.size > 0 && y.chats.size > 0;

    // A requested subject must be present in both bodies, independent of
    // the chat label. Never equate two correspondents by first name.
    for (const w of shared) {
      if (
        !x.literal.has(w) ||
        !y.literal.has(w) ||
        (!x.labels.has(w) && !y.labels.has(w)) ||
        x.chats.has(w) ||
        y.chats.has(w)
      )
        continue;
      if (!x.mentions.has(w) || !y.mentions.has(w) || (!x.connected.has(w) && !y.connected.has(w))) continue;
      if (
        locative.has(w) &&
        !elsewhere &&
        shared.length === 1 &&
        (!both || (repeated.has(w) && /\b(?:spre|langa|via|near|towards)\b/u.test(q)))
      )
        continue;
      if (shared.filter((t) => names.has(t)).length > 1 && !continuation && !both) continue;
      if (
        (shared.length >= 2 && continuation && a.from_me !== undefined && a.from_me === b.from_me) ||
        both ||
        ((repeated.has(w) || continuation || x.chats.size + y.chats.size > 0) &&
          (delta <= 48 * hour || x.content.size + y.content.size >= 4)) ||
        (shared.length === 1 && delta <= 24 * hour && x.content.size >= 2 && y.content.size >= 2)
      )
        return "requested_subject";
    }
    const topic = shared.some((w) => w.length >= 5 && !names.has(w));
    // For parallel answers require the requested addressee in both texts,
    // both chat labels, and different supporting details on each side.
    if (
      both &&
      a.from_me &&
      b.from_me &&
      delta <= 3 * 24 * hour &&
      interrogative &&
      shared.some((w) => x.chats.has(w) && y.chats.has(w) && x.labels.has(w) && y.labels.has(w)) &&
      x.content.size > shared.length &&
      y.content.size > shared.length
    )
      return "two_clauses";
    if (
      topic &&
      (nextDay || sameDay) &&
      x.content.size + y.content.size >= 3 &&
      (x.chats.size + y.chats.size || nextDay)
    )
      return "two_clauses";
    if (
      topic &&
      both &&
      delta <= 7 * 24 * hour &&
      x.matched &&
      y.matched &&
      shared.length === 1 &&
      x.content.size + y.content.size >= 3 &&
      (delta <= 24 * hour || shared[0].length >= 7)
    )
      return "two_clauses";
    if (
      topic &&
      x.matched &&
      y.matched &&
      x.content.size + y.content.size >= 4 &&
      shared.some((w) => w.length >= 8 && !names.has(w))
    )
      return "two_clauses";
    if (!both || !continuation) return;
    if (shared.length >= 2 && x.content.size + y.content.size >= 5) return "two_clauses";
    if (delta <= 36 * hour && topic && x.content.size + y.content.size >= 3) return "two_clauses";
  }
  return {
    score: (item: Evidence) => (item.anchor_id || item.chat_kind || !item.text ? 0 : profile(item).score),
    comparison,
    bonus,
    complementary,
    supportsSubject,
  };
}
