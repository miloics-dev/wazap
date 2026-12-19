import { foldText } from "../db/fold.js";
import { isFirstName } from "../db/names.js";
import { QUERY_STOPWORDS } from "../db/vectors.js";
import { family } from "../search-vocabulary.js";
import { body, keyOf, type Evidence, type Source } from "./evidence.js";
import { code, terms } from "./plan.js";

type Pair = Record<Source, string>;
type Hit = { item: Evidence; score: number };
const hour = 3600000;
const generic = new Set(
  "azi ieri maine weekend luni marti miercuri joi vineri sambata duminica acum atunci acolo bine salut multumesc merci euro eur lei ron ora timp today tomorrow yesterday hello thanks thank sorry please need should could would everything really think good great morning evening night".split(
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
  for (const token of tokens) {
    const word = foldText(token);
    if (!/^\p{L}{3,}$/u.test(word) || QUERY_STOPWORDS.has(word) || generic.has(word) || isFirstName(word)) continue;
    // Normalize the common Romanian definite article on borrowed nouns.
    words.add(family(word)?.[0] ?? word.replace(/^(\p{L}{4,})ul$/u, "$1"));
  }
  return { refs, words };
}

function anchorKey(item: Evidence) {
  return keyOf({ ...item, message_id: item.anchor_id ?? item.message_id });
}

// Operate exclusively on admitted, redacted excerpts. Never issue a lookup
// with evidence from a different conversation or infer a contact mapping.
export function organize(ranked: Hit[], query: string, links: Pair[], limit: number) {
  const topics = concepts(query).words;
  const pinned = new Map(links.map((l) => [l.whatsapp, l.mezzenger]));
  const features = new Map<Evidence, ReturnType<typeof concepts>>();
  function describe(item: Evidence) {
    if (!features.has(item)) features.set(item, concepts(body(item)));
    return features.get(item)!;
  }
  function reason(a: Evidence, b: Evidence) {
    if (a.anchor_id || b.anchor_id || a.chat_kind || b.chat_kind) return;
    const delta = Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp));
    if (delta > 45 * 24 * hour) return;
    const x = describe(a),
      y = describe(b);
    if (x.refs.size && y.refs.size) {
      if (x.refs.size === 1 && y.refs.size === 1 && [...x.refs].some((ref) => y.refs.has(ref)))
        return "shared_reference";
      return;
    }
    if (delta > 7 * 24 * hour) return;
    const same = a.source === b.source && a.chat_id === b.chat_id && a.account_id === b.account_id;
    const linked =
      a.source !== b.source &&
      (a.source === "whatsapp" ? pinned.get(a.chat_id) === b.chat_id : pinned.get(b.chat_id) === a.chat_id);
    const shared = [...x.words].filter((w) => y.words.has(w));
    const mentioned = shared.filter((w) => topics.has(w)).length;
    if (!mentioned) return;
    if (shared.length >= 4 && (mentioned >= 2 || delta <= 24 * hour)) return "distinctive_overlap";
    // A pair of independently specified, non-generic terms provides
    // stronger evidence than a single name or a common expression.
    if (mentioned >= 2 && delta <= 48 * hour && shared.filter((w) => topics.has(w) && w.length >= 4).length >= 2)
      return "topic_and_time";
    if (delta > 24 * hour) return;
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
  const pairs = [];
  if (limit >= 2)
    for (const a of pools.whatsapp)
      for (const b of pools.mezzenger) {
        const why = reason(a.item, b.item);
        if (why)
          pairs.push({
            a,
            b,
            score: a.score + b.score + (why === "shared_reference" ? 12 : why === "distinctive_overlap" ? 10 : 0),
          });
      }
  pairs.sort((a, b) => b.score - a.score);
  const multiple = ranked.some(
    ({ item }) => item.source !== ranked[0].item.source || item.chat_id !== ranked[0].item.chat_id
  );
  const chosen = new Map<string, Evidence>();
  const counts = new Map<string, number>();
  function add(item: Evidence) {
    const key = keyOf(item),
      bucket = JSON.stringify([item.source, item.chat_id]);
    if (chosen.has(key) || chosen.size >= limit) return;
    const n = counts.get(bucket) ?? 0;
    if (multiple && n >= Math.max(3, Math.ceil(limit / 2))) return;
    chosen.set(key, item);
    counts.set(bucket, n + 1);
  }
  // Reserve at most half the normal budget for corroborating pairs.
  for (const { a, b } of pairs) {
    if (chosen.has(keyOf(a.item)) || chosen.has(keyOf(b.item))) continue;
    add(a.item);
    add(b.item);
    if (chosen.size + 2 > Math.floor(limit / 2)) break;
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
  for (const item of selected) {
    if (item.anchor_id) continue;
    const group = groups.find((g) => g.every((other) => reason(item, other)));
    if (group) group.push(item);
    else groups.push([item]);
  }
  const timeline = [...selected].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  const episodes = groups.map((group) => {
    const keys = new Set(group.map(keyOf));
    const indices = timeline.flatMap((item, i) => (keys.has(anchorKey(item)) ? [i] : []));
    const sources = [...new Set(group.map((item) => item.source))];
    const reasons = [...new Set(group.slice(1).map((item) => reason(group[0], item)!))];
    return {
      indices,
      sources,
      reasons,
      context_indices: indices.filter((i) => timeline[i].anchor_id),
      association: sources.length > 1 ? "possible_cross_source" : group.length > 1 ? "possible" : "single",
      from: timeline[indices[0]].timestamp,
      until: timeline[indices.at(-1)!].timestamp,
    };
  });
  return { timeline, episodes };
}
