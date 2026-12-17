/**
 * How the user writes, from their own messages: what a draft needs to sound
 * like them (F2-3, the draft context). Deterministic counts over the words,
 * no model: the language by its function words (not by diacritics — most
 * people write Romanian without them), diacritics, the form of address (tu or
 * dumneavoastră), length, emoji, and how a message starts and ends.
 */

export interface StyleStats {
  basis: { own_messages: number; days: number; scope: "chat" | "account" };
  language: "ro" | "en" | "other";
  /** How many of the user's longer Romanian messages carry diacritics: unknown without one long enough to tell, none for other languages. */
  diacritics: "none" | "some" | "most" | "unknown";
  address: "tu" | "dumneavoastra" | "unknown";
  length_chars: { p50: number; p90: number };
  /** Share of messages with at least one emoji, 0..1. */
  emoji_rate: number;
  /** Share of messages whose first letter is a capital, 0..1. */
  starts_capital: number;
  /** Share of messages that end in . ! ? or …, emoji and spaces aside, 0..1. */
  ends_punct: number;
}

/**
 * Words only Romanian uses this often, folded. Words both languages share
 * ("am", "in", "a") count for neither. "salut" sits beside "buna" because a
 * short draft is often nothing but a greeting and the words after it: without
 * it, "Salut John, întârzii 10 minute" has no language at all.
 */
const RO_WORDS = new Set(
  (
    "si sa ca nu de la pe cu este sunt ce cum unde cand mai dar sau ma te il ne un pentru din iti imi eu tu el ea noi voi asta " +
    "aici acum doar foarte deja inca daca care fost poti pot vreau stiu bine multumesc mersi azi maine ai e vin trebuie niste " +
    "lui meu mea tau ta vad zic hai bun buna salut acasa ajung va timp aveti puteti sunteti doriti stiti vreti veniti esti vrei stii " +
    "vii faci zici crezi dumneavoastra dvs multumim"
  ).split(" ")
);
const EN_WORDS = new Set(
  (
    "the and to you is are it of that for on with what how when where will can just not do dont yes but or me my your we be " +
    "have this was i so if at get got know see thanks thank please im its ill good there they would could should"
  ).split(" ")
);
/** Romanian clitics joined by a hyphen: "s-a", "mi-a", "i-am", "ți-am". */
const RO_CLITIC = /^(?:s|m|t|l|i|n|v|ne|mi|ti|si|le|ma|te|v-am|ne-am)-\p{L}+$/u;

const RO_DIACRITICS = /[ăâîșşțţĂÂÎȘŞȚŢ]/u;
/** How many letters a message needs before its lack of diacritics says anything. */
const DIACRITIC_MIN_LETTERS = 15;
/**
 * Words written with a diacritic in Romanian, folded: a draft without
 * diacritics lacks them only when it has one of these ("mâine", "și"); "ne
 * vedem la birou" needs none. A clitic counts by its first part ("ți-am").
 */
const NEEDS_DIACRITICS = new Set(
  (
    "si sa ca in intr dintr intr-o intr-un iti imi isi ti cand cat cata cate cati dupa pana maine poimaine alaltaieri asa inca " +
    "fara tau tai lasa acasa buna multumesc multumim poti stiu stii stie stim stiti esti ati sunteti aveti puteti vreti veniti " +
    "spuneti trimiteti ma vad vazut facut intreb intrebat intalnire intarzii intarziere incerc inteleg astept asteptam sedinta " +
    "saptamana sambata duminica marti sase sapte doua masina scoala gradinita impreuna niciodata odata atata placere placut " +
    "parere pret adica cateva catre mancare mananc sotia sotul matusa"
  ).split(" ")
);

/** Second person address; "doamna" and "domnule" name someone as often as they address the reader, so they do not count. */
const FORMAL = new Set(["dumneavoastra", "dvs", "dvs.", "dv", "dumneata"]);
/** Second person plural verbs: formal address in a one-to-one chat, unless the message speaks to several people. */
const FORMAL_VERBS = new Set(["aveti", "puteti", "sunteti", "doriti", "stiti", "vreti", "veniti", "trimiteti", "spuneti", "ati"]);
/** Words that make a plural verb plural, not formal: "ați ajuns amândoi?". */
const SEVERAL_READERS = new Set(["amandoi", "amandoua", "voi", "voua", "vostru", "voastra", "vostri", "voastre", "toti", "toate", "tuturor"]);
const INFORMAL = new Set(["tu", "te", "iti", "ti", "tine", "ta", "tau", "tale", "esti", "poti", "vrei", "stii", "vii", "faci", "zici", "crezi", "hai", "ai"]);
const MIN_ADDRESS_MESSAGES = 2;

const EMOJI = /\p{Extended_Pictographic}/u;
/** Spaces, emoji, and the joiner and variation selector that build emoji sequences, at the end of a message. */
const TRAILING_DECORATION = /(?:\s|\p{Extended_Pictographic}|\u200d|\ufe0f)+$/u;
const COMBINING_MARKS = /\p{M}+/gu;
const WORD_SPLIT = /[^\p{L}\p{N}-]+/u;
const TRIM_HYPHENS = /^-+|-+$/g;
const FIRST_LETTER = /\p{L}/u;
const ANY_LETTER = /\p{L}/gu;
const ENDS_PUNCT = /[.!?…]$/;
const QUOTED_SPEECH = /„[^”"]*[”"]|“[^”]*”|"[^"]*"|«[^»]*»/gu;
const REPORTED_SPEECH = /\b(?:zis|zice|spus|spune|scris|scrie|[îi]ntrebat|[îi]ntreab[ăa]|r[ăa]spuns|said|says|wrote|writes|asked|told)\s*:/iu;

function isAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

/** Case- and diacritic-free, the way the tables above are spelled. */
function fold(text: string): string {
  if (isAscii(text)) return text.toLowerCase();
  return text.normalize("NFD").replace(COMBINING_MARKS, "").toLowerCase();
}

/** Visits each folded word token without allocating an intermediate array on ASCII text. */
function forEachWord(text: string, ascii: boolean, visit: (token: string) => void): void {
  if (ascii) {
    const lower = text.toLowerCase();
    const len = lower.length;
    let i = 0;
    while (i < len) {
      let c = lower.charCodeAt(i);
      while (i < len && !((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) {
        i++;
        if (i < len) c = lower.charCodeAt(i);
      }
      if (i >= len) break;
      let start = i;
      while (i < len) {
        c = lower.charCodeAt(i);
        if (!((c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45)) break;
        i++;
      }
      let end = i;
      while (start < end && lower.charCodeAt(start) === 45) start++;
      while (end > start && lower.charCodeAt(end - 1) === 45) end--;
      if (end > start) visit(lower.slice(start, end));
    }
    return;
  }
  const parts = fold(text).split(WORD_SPLIT);
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!;
    if (raw === "") continue;
    const token = raw.charCodeAt(0) === 45 || raw.charCodeAt(raw.length - 1) === 45 ? raw.replace(TRIM_HYPHENS, "") : raw;
    if (token !== "") visit(token);
  }
}

function codePointLength(text: string, ascii: boolean): number {
  if (ascii) return text.length;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

function hasMinLetters(text: string, min: number): boolean {
  if (isAscii(text)) {
    let n = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
        if (++n >= min) return true;
      }
    }
    return false;
  }
  ANY_LETTER.lastIndex = 0;
  let n = 0;
  while (ANY_LETTER.exec(text) !== null) {
    if (++n >= min) return true;
  }
  return false;
}

function endsWithPunct(text: string, ascii: boolean): boolean {
  if (text.length === 0) return false;
  const last = text.charCodeAt(text.length - 1);
  if (last === 46 || last === 33 || last === 63 || last === 8230) return true;
  if (ascii) return false;
  return ENDS_PUNCT.test(text.replace(TRAILING_DECORATION, ""));
}

function isRoWord(token: string): boolean {
  return RO_WORDS.has(token) || (token.includes("-") && RO_CLITIC.test(token));
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]!;
}

const rate = (count: number, total: number): number => (total === 0 ? 0 : Math.round((count / total) * 100) / 100);

/**
 * Language-only classifier for a single message: applies the same quoted and
 * reported-speech stripping and function-word tables as `messageStyle()`,
 * skipping length, emoji, capitalization, punctuation, diacritics and address.
 */
export function detectMessageLanguage(text: string): MessageStyle["language"] {
  const trimmed = text.trim();
  if (trimmed === "") return "other";
  const own = ownWords(trimmed);
  let roHits = 0;
  let enHits = 0;
  forEachWord(own, isAscii(own), (token) => {
    if (isRoWord(token)) roHits++;
    else if (EN_WORDS.has(token)) enHits++;
  });
  return roHits > enHits ? "ro" : enHits > roHits ? "en" : "other";
}

/**
 * The style of `texts` — the user's own messages, newest first or in any
 * order. `oneToOne` makes plural verbs count as formal address, which in a
 * group they are not.
 */
export function styleOf(texts: readonly string[], basis: StyleStats["basis"], options: { oneToOne?: boolean } = {}): StyleStats {
  const oneToOne = options.oneToOne === true;
  let total = 0;
  let ro = 0;
  let en = 0;
  const romanian: string[] = [];
  let formal = 0;
  let informal = 0;
  let emoji = 0;
  let lettered = 0;
  let capital = 0;
  let punct = 0;
  const lengths: number[] = [];
  for (let i = 0; i < texts.length; i++) {
    const text = texts[i]!.trim();
    if (text === "") continue;
    total++;
    const ascii = isAscii(text);
    let roHits = 0;
    let enHits = 0;
    let hasFormal = false;
    let hasFormalVerb = false;
    let hasSeveral = false;
    let hasInformal = false;
    forEachWord(text, ascii, (token) => {
      if (isRoWord(token)) roHits++;
      else if (EN_WORDS.has(token)) enHits++;
      if (!hasFormal && FORMAL.has(token)) hasFormal = true;
      if (oneToOne && !hasFormalVerb && FORMAL_VERBS.has(token)) hasFormalVerb = true;
      if (oneToOne && !hasSeveral && SEVERAL_READERS.has(token)) hasSeveral = true;
      if (!hasInformal && INFORMAL.has(token)) hasInformal = true;
    });
    if (roHits > enHits) {
      ro++;
      romanian.push(text);
      if (hasFormal || (oneToOne && !hasSeveral && hasFormalVerb)) formal++;
      else if (hasInformal) informal++;
    } else if (enHits > roHits) {
      en++;
    }
    lengths.push(codePointLength(text, ascii));
    if (!ascii && EMOJI.test(text)) emoji++;
    if (ascii) {
      for (let j = 0; j < text.length; j++) {
        const c = text.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
          lettered++;
          if (c <= 90) capital++;
          break;
        }
      }
    } else {
      const letter = FIRST_LETTER.exec(text);
      if (letter !== null) {
        lettered++;
        const ch = letter[0];
        if (ch !== ch.toLowerCase() && ch === ch.toUpperCase()) capital++;
      }
    }
    if (endsWithPunct(text, ascii)) punct++;
  }
  const classified = ro + en;
  const language: StyleStats["language"] = classified === 0 ? "other" : ro / classified >= 0.6 ? "ro" : en / classified >= 0.6 ? "en" : "other";

  let diacritics: StyleStats["diacritics"] = "none";
  if (language === "ro") {
    let longCount = 0;
    let withDiacritics = 0;
    for (let i = 0; i < romanian.length; i++) {
      const text = romanian[i]!;
      if (!hasMinLetters(text, DIACRITIC_MIN_LETTERS)) continue;
      longCount++;
      if (!isAscii(text) && RO_DIACRITICS.test(text)) withDiacritics++;
    }
    if (longCount === 0) {
      diacritics = "unknown";
    } else {
      const share = withDiacritics / longCount;
      diacritics = share >= 0.6 ? "most" : share >= 0.1 ? "some" : "none";
    }
  }

  let address: StyleStats["address"] = "unknown";
  if (language === "ro") {
    if (formal >= MIN_ADDRESS_MESSAGES && formal >= informal) address = "dumneavoastra";
    else if (informal >= MIN_ADDRESS_MESSAGES && informal > formal) address = "tu";
  }

  lengths.sort((a, b) => a - b);
  return {
    basis,
    language,
    diacritics,
    address,
    length_chars: { p50: percentile(lengths, 0.5), p90: percentile(lengths, 0.9) },
    emoji_rate: rate(emoji, total),
    starts_capital: rate(capital, lettered),
    ends_punct: rate(punct, total),
  };
}

/** Quoted words ("…", „…”, «…») and what follows "a zis:" or "said:" are someone else's, not the draft's style. */
function ownWords(text: string): string {
  const unquoted = text.replace(QUOTED_SPEECH, " ");
  const reported = REPORTED_SPEECH.exec(unquoted);
  return reported === null ? unquoted : unquoted.slice(0, reported.index + reported[0].length);
}

/** What one message says about its own style: a draft, read with the tables styleOf reads the user's messages with. */
export interface MessageStyle {
  language: "ro" | "en" | "other";
  /**
   * Romanian only: true when it carries diacritics, false when it has words
   * that need them and none do ("maine", "si"), null otherwise.
   */
  diacritics: boolean | null;
  /** The form of address it uses; null when it names none, or is not Romanian. */
  address: "tu" | "dumneavoastra" | null;
  /** Characters, emoji counting one each. */
  chars: number;
}

/**
 * The style of a single message, for comparing a draft with StyleStats:
 * language by function words, diacritics by the words that need them, and the
 * form of address by the same markers (plural verbs count as formal only
 * `oneToOne`, and not when speaking to several). What it quotes is left out.
 */
export function messageStyle(text: string, options: { oneToOne?: boolean } = {}): MessageStyle {
  const trimmed = text.trim();
  const oneToOne = options.oneToOne === true;
  const own = ownWords(trimmed);
  const ownAscii = isAscii(own);
  let roHits = 0;
  let enHits = 0;
  let hasFormal = false;
  let hasFormalVerb = false;
  let hasSeveral = false;
  let hasInformal = false;
  let needsDiacriticWord = false;
  forEachWord(own, ownAscii, (token) => {
    if (isRoWord(token)) roHits++;
    else if (EN_WORDS.has(token)) enHits++;
    if (!hasFormal && FORMAL.has(token)) hasFormal = true;
    if (oneToOne && !hasFormalVerb && FORMAL_VERBS.has(token)) hasFormalVerb = true;
    if (oneToOne && !hasSeveral && SEVERAL_READERS.has(token)) hasSeveral = true;
    if (!hasInformal && INFORMAL.has(token)) hasInformal = true;
    if (!needsDiacriticWord) {
      if (NEEDS_DIACRITICS.has(token)) {
        needsDiacriticWord = true;
      } else {
        const dash = token.indexOf("-");
        if (dash > 0 && NEEDS_DIACRITICS.has(token.slice(0, dash))) needsDiacriticWord = true;
      }
    }
  });
  const language: MessageStyle["language"] = roHits > enHits ? "ro" : enHits > roHits ? "en" : "other";
  let diacritics: boolean | null = null;
  let address: MessageStyle["address"] = null;
  if (language === "ro") {
    if (!ownAscii && RO_DIACRITICS.test(own)) diacritics = true;
    else if (needsDiacriticWord) diacritics = false;
    address = hasFormal || (oneToOne && !hasSeveral && hasFormalVerb) ? "dumneavoastra" : hasInformal ? "tu" : null;
  }
  return { language, diacritics, address, chars: codePointLength(trimmed, isAscii(trimmed)) };
}
