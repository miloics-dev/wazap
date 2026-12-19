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
import { answerSignals, lengthWeight } from "../search-signals.js";
import { family } from "../search-vocabulary.js";
import { QUERY_STOPWORDS, searchWordForms } from "../db/vectors.js";
import { withoutPrivateQuote, type NoCatchupChats, type PrivatePeople } from "../private-contacts.js";
import { contentTokens, questionParts, simplifyQuestion } from "../search-query.js";
import type { SearchContext, SearchOptions } from "../wa-types.js";
import type { RecallSettings } from "../recall/types.js";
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
  "buna ziua seara dimineata salut hello multumesc mersi maine astazi acum bine poate foarte doar mult inca deja atunci toate totul vreau trebuie putem thanks thank okay today tomorrow just like will".split(
    " "
  )
);
const CONTEXT_TEXT_CHARS = 600;
const NAME_PREPOSITIONS = new Set(["pentru", "lui", "pe", "cu", "despre", "for", "about"]);
const TEMPORAL_NAMES = new Set(
  "january february march april may june july august september october november december monday tuesday wednesday thursday friday saturday sunday ianuarie februarie martie aprilie mai iunie iulie august septembrie octombrie noiembrie decembrie luni marti miercuri joi vineri sambata duminica lundi mardi mercredi jeudi vendredi samedi dimanche janvier fevrier mars avril juin juillet aout septembre octobre novembre decembre montag dienstag mittwoch donnerstag freitag samstag sonntag januar februar marz april mai juni juli august september oktober november dezember".split(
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
  if (m.transcript === null && m.ocrText === null && m.docText === null && m.mapText == null) return m.text ?? "";
  return `${m.text ?? ""}\n${m.transcript ?? ""}\n${m.ocrText ?? ""}\n${m.docText ?? ""}\n${m.mapText ?? ""}`;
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

const TOPIC_DAYS_MS = 31 * 86400_000;
const REMINDER = /\b(?:nu uit\w*|sa ti amintesti|reamintesc|reminder|remember to|don.t forget|n.oublie\w*|rappel)\b/;
const REFERENCE = /\b(?:astea|acestea|asteia|aici|acesta|asta|pozele|these|those|this one|ceux.ci|celles.ci)\b/;

function reminder(message: StoredMessage): boolean {
  return REMINDER.test(foldText(message.text ?? ""));
}
function photo(message: StoredMessage): boolean {
  return (
    message.type === "image" ||
    message.type === "album" ||
    (message.type === "system" && message.text?.startsWith("[album") === true)
  );
}
// A short reference belongs to a visible caption, never to an inferred
// identity. Require the exact code, including case, and explicit reminder wording.
function references(row: StoredMessage): string[] {
  return (row.text?.match(/\b[A-Z][A-Z0-9]{2,9}\b/g) ?? [])
    .filter((code) => !["THE", "AND", "FOR", "EUR", "RON", "USD", "OKAY", "WWW", "HTTP", "HTTPS"].includes(code))
    .slice(0, 2);
}
function byReference(
  db: AccountDb,
  anchor: StoredMessage,
  code: string,
  since: number,
  until: number
): StoredMessage[] {
  if (since > until) return [];
  return db.search
    .text({ query: code, chat: anchor.chatJid, since, until, limit: 12, scanCap: 4000 })
    .items.filter((row) => row.chatJid === anchor.chatJid && references(row).includes(code));
}
function matchesSubject(subject: ReadonlySet<string>, candidate: ReadonlySet<string>): boolean {
  for (const word of candidate) if (word.length >= 5 && subject.has(word)) return true;
  return false;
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
    if (quoted !== null && quoted.chatJid === message.chatJid && !rows.some((row) => row.id === quoted.id)) rows.push(quoted);
  }
  // IDs order a second by insertion, so an older ID can still be after
  // a millisecond cutoff. Recheck both bounds on every extension.
  const visible = (row: StoredMessage) =>
    row.ts >= (opts.sinceMs ?? 0) &&
    row.ts <= (opts.untilMs ?? Number.MAX_SAFE_INTEGER) &&
    allowedContext(row, people, authorIds);
  const local = rows.filter(visible);
  const ids = new Set(local.map((row) => row.id));
  const add = (row: StoredMessage) => {
    if (!ids.has(row.id) && visible(row)) {
      local.push(row);
      ids.add(row.id);
    }
  };
  // Only extend the visible slice across the same author's contiguous album.
  // Never hop over an unrelated or hidden message to assemble a narrative.
  if ((photo(message) || REFERENCE.test(foldText(message.text ?? ""))) && local.some(photo)) {
    const adjacent = (row: StoredMessage) =>
      row.fromMe === message.fromMe &&
      row.senderId === message.senderId &&
      Math.abs(message.ts - row.ts) <= 120_000 &&
      visible(row);
    const previous = db.messages.chatPage(message.chatJid, {
      before: message.id,
      since: Math.max(opts.sinceMs ?? 0, message.ts - 120_000),
      limit: 12,
      light,
    }).items;
    for (const row of previous) {
      if (!adjacent(row) || !photo(row)) break;
      add(row);
    }
    if (photo(message)) {
      const following = db.messages.chatPageForward(message.chatJid, {
        after: message.id,
        until: Math.min(opts.untilMs ?? message.ts + 120_000, message.ts + 120_000),
        limit: 12,
        light,
      }).items;
      for (const row of following) {
        if (!adjacent(row)) break;
        if (!photo(row)) {
          if (REFERENCE.test(foldText(row.text ?? ""))) add(row);
          break;
        }
        add(row);
      }
    }
  }
  // An explicit reminder can refer to the wording visible only in an earlier photo.
  if (!light && reminder(message)) {
    for (const code of references(message)) {
      const caption = byReference(
        db,
        message,
        code,
        Math.max(opts.sinceMs ?? 0, message.ts - TOPIC_DAYS_MS),
        message.ts - 1
      ).find(
        (row) =>
          visible(row) &&
          row.senderId === message.senderId &&
          row.fromMe === message.fromMe &&
          REFERENCE.test(foldText(row.text ?? ""))
      );
      if (!caption) continue;
      const precedingImages = db.messages.chatPage(message.chatJid, {
        before: caption.id,
        since: Math.max(opts.sinceMs ?? 0, caption.ts - 120_000),
        limit: 8,
      }).items;
      if (!precedingImages[0] || !photo(precedingImages[0])) continue;
      for (const row of precedingImages) {
        if (!photo(row) || row.senderId !== caption.senderId || row.fromMe !== caption.fromMe || !visible(row)) break;
        add(row);
      }
      add(caption);
      break;
    }
    const terms = subjectStems(message);
    const preceding = db.messages.chatPage(message.chatJid, {
      before: message.id,
      since: Math.max(opts.sinceMs ?? 0, message.ts - TOPIC_DAYS_MS),
      limit: LATER_SCAN,
      light: true,
    }).items;
    const source = preceding.find(
      (row) => photo(row) && row.ocrText && visible(row) && matchesSubject(terms, subjectStems(row))
    );
    if (source) {
      const full = db.messages.get(source.sid);
      if (full !== null) add(full);
    }
  }
  return local.sort((a, b) => a.id - b.id);
}

/** A message's subject words, each cut to five letters: Romanian and English endings move, the start of a word seldom does. */
function subjectStems(message: StoredMessage, skipDates = false): Set<string> {
  const stems = new Set<string>();
  const folded = foldText(messageBodyText(message));
  for (const word of splitFoldedWords(folded)) {
    if (skipDates && (TEMPORAL_NAMES.has(word) || /^\d+$/.test(word))) continue;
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
  const mediaSubject = new Set<string>();
  if (photo(anchor) || REFERENCE.test(foldText(anchor.text ?? ""))) {
    for (const row of window) {
      if (
        photo(row) &&
        row.ocrText &&
        row.senderId === anchor.senderId &&
        row.fromMe === anchor.fromMe &&
        Math.abs(row.ts - anchor.ts) <= 120_000
      ) {
        for (const word of stemsFor(row)) mediaSubject.add(word);
      }
    }
  }
  const referenceHits: StoredMessage[] = [];
  if (mediaSubject.size) {
    const caption = window.find(
      (row) =>
        row.fromMe === anchor.fromMe &&
        row.senderId === anchor.senderId &&
        Math.abs(anchor.ts - row.ts) <= 120_000 &&
        REFERENCE.test(foldText(row.text ?? "")) &&
        references(row).length
    );
    if (caption) {
      for (const code of references(caption)) {
        for (const row of byReference(
          db,
          anchor,
          code,
          anchor.ts + 1,
          Math.min(opts.untilMs ?? Infinity, anchor.ts + TOPIC_DAYS_MS)
        )) {
          if (row.fromMe === anchor.fromMe && row.senderId === anchor.senderId && reminder(row))
            referenceHits.push(row);
        }
      }
    }
  }
  if (subject.size < 2 && mediaSubject.size === 0) return [];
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
  // A busy conversation's newest page may start long after the event.
  const forward =
    mediaSubject.size && pool.length >= LATER_SCAN
      ? db.messages
          .chatPageForward(anchor.chatJid, {
            after: anchor.id,
            since: Math.max(opts.sinceMs ?? 0, anchor.ts),
            until: Math.min(opts.untilMs ?? anchor.ts + TOPIC_DAYS_MS, anchor.ts + TOPIC_DAYS_MS),
            limit: LATER_SCAN,
            light,
          })
          .items.reverse()
      : [];
  for (const row of [...referenceHits, ...pool, ...forward]) {
    if (shown.has(row.id) || !allowedContext(row, people, authorIds)) continue;
    if (
      !referenceHits.includes(row) &&
      !sharesTwoStems(subject, stemsFor(row)) &&
      !(
        mediaSubject.size &&
        row.ts - anchor.ts <= TOPIC_DAYS_MS &&
        reminder(row) &&
        matchesSubject(mediaSubject, stemsFor(row))
      )
    )
      continue;
    shown.add(row.id);
    picked.push(row);
    if (picked.length === LATER_SHOWN) break;
  }
  return picked.sort((a, b) => a.id - b.id);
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
    {
      text: string | null;
      transcript: string | null;
      ocrText: string | null;
      docText: string | null;
      mapText: string | null;
      words: Set<string>;
    }
  >();
  const stemsFor = (message: StoredMessage): Set<string> => {
    let cached = stems.get(message.id);
    if (
      cached === undefined ||
      cached.text !== message.text ||
      cached.transcript !== message.transcript ||
      cached.ocrText !== message.ocrText ||
      cached.docText !== message.docText ||
      cached.mapText !== message.mapText
    ) {
      cached = {
        text: message.text,
        transcript: message.transcript,
        ocrText: message.ocrText,
        docText: message.docText,
        mapText: message.mapText,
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
    const picked = laterRows(
      db,
      hit,
      rows.get(hit.id) ?? [hit],
      opts,
      people,
      author,
      candidates.get(hit.id),
      stemsFor,
      true
    );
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
  const words = questionParts(query);
  // Title Case is formatting (excluding ALL-CAPS acronyms), not evidence that every noun is a proper name.
  if (words.filter((word) => TITLE_CASE_RE.test(word)).length > words.length / 2) return [];
  const names: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const raw = words[i]!;
    const folded = foldText(raw);
    if (TEMPORAL_NAMES.has(folded)) continue;
    const known = knownPersonNames?.has(folded) === true;
    const proper = i > 0 && PROPER_NAME_RE.test(raw);
    if (!known && !proper) continue;
    // A lowercase word in a label can just be a topic ("service", "office").
    // Search those chats too, but only require name evidence for real given names.
    if (
      inflectionForms(folded).some(isFirstName) ||
      (proper && (known || (!knownPersonNames?.size && NAME_PREPOSITIONS.has(foldText(words[i - 1]!)))))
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
  knownPersonNames?: ReadonlySet<string>,
  terms = query,
  settings?: Pick<RecallSettings, "model" | "meaningOnlyMinSimilarity">
): HybridHit[] {
  const tokens = contentTokens(terms);
  const evidenceNames = extractEvidenceNames(query, knownPersonNames);
  if (tokens.length < 2 && evidenceNames.length === 0) return [...hits];

  const evidenceForms = evidenceNames.map((name) =>
    inflectionForms(name).flatMap((form) => (knownPersonNames?.has(name) ? [form, ...diminutivesOf(form)] : [form]))
  );
  const tokenInfos = tokens.length >= 2 ? tokens.map((token) => ({ token, forms: searchWordForms(token) })) : null;
  // First-person questions supply an authorship hint without excluding
  // a reply by the other person. Explicit sender filters still take priority.
  const asksAboutOwnWords =
    /\b(?:did i|have i|i said|i told|i asked|i-am spus|i-am zis|am spus eu|am zis eu|j.ai dit)\b/.test(foldText(query));
  const foldedQuery = foldText(query);
  const signal = answerSignals(query);
  // In a short noun phrase ("the document about ...", "factura cu ..."),
  // prefer the requested item over messages repeating just its modifiers.
  const head = /^(?:(?:the|un|o|le|la) )?([a-z]{4,}) (?:cu|despre|about|with|pour|avec)\b/.exec(foldedQuery)?.[1];
  const subject = head && !QUERY_STOPWORDS.has(head) ? searchWordForms(head) : [];
  const wantsPhoto =
    /\b(?:poza|poze|pozele|screenshot|captura|fotografie|fotografia|photo|picture|image|imagine|imaginea)\b/.test(
      foldedQuery
    );
  const wantsVoice =
    /\b(?:(?:mesaj(?:ul|ului|e|ele)?|nota|messages?|notes?) (?:vocal[ae]?|audio)|(?:o|pe|in|din|prin) vocal[ae]?|(?:voice|audio) (?:note|message|recording|memo)|voicemail|transcript|transcrierea?)\b/.test(
      foldedQuery
    );
  const wantsGroup =
    /\b(?:(?:pe|in|din|de pe) grup(?:ul)?|(?:in|from|on) (?:the |our |a )?group|(?:dans|sur) le groupe)\b/.test(
      foldedQuery
    );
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
    if (hit.translationOnly && (hit.similarity ?? 0) < (settings?.meaningOnlyMinSimilarity ?? Infinity)) {
      // Neither a display name nor the same word in a second language
      // corroborates a single translation in a longer question.
      const visible = new Set(splitFoldedWords(foldedBody));
      if (
        !tokenInfos.some((info) => info.token !== hit.translationOnly && info.forms.some((form) => visible.has(form)))
      )
        continue;
    }
    const raw = messageBodyText(hit.message);
    const own = foldText(raw);
    const ownWords = new Set(splitFoldedWords(own));
    let topical = 0;
    for (const { token, forms } of tokenInfos) {
      if (token.length < 3 || knownPersonNames?.has(token)) continue;
      const equivalents = family(token);
      if (
        forms.some((form) => ownWords.has(form)) ||
        equivalents?.some(
          (form) =>
            ownWords.has(foldText(form)) || (hit.message.ocrText && form.length >= 4 && own.includes(foldText(form)))
        )
      )
        topical++;
    }
    // Source cues can rerank only existing visible hits. Mentioning an
    // audio message in a text does not make that text a recording.
    const supported = topical > 0 || (hit.similarity ?? 0) >= (settings?.meaningOnlyMinSimilarity ?? Infinity);
    const requestedMedia =
      (wantsPhoto && hit.message.ocrText) ||
      (wantsVoice && (hit.message.type === "voice" || hit.message.type === "audio") && hit.message.transcript?.trim());
    const media = supported && requestedMedia ? 0.022 : 0;
    const group = supported && wantsGroup && hit.message.chatJid.endsWith("@g.us") ? 0.012 : 0;
    const authorship = asksAboutOwnWords && hit.message.fromMe ? 0.012 : 0;
    const cue = topical > 0 ? (signal?.(own, raw) ?? 0) : 0;
    const focus = topical >= 2 && subject.some((form) => ownWords.has(form)) ? 0.018 : 0;
    const value = 0.02 * Math.min(2, cue);
    const length = lengthWeight(raw.length);
    // Keep an independent strong semantic result competitive with a
    // keyword match. Very long text needs stronger support than a reply.
    const semantic =
      settings?.model === "bge-m3" && hit.semanticRank !== null && hit.similarity !== null
        ? Math.min(0.064, Math.max(0, (hit.similarity - 0.4) * 0.16))
        : 0;
    const rank =
      Math.max(
        semantic,
        (hit.score + 0.008 * (matched / tokenInfos.length) + Math.min(0.032, topical * 0.009) + value) * length
      ) +
      media +
      group +
      authorship +
      focus;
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
  noCatchup: NoCatchupChats | null,
  people: PrivatePeople | null = null
): { chats: string[]; strippedQuery: string; names: ReadonlySet<string> } | null {
  const words = questionParts(query);
  if (words.length < 2) return null;
  // Title Case formatting (excluding ALL-CAPS acronyms like UK, DSV) is not a person signal.
  if (words.filter((word) => TITLE_CASE_RE.test(word)).length > words.length / 2) return null;
  const candidates = words
    .filter((word) => /^\p{L}{3,}$/u.test(word) && !/^\p{Lu}+$/u.test(word))
    .map(foldText)
    .filter((word) => !TEMPORAL_NAMES.has(word) && !QUERY_STOPWORDS.has(word));
  if (candidates.length === 0) return null;

  const { wordIndex } = getPersonBoostIndex(db, identity);
  if (wordIndex.size === 0) return null;

  const matchedChatJids = new Set<string>();
  const matchedNames = new Set<string>();

  for (const cand of new Set(candidates)) {
    const forms = inflectionForms(cand);
    const wanted = new Set<string>(forms);
    for (const form of forms) for (const related of diminutivesOf(form)) wanted.add(related);
    const chatsForWord = new Set<string>();
    for (const w of wanted) {
      const list = wordIndex.get(w);
      if (list === undefined) continue;
      for (const entry of list) {
        if (noCatchup?.chatIds.has(entry.id) || people?.names(entry.jid)) continue;
        chatsForWord.add(entry.jid);
        if (chatsForWord.size > MAX_PERSON_BOOST_CHATS) break;
      }
    }
    if (chatsForWord.size >= 1 && chatsForWord.size <= MAX_PERSON_BOOST_CHATS) {
      for (const jid of chatsForWord) matchedChatJids.add(jid);
      matchedNames.add(cand);
    }
  }

  if (matchedChatJids.size === 0 || matchedChatJids.size > MAX_PERSON_BOOST_CHATS) return null;

  const strippedQuery = simplifyQuestion(query, matchedNames, true);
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
    return [
      {
        anchor_id: anchor.sid,
        messages: render(stored),
        ...(after.length === 0 ? {} : { later: render(after) }),
        bounded: true as const,
      },
    ];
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

const revision =
  /\b(?:rectific\w*|corect\w*|schimbare|schimbat|renunt\w*|anulat\w*|amanat\w*|in locul|in loc de|mutat|ramanem|update|correction|instead|changed|cancelled|rescheduled|report[eé]|prolonge|annule|au lieu)\b/;
const asksForUpdate =
  /\b(?:final|pana la urma|dupa|ramas|acum|ultima|noua|latest|after|finally|settle|dernier|derniere|apres|maintenant)\b/;

/** Only an immediate answer or a correction grounded in the same subject.
 * Call with a visibility-filtered, date-bounded direct conversation. */
export function followUp(
  query: string,
  first: StoredMessage,
  window: readonly StoredMessage[]
): StoredMessage | undefined {
  const next = window.find((m) => m.id > first.id && m.ts > first.ts);
  if (
    !next ||
    next.chatJid !== first.chatJid ||
    next.ts - first.ts > 300_000 ||
    next.type !== "text" ||
    !next.text?.trim() ||
    next.text.trim().endsWith("?")
  )
    return;
  if (query.includes("?") && first.text?.includes("?") && next.fromMe !== first.fromMe) return next;
  if (!asksForUpdate.test(foldText(query)) || !revision.test(foldText(next.text))) return;
  const earlier = subjectStems(first, true);
  for (const stem of subjectStems(next, true)) if (earlier.has(stem)) return next;
  return;
}
