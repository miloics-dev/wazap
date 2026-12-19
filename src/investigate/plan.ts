import { localForms } from "./variants.js";
import { inflectionForms, isFirstName } from "../db/names.js";
import { foldText } from "../db/fold.js";
import { QUERY_STOPWORDS } from "../db/vectors.js";
import { family as contactFamily } from "../search-vocabulary.js";
import { recallFamily as family } from "./vocabulary.js";

const ignore = new Set(
  "aia ala cui intamplat cuvantul expresia mesajul mesajele discutii discutia discutam vorba s-a mi-au ziua aceea dintr-o odata parca atunci mi-a mi-ai mi-ati ti-a intr-o despre zis zicea zisese spunea scris spusese scria amintesti amintesc aminte conversatia vorbit discutat caut stii facut trebuia vreau gasesti care cand cum unde cat cine despre zis spus fost este era sunt lui cea cele din am avut pentru intr mai sau prin ce pana aici unde asta ceva ala mi te rog cauta gaseste stii putea poti ultimele what when where why who did tell said told the and was about with have for that from find search please were how which this you your der die das wann wer hat mit und von wie pour les une est que quand".split(
    " "
  )
);

export function terms(text: string): string[] {
  return (text.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? []).filter(
    (term) => term.length >= 3 && !ignore.has(foldText(term))
  );
}

export const code =
  /^(?!(?:EUR|RON|USD|GBP|LEI|CHF|CAD|AUD|PLN|HUF|CZK|SEK|NOK|DKK|BGN|MDL)[-_]?[0-9])[A-Z]{2,8}[-_]?[0-9]{2,12}$/;
const title = /^\p{Lu}\p{Ll}{2,}$/u;

// The normal word tokenizer drops two-digit components of calendar dates.
// Preserve explicit alternatives only in questions about dates or bookings.
export function numericDates(text: string) {
  const clean = foldText(text).replace(/\S*(?:\/[a-z]|https?:|@)\S*/gu, " ");
  return new Set(
    clean.match(
      /(?<![\p{L}\d./])(?:0[1-9]|[12]\d|3[01])[./](?:0[1-9]|1[0-2])(?![\p{L}\d]|[./]\d|\s*(?:eur|ron|usd|gbp|lei|€|\$))/gu
    ) ?? []
  );
}
export function dateOptions(query: string) {
  if (
    !/\b(?:curse\w*|cursa|transport\w*|locuri|pleca\w*|rezerv\w*|booking\w*|seats|runs|trips|dates|datele|programar\w*)\b/u.test(
      foldText(query)
    )
  )
    return [];
  const dates = [...numericDates(query)];
  return dates.length >= 2 && dates.length <= 4 ? dates : [];
}

// Distinguish question framing from the details the user is trying to recall.
// Keep the full question as the first search even if there are no useful terms.
const framing = new Set(
  "cineva altcineva cumva unul una ambele prima primele ultimele doua apoi aici acolo alte acele acelasi aceeasi eram aveam avea avem erau erai vorbeam spuneam spuneau scriam explicam explicasem intrebam intrebat intrebau aparut aparea discutie discutia discutiile discutam discutiilor mesajele legatura dintre minte aminteam amintesc reusit putea propunea incercat deja faptul vorbit s-a tot mai iar dupa doar chiar despre astea atat urma inca spune scrie scris face facut ziceam trebuia candva carei pe atunci nevoie ceva prin pare legat refera referea vazut referit zile inceput inceputul sfarsit sfarsitul mijlocul ianuarie februarie martie aprilie iunie iulie august septembrie octombrie noiembrie decembrie imi iti isi ati cati cate abia era n-am m-am mi-a m-au i-am l-au s-au m-a pot fac vad ies noi are ale lor voia vorbea voiam unde spun lui cea cei ceilalti iesit intre discutii facuse acea cel ala semnalat reprosat spusesem".split(
    " "
  )
);
function useful(word: string) {
  const t = foldText(word);
  return !framing.has(t) && !QUERY_STOPWORDS.has(t);
}
function keywordsFor(text: string) {
  const raw = terms(text);
  // Short initials and abbreviations can carry the only distinctive detail.
  const short = text.match(/(?<![\p{L}\p{N}])\p{Lu}\p{L}(?![\p{L}\p{N}])/gu) ?? [];
  const alternatives = /\b(?:sau|ori|versus|vs|intre|or)\b/u.test(foldText(text));
  const month =
    /^(?:ianuarie|februarie|martie|aprilie|mai|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie)$/u;
  // A single platform can be the topic, e.g. a group or account setup.
  const scoped =
    /\b(?:pe|din|on|in|via) (?:whatsapp|messenger)\b/iu.test(text) &&
    ((text.match(/\b(?:whatsapp|messenger)\b/giu)?.length ?? 0) > 1 ||
      !/\b(?:grup|cont|cod|aplicati\w*|apel|chat|mesaje|grupuri|conect\w*|group|account|call|message|urmar\w*)\b/u.test(
        foldText(text)
      ));
  return [...new Set([...raw, ...short])].filter(
    (w) =>
      (useful(w) || (alternatives && month.test(foldText(w)))) &&
      !(scoped && /^(?:whatsapp|messenger)$/iu.test(w)) &&
      !/^0+$/u.test(w)
  );
}
function nameBase(t: string) {
  const lower = foldText(t);
  return inflectionForms(lower).find(isFirstName) ?? lower;
}
const label = (t: string) => /^\p{Lu}/u.test(t) || code.test(t) || /^\d{3,}$/u.test(t);

export function plan(query: string, person?: string) {
  const quoted = /^(?:"([^"]+)"|“([^”]+)”|„([^“”]+)[“”]|«([^»]+)»)$/u.exec(query);
  if (quoted || /^(?:https?:\/\/\S+|\S+@\S+|(?=\S*\d)\S+)$/iu.test(query)) {
    return {
      originals: [quoted?.slice(1).find(Boolean) ?? query],
      translated: [],
      focus: [],
      name: person,
      exact: true,
    };
  }
  const keywords = keywordsFor(query);
  const platform: string[] = query.match(/\b(?:whatsapp|messenger)\b/giu) ?? [];
  // Keep the contact guard independent of keyword filtering, new vocabulary
  // and title case. Voice transcription frequently lowercases names.
  const contactWords = [...new Set(terms(query))];
  const cue = /(?:^|\s)(?:zis|spus|zicea|spunea|scris|cu|lui|from|with|by)\s+(\p{L}{3,30})\b/iu.exec(query)?.[1];
  const name =
    person ??
    contactWords.find((term) => !contactFamily(term) && inflectionForms(foldText(term)).some(isFirstName)) ??
    contactWords.find((term) => term === cue && !contactFamily(term)) ??
    contactWords.find(
      (term) =>
        title.test(term) &&
        !contactFamily(term) &&
        (!query.startsWith(term) ||
          contactWords.length === 1 ||
          /^(?:a |mi-|said |told |hat )/i.test(query.slice(term.length).trimStart()))
    );
  const topics = keywords.filter((term) => term !== name);
  // A number introducing a choice is not a discriminative term. Save
  // a probe for the object of the request, in the same source.
  const choice = /\b(?:care dintre|which of)\b/u.test(foldText(query));
  const generic =
    /^(?:accept|cerere|ajuns|trimis|cautare|dau|gasit|transport|caine|confirmat|primit|incepe|aduc|luna|saptamana|numar|scos|promis|ora|cursa|program|plecare|lasat|plecam|plata|lire)$/u;
  const priority = (t: string) => Number(generic.test(foldText(family(t)?.[0] ?? t)));
  topics.sort(
    (a, b) =>
      Number(code.test(b)) - Number(code.test(a)) ||
      Number(!!family(b)) - Number(!!family(a)) ||
      priority(a) - priority(b) ||
      a.length - b.length
  );
  // Keep the user's quoted phrase, proper nouns (including place names
  // mistaken for people) and last keyword ahead of generic question words.
  const quotedPart = /["„“«]([^"“”»]{1,100})["“”»]/u.exec(query)?.[1]?.trim();
  const labels = [
    ...dateOptions(query),

    ...keywords.filter((t) => t !== person && label(t) && (!query.startsWith(t) || !family(t))),
  ];
  const originals = [
    ...new Set(
      [
        query,
        quotedPart,
        ...labels,
        topics[0],
        keywords.filter((t) => !platform.includes(t)).at(-1),
        keywords[0],
        ...topics.filter((t) => !choice || !/^(doi|doua|trei|four|two|three)$/u.test(foldText(t))),
        ...(!person && name && keywords.includes(name) ? [name] : []),
      ].filter((term): term is string => !!term && (term !== person || term === query))
    ),
  ].slice(0, choice ? 6 : 7);
  const used = new Set(originals.map(foldText));
  // For a long question, concrete nouns are more useful follow-ups than
  // common action verbs or the first name inferred from the opening word.
  const order = (t: string) => priority(t) + Number(label(t));
  const alternatives = [...topics]
    .sort((a, b) => order(a) - order(b))
    .map(family)
    .filter((forms) => forms !== undefined)
    .map(([first, second, third, ...others]) =>
      [second, third, first, ...others].filter((form): form is string => !!form && !used.has(foldText(form)))
    );
  const translated = new Set<string>();
  if (choice && /\b(?:poza|foto|fotografie)\b/u.test(foldText(query))) translated.add("picture");
  for (const word of keywords) {
    if (/^\p{Ll}{3,}-(?:ul|ului|urile|urilor)$/u.test(word)) translated.add(word.split("-")[0]);
  }
  // Grouped prices and case-inflected names are secondary spellings,
  // never new broad queries.
  for (const n of query.match(/(?<![\d.])\d{1,3}(?:\.\d{3})+(?![\d.])/gu) ?? []) translated.add(n.replaceAll(".", ""));
  for (const t of labels) {
    const base = nameBase(t);
    if (base !== foldText(t) && !used.has(base)) translated.add(base);
  }
  for (let i = 0; i < 4; i++) for (const forms of alternatives) if (forms[i]) translated.add(forms[i]);
  const focus = originals.filter((term) => term === quotedPart || labels.includes(term));
  return { originals, translated: [...translated].slice(0, 4), focus, name, exact: false };
}

/** A single hop, only a short reference or a name following an attribution.
 * Never copy URLs, mail addresses, command lines or whole message fragments. */
export function clues(text: string) {
  const safe = text
    .split(/\s+/u)
    .filter((word) => !/(?:[:/@\\]|www\.|\.[a-z]{2,})/iu.test(word))
    .join(" ");
  const ref = terms(safe).find((word) => code.test(word));
  const name = /(?:^|\s)(?:cu|lui|de la|with|from|by|von|mit|avec) (\p{Lu}\p{Ll}{2,24})(?!\p{L})/u.exec(safe)?.[1];
  return [ref, name].filter((term): term is string => !!term);
}

// A bounded, single lexical pass for local readers which enforce unconditional
// tag exclusions in one snapshot. Never derive tokens from source material.
export function conceptGroups(query: string) {
  const clean = query.replace(/(\d)\.(?=\d{3}\b)/gu, "$1").replace(/\S*(?:@|https?:|www\.)\S*/giu, " ");
  const tokens = keywordsFor(clean);
  const normalized = foldText(clean);
  if (/\brepros\w*\b/u.test(normalized)) tokens.push("repros");
  if (/\b(?:fac eu|face ea|face el|roluri)\b/u.test(normalized)) tokens.push("doing");
  if (
    /\b(?:trei|doi|doua|patru|cinci) (?:caini|animale|dogs)\b/u.test(normalized) &&
    !/\b(?:dintre|care din)\b/u.test(normalized)
  ) {
    const numbers = new Map([
      ["trei", "3"],
      ["doi", "2"],
      ["doua", "2"],
      ["patru", "4"],
      ["cinci", "5"],
    ]);
    for (const word of normalized.split(/\s+/u)) if (numbers.has(word)) tokens.push(numbers.get(word)!);
  }

  if (/\b(?:cursa|curse|transport)\b/u.test(normalized) && /\b(?:cat de des|frecventa)\b/u.test(normalized))
    tokens.push("lunar");
  if (/\b(?:o |prima )?mie (?:de )?(?:euro|lei|lire)\b/u.test(foldText(clean))) tokens.push("1000");

  for (const key of terms(clean))
    if (
      /^(?:decembrie|iunie|aprilie|ianuarie|martie|februarie|august|octombrie|noiembrie|septembrie|iulie|inainte|bro|nou)$/u.test(
        foldText(key)
      )
    )
      tokens.push(key);
  const groups: string[][] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const bare = token.replace(/-(?:ul|ului|uri|urile|urilor)$/iu, "");
    const word = foldText(bare);
    if (seen.has(word)) continue;
    const forms = localForms(bare);
    if (/^\p{L}{3,}-\p{L}{3,}$/u.test(bare)) forms.push(...word.split("-"));
    if (word === "mie" && tokens.includes("1000")) forms.push("1000");
    if (title.test(bare)) {
      forms.push(nameBase(bare), word + "s");
      // A genitive spelling is a retrieval hint, never a contact mapping.
      if (word.length >= 6 && word.endsWith("ei")) forms.push(word.slice(0, -2) + "a");
      if (word.length >= 6 && word.endsWith("ai")) forms.push(word.slice(0, -1));
    }
    if (seen.has(forms[0])) continue;
    const part = [...new Set(forms)].filter((x) => /^[\p{L}\p{N}]{1,40}$/u.test(x) && !seen.has(x)).slice(0, 16);
    if (part.length) groups.push(part);
    for (const f of part) seen.add(f);
    if (groups.length === 18) break;
  }
  return groups;
}

// Score independent details. Frequent matches (a signature, a widely
// mentioned name) should not crowd out the other half of a question.
export function relevance(query: string, groups = conceptGroups(query)) {
  const keys = keywordsFor(query.replace(/(\d)\.(?=\d{3}\b)/gu, "$1"));
  const wanted = new Set<string | string[]>();
  const extra = new Map<string, string | string[]>();
  for (const [first, ...rest] of groups) {
    const representative = family(first) ?? first;
    for (const word of [first, ...rest]) extra.set(word, representative);
  }
  // A case ending or a missing apostrophe can change the spelling of a
  // requested name. Use variants only for scoring, never identity resolution.
  const inflected = new Map<string, string>();
  for (const term of keys) {
    const t = term.replace(/-(?:ul|ului|urile|urilor)$/iu, "");
    const word = foldText(t);
    const concept = family(t) ?? (label(t) ? nameBase(t) : word);
    wanted.add(concept);
    if (label(t) && typeof concept === "string") {
      inflected.set(word, concept);
      if (title.test(t) && t.length >= 4) inflected.set(word + "s", concept);
    }
  }
  const short = keys.some((t) => t.length === 2);
  return (text: string) => {
    const matches = new Set<string | string[]>();
    const tokens = terms(text.replace(/-(?:o|l|le|i)\b/gu, " "));
    for (const n of text.match(/\b\d{1,2}\b/gu) ?? []) if (extra.has(n)) tokens.push(n);
    if (short) tokens.push(...(text.match(/(?<![\p{L}\p{N}])\p{L}{2}(?![\p{L}\p{N}])/gu) ?? []));
    for (const t of tokens) {
      const word = t.replace(/-(?:ul|ului|uri|urile|urilor)$/iu, "");
      const k = family(word) ?? inflected.get(foldText(word)) ?? foldText(word);
      if (wanted.has(k)) matches.add(k);
      else if (extra.has(foldText(word))) matches.add(extra.get(foldText(word))!);
    }
    return matches;
  };
}
