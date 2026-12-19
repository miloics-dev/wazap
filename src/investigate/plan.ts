import { inflectionForms, isFirstName } from "../db/names.js";
import { foldText } from "../db/fold.js";

import { family } from "../search-vocabulary.js";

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
  const keywords = [...new Set(terms(query))];
  const cue = /(?:^|\s)(?:zis|spus|zicea|spunea|scris|cu|lui|from|with|by)\s+(\p{L}{3,30})\b/iu.exec(query)?.[1];
  const name =
    person ??
    keywords.find((term) => !family(term) && inflectionForms(foldText(term)).some(isFirstName)) ??
    keywords.find((term) => term === cue && !family(term)) ??
    keywords.find(
      (term) =>
        title.test(term) &&
        !family(term) &&
        (!query.startsWith(term) ||
          keywords.length === 1 ||
          /^(?:a |mi-|said |told |hat )/i.test(query.slice(term.length).trimStart()))
    );
  const topics = keywords.filter((term) => term !== name);
  topics.sort(
    (a, b) =>
      Number(code.test(b)) - Number(code.test(a)) || Number(!!family(b)) - Number(!!family(a)) || b.length - a.length
  );
  // Keep the user's quoted phrase, proper nouns (including place names
  // mistaken for people) and last keyword ahead of generic question words.
  const quotedPart = /["„“«]([^"“”»]{1,100})["“”»]/u.exec(query)?.[1]?.trim();
  const labels = [
    ...dateOptions(query),
    ...keywords.filter((t) => t !== person && (/^\p{Lu}/u.test(t) || code.test(t))),
  ];
  const originals = [
    ...new Set(
      [query, quotedPart, ...labels, topics[0], keywords.at(-1), ...topics, ...(!person ? [name] : [])].filter(
        (term): term is string => !!term && (term !== person || term === query)
      )
    ),
  ].slice(0, 7);
  const used = new Set(originals.map(foldText));
  const alternatives = topics
    .map(family)
    .filter((forms) => forms !== undefined)
    .map(([first, second, third, ...others]) =>
      [second!, third!, first!, ...others].filter((form) => !used.has(foldText(form)))
    );
  const translated = new Set<string>();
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

// Count a concept once even when several synonyms occur together.
export function relevance(query: string) {
  const concepts = [...new Set(terms(query).map((term) => family(term) ?? foldText(term)))];
  return (text: string) => {
    const words = new Set(terms(text).map((term) => family(term) ?? foldText(term)));
    return concepts.filter((c) => words.has(c)).length;
  };
}
