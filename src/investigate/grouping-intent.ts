import { foldText } from "../db/fold.js";
import { QUERY_STOPWORDS } from "../db/vectors.js";
import type { Evidence } from "./evidence.js";

// Relative timing can order evidence, but is not a shared subject.
export const timingModifier = /^(?:devreme|tarziu|early|earlier|late|later|soon)$/u;

const filler = new Set(
  "buna ziua seara salut mersi multumesc pentru dupa daca este sunt asta eram nimic face avem fost acum atunci acolo deja cand care azi maine ieri astazi vorbit spus vezi nevoie trimis please thanks thank hello sorry about have were will would could should tomorrow today yesterday tonight morning evening afternoon after there with that this they their them when what need more from only going good very send sent".split(
    " "
  )
);
function words(text: string) {
  return new Set(
    (text.match(/\p{L}{3,}/gu) ?? []).filter(
      (t) => !QUERY_STOPWORDS.has(t) && !filler.has(t) && !timingModifier.test(t)
    )
  );
}

// Contrasts and homonyms often contain two very strong lexical matches.
// They do not give independent support for one subject or event.
export function groupingIntent(query: string) {
  const q = foldText(query);
  const homonym =
    (/\b(?:doua (?:pre)?nume|two names)\b/u.test(q) && /\b(?:cine|cui|care|who|whose|which)\b/u.test(q)) ||
    (/\b[Pp]e ce \p{Lu}\p{Ll}{2,}\b/u.test(query) && /\b(?:si|iar)\b/u.test(q)) ||
    /\b(?:si|iar) (?:unde|cand|in ce (?:mesaj|discutie)) (?:era|aparea|este) (?:pre)?numele (?:catelului|cainelui|pisicii|orasului|strazii|firmei|magazinului|marcii|modelului)\b/u.test(
      q
    );
  const contrast =
    homonym ||
    /\b(?:fara legatura|nelegat\w*|coincident\w*|versus|acelasi (?:pre)?nume|unrelated|same (?:first |last )?name)\b/u.test(
      q
    ) ||
    /\bunde (?:era vorba|apare\w*|se (?:cereau|cerea|discuta))\b.+\b(?:si|iar) unde\b/u.test(q) ||
    /\b(?:care (?:mesaj\w*|discuti\w*|conversati\w*|dintre)\b.+\b(?:si|iar) care|which messages?\b.+\band which)\b/u.test(
      q
    ) ||
    (/\b(?:cine|cui|unde)\b.+\b(?:si|iar) (?:cine|cui|unde)\b/u.test(q) &&
      [...q.matchAll(/\b(?:catelul|cainele|pisica|orasul|strada|firma|magazinul|marca|modelul) (\p{L}{3,})\b/gu)].some(
        (m) => q.split(/[^\p{L}]+/u).filter((t) => t === m[1]).length > 1
      ));
  const requested = words(q);
  const recipients = new Set([...q.matchAll(/\b(?:lui|catre|to) (\p{L}{3,})\b/gu)].map((m) => m[1]));
  const cache = new Map<Evidence, { terms: Set<string>; greeting?: string }>();
  function profile(item: Evidence) {
    const saved = cache.get(item);
    if (saved) return saved;
    const text = foldText(item.text ?? "")
      .replace(/\S*(?:@|https?:|www\.)\S*/giu, " ")
      .trim();
    const greeting = /^(?:hi|hello|hey|dear|salut|buna|bonjour)[,\s]+(\p{L}{3,})\b/u.exec(text);
    const terms = words(greeting ? text.slice(greeting[0].length) : text);
    const result = { terms, greeting: greeting?.[1] };
    cache.set(item, result);
    return result;
  }
  function overlap(a: Evidence, b: Evidence) {
    const x = profile(a),
      y = profile(b);
    for (const t of x.terms) if (y.terms.has(t)) return true;
    return false;
  }
  function compatible(a: Evidence, b: Evidence) {
    if (contrast) return false;
    const x = profile(a),
      y = profile(b);
    const onlyGreeting = (p: typeof x, other: typeof y) =>
      p.greeting &&
      requested.has(p.greeting) &&
      !recipients.has(p.greeting) &&
      !p.terms.has(p.greeting) &&
      (other.terms.has(p.greeting) || other.greeting === p.greeting);
    if (!onlyGreeting(x, y) && !onlyGreeting(y, x)) return true;
    for (const t of x.terms) if (requested.has(t) && y.terms.has(t)) return true;
    return false;
  }
  return { contrast, compatible, overlap, greeting: (item: Evidence) => profile(item).greeting };
}
