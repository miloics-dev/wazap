import { foldText } from "../db/fold.js";
import { QUERY_STOPWORDS } from "../db/vectors.js";
import { terms } from "./plan.js";
import type { Evidence } from "./evidence.js";

const hour = 3600000;
const day = 24 * hour;
const name = /^\p{Lu}\p{L}{2,31}$/u;
const stop =
  /^(?:buna|hello|please|thanks|thank|good|what|when|who|with|for|lista|list|name|dogs|caini|cand|care|unde|cum|cine|from|they|there|will|why|you|first|imediat|today|maine|azi|luni|dear|here|salut|test|transport|delivery|email|address|adresa|the|not|este|yes|gata|sunt|check|need|ready|acte|paperwork|documente|details|import|actele|detalii|decembrie|noiembrie)$/u;
const listAsk = /\b(?:list\w*|roster|impreuna|together|incarcare|program\w*|orar\w*)\b/u;
const ukPostcode = /\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/u;
const expense = /\b(?:pay\w*|cost\w*|refund\w*|reimburs\w*|plat\w*|decont\w*|achit\w*)\b/u;
const train = /\b(?:trains?|tren(?:u|ul|ului|uri)?)\b/u;
const readiness = /\b(?:not ready|isn't ready|nu (?:e |este )?(?:gata|pregatit\w*))\b/u;
const reason = /\b(?:rabie\w*|rab[iy](?:es)?|rabic\w*)\b/u;
const photo = /\b(?:pictures?|photos?|poze\w*|poza|fotograf\w*)\b/u;
const tests = /\b(?:test\w*|analize\w*)\b/u;
const fee = /\b(?:adoption fees?|tax\w* (?:de )?adoptie)\b/u;
const refund = /\b(?:refund\w*|return\w*|restitu\w*|inapoi\w*)\b/u;

function parts(value: string) {
  const clean = value.replace(/\S*(?:@|https?:|www\.)\S*/giu, " ");
  const text = foldText(clean);
  const tokens = terms(clean);
  const labels = new Set(
    tokens
      .filter((t) => name.test(t))
      .map(foldText)
      .filter((t) => !stop.test(t) && !QUERY_STOPWORDS.has(t))
  );
  const words = new Set(tokens.map(foldText));
  const rows = text
    .split("\n")
    .map((t) => t.trim())
    .filter(Boolean);
  const clauses = text.split(/[.!?;\n]+/u);
  return { text, words, labels, rows, clauses };
}

// Match entire clauses rather than combining a name in a greeting with
// unrelated facts several sentences later.
type Parts = ReturnType<typeof parts>;
function clause(p: Parts, subject: string, a: RegExp, b?: RegExp) {
  return p.clauses.some((s) => a.test(s) && (!b || b.test(s)) && terms(s).includes(subject));
}
function roster(p: Parts) {
  if (p.rows.length < 3 || p.labels.size < 2) return false;
  const entries = p.rows.filter(
    (row) =>
      p.labels.has(row) ||
      /^\p{L}+\s+\d{1,2}:\d{2}\b/u.test(row) ||
      /^(?:[*-]?\d+[.)]\s*|[-*]\s*\p{L}+\s*->)/u.test(row)
  );
  return entries.length >= 2;
}
function contact(item: Evidence) {
  if (item.truncated) return;
  const raw = item.text?.trim();
  // A contact card alone, never an embedded number, code, invoice or URL.
  const card = raw?.match(
    /^(?:(?:contact|telefon|phone|număr|numar):\s*)?\+?(\d{9,14})[ \t]+(\p{L}{3,30}(?: \p{L}{2,30})?)$/iu
  );
  return card ? card[1] + " " + foldText(card[2]) : undefined;
}

export function eventLinks(query: string) {
  const q = parts(query);
  const cache = new Map<Evidence, Parts>();
  function get(item: Evidence) {
    if (!cache.has(item)) cache.set(item, parts(item.text ?? ""));
    return cache.get(item)!;
  }
  function evidence(a: Evidence, b: Evidence, delta: number, complementary = false) {
    if (a.source === b.source || !a.text || !b.text || a.anchor_id || b.anchor_id || a.chat_kind || b.chat_kind) return;
    const x = get(a),
      y = get(b);
    const labels = new Set([...x.labels, ...y.labels]);
    const requested = [...labels].filter((n) => q.words.has(n));
    // Two separately named subjects with boilerplate in common are not
    // corroborating evidence for either one. An explicit two-clause
    // comparison can have independently supported subjects on each side.
    if (
      !complementary &&
      requested.some((n) => x.labels.has(n) && !y.words.has(n)) &&
      requested.some((n) => y.labels.has(n) && !x.words.has(n)) &&
      !requested.some((n) => x.words.has(n) && y.words.has(n))
    )
      return false;
    const [early, late] = a.timestamp < b.timestamp ? [a, b] : [b, a];
    if (
      delta > 0 &&
      delta <= 5 * 60000 &&
      early.from_me === false &&
      late.from_me &&
      /\b(?:contact\w*|telefon\w*|phone|numar\w*)\b/u.test(q.text) &&
      contact(early) &&
      contact(early) === contact(late)
    )
      return "forwarded_contact";
    const shared = [...labels].filter((n) => x.words.has(n) && y.words.has(n));
    const named = shared.filter((n) => q.words.has(n));
    const directions = [
      [x, y],
      [y, x],
    ] as const;
    if (/\b(?:adresa|address|postcode)\b/u.test(q.text) && named.length >= 2) {
      // A street list can refer to several deliveries. Only use a single
      // postcode, a second requested detail and a stated pickup.
      const codes = (p: Parts) => [...p.text.matchAll(new RegExp(ukPostcode, "gu"))];
      const left = codes(x),
        right = codes(y);
      if (
        left.length === 1 &&
        right.length === 1 &&
        left[0][0].replace(/\s/gu, "") === right[0][0].replace(/\s/gu, "") &&
        directions.some(([u, v]) =>
          named.some(
            (n) => u.rows[0] === n && clause(v, n, /\b(?:picked (?:him |her |them )?up|collected|preluat|ridicat)\b/u)
          )
        )
      )
        return "pickup_destination";
    }
    if (listAsk.test(q.text)) {
      if (
        [x, y].some((p) =>
          /\b(?:nu (?:mai )?(?:e|este|sunt|apar) (?:pe|in) lista|not (?:on|in) (?:the )?list|removed from (?:the )?list|scos\w* (?:de pe|din) lista)\b/u.test(
            p.text
          )
        )
      )
        return false;
      for (const [sheet, other] of directions) {
        if (!roster(sheet)) continue;
        const entries = requested.filter((n) => sheet.labels.has(n));
        if (
          entries.length >= 2 &&
          entries.filter((n) => other.words.has(n)).length >= 1 &&
          entries.every((n) => other.words.has(n) || (n.length >= 5 && other.labels.has(n + "s")))
        )
          return "named_roster";
        for (const n of named) {
          if (
            delta <= 14 * day &&
            tests.test(q.text) &&
            /\b(?:pleca\w*|travel\w*|plec\w*)\b/u.test(q.text) &&
            sheet.rows.some((row) => row === n) &&
            clause(other, n, tests, /\b(?:negative?|negativ|positive?|pozitiv)\b/u)
          )
            return "roster_result";
          if (
            delta <= 21 * day &&
            /\b(?:ora|time|hour)\b/u.test(q.text) &&
            ukPostcode.test(other.text) &&
            sheet.rows.some((row) => terms(row).includes(n) && /\b\d{1,2}:\d{2}\b/u.test(row)) &&
            other.rows[0] === n
          )
            return "scheduled_destination";
        }
      }
      // A question about a list cannot turn two negated mentions in
      // unstructured prose into a roster via the general overlap fallback.
      if (named.length >= 2 && [x, y].some((p) => /\b(?:nu|nici|not|never)\b/u.test(p.text))) return false;
    }
    if (delta > 14 * day) return;
    // Unnamed expenses and result updates cannot establish a relationship
    // when the question names a subject absent from the supporting texts.
    // Two independently named correspondents can ask different sides of
    // the same expense question. Check both roles and the payment action.
    if (
      delta <= hour &&
      train.test(q.text) &&
      expense.test(q.text) &&
      a.from_me === false &&
      b.from_me === false &&
      [a, b].every((i) => terms(i.chat_name ?? "").some((t) => q.words.has(foldText(t)))) &&
      [x, y].every((p) => p.clauses.some((s) => train.test(s) && expense.test(s))) &&
      [x, y].some((p) => /\b(?:reimburse\w*|refund\w*|decont\w*)\b/u.test(p.text))
    )
      return "travel_expense";
    const subjectMatches = q.labels.size === 0 || named.length > 0;
    const competing = x.labels.size > 0 && y.labels.size > 0 && !shared.length;
    if (
      delta <= hour &&
      train.test(q.text) &&
      expense.test(q.text) &&
      [x, y].every((p) => p.clauses.some((s) => train.test(s) && expense.test(s)))
    )
      return subjectMatches && !competing ? "travel_expense" : false;
    if (
      delta <= 48 * hour &&
      /\b(?:retest\w*|test\w*)\b/u.test(q.text) &&
      /\b(?:inconclusive|neconcludent\w*)\b/u.test(q.text) &&
      directions.some(
        ([u, v]) =>
          /\bretest\w*\b/u.test(u.text) &&
          /\b(?:explain\w*|explic\w*)\b/u.test(v.text) &&
          ["inconclusive", "neconcludent"].some((term) => u.words.has(term) && v.words.has(term))
      )
    )
      return subjectMatches && !competing ? "test_followup" : false;
    for (const [u, v] of directions) {
      if (
        delta <= 7 * day &&
        tests.test(q.text) &&
        photo.test(q.text) &&
        shared.length === 1 &&
        u.labels.has(shared[0]) &&
        v.labels.has(shared[0]) &&
        u.clauses.some(
          (s) =>
            /\b(?:lips\w*|missing|nu gasesc|cannot find)\b/u.test(s) &&
            tests.test(s) &&
            terms(s.slice(s.search(tests))).includes(shared[0])
        ) &&
        v.clauses.some((s) => photo.test(s) && s.match(/\b(?:of|cu|pentru) (\p{L}+)\b/u)?.[1] === shared[0])
      )
        return "requested_photo";
      for (const n of named) {
        if (
          delta <= hour &&
          /\b(?:gata|ready|pleca\w*|departure|pregatit\w*)\b/u.test(q.text) &&
          clause(u, n, readiness, reason) &&
          clause(v, n, readiness, reason)
        )
          return "departure_issue";
        if (delta <= day && /\b(?:rol\w*|preluare\w*|collect\w*|rescu\w*)\b/u.test(q.text)) {
          const adjacent = (p: Parts, other: string, role: RegExp) =>
            p.clauses.some(
              (s) => role.test(s) && terms(s).some((w, i, t) => w === n && (t[i - 1] === other || t[i + 1] === other))
            );
          if (
            shared.some(
              (t) =>
                t !== n &&
                adjacent(u, t, /\b(?:aduc\w*|bring\w*|preda\w*)\b/u) &&
                adjacent(v, t, /\b(?:rescu\w*|salvator\w*|organizator\w*|coordinator\w*)\b/u)
            )
          )
            return "named_handoff";
        }
        if (
          delta <= 48 * hour &&
          /\b(?:intoa\w*|retur|return\w*)\b/u.test(q.text) &&
          clause(u, n, /\b(?:inspre|spre|towards?|heading to)\b/u) &&
          clause(
            v,
            n,
            /\b(?:intoarc\w* din|return\w* from|back from)\b/u,
            /\b(?:\d{1,2}:\d{2}|ora (?:uk|locala|angliei))\b/u
          ) &&
          /\b\d{1,2}:\d{2}\b/u.test(v.text)
        )
          return "return_schedule";
        if (
          /\b(?:schimb\w*|swap\w*|exchange)\b/u.test(q.text) &&
          u.clauses.some((s) => s.match(/\b(\p{L}+) (?:comes? to me|ajunge la mine|vine la mine)\b/u)?.[1] === n) &&
          v.clauses.some(
            (s) =>
              !/\b(?:nu|no|never|not|cancel\w*)\b/u.test(s) &&
              s.match(/\b(?:swap with|exchange for|schimb cu) (\p{L}+)\b/u)?.[1] === n
          )
        )
          return "handoff_plan";
        if (
          /\b(?:predare|estim\w*|eta|drop|livra\w*)\b/u.test(q.text) &&
          u.clauses.some(
            (s) =>
              /\beta\b/u.test(s) &&
              (!/\bfor\b/u.test(s) ||
                terms(s).includes(n) ||
                (/\b(?:email|mail)\b/u.test(s) && /\b(?:the )?(?:upcoming )?(?:transport|delivery|route)\b/u.test(s)))
          ) &&
          clause(u, n, /\b(?:email|mail)\b/u) &&
          clause(v, n, /\b(?:drop|livra\w*|preda\w*)\b/u, /\b(?:time|until|estimate|ora|pana)\b/u)
        )
          return "delivery_schedule";
      }
    }
    if (refund.test(q.text) && [x, y].every((p) => fee.test(p.text) && refund.test(p.text))) {
      // The named recipient must belong to the fee clause, or head the
      // request. A greeting elsewhere in the message is insufficient.
      const linked = requested.some(
        (n) =>
          n.length >= 4 &&
          [x, y].every(
            (p) =>
              clause(p, n, fee, refund) ||
              clause(p, n + "s", fee, refund) ||
              p.rows.some((row) => row.startsWith(n + " -") || row.startsWith(n + ":"))
          )
      );
      return linked ? "fee_followup" : false;
    }
  }
  return evidence;
}
