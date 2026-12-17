/**
 * Whether a message's words ask something of the user: the judgment
 * the service's getUnanswered and catch_up's `waiting` share, so the two lists never
 * disagree about who is waiting. Pure: it reads words, never a protobuf.
 */

/** Not inside a longer word, on either side: `\b` does not know ă, â, î, ș and ț are letters. */
const START = String.raw`(?<![\p{L}\p{N}])`;
const END = String.raw`(?![\p{L}\p{N}])`;

/**
 * Words that ask something of the user wherever they stand, when the message
 * has no question mark. "Sună bine" is a verdict, not "call me"; "don't need"
 * asks for nothing.
 */
const REQUEST = new RegExp(
  String.raw`${START}(?:te rog|v[ăa] rog|po[țt]i|pute[țt]i|ai putea|a[țt]i putea|trimite|trimi[țt]i|sun[ăa](?!\s+(?:bine|ok|okay|super|perfect|grozav|interesant|ciudat|ca)${END})|spune-mi|zi-mi|confirm[ăai]?|urgent|please|can you|could you|would you|send me|let me know|(?<!(?:${START}not|${START}no|n['’]t)\s)need)${END}`,
  "iu"
);

/**
 * Question words ask only when they open a sentence, after at most a
 * connective: "când ajungi" and "and where are you" ask, "nu știu când vin"
 * and "I'm not sure when I will get it" do not.
 */
const QUESTION = new RegExp(
  String.raw`(?:^|[.!;:\n"“„])\s*(?:(?:[șs]i|dar|iar|ok|bun|and|but|so)[\s,]+)?(?:c[âa]nd|c[âa]t|unde|when|where|how much)${END}`,
  "iu"
);

const URL_RE = /https?:\/\/\S+/g;
const URL_TEST_RE = /https?:\/\//i;
const COMBINING_MARKS_RE = /\p{M}/gu;
const AUTO_KEYWORD = String.raw`(?:pin|otp|awb|tracking(?: number)?|verification code|security code|cod(?:ul)?(?: tau)?(?: de)? (?:verificare|autentificare|securitate))`;
const AUTO_IDENT_PART = String.raw`(?:\d{4,}|[a-z]*\d[a-z\d]{7,})`;
const AUTO_CODE_RE = new RegExp(
  String.raw`\b(?:${AUTO_KEYWORD}\b[\s:#-]{0,4}(?:(?:is|este|e)\s+)?${AUTO_IDENT_PART}|${AUTO_IDENT_PART}\b[\s:#-]{0,4}(?:(?:is|este|e)\s+)?(?:your\s+)?${AUTO_KEYWORD})\b`
);
const AUTO_DELIVERY_RE = /\b(?:colet(?:ul)?|livrare|curier|parcel|delivery|shipment)\b/;
const AUTO_ID_RE = /\b\d{4,}\b|\b[A-Z]*\d[A-Z\d]{7,}\b/i;
const CLOSES_DEFERRAL_RE = /\bcand (?:o sa |voi )?am ocazia\s*,?\s*/g;
const CLOSES_BODY_RE =
  /\b(?:cand (?:o sa |voi )?am ocazia|te contactez|te anunt|revin eu|nu mai (?:e nevoie|trebuie)|i(?:['’]ll| will) (?:contact you|get back to you|let you know)|no longer needed|never mind|all sorted)\b/;
const CLOSES_END_RE =
  /(?:^|[.!\n]\s*)(?:until next time|talk soon|see you soon|goodbye|bye|pe curand|ne auzim|la revedere|pa|o zi buna|seara frumoasa)(?:[\s.!…,]|❤️?|👋)*$/u;

function stripAccentsLower(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 128) return text.normalize("NFD").replace(COMBINING_MARKS_RE, "").toLowerCase();
  }
  return text.toLowerCase();
}

/** A question mark, a request word or a sentence opened by a question word, once links are taken out: a link's query string is not a question. */
export function wordsAsk(text: string): boolean {
  if (!asksByWords(text)) return false;
  return !automatedNotification(text);
}

function asksByWords(text: string): boolean {
  const words = text.includes("http") ? text.replace(URL_RE, "") : text;
  return words.includes("?") || REQUEST.test(words) || QUESTION.test(words);
}

function automatedNotification(text: string): boolean {
  if (!AUTO_ID_RE.test(text)) return false;
  const words = stripAccentsLower(text);
  return AUTO_CODE_RE.test(words) || (URL_TEST_RE.test(text) && AUTO_DELIVERY_RE.test(words));
}

export function closesAsk(text: string): boolean {
  const words = stripAccentsLower(text);
  const withoutDeferral = words.includes("ocazia") ? words.replace(CLOSES_DEFERRAL_RE, "") : words;
  if (asksByWords(withoutDeferral)) return false;
  return CLOSES_BODY_RE.test(words) || CLOSES_END_RE.test(words.trim());
}

/**
 * A message that asks: never a call; a voice note nobody transcribed yet is
 * an ask until proven otherwise; anything else by its words (a voice note's
 * transcript included).
 */
export function readsAsAsk(message: { type: string; text: string; transcript: string | null }): boolean {
  if (message.type === "call") return false;
  if (message.type === "voice" && message.transcript === null) return true;
  return wordsAsk(message.transcript === null ? message.text : `${message.text} "${message.transcript}"`);
}
