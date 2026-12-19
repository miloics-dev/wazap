import { foldText } from "../db/fold.js";
import type { Evidence } from "./evidence.js";
import { groupingIntent } from "./grouping-intent.js";
import { localForms } from "./variants.js";
import { conceptGroups } from "./plan.js";

const hour = 3600000,
  day = 24 * hour;
const tokens = (s: string): string[] => foldText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
const weak =
  /^(?:azi|acum|maine|ieri|inainte|dupa|data|date|zi|luna|an|avea|face|faca|fac|spun|spus|trimit|trimis|raspuns|primit|trimite|cerut|voiam|trebuia|caut|lui|primul|prima|sunt|suntem|pentru|sau|aveau|alt|alta|buna|whatsapp|messenger|multumesc|cand|ore|ora|mai|ianuarie|februarie|martie|aprilie|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie)$/u;

// A comparison answers a multipart question. Only direct text can support
// it. Contact names corroborate explicit participants, never identities.
export function comparisons(query: string) {
  const q = foldText(query);
  const intent = groupingIntent(query);
  const groups = conceptGroups(query);
  const proper = new Set((query.match(/\b\p{Lu}\p{Ll}{2,}\b/gu) ?? []).map(foldText));
  const named = new Set<number>(),
    lookup = new Map<string, number>();
  groups.forEach((g, i) => {
    if (weak.test(g[0]) || /^\d+$/u.test(g[0])) return;
    if (proper.has(g[0]) && localForms(g[0]).length === 1) named.add(i);
    for (const term of g) lookup.set(term, i);
  });
  const find = (text: string) => new Set(tokens(text).flatMap((t) => (lookup.has(t) ? [lookup.get(t)!] : [])));
  const relay = /\b(?:transmis|retrimis|redirectionat|inaintat|forward\w*|dat mai departe|trimis mai departe)\b/u.test(
    q
  );
  const compound = /\b(?:si|iar|apoi|solutie|de la ce|inainte\w*|dupa|and|before|after|then)\b/u.test(q);
  const separate =
    /\b(?:era vorba|sau|versus|alta|altul|altcineva|diferit\w*|separat\w*|fara legatura|unul|ambele|coincidenta|aceeasi persoana)\b/u.test(
      q
    );
  const say =
    /\b(?:explic\w*|estim\w*|spun\w*|spus\w*|confirm\w*|raport\w*|scri\w*|anunt\w*|zis|trimis|le-am|le-am dat|told|explain\w*|sent)\b/u.test(
      q
    );
  const sameText = /\b(?:acelasi|aceeasi|identic\w*|copie|same|identical)\b/u.test(q);
  const asksTime = /\b(?:cand|ora|time|when|hour)\b/u.test(q);
  const hasSequence = /\b(?:inainte\w*|dupa|apoi|before|after|then)\b/u.test(q);
  const namedCount = named.size;
  const months = tokens(q)
    .filter((t) =>
      /^(?:ianuarie|februarie|martie|aprilie|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie)$/u.test(t)
    )
    .map(localForms);
  const modes = [
    /\b(?:ferry|feribot\w*|bac(?:ul)?)\b/u,
    /\b(?:avion\w*|zbor\w*|flight|plane)\b/u,
    /\b(?:tren(?:ul|ului)?|train)\b/u,
    /\b(?:autocar\w*|bus)\b/u,
  ];
  const trip = modes.find((m) => m.test(q));
  const scheduled = /\b(?:intoarcer\w*|return|nu mai|nici|instead)\b/u.test(q);
  function profile(item: Evidence) {
    const literal = (item.text ?? "").trim().replace(/\s+/gu, " ");
    const safe = literal.replace(/\S*(?:@|https?:|www\.)\S*/giu, " ");
    const body = find(safe);
    const text = foldText(safe);
    const clauses = text.split(/[.!?;\n]/u).map(find);
    const dates = months.map((forms) => forms.some((t) => tokens(text).includes(t)));
    const contacts = [...find(item.chat_name ?? "")].filter((k) => named.has(k));
    const subjects = [...body].filter((k) => named.has(k));
    const topics = [...body].filter((k) => !named.has(k));
    return { literal, body, contacts, subjects, topics, text, clauses, dates };
  }
  const profiles = new Map<Evidence, ReturnType<typeof profile>>();
  function get(item: Evidence) {
    if (!profiles.has(item)) profiles.set(item, profile(item));
    return profiles.get(item)!;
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
      delta > 45 * day
    )
      return;
    const [early, late] = a.timestamp < b.timestamp ? [a, b] : [b, a];
    const x = get(early),
      y = get(late);
    const own = early.from_me === true && late.from_me === true;
    const both = x.contacts.some((i) => y.contacts.some((j) => j !== i));
    const shared = x.topics.filter((i) => y.body.has(i));
    const common = x.subjects.filter((i) => y.body.has(i));
    const left = x.topics.some((i) => !y.body.has(i)),
      right = y.topics.some((i) => !x.body.has(i));
    if (
      !a.truncated &&
      !b.truncated &&
      delta <= hour &&
      x.literal === y.literal &&
      x.literal.length >= 45 &&
      x.topics.length &&
      [...named].every((i) => x.body.has(i) || x.contacts.includes(i) || y.contacts.includes(i)) &&
      ((relay && early.from_me === false && late.from_me === true && delta > 0) || (own && both && (sameText || say)))
    ) {
      return "matching_text";
    }
    if (separate || !compound || x.literal === y.literal || !intent.compatible(a, b)) return;
    // A requested subject must be present in both bodies, accompanied by
    // different details from the question. A mention in a greeting alone
    // cannot connect documents about different subjects.
    if (
      common.length &&
      delta <= 14 * day &&
      left &&
      right &&
      !scheduled &&
      (namedCount === 1 || /\b(?:cu cine|who else)\b/u.test(q))
    ) {
      const supported = (i: number, z: ReturnType<typeof profile>, other: ReturnType<typeof profile>) => {
        const greeting = /^(?:(?:hi|hello|dear|salut|buna)[, ]+)?(\p{L}+)[,!]/u.exec(z.text)?.[1];
        if (greeting && groups[i].includes(greeting)) return false;
        // Negative statements about a test or a delivery are relevant.
        // An explicitly excluded subject, however, cannot support this link.
        const excluded = [
          ...z.text.matchAll(/\b(?:nu|nici|not|instead of|except|excluding) (?:pentru |for |pe |lui )?(\p{L}+)/gu),
        ];
        if (excluded.some((m) => groups[i].includes(m[1]))) return false;
        return z.clauses.some((c) => c.has(i) && z.topics.some((t) => c.has(t) && !other.body.has(t)));
      };
      if (common.some((i) => groups[i][0].length >= 4 && supported(i, x, y) && supported(i, y, x)))
        return "subject_details";
    }
    if (
      both &&
      namedCount <= 3 &&
      hasSequence &&
      common.length &&
      /\b(?:date|datele|dates)\b/u.test(q) &&
      /\b\d{1,2}(?:st|nd|rd|th)\b/u.test(x.text) &&
      y.topics.length
    )
      return "named_updates";
    if (both && x.topics.length && y.topics.length) {
      const mentioned = x.contacts.some((i) => y.body.has(i)) || y.contacts.some((i) => x.body.has(i));
      if (mentioned && shared.length >= 2 && early.from_me === false && late.from_me === false) return "named_updates";
      const monthMatch = x.dates.some((m, i) => m && y.dates[i]);
      if (
        namedCount === 2 &&
        own &&
        say &&
        (shared.length >= 2 ||
          (shared.length && monthMatch) ||
          (delta <= 7 * day && (shared.length || (left && right && x.topics.length + y.topics.length >= 4))))
      )
        return "named_updates";
    }
    if (
      own &&
      x.literal.length < 300 &&
      y.literal.length < 300 &&
      delta <= 10 * 60000 &&
      shared.length >= 2 &&
      shared.every((i) => groups[i][0].length >= 4) &&
      shared.some((i) => groups[i][0].length >= 6) &&
      !namedCount
    )
      return "parallel_updates";
    if (!asksTime || delta > 12 * hour || late.from_me !== true || (!x.contacts.length && !y.contacts.length)) return;

    const board = /\b(?:on board|boarded|boarding|la bord|imbarcat\w*)\b/u;
    const arrived = /\b(?:arrived|reached|ajuns|sosit)\b/u;
    if (!trip || !trip.test(x.text) || /\b(?:no|never|not|nu|nici|anulat\w*|cancelled|\w+n['’]t)\b/u.test(y.text))
      return;
    if (
      early.from_me === false &&
      x.contacts.length &&
      /\b\d{1,2}[:.]\d{2}\b/u.test(x.text) &&
      x.text.includes("?") &&
      trip.test(y.text) &&
      board.test(y.text) &&
      /\b(?:bord|board|imbarc\w*)\b/u.test(q)
    )
      return "travel_progress";
    if (
      own &&
      y.contacts.length &&
      /\b(?:miss\w*|pierd\w*|rat\w*)\b/u.test(q) &&
      /\b(?:miss\w*|pierd\w*|rat\w*)\b/u.test(x.text) &&
      arrived.test(y.text) &&
      y.topics.length >= 2 &&
      /\b(?:sosir\w*|ajun\w*|arriv\w*)\b/u.test(q)
    )
      return "travel_progress";
    return;
  };
}
