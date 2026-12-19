import { chronology, followUp } from "./follow-up.js";
import { alignment } from "./alignment.js";
import { groupingIntent } from "./grouping-intent.js";
import { questionParts } from "./question-parts.js";
import { comparisons } from "./comparisons.js";
import { relatedDetails } from "./related.js";
import { eventLinks } from "./event-links.js";
import { eventDetails, repeatedAddress } from "./event-details.js";
import { foldText } from "../db/fold.js";
import { isFirstName } from "../db/names.js";
import { QUERY_STOPWORDS } from "../db/vectors.js";
import { family } from "../search-vocabulary.js";
import { body, keyOf, type Evidence, type Source } from "./evidence.js";
import { code, terms, dateOptions, numericDates, relevance } from "./plan.js";

type Pair = Record<Source, string>;
type Hit = { item: Evidence; score: number };
const hour = 3600000;
const generic = new Set(
  "buna ziua aveti luna lunile data date available disponibil disponibile azi ieri maine weekend luni marti miercuri joi vineri sambata duminica acum atunci acolo bine salut multumesc merci euro eur lei ron ora timp today tomorrow yesterday hello thanks thank sorry please need should could would everything really think good great morning evening night".split(
    " "
  )
);

function concepts(text: string) {
  const tokens = terms(
    text
      .split(/\s+/u)
      .filter((w) => !/(?:[:/@\\]|www\.|\.[a-z]{2,})/iu.test(w))
      .join(" ")
  );
  const refs = new Set(tokens.filter((t) => code.test(t)));
  const words = new Set<string>();
  const raw = new Set<string>();
  for (const token of tokens) {
    const word = foldText(token);
    raw.add(word.replace(/-ul$/u, ""));
    if (!/^\p{L}{3,}$/u.test(word) || QUERY_STOPWORDS.has(word) || generic.has(word) || isFirstName(word)) continue;
    // Normalize the common Romanian definite article on borrowed nouns.
    words.add(family(word)?.[0] ?? word.replace(/^(\p{L}{4,})ul$/u, "$1"));
  }
  return { refs, words, raw };
}

function anchorKey(item: Evidence) {
  return keyOf({ ...item, message_id: item.anchor_id ?? item.message_id });
}

// Operate exclusively on admitted, redacted excerpts. Never issue a lookup
// with evidence from a different conversation or infer a contact mapping.
export function organize(
  ranked: Hit[],
  query: string,
  links: Pair[],
  limit: number,
  relation?: (a: Evidence, b: Evidence) => "same_burst" | "shared_entities" | undefined,
  timezone?: string
) {
  const { words: topics, refs: requested } = concepts(query);
  const linksInText = eventLinks(query);
  const specific = relatedDetails(query);
  const compare = comparisons(query);
  const viable = new Set<Evidence>();
  const fit = relation ? alignment(query, timezone) : undefined;
  const compatibleTime = relation ? chronology(query, timezone) : undefined;
  const policy = relation ? groupingIntent(query) : undefined;
  const follow = policy ? followUp(query, ranked, policy.contrast) : undefined;
  if (fit)
    ranked = ranked
      .map(({ item, score }) => ({ item, score: score + fit.score(item) + (follow?.boost(item) ?? 0) }))
      .sort((a, b) => b.score - a.score);
  const parts = relation ? questionParts(query, timezone) : undefined;
  const relatedPair = (a: Evidence, b: Evidence, delta: number) => specific(a, b, delta) ?? compare(a, b, delta);
  const related = relevance(query);
  const depth = related(query).size;
  const detailed = depth >= 3;
  const details = new Map<Evidence, ReturnType<typeof related>>();
  function relevant(item: Evidence) {
    if (!details.has(item)) details.set(item, related(body(item)));
    return details.get(item)!;
  }
  const compareAddress = repeatedAddress(query);
  const dates = dateOptions(query);
  const calendars = new Map<Evidence, Set<string>>();
  function calendar(item: Evidence) {
    if (!calendars.has(item)) calendars.set(item, numericDates(body(item)));
    return calendars.get(item)!;
  }
  const complementary = eventDetails(
    query,
    ranked.map((h) => h.item).filter((i) => !i.chat_kind && !i.anchor_id)
  );
  // Repeated letterheads, legal text and tax IDs can be identical across
  // unrelated forms. Require a requested subject before pairing media.
  const subjects = terms(query)
    .filter((t) => (/^\p{Lu}\p{Ll}{2,}$/u.test(t) && !family(t) && !generic.has(foldText(t))) || /-ul$/iu.test(t))
    .map((t) => foldText(t).replace(/-ul$/u, ""));
  const pinned = new Map(links.map((l) => [l.whatsapp, l.mezzenger]));
  const features = new Map<Evidence, ReturnType<typeof concepts>>();
  function describe(item: Evidence) {
    if (!features.has(item)) features.set(item, concepts(body(item)));
    return features.get(item)!;
  }
  function matchingReference(x: ReturnType<typeof concepts>, y: ReturnType<typeof concepts>) {
    return x.refs.size === 1 && y.refs.size === 1 && [...x.refs].some((ref) => y.refs.has(ref));
  }
  function reason(a: Evidence, b: Evidence) {
    const why = candidateReason(a, b);
    if (fit && (why === "requested_subject" || why === "subject_details") && !fit.supportsSubject(a, b)) return;
    return why;
  }
  function candidateReason(a: Evidence, b: Evidence) {
    if (a.anchor_id || b.anchor_id || a.chat_kind || b.chat_kind) return;
    const delta = Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if ((compatibleTime && !compatibleTime(a, b)) || (follow && !follow.fitsParticipants(a, b))) return;
    if (policy && a.source !== b.source && !policy.compatible(a, b)) return;
    if (compareAddress) return compareAddress(a, b) ? "repeated_address" : undefined;
    const partsReason =
      viable.has(a) && viable.has(b)
        ? (parts?.(a, b, delta) ??
          fit?.comparison(a, b, delta) ??
          (follow?.comparison(a, b, delta) ? "two_clauses" : undefined))
        : undefined;
    if (delta > 45 * 24 * hour && (partsReason === "repeated_address" || partsReason === "postal_comparison"))
      return partsReason;
    if (delta > 45 * 24 * hour && !partsReason) return;
    const x = describe(a),
      y = describe(b);
    if (requested.size >= 2) {
      if (delta > 45 * 24 * hour) return;
      if ([...requested].every((ref) => x.refs.has(ref) && y.refs.has(ref))) return "requested_references";
      return;
    }
    if (
      subjects.length &&
      a.source !== b.source &&
      (a.doc_text || a.ocr_text || b.doc_text || b.ocr_text) &&
      !subjects.some((t) => x.raw.has(t) && y.raw.has(t))
    )
      return;
    const sameCode = matchingReference(x, y);
    if (x.refs.size && y.refs.size && !sameCode) return partsReason === "postal_comparison" ? partsReason : undefined;
    if (dates.length) {
      if (delta <= 48 * hour && dates.every((d) => calendar(a).has(d) && calendar(b).has(d))) return "date_options";
      return;
    }
    // Repeated documents can share a form code and a heading unrelated to
    // the question. For detailed inquiries require a second requested clue
    // across the pair, unless the user specifically asked about that code.
    if (
      detailed &&
      a.source !== b.source &&
      (a.doc_text || a.ocr_text || b.doc_text || b.ocr_text) &&
      !(sameCode && [...requested].some((ref) => x.refs.has(ref))) &&
      new Set([...relevant(a), ...relevant(b)]).size < 2
    )
      return;
    if (delta > 45 * 24 * hour) return partsReason;
    const contextual = relatedPair(a, b, delta);
    if (contextual) return contextual;
    const association = linksInText(a, b, delta, partsReason === "two_clauses" && fit?.complementary(a, b));
    if (association === false) return sameCode ? "shared_reference" : undefined;
    if (association) return association;
    const detail = complementary?.(a, b, delta);
    if (detail) return detail;
    if (partsReason) return partsReason;
    if (
      relation &&
      a.source !== b.source &&
      delta <= 7 * 24 * hour &&
      relevant(a).size &&
      relevant(b).size &&
      !a.truncated &&
      !b.truncated &&
      relation(a, b) === "shared_entities"
    )
      return "indexed_details";
    if (sameCode) {
      // A repeated postcode on an unrelated booking is not enough when
      // the question explicitly identifies a subject.
      if (
        a.source !== b.source &&
        subjects.length &&
        !requested.size &&
        !subjects.some((t) => x.raw.has(t) || y.raw.has(t))
      )
        return;
      return "shared_reference";
    }
    if (delta > 7 * 24 * hour) return;
    const same = a.source === b.source && a.chat_id === b.chat_id && a.account_id === b.account_id;
    const linked =
      a.source !== b.source &&
      (a.source === "whatsapp" ? pinned.get(a.chat_id) === b.chat_id : pinned.get(b.chat_id) === a.chat_id);
    // Timing and the act of sending are boilerplate, not the thing sent.
    // Generic word overlap cannot substitute a third subject into a
    // comparison of two named ones. A lone topic and unrelated shared words
    // (for example a form heading) are weak evidence on a detailed query.
    if (detailed && a.source !== b.source && !linked) {
      const both = subjects.filter((t) => x.raw.has(t) && y.raw.has(t));
      const requestedName = subjects.some(
        (t) => t.length >= 4 && t !== foldText(query.split(/\s+/u)[0]) && !/^(whatsapp|messenger)$/u.test(t)
      );
      const overlap = [...relevant(a)].filter((t) => relevant(b).has(t)).length;
      // In an unlinked chat even two broad topics can be boilerplate.
      // Prefer a missed association to joining messages about other people.
      if (!both.some((t) => t.length >= 4) && (overlap < (depth >= 4 ? 3 : 2) || requestedName)) return;
    }
    const shared = [...x.words].filter(
      (w) =>
        y.words.has(w) &&
        (same ||
          linked ||
          !/^(?:trimit|trimite|trimitem|trimis|send|sending|sent|imediat|immediately|shortly)$/u.test(w))
    );
    const mentioned = shared.filter((w) => topics.has(w)).length;
    if (!mentioned) return;
    if (shared.length >= 4 && (mentioned >= 2 || delta <= 24 * hour)) return "distinctive_overlap";
    // A pair of independently specified, non-generic terms provides
    // stronger evidence than a single name or a common expression.
    if (mentioned >= 2 && delta <= 48 * hour && shared.filter((w) => topics.has(w) && w.length >= 4).length >= 2)
      return "topic_and_time";
    if (delta > 24 * hour) return;
    if (same && relation && delta <= hour / 2 && relation(a, b) === "same_burst") return "same_sequence";
    if (same && delta <= 6 * hour) return "same_chat_and_topic";
    if (linked) return "confirmed_pair_and_topic";
    if (
      shared.length >= 2 &&
      (mentioned >= 2 || (delta <= 3 * hour && shared.some((w) => !topics.has(w) && w.length >= 4)))
    )
      return "topic_and_time";
  }

  // Check pairs before truncating, so a busy thread cannot crowd out its
  // counterpart. Bound the join even for large archives and broad queries.
  const pools = { whatsapp: [] as Hit[], mezzenger: [] as Hit[] };
  for (const hit of ranked) {
    const list = pools[hit.item.source];
    if (!hit.item.anchor_id && !hit.item.chat_kind && list.length < 64) list.push(hit);
  }
  // Secondary comparison rules must not rescue weak matches far down
  // a crowded list. An independent, structured reference can still do so.
  if (parts || fit)
    for (const pool of Object.values(pools)) {
      for (const hit of pool.slice(0, 10))
        if (hit.score >= Math.max(20, pool[0].score - (fit ? 45 : 25))) viable.add(hit.item);
    }
  // Prioritize pairs answering both parts of the question over incidental
  // duplicated templates or nearby mentions of a code.
  function bonus(why: NonNullable<ReturnType<typeof reason>>) {
    // A generic comparison should rank below a specific corroborated
    // handoff, schedule or document match on otherwise similar scores.
    if (why === "two_clauses" || why === "requested_subject") return 15;
    if (why === "postal_comparison") return 38;
    if (why === "matching_text") return 48;
    // A reference the user did not ask for should not outrank a pair
    // answering a question about several named subjects.
    if (why === "shared_reference") return subjects.length >= 2 && !requested.size ? 0 : 12;
    if (why === "distinctive_overlap") return 10;
    if (why === "topic_and_time" || why === "same_chat_and_topic" || why === "confirmed_pair_and_topic") return 0;
    return 24;
  }
  const intent = foldText(query);
  const ownUpdates = /\b(?:i-am|le-am|am) (?:confirmat|zis|spus|scris|verificat|cerut|promis|trimis|explicat)\b/u.test(
    intent
  );
  const ordinal =
    /\b(?:pe|din|on) (\d{1,2})\b(?! (?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie))/u.exec(
      intent
    )?.[1];
  const repeatedText = /\b(?:aceeasi|acelasi|identic\w*|same)\b/u.test(intent);
  const temporal = /\b(?:imediat|minute|shortly|immediately|minutes)\b/u.test(foldText(query));
  const nextDay = /\b(?:a doua zi|next day)\b/u.test(foldText(query));
  function pairing(a: Evidence, b: Evidence, why: string) {
    if (!relation) return 0;
    const gap = Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp)) / hour;
    const compare = why === "requested_subject" || why === "two_clauses" || why === "postal_comparison";
    let score = compare ? (fit?.bonus(a, b, gap * hour) ?? 0) : 0;
    if (fit && (why === "travel_expense" || why === "test_followup" || why === "fee_followup"))
      score += Math.min(24, fit.bonus(a, b, gap * hour) + 12);
    // Prefer the sender requested by the question when several replies
    // use the same terminology. Never treat direction as a link.
    if (ownUpdates && a.from_me && b.from_me) score += 5;
    if (ordinal && new RegExp("\\b" + ordinal + "(?:th|st|nd|rd)\\b", "iu").test((a.text ?? "") + " " + (b.text ?? "")))
      score += 5;
    if (fit && !repeatedText && a.text && a.text === b.text && a.text.length > 140) score -= 20;
    if (repeatedText && a.text && a.text === b.text && !a.truncated && !b.truncated && a.text.length >= 40) score += 48;
    if (compare) {
      if (temporal) score += 28 / (1 + gap * 30);
      if (nextDay && !fit) score += gap >= 5 && gap <= 40 ? 18 : -12;
      if (a.truncated || b.truncated) score -= 7;
      if (gap <= 12) score += 6 / (1 + gap);
    }
    return score;
  }
  const pairs = [];
  if (limit >= 2)
    for (const a of pools.whatsapp)
      for (const b of pools.mezzenger) {
        const why = reason(a.item, b.item);
        if (why)
          pairs.push({
            a,
            b,
            score:
              a.score +
              b.score +
              bonus(why) +
              pairing(a.item, b.item, why) +
              (relatedPair(a.item, b.item, Math.abs(Date.parse(a.item.timestamp) - Date.parse(b.item.timestamp)))
                ? 30
                : 0) -
              (why !== "matching_text" && a.item.text && a.item.text === b.item.text && a.item.text.length > 140
                ? 38
                : 0) +
              // Prefer near-simultaneous corroboration over a later copy
              // when the underlying evidence is otherwise comparable.
              (why === "named_roster" ? 14 : 3) /
                (1 + Math.abs(Date.parse(a.item.timestamp) - Date.parse(b.item.timestamp)) / hour) +
              (why !== "shared_reference" &&
              (!fit || requested.size || subjects.length < 2) &&
              matchingReference(describe(a.item), describe(b.item))
                ? 12
                : 0),
          });
      }
  pairs.sort((a, b) => b.score - a.score);
  const multiple = ranked.some(
    ({ item }) => item.source !== ranked[0].item.source || item.chat_id !== ranked[0].item.chat_id
  );
  const chosen = new Map<string, Evidence>();
  const counts = new Map<string, number>();
  const repeated = new Set<string>();
  function add(item: Evidence, pair = false) {
    const key = keyOf(item),
      bucket = JSON.stringify([item.source, item.chat_id]);
    if (chosen.has(key) || chosen.size >= limit) return;
    const copy = JSON.stringify([bucket, item.text]);
    if (item.text && !item.anchor_id && !item.doc_text && !item.ocr_text && !item.transcript && !item.map_text) {
      if (repeated.has(copy) && !pair) return;
      repeated.add(copy);
    }
    const n = counts.get(bucket) ?? 0;
    if (multiple && n >= Math.max(3, Math.ceil(limit / 2))) return;
    chosen.set(key, item);
    counts.set(bucket, n + 1);
  }
  // Reserve at most half the normal budget for corroborating pairs.
  // Keep each chosen pair together so an earlier group cannot consume
  // only one side of another independently supported episode.
  const units: Evidence[][] = [];
  for (const { a, b } of pairs) {
    if (chosen.has(keyOf(a.item)) || chosen.has(keyOf(b.item))) continue;
    add(a.item, true);
    add(b.item, true);
    units.push([a.item, b.item]);
    if (chosen.size + 2 > Math.floor(limit / 2)) break;
  }
  // Protect strong primary hits on both sides before filling the remaining
  // slots. A dense archive should not displace a rarer answer from the other.
  if (limit >= 6) {
    const share = Math.floor((limit - 2) / 2);
    const reserved = new Set<Evidence>();
    for (const list of Object.values(pools)) {
      const top = list.slice(0, share);
      // A repeated template can occupy every slot with the same clue.
      // Let one comparable alternative cover a different part of a long
      // question. This never changes the scores used to establish a pair.
      if (detailed && top.length === share && share >= 3) {
        const last = top[share - 1];
        const seen = new Set(top.slice(0, -1).flatMap((hit) => [...relevant(hit.item)]));
        const novel = (hit: Hit) => [...relevant(hit.item)].some((t) => !seen.has(t));
        if (!novel(last)) {
          const alt = list.slice(share).find((hit) => hit.score >= Math.max(8, last.score - 5) && novel(hit));
          if (alt) top[share - 1] = alt;
        }
      }
      for (const hit of top) if (hit.score >= 8) reserved.add(hit.item);
    }
    for (const { item } of ranked) if (reserved.has(item)) add(item);
  }
  for (const { item } of ranked) {
    if (!item.anchor_id || chosen.has(anchorKey(item))) add(item);
    if (chosen.size >= limit) break;
  }
  for (const { item } of ranked) if (item.anchor_id && chosen.has(anchorKey(item))) add(item);
  const selected = [...chosen.values()];
  // Complete-link clustering: no bridge message can merge two unrelated
  // episodes. Neighbours are attached only after all primary decisions.
  const groups: Evidence[][] = [];
  for (const item of selected.slice(units.length * 2)) if (!item.anchor_id) units.push([item]);
  const comparison = (items: Evidence[]) =>
    items.length === 2 &&
    (() => {
      const why = reason(items[0], items[1]);
      return why === "two_clauses" ||
        why === "requested_subject" ||
        why === "postal_comparison" ||
        why === "indexed_details"
        ? why
        : relatedPair(items[0], items[1], Math.abs(Date.parse(items[0].timestamp) - Date.parse(items[1].timestamp)));
    })();
  for (const unit of units) {
    const group = comparison(unit)
      ? undefined
      : groups.find(
          (g) =>
            !comparison(g) &&
            unit.every((item) =>
              g.every((other) => reason(item, other) && (unit.length + g.length === 2 || !comparison([item, other])))
            )
        );
    if (group) group.push(...unit);
    else groups.push(unit);
  }
  const timeline = [...selected].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const episodes = groups.map((group) => {
    const keys = new Set(group.map(keyOf));
    const indices = timeline.flatMap((item, i) => (keys.has(anchorKey(item)) ? [i] : []));
    const sources = [...new Set(group.map((item) => item.source))];
    const reasons = [...new Set(group.slice(1).map((item) => reason(group[0], item)!))];
    const comparisonReason = comparison(group);
    return {
      indices,
      sources,
      reasons,
      context_indices: indices.filter((i) => timeline[i].anchor_id),
      association:
        comparisonReason && comparisonReason === reasons[0]
          ? "related_details"
          : reasons.includes("repeated_address")
            ? "shared_location"
            : sources.length > 1
              ? "possible_cross_source"
              : group.length > 1
                ? "possible"
                : "single",
      from: timeline[indices[0]].timestamp,
      until: timeline[indices.at(-1)!].timestamp,
    };
  });
  return { timeline, episodes };
}
