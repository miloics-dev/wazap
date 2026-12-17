/**
 * Bounded contextual retrieval over the existing conversation index. Context
 * is read fresh, not copied into an embedding or response cache: a retraction,
 * edit or new #private tag therefore takes effect on the next search.
 */
import {
  diminutivesOf,
  foldText,
  inflectionForms,
  isRealName,
  nameWords,
  type AccountDb,
  type StoredMessage,
  type HybridHit,
} from "../db/index.js";
import { QUERY_STOPWORDS } from "../db/vectors.js";
import { withoutPrivateQuote, type NoCatchupChats, type PrivatePeople } from "../private-contacts.js";
import { contentTokens } from "../search-query.js";
import type { SearchContext, SearchOptions } from "../wa-types.js";
import type { MessageViews } from "./views.js";
import type { AccountIdentity } from "./identity.js";
import { isFirstName, splitFoldedWords } from "../db/names.js";

export const CONTEXT_CANDIDATES = 50;
export const CONTEXT_SHOWN = 5;
/** How far back from the newest message a hit's chat is read for what it said later, and how much of that is shown. */
export const LATER_SCAN = 200;
export const LATER_SHOWN = 2;
/** Words every chat repeats: sharing them says nothing about sharing a subject. */
const CHAT_FILLER = new Set(
  "buna ziua seara dimineata salut hello multumesc mersi maine astazi acum bine poate foarte doar mult inca deja atunci toate totul vreau trebuie putem thanks thank okay today tomorrow just like will".split(" ")
);
const CONTEXT_TEXT_CHARS = 600;
const NAME_PREPOSITIONS = new Set(["pentru", "lui", "pe", "cu", "despre", "for", "about"]);
const TEMPORAL_NAMES = new Set(
  "january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday ianuarie februarie martie aprilie mai iunie iulie august septembrie octombrie noiembrie decembrie luni marti miercuri joi vineri sambata duminica".split(
    " "
  )
);
const WORD_RE = /[\p{L}\p{N}]+/gu;
const TITLE_CASE_RE = /^\p{Lu}\p{Ll}/u;
const PROPER_NAME_RE = /^\p{Lu}\p{Ll}{2,}$/u;
const INLINE_NL_RE = /\s*\r?\n\s*/g;
const INLINE_SP_RE = /[ \t]{2,}/g;

function hasSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 0xd800) return true;
  return false;
}

function messageBodyText(m: StoredMessage): string {
  if (m.transcript === null && m.ocrText === null && m.docText === null) return m.text ?? "";
  return `${m.text ?? ""}\n${m.transcript ?? ""}\n${m.ocrText ?? ""}\n${m.docText ?? ""}`;
}

/** Only the named author's private words are authorized by a from filter. */
export function allowedContext(
  message: StoredMessage,
  people: PrivatePeople | null,
  authorIds: readonly number[]
): boolean {
  return (
    people === null || !people.message(message) || (message.senderId !== null && authorIds.includes(message.senderId))
  );
}

export function contextRows(
  db: AccountDb,
  message: StoredMessage,
  opts: SearchOptions,
  people: PrivatePeople | null,
  author?: string,
  light = false,
  precomputedAuthorIds?: readonly number[]
): StoredMessage[] {
  const authorIds = precomputedAuthorIds ?? (author === undefined ? [] : db.identity.contactIdsOf(author));
  const rows = db.messages.around(message.sid, {
    ...(opts.sinceMs === undefined ? {} : { since: opts.sinceMs }),
    ...(opts.untilMs === undefined ? {} : { until: opts.untilMs }),
    ...(light ? { light: true } : {}),
  });
  // A direct reply carries a real relation even when it is hours apart. The
  // source still has to be visible, in the same chat and inside explicit dates.
  if (message.quotedSid !== null) {
    const quoted = db.messages.get(message.quotedSid, light ? { light: true } : undefined);
    if (
      quoted !== null &&
      quoted.chatJid === message.chatJid &&
      !rows.some((row) => row.id === quoted.id) &&
      quoted.ts >= (opts.sinceMs ?? 0) &&
      quoted.ts <= (opts.untilMs ?? Number.MAX_SAFE_INTEGER)
    )
      rows.push(quoted);
  }
  return rows.filter((row) => allowedContext(row, people, authorIds)).sort((a, b) => a.id - b.id);
}

/** A message's subject words, each cut to five letters: Romanian and English endings move, the start of a word seldom does. */
function subjectStems(message: StoredMessage): Set<string> {
  const stems = new Set<string>();
  const folded = foldText(messageBodyText(message));
  for (const word of splitFoldedWords(folded)) {
    if (word.length < 4 || QUERY_STOPWORDS.has(word) || CHAT_FILLER.has(word)) continue;
    if (hasSurrogate(word)) {
      const cps = [...word];
      if (cps.length < 4) continue;
      stems.add(cps.slice(0, 5).join(""));
    } else {
      stems.add(word.length <= 5 ? word : word.slice(0, 5));
    }
  }
  return stems;
}

function sharesTwoStems(subject: ReadonlySet<string>, candidate: ReadonlySet<string>): boolean {
  if (candidate.size < 2) return false;
  let shared = 0;
  for (const stem of candidate) {
    if (subject.has(stem) && ++shared >= 2) return true;
  }
  return false;
}

/**
 * What a hit's chat said later on the same subject, past its window: a plan
 * changed two weeks on rarely repeats the words of the question, but it
 * repeats the plan's. The newest messages sharing two of the hit's subject
 * words, at most LATER_SHOWN, chronological; inside the search's dates.
 */
export function laterRows(
  db: AccountDb,
  anchor: StoredMessage,
  window: readonly StoredMessage[],
  opts: SearchOptions,
  people: PrivatePeople | null,
  author?: string,
  candidates?: readonly StoredMessage[],
  stemsFor: (message: StoredMessage) => Set<string> = subjectStems,
  light = false
): StoredMessage[] {
  const subject = stemsFor(anchor);
  if (subject.size < 2) return [];
  const authorIds = author === undefined ? [] : db.identity.contactIdsOf(author);
  const shown = new Set(window.map((row) => row.id));
  const pool =
    candidates ??
    db.messages.later(anchor.sid, {
      limit: LATER_SCAN,
      ...(opts.sinceMs === undefined ? {} : { since: opts.sinceMs }),
      ...(opts.untilMs === undefined ? {} : { until: opts.untilMs }),
      ...(light ? { light: true } : {}),
    });
  const picked: StoredMessage[] = [];
  for (const row of pool) {
    if (shown.has(row.id) || !allowedContext(row, people, authorIds)) continue;
    if (!sharesTwoStems(subject, stemsFor(row))) continue;
    picked.push(row);
    if (picked.length === LATER_SHOWN) break;
  }
  return picked.reverse();
}

/** `laterRows` for the hits whose windows are shown. */
export function laterOf(
  db: AccountDb,
  hits: readonly StoredMessage[],
  rows: ReadonlyMap<number, StoredMessage[]>,
  opts: SearchOptions,
  people: PrivatePeople | null,
  author?: string
): Map<number, StoredMessage[]> {
  const stems = new Map<
    number,
    { text: string | null; transcript: string | null; ocrText: string | null; docText: string | null; words: Set<string> }
  >();
  const stemsFor = (message: StoredMessage): Set<string> => {
    let cached = stems.get(message.id);
    if (
      cached === undefined ||
      cached.text !== message.text ||
      cached.transcript !== message.transcript ||
      cached.ocrText !== message.ocrText ||
      cached.docText !== message.docText
    ) {
      cached = {
        text: message.text,
        transcript: message.transcript,
        ocrText: message.ocrText,
        docText: message.docText,
        words: subjectStems(message),
      };
      stems.set(message.id, cached);
    }
    return cached.words;
  };
  const shown = hits.slice(0, CONTEXT_SHOWN);
  const groups = new Map<string, StoredMessage[]>();
  const candidates = new Map<number, readonly StoredMessage[]>();
  for (const hit of shown) {
    if (stemsFor(hit).size < 2) continue;
    const group = groups.get(hit.chatJid) ?? [];
    group.push(hit);
    groups.set(hit.chatJid, group);
  }
  for (const groupHits of groups.values()) {
    if (groupHits.length < 2) continue;
    const group = groupHits.flatMap((hit) => {
      const anchor = db.messages.get(hit.sid, { light: true });
      if (anchor === null) {
        candidates.set(hit.id, []);
        return [];
      }
      return [{ hit, anchor }];
    });
    if (group.length < 2) continue;
    group.sort((a, b) => a.anchor.id - b.anchor.id);
    const first = group[0]!.anchor;
    if (group.some(({ anchor }) => anchor.chatJid !== first.chatJid)) continue;
    const shared = db.messages.later(first.sid, {
      limit: LATER_SCAN,
      light: true,
      ...(opts.sinceMs === undefined ? {} : { since: opts.sinceMs }),
      ...(opts.untilMs === undefined ? {} : { until: opts.untilMs }),
    });
    for (const { hit, anchor } of group) {
      if (anchor.ts < first.ts) continue;
      const suffix = shared.filter((row) => row.id > anchor.id && row.ts >= anchor.ts);
      if (shared.length < LATER_SCAN || suffix.length === LATER_SCAN) candidates.set(hit.id, suffix);
    }
  }
  const lightResult = new Map<number, StoredMessage[]>();
  const hydrateIds: number[] = [];
  const seenHydrate = new Set<number>();
  for (const hit of shown) {
    const picked = laterRows(db, hit, rows.get(hit.id) ?? [hit], opts, people, author, candidates.get(hit.id), stemsFor, true);
    lightResult.set(hit.id, picked);
    for (const row of picked) {
      if (!seenHydrate.has(row.id)) {
        seenHydrate.add(row.id);
        hydrateIds.push(row.id);
      }
    }
  }
  if (hydrateIds.length === 0) return lightResult;
  const fullById = new Map(db.messages.byIds(hydrateIds).map((row) => [row.id, row]));
  for (const [hitId, picked] of lightResult) {
    if (picked.length === 0) continue;
    lightResult.set(
      hitId,
      picked.flatMap((row) => {
        const full = fullById.get(row.id);
        return full === undefined ? [] : [full];
      })
    );
  }
  return lightResult;
}

function addExpandedWords(target: Set<string>, foldedText: string): void {
  const seen = new Set<string>();
  for (const word of splitFoldedWords(foldedText)) {
    if (seen.has(word)) continue;
    seen.add(word);
    for (const form of inflectionForms(word)) target.add(form);
  }
}

function extractEvidenceNames(query: string, knownPersonNames?: ReadonlySet<string>): string[] {
  const words = [...query.matchAll(WORD_RE)];
  // Title Case is formatting (excluding ALL-CAPS acronyms), not evidence that every noun is a proper name.
  if (words.filter((word) => TITLE_CASE_RE.test(word[0])).length > words.length / 2) return [];
  const names: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const raw = words[i]![0];
    if (!PROPER_NAME_RE.test(raw)) continue;
    const folded = foldText(raw);
    if (TEMPORAL_NAMES.has(folded)) continue;
    if (
      inflectionForms(folded).some(isFirstName) ||
      knownPersonNames?.has(folded) === true ||
      NAME_PREPOSITIONS.has(foldText(words[i - 1]![0]))
    ) {
      names.push(folded);
    }
  }
  return names;
}

/** True when `query` carries mid-sentence proper-name constraints that `namedEvidence` enforces. */
export function hasNamedEvidence(query: string, knownPersonNames?: ReadonlySet<string>): boolean {
  return extractEvidenceNames(query, knownPersonNames).length > 0;
}

/**
 * Combined single-pass `namedEvidence` + `rankWithContext`: folds each context
 * window once, caches `identity.displayName` across candidates, and only
 * computes inflection expansions when needed.
 */
export function scoreAndFilterContexts(
  hits: readonly HybridHit[],
  query: string,
  rows: ReadonlyMap<number, StoredMessage[]>,
  identity: AccountIdentity,
  knownPersonNames?: ReadonlySet<string>
): HybridHit[] {
  const tokens = contentTokens(query);
  const evidenceNames = extractEvidenceNames(query, knownPersonNames);
  if (tokens.length < 2 && evidenceNames.length === 0) return [...hits];

  const evidenceForms = evidenceNames.map((name) => inflectionForms(name));
  const tokenInfos = tokens.length >= 2 ? tokens.map((token) => ({ token, forms: inflectionForms(token) })) : null;
  const displayCache = new Map<string, string>();
  const displayOf = (jid: string): string => {
    let name = displayCache.get(jid);
    if (name === undefined) {
      name = identity.displayName(jid);
      displayCache.set(jid, name);
    }
    return name;
  };

  const kept: Array<{ hit: HybridHit; index: number; rank: number }> = [];
  for (let index = 0; index < hits.length; index++) {
    const hit = hits[index]!;
    const context = rows.get(hit.message.id) ?? [hit.message];
    const body = context.length === 1 ? messageBodyText(context[0]!) : context.map(messageBodyText).join("\n");
    const foldedBody = foldText(body);

    let realWords: Set<string> | null = null;
    let allLabelWords: Set<string> | null = null;
    const ensureWords = (includeNonRealLabels: boolean): Set<string> => {
      if (realWords === null) {
        realWords = new Set<string>();
        addExpandedWords(realWords, foldedBody);
        const jids = new Set<string>();
        for (const m of context) {
          jids.add(m.chatJid);
          if (m.senderJid !== null) jids.add(m.senderJid);
        }
        const realLabels: string[] = [];
        const otherLabels: string[] = [];
        for (const jid of jids) {
          const name = displayOf(jid);
          if (isRealName(name)) realLabels.push(name);
          else if (name !== "") otherLabels.push(name);
        }
        if (realLabels.length > 0) addExpandedWords(realWords, foldText(realLabels.join("\n")));
        if (otherLabels.length > 0) {
          allLabelWords = new Set<string>();
          addExpandedWords(allLabelWords, foldText(otherLabels.join("\n")));
        }
      }
      if (!includeNonRealLabels || allLabelWords === null) return realWords;
      const merged = new Set<string>(realWords);
      for (const w of allLabelWords) merged.add(w);
      return merged;
    };

    if (evidenceForms.length > 0) {
      const evidenceSet = ensureWords(true);
      let ok = true;
      for (const forms of evidenceForms) {
        if (!forms.some((form) => evidenceSet.has(form))) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
    }

    if (tokenInfos === null) {
      kept.push({ hit, index, rank: hit.score });
      continue;
    }

    let matched = 0;
    for (const info of tokenInfos) {
      if (foldedBody.includes(info.token)) {
        matched++;
      } else {
        const wordSet = ensureWords(false);
        if (info.forms.some((form) => wordSet.has(form))) matched++;
      }
    }
    const rank = hit.score + 0.008 * (matched / tokenInfos.length);
    kept.push({ hit, index, rank });
  }

  if (tokenInfos === null) return kept.map((entry) => entry.hit);
  return kept
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map(({ hit, rank }) => ({ ...hit, contextScore: rank }));
}

/**
 * A small, bounded coverage bonus refines the existing hybrid rank. It never
 * admits an unqualified hit or changes the model's meaning-only floor.
 */
export function rankWithContext(
  hits: readonly HybridHit[],
  query: string,
  rows: ReadonlyMap<number, StoredMessage[]>,
  identity?: AccountIdentity
): HybridHit[] {
  const tokens = contentTokens(query);
  if (tokens.length < 2) return [...hits];
  const tokenInfos = tokens.map((token) => ({ token, forms: inflectionForms(token) }));
  const displayCache = new Map<string, string>();
  const score = (hit: HybridHit): number => {
    const context = rows.get(hit.message.id) ?? [hit.message];
    const body = context.length === 1 ? messageBodyText(context[0]!) : context.map(messageBodyText).join("\n");
    const text = foldText(body);
    let words: Set<string> | null = null;
    let matched = 0;
    for (const info of tokenInfos) {
      if (text.includes(info.token)) {
        matched++;
        continue;
      }
      if (words === null) {
        words = new Set<string>();
        addExpandedWords(words, text);
        if (identity !== undefined) {
          const jids = new Set<string>();
          for (const m of context) {
            jids.add(m.chatJid);
            if (m.senderJid !== null) jids.add(m.senderJid);
          }
          const labels: string[] = [];
          for (const jid of jids) {
            let name = displayCache.get(jid);
            if (name === undefined) {
              name = identity.displayName(jid);
              displayCache.set(jid, name);
            }
            if (isRealName(name)) labels.push(name);
          }
          if (labels.length > 0) addExpandedWords(words, foldText(labels.join("\n")));
        }
      }
      if (info.forms.some((form) => words!.has(form))) matched++;
    }
    return hit.score + 0.008 * (matched / tokenInfos.length);
  };
  return hits
    .map((hit, index) => ({ hit, index, rank: score(hit) }))
    .sort((a, b) => b.rank - a.rank || a.index - b.index)
    .map(({ hit, rank }) => ({ ...hit, contextScore: rank }));
}

const MAX_PERSON_BOOST_CHATS = 5;

interface PersonBoostIndex {
  identity: AccountIdentity;
  namesVersion: number;
  writeVersion: number;
  wordIndex: Map<string, Array<{ id: number; jid: string }>>;
}

const personBoostCache = new WeakMap<AccountDb, PersonBoostIndex>();

function getPersonBoostIndex(db: AccountDb, identity: AccountIdentity): PersonBoostIndex {
  const canCache = !db.readOnly && !db.inTransaction;
  const namesVersion = db.namesVersion;
  const writeVersion = db.writeVersion;
  if (canCache) {
    const cached = personBoostCache.get(db);
    if (
      cached !== undefined &&
      cached.identity === identity &&
      cached.namesVersion === namesVersion &&
      cached.writeVersion === writeVersion
    ) {
      return cached;
    }
  }
  const wordIndex = new Map<string, Array<{ id: number; jid: string }>>();
  for (const chat of db.identity.directChatNames()) {
    const entry = { id: chat.id, jid: chat.jid };
    const seenWords = new Set<string>();
    for (const raw of [...chat.names, identity.displayName(chat.jid)]) {
      if (!isRealName(raw)) continue;
      for (const word of nameWords(raw)) {
        if (seenWords.has(word)) continue;
        seenWords.add(word);
        let list = wordIndex.get(word);
        if (list === undefined) {
          list = [];
          wordIndex.set(word, list);
        }
        list.push(entry);
      }
    }
  }
  const next: PersonBoostIndex = { identity, namesVersion, writeVersion, wordIndex };
  if (canCache) personBoostCache.set(db, next);
  return next;
}

/**
 * If a broad query names a person who has 1..MAX_PERSON_BOOST_CHATS direct
 * chats in this account, returns those chats and the query with the person
 * name stripped, so semantic search can also match messages inside their chat
 * that do not repeat their name.
 */
export function extractPersonBoost(
  db: AccountDb,
  identity: AccountIdentity,
  query: string,
  noCatchup: NoCatchupChats | null
): { chats: string[]; strippedQuery: string; names: ReadonlySet<string> } | null {
  const words = [...query.matchAll(WORD_RE)];
  if (words.length < 2) return null;
  // Title Case formatting (excluding ALL-CAPS acronyms like UK, DSV) is not a person signal.
  if (words.filter((word) => TITLE_CASE_RE.test(word[0])).length > words.length / 2) return null;
  const candidates = words
    .map((match, index) => ({ match, index, folded: foldText(match[0]) }))
    .filter(
      ({ match, folded }) =>
        PROPER_NAME_RE.test(match[0]) && !TEMPORAL_NAMES.has(folded) && !QUERY_STOPWORDS.has(folded)
    );
  if (candidates.length === 0) return null;

  const { wordIndex } = getPersonBoostIndex(db, identity);
  if (wordIndex.size === 0) return null;

  const matchedChatJids = new Set<string>();
  const matchedIndices = new Set<number>();
  const matchedNames = new Set<string>();

  for (const cand of candidates) {
    const forms = inflectionForms(cand.folded);
    const wanted = new Set<string>(forms);
    for (const form of forms) for (const related of diminutivesOf(form)) wanted.add(related);
    const chatsForWord = new Set<string>();
    for (const w of wanted) {
      const list = wordIndex.get(w);
      if (list === undefined) continue;
      for (const entry of list) {
        if (noCatchup !== null && noCatchup.chatIds.has(entry.id)) continue;
        chatsForWord.add(entry.jid);
      }
    }
    if (chatsForWord.size >= 1 && chatsForWord.size <= MAX_PERSON_BOOST_CHATS) {
      for (const jid of chatsForWord) matchedChatJids.add(jid);
      matchedIndices.add(cand.index);
      matchedNames.add(cand.folded);
    }
  }

  if (matchedChatJids.size === 0 || matchedChatJids.size > MAX_PERSON_BOOST_CHATS) return null;

  const drop = new Set<number>(matchedIndices);
  for (const idx of matchedIndices) {
    if (idx > 0 && foldText(words[idx - 1]![0]) === "lui") drop.add(idx - 1);
  }
  const strippedQuery = words
    .filter((_, idx) => !drop.has(idx))
    .map((word) => word[0])
    .join(" ")
    .trim();
  if (contentTokens(strippedQuery).length < 1) return null;
  return { chats: [...matchedChatJids], strippedQuery, names: matchedNames };
}

/**
 * A meaning-only hit about Luna cannot answer a question explicitly naming
 * Rex. Mid-sentence title-case names are evidence constraints, not inferred
 * sender filters. Romanian case endings reuse the contact resolver's forms.
 * Acronyms and the sentence's first word are left to the existing rankings.
 */
export function namedEvidence(
  hits: readonly HybridHit[],
  query: string,
  rows: ReadonlyMap<number, StoredMessage[]>,
  identity: AccountIdentity,
  knownPersonNames?: ReadonlySet<string>
): HybridHit[] {
  const names = extractEvidenceNames(query, knownPersonNames);
  if (names.length === 0) return [...hits];
  const nameForms = names.map((name) => inflectionForms(name));
  const displayCache = new Map<string, string>();
  return hits.filter((hit) => {
    const context = rows.get(hit.message.id) ?? [hit.message];
    const body = context.length === 1 ? messageBodyText(context[0]!) : context.map(messageBodyText).join("\n");
    const jids = new Set<string>();
    for (const m of context) {
      jids.add(m.chatJid);
      if (m.senderJid !== null) jids.add(m.senderJid);
    }
    const labels: string[] = [];
    for (const jid of jids) {
      let name = displayCache.get(jid);
      if (name === undefined) {
        name = identity.displayName(jid);
        displayCache.set(jid, name);
      }
      labels.push(name);
    }
    const tokens = new Set<string>();
    addExpandedWords(tokens, foldText(`${body}\n${labels.join("\n")}`));
    return nameForms.every((forms) => forms.some((form) => tokens.has(form)));
  });
}

/** The top five windows, each chronological, compact and carrying exact source ids, with what the chat said later on it. */
export function renderContexts(
  hits: readonly StoredMessage[],
  rows: ReadonlyMap<number, StoredMessage[]>,
  views: MessageViews,
  people: PrivatePeople | null,
  author?: string,
  query = "",
  later: ReadonlyMap<number, StoredMessage[]> = new Map()
): SearchContext[] {
  const queryTokens = query === "" ? [] : contentTokens(query);
  const render = (stored: readonly StoredMessage[]): SearchContext["messages"] =>
    views.viewsOfStored(stored).map((view) => {
      const safe = people === null ? view : withoutPrivateQuote(view, people, author);
      const base = safe.transcript ?? safe.text;
      const ocrInline =
        safe.ocr_text === undefined || safe.ocr_text === ""
          ? ""
          : safe.ocr_text.replace(INLINE_NL_RE, " · ").replace(INLINE_SP_RE, " ").trim();
      const docInline =
        safe.doc_text === undefined || safe.doc_text === ""
          ? ""
          : safe.doc_text.replace(INLINE_NL_RE, " · ").replace(INLINE_SP_RE, " ").trim();
      let text = base;
      if (ocrInline !== "" && docInline !== "") text = `${base} [ocr: ${ocrInline}] [doc: ${docInline}]`;
      else if (ocrInline !== "") text = `${base} [ocr: ${ocrInline}]`;
      else if (docInline !== "") text = `${base} [doc: ${docInline}]`;
      const excerpt = contextExcerpt(text, query, queryTokens);
      return {
        message_id: safe.message_id,
        chat_id: safe.chat_id,
        from_me: safe.from_me,
        sender: safe.sender,
        timestamp: safe.timestamp,
        type: safe.type,
        ...excerpt,
        ...(safe.quoted === undefined
          ? {}
          : { quoted: { ...safe.quoted, text: safe.quoted.text.slice(0, CONTEXT_TEXT_CHARS) } }),
      };
    });
  return hits.slice(0, CONTEXT_SHOWN).flatMap((anchor) => {
    const stored = rows.get(anchor.id);
    if (stored === undefined || !stored.some((m) => m.id === anchor.id)) return [];
    const after = later.get(anchor.id) ?? [];
    return [{ anchor_id: anchor.sid, messages: render(stored), ...(after.length === 0 ? {} : { later: render(after) }), bounded: true as const }];
  });
}

/** A contiguous source excerpt near the query, keeping its original offset and truncation explicit. */
export function contextExcerpt(
  text: string,
  query: string,
  precomputedTokens?: readonly string[]
): { text: string; text_offset?: number; text_truncated?: true } {
  if (text.length <= CONTEXT_TEXT_CHARS) return { text };
  const tokens = precomputedTokens ?? contentTokens(query);
  if (tokens.length === 0) return { text: text.slice(0, CONTEXT_TEXT_CHARS), text_truncated: true };
  const positions: Array<{ at: number; tokenIdx: number }> = [];
  for (const word of text.matchAll(WORD_RE)) {
    const folded = foldText(word[0]);
    for (let t = 0; t < tokens.length; t++) {
      if (folded.includes(tokens[t]!)) positions.push({ at: word.index, tokenIdx: t });
    }
    if (positions.length >= 128) break;
  }
  let best = 0;
  let score = 0;
  if (positions.length > 0) {
    const counts = new Int32Array(tokens.length);
    let distinct = 0;
    let lo = 0;
    let hi = 0;
    const maxStart = text.length - CONTEXT_TEXT_CHARS;
    for (let i = 0; i < positions.length; i++) {
      const start = Math.max(0, Math.min(maxStart, positions[i]!.at - 150));
      const end = start + CONTEXT_TEXT_CHARS;
      while (hi < positions.length && positions[hi]!.at < end) {
        if (counts[positions[hi]!.tokenIdx]++ === 0) distinct++;
        hi++;
      }
      while (lo < hi && positions[lo]!.at < start) {
        if (--counts[positions[lo]!.tokenIdx] === 0) distinct--;
        lo++;
      }
      if (distinct > score) {
        best = start;
        score = distinct;
      }
    }
  }
  return {
    text: text.slice(best, best + CONTEXT_TEXT_CHARS),
    text_truncated: true,
    ...(best > 0 ? { text_offset: best } : {}),
  };
}
