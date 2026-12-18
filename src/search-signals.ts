import { foldText } from "./db/fold.js";

// A topic and the form an answer takes are different signals. The latter is
// used only with a topic match and never introduces a chat or a sender.
const amount = /(?:\b\d[\d., ]{0,14}\s*(?:de )?(?:lei|ron|euro|eur|gbp|usd|pounds?|dollars?)\b|\d\s*[€$£]|[€$£]\s*\d)/;
const clock = /\b(?:[01]?\d|2[0-3])[:h][0-5]\d\b/;
const refusal =
  /\b(?:nu (?:mai )?(?:pot|poate|putem|merge|vine|accept\w*|vom|se poate)|fara|refuz\w*|anulat\w*|unable|cannot|declined|refused|refuse|can't|ne peut|impossible|annule)\b/;
const question =
  /\b(?:spune mi|spune-mi|spuneti|tell me|as putea|ma (?:poti|puteti) ajuta|daca va rog|te rog|pot (?:sa|sta)|oare|could you|can you|please|pouvez vous)\b/;
const dated =
  /\b(?:azi|astazi|de azi|maine|incepand|incepem|pana la|from|starting|until|depuis|jusqu|today|tomorrow)\b/;
const measure = /\b\d+(?:[.,]\d+)?\s*(?:mg|ml|mcg|g|picaturi|comprimate|tablete|capsule|doze|drops|tablets)\b/;
const frequency =
  /\b(?:[1-9]\s*x\s*(?:pe )?(?:zi|day)|(?:pe|la|in|per) (?:zi|day|[0-9]+ (?:ore|hours))|zilnic|dimineata|seara|daily)\b/;
const percent = /(?:\d\s*%|\b(?:procent|procente|jumate|jumatate|commission|percent|half)\b)/;
const duration =
  /\b(?:1|o|un|una|one|une)\s+(?:singur[a]? )?(?:zi|luna|saptamana|an|day|month|week|year|jour|mois|semaine)\b/;
const list = /\b[A-ZĂÂÎȘȚ]\p{Ll}{2,}\s*(?:,|[șŞs]i|and|et|&)\s*[A-ZĂÂÎȘȚ]\p{Ll}{2,}\b/u;
const discovery = /\b(?:gasit|found|retrouve|trouve)\b/;
const appointment = /\b(?:check[- ]?out|check[- ]?in|log[- ]?in|log[- ]?out|sign[- ]?in|sign[- ]?out)/;
const help =
  /\b(?:(?:sa (?:stau|stam|raman|ramanem|dorm|dormim)|pot (?:sta|ramane|dormi)) (?:la|cu|peste|o noapte)|stay with|put (?:me|us) up|heberger)\b/;

export function answerSignals(query: string) {
  const q = foldText(query);
  const wantsAmount = /\b(?:cat costa|cat am platit|cati bani|ce suma|how much|combien|wie viel|what price)\b/.test(q);
  const wantsTime = /\b(?:ce ora|care (?:este |e )?ora|what time|which hour|quelle heure|um wie viel uhr)\b/.test(q);
  const asksWhy = /\b(?:de ce|why|pourquoi|motivul|reason)\b/.test(q);
  const asksWho =
    /\b(?:care (?:din|dintre|persoane|colegi|oameni|animale|copii|caini|pisici)|cine|who|which (?:ones|people|members|dogs)|qui|quels)\b/.test(
      q
    );
  const asksForRequest = /\b(?:am intrebat|am cerut|rugat|i asked|asked me|solicitat|demande)\b/.test(q);
  const asksForOffer = /\b(?:ofer\w*|promis\w*|offer\w*|comision\w*|commission|procent\w*|recompens\w*)\b/.test(q);
  const wantsRegimen = /\b(?:schema|tratament\w*|dozaj|regimen|treatment|medication|dosage|traitement)\b/.test(q);
  const wantsStay = /\b(?:gazdu\w*|cazare\w*|stay|accommodation|heberg\w*)\b/.test(q);
  const wantsDiscovery = /\b(?:find|found|gasit|pierdut|lost|forgot|left behind|trouve)\b/.test(q);
  const wantsDuration = duration.test(q);
  const wantsCount = /\b(?:how many|cati|cate|combien de)\b/.test(q) && !wantsAmount;
  const wantsSource = /\b(?:where|unde|ou)\b/.test(q) && /\b(?:from|din|de la|de pe|acheter)\b/.test(q);
  const action = q.match(appointment)?.[0].replace(/[ -]/g, "");
  const enabled =
    wantsAmount ||
    wantsTime ||
    asksWhy ||
    asksWho ||
    asksForRequest ||
    asksForOffer ||
    wantsRegimen ||
    wantsStay ||
    wantsDiscovery ||
    wantsDuration ||
    wantsCount ||
    wantsSource ||
    action;
  if (!enabled) return;
  return (body: string, raw: string) => {
    let n = 0;
    if (wantsAmount && amount.test(body)) n++;
    if (wantsCount && /(?:^|\s)\d+(?:[.,]\d+)?\b/.test(body)) n++;
    if (wantsSource && /\b(?:from|de pe|de la|chez|sur)\b/.test(body)) n++;
    if (wantsTime && clock.test(body)) n++;
    if (asksWhy && refusal.test(body))
      n += /\b(?:nu (?:mai )?(?:poate|putem|vom)|because|cannot|ne peut|din cauza)\b/.test(body) ? 1.75 : 0.6;
    if (asksWho && list.test(raw)) n++;
    if (asksForRequest && (body.includes("?") || question.test(body))) n++;
    if (asksForOffer && percent.test(body)) n++;
    if (
      wantsAmount &&
      amount.test(body) &&
      /\b(?:avans|deposit|rezervare|upfront|anticipat|prepayment)\b/.test(body) &&
      /\b(?:avans|dinainte|upfront|deposit|in advance|anticipat)\b/.test(q)
    )
      n++;
    if (wantsRegimen && measure.test(body) && frequency.test(body)) n++;
    if (wantsStay && help.test(body)) n++;
    if (wantsDiscovery && discovery.test(body) && !body.includes("?")) n++;
    if (wantsDuration && duration.test(body)) {
      n++;
      if (dated.test(body)) n += 0.25;
    }
    const match = action && body.match(appointment)?.[0].replace(/[ -]/g, "");
    if (match) n += match === action ? (dated.test(body) ? 1.5 : 1) : -1;
    return n;
  };
}

/** Pivoted length normalization for free-form questions, bounded below
 * so a long but relevant document can still beat a short near miss. */
export function lengthWeight(characters: number) {
  return Math.max(0.52, Math.min(1, 1 / (0.8 + characters / 720)));
}

// These are only extra lookup keys. The primary query's token checks and
// visibility filters always run on the resulting rows.
export function answerPhrases(query: string) {
  const q = foldText(query);
  if (/\b(?:de ce|why|pourquoi|motivul|reason)\b/.test(q)) {
    return ["nu poate", "nu mai poate", "nu putem", "nu vom", "refuz", "din cauza", "cannot", "because", "ne peut"];
  }
  if (/\b(?:gazdu\w*|cazare\w*|accommodation|heberg\w*)\b/.test(q)) {
    return ["pot sta", "pot ramane", "sa stau", "sa stam", "sa dorm", "stay with", "heberger"];
  }
  return [];
}
