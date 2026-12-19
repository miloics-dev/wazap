import { foldText } from "../db/fold.js";
import { QUERY_STOPWORDS } from "../db/vectors.js";
import { signalsOf } from "../signals.js";
import { body, type Evidence } from "./evidence.js";
import { terms } from "./plan.js";

// Complementary statements can share very few words. Require an explicit
// subject from the question plus a distinct role for each primary citation.
const hour = 3600000;
const pickup =
  /\b(?:pick(?:ed|ing)?[ -]?up|collect(?:ion|ed|ing)?|ridic(?:at|are|area|am)?|prelu(?:at|are|area|am)|preiau)\b/u;
const documents =
  /\b(?:acte(?:le|lor)?|hartii(?:le)?|dosar(?:ul)?|document(?:e|ele|elor|s|ation|atie|atia)?|paperwork|papers)\b/u;
const preparing =
  /\b(?:prepar\w*|finali[sz]\w*|process(?:ing|ed)|submit\w*|sent|sending|pregat\w*|depun\w*|trimis\w*)\b/u;
const checking = /\b(?:check\w*|confirm\w*|verif\w*|missing|receiv\w*|lips\w*|primit\w*)\b/u;
const arrival = /\b(?:be there|arriv\w*|meet(?:ing)?|see you|ajung\w*|sosesc|ne vedem|ne intalnim|sunt acolo)\b/u;
const give = /\b(?:pass|give|gave|bring|hand(?:ing|ed)?|deliver\w*|dau|dai|dati|dat|aduc\w*|preda\w*|inman\w*)\b/u;
const handoffObject =
  /\b(?:envelope|folder|parcel|package|letter|box|bag|keys?|gift|documents?|papers|plic\w*|dosar\w*|acte\w*|colet\w*|pachet\w*|cadou\w*|geanta|cuti\w*|chei\w*)\b/u;
const departure = /\b(?:depart\w*|travel(?:l?ing)?|leav(?:e|es|ing)|pleac\w*|pleca\w*|porn\w*)\b/u;
const months =
  "ianuarie|january februarie|february martie|march aprilie|april mai|may iunie|june iulie|july august septembrie|september octombrie|october noiembrie|november decembrie|december"
    .split(" ")
    .map((m) => new RegExp("\\b(?:(\\d{1,2})(?:th|st|nd|rd)? )?(?:" + m + ")(?: (\\d{1,2})(?:th|st|nd|rd)?)?\\b", "u"));

function clean(raw: string) {
  return foldText(raw.replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+/giu, " "))
    .trim()
    .replace(/\s+/gu, " ");
}

// Comparing destinations is a different question from inferring a trip.
// Require the whole street-to-postcode block, including building or flat.
// Deliberately ignore names and telephone numbers outside that block.
export function repeatedAddress(query: string) {
  const q = clean(query);
  if (
    !/\b(?:adresa|adrese|address|addresses)\b/u.test(q) ||
    !/\b(?:aceeasi adresa|adresa (?:comuna|(?:e |este |era )?aceeasi)|repet\w*|(?:doua|2) ori|same (?:postal )?address|address (?:is |was )?the same|repeated|twice)\b/u.test(
      q
    )
  )
    return;
  const street = /\b(?:street|st|road|rd|lane|avenue|drive|crescent|close|calea|strada|str|bulevardul|aleea)\b/u;
  const labels = terms(query)
    .filter((t) => /^\p{Lu}\p{Ll}{2,}$/u.test(t))
    .map(foldText)
    .filter((t) => !street.test(t) && !/^(?:adrese|adresa|aceeasi|same|address|addresses|which|repeated)$/u.test(t));
  const requestedStreet = q.split(" ").find((w, i, words) => labels.includes(w) && street.test(words[i + 1] ?? ""));
  const unit = /^(?:unit|flat|apt|apartment|suite|ap|apartament|bloc|scara)\b/u;
  const postcode = /\b([a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}|\d{6})$/u;
  function block(item: Evidence) {
    const lines = (item.text ?? "").split(/\r?\n/u).map((s) => clean(s).replace(/^(?:adresa|address)\s*:\s*/u, ""));
    let found: { value: string; county?: string } | undefined;
    for (let start = 0; start < lines.length; start++) {
      if (!street.test(lines[start]) || !/\d/u.test(lines[start].replace(postcode, ""))) continue;
      if (requestedStreet && !terms(lines[start]).includes(requestedStreet)) continue;
      let first = start;
      while (first > 0 && (!lines[first - 1] || unit.test(lines[first - 1]))) first--;
      // Do not borrow the locality or postcode of the next entry in a list.
      const tail = lines.slice(start, start + 6);
      const offset = tail.findIndex((s) => postcode.test(s));
      if (offset === -1 || tail.slice(1, offset + 1).some((s) => !s || street.test(s))) continue;
      const end = start + offset;
      // A unit after a postcode might belong to either entry.
      if (unit.test(lines[end + 1] ?? "")) continue;
      const code = postcode.exec(lines[end])![1];
      const parts = lines
        .slice(first, end + 1)
        .join(", ")
        .slice(0, -code.length)
        .split(/\s*,\s*/u)
        .map((s) => s.trim())
        .filter(Boolean);
      // Only a labelled county may be absent. Keep all other components,
      // including unit numbers and unlabelled districts, in the exact key.
      const county = /^county [a-z'-]+(?: [a-z'-]+){0,2}$/u.test(parts.at(-1) ?? "") ? parts.pop() : undefined;
      const value = parts.join(" ") + " " + code.replace(/\s/gu, "");
      const words = terms(value);
      if (labels.length && !labels.some((t) => words.includes(t))) continue;
      if (found && (found.value !== value || found.county !== county)) return;
      found = { value, county };
    }
    return found;
  }
  const cache = new Map<Evidence, ReturnType<typeof block>>();
  function key(item: Evidence) {
    if (!cache.has(item)) cache.set(item, block(item));
    return cache.get(item);
  }
  return (a: Evidence, b: Evidence) => {
    const x = key(a),
      y = key(b);
    return !!x && !!y && x.value === y.value && (!x.county || !y.county || x.county === y.county);
  };
}

export function eventDetails(query: string, candidates: Evidence[]) {
  const q = clean(query);
  const wantsPlace = pickup.test(q) && /\b(?:unde|adresa|locul|where|address|location)\b/u.test(q);
  const wantsTime = give.test(q) && /\b(?:ora|cand|when|time)\b/u.test(q);
  const wantsDocs = documents.test(q);
  const issue = /\b(?:problem\w*|issue|trouble|defect\w*)\b/u;
  const asksProblem = issue.test(q);
  const topic = terms(q).filter((w) => w.length >= 4 && !issue.test(w) && !QUERY_STOPWORDS.has(w));
  const dropoff = /\b(?:lasam|lasat|lasare|predare\w*|livra\w*|drop(?:ping)? off|deliver\w*)\b/u.test(q);
  const roster =
    /\b(?:cu cine|lista|list|who else)\b/u.test(q) && /\b(?:date|datele|detalii|details|info\w*)\b/u.test(q);
  const month =
    departure.test(q) && /\b(?:data|zi|cand|date|when|day)\b/u.test(q) ? months.find((m) => m.test(q)) : undefined;
  if (!wantsPlace && !wantsTime && !wantsDocs && !dropoff && !roster && !month && !asksProblem) return;

  // Allow lowercase voice input. Only alphabetic query words enter patterns.
  const labels = [
    ...new Set(
      terms(q)
        .map((w) => w.replace(/-ul$/u, ""))
        .filter(
          (w) =>
            /^[a-z]{3,40}$/u.test(w) &&
            !QUERY_STOPWORDS.has(w) &&
            !pickup.test(w) &&
            !departure.test(w) &&
            !documents.test(w) &&
            !issue.test(w) &&
            !month?.test(w) &&
            !/^(?:data|date|datele|detalii|details|lista|list|ziua|when|day|ora)$/u.test(w)
        )
    ),
  ];
  if (!labels.length) return;
  const patterns = labels.map((word) => ({
    label: word,
    word: new RegExp("\\b" + word + "\\b", "u"),
    place: new RegExp("\\b(?:in|at|from|near|la|langa|din) " + word + "\\b", "u"),
    owner: new RegExp("\\b(?:" + word + "['’]s|(?:for|pentru|lui) " + word + ")\\b", "u"),
    recipient: new RegExp("\\b(?:for|to|pentru|lui) " + word + "\\b", "u"),
    excluded: new RegExp("\\b(?:not|never|nu|nici) (?:for|to|pentru|lui) " + word + "\\b", "u"),
    appointment: new RegExp("\\b(?:(?:hi|hello|hey|dear|salut|buna|meet|with|cu)[, ]+|^)" + word + "\\b", "u"),
  }));
  function extract(item: Evidence) {
    // Match ownership, appointments and recipients within a sentence.
    const text = clean(body(item).split("\n").filter(Boolean).join(". "));
    const clauses = text.split(/[.!?;]+/u);
    const present = patterns.filter((p) => p.word.test(text));
    const withClause = (test: (s: string, p: (typeof patterns)[number]) => boolean) =>
      present.filter((p) => clauses.some((s) => p.word.test(s) && test(s.trim(), p)));
    const owners = (action: RegExp) =>
      wantsDocs ? withClause((s, p) => p.owner.test(s) && documents.test(s) && action.test(s)) : [];
    const travel = month
      ? clauses.filter((s) => departure.test(s) && month.test(s) && present.some((p) => p.word.test(s)))
      : [];
    const trip = travel.length === 1 ? travel[0] : undefined;
    const date = trip && month ? month.exec(trip) : undefined;
    const day = Number(date?.[1] ?? date?.[2]);
    const reminder = /\b(?:nu uit\w*|don't forget|remember|please|va rog)\b/u;
    const directions =
      /\b(?:hard to find|directions|gate code|door code|entrance|interfon|greu de gasit|intrarea|codul portii)\b/u;
    return {
      present,
      alert:
        asksProblem &&
        text.length <= 100 &&
        /\b(?:has|have|are|avem|e) (?:a |an |o )?(?:problem\w*|issue|defect\w*)\b/u.test(text)
          ? present
          : [],
      explanation: asksProblem
        ? withClause(
            (s, p) =>
              /\b(?:nu|cannot|can't|failed|unable|missing|lips\w*)\b/u.test(s) &&
              topic.some((t) => t !== p.label && terms(s).includes(t))
          )
        : [],
      address:
        wantsPlace &&
        present.length &&
        (signalsOf(text).has("address") || /\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/u.test(text))
          ? text
          : undefined,
      pickup: wantsPlace
        ? withClause(
            (s, p) =>
              pickup.test(s) &&
              p.place.test(s) &&
              !/\b(?:not|never|nu|cancelled|anulat)\b/u.test(s) &&
              present.some((other) => other !== p && other.word.test(s))
          )
        : [],
      meeting: wantsTime
        ? withClause((s, p) => p.appointment.test(s) && arrival.test(s) && signalsOf(s).has("time"))
        : [],
      handoff: wantsTime
        ? withClause((s, p) => handoffObject.test(s) && p.recipient.test(s) && !p.excluded.test(s))
        : [],
      preparing: owners(preparing),
      checking: owners(checking),
      instructions: dropoff && reminder.test(text) ? withClause((s) => handoffObject.test(s) || give.test(s)) : [],
      access: dropoff ? withClause((s) => directions.test(s)) : [],
      list: roster && /^(?:[a-z-]+(?:,\s*| (?:si|and|&) )){2,}[a-z-]+[.!]?$/u.test(text),
      details: roster
        ? withClause(
            (s) =>
              /\b(?:need|request\w*|send|nevoie|cer\w*|trim\w*)\b/u.test(s) &&
              /\b(?:datele|date|detalii\w*|details|information|info)\b/u.test(s)
          )
        : [],
      travel: trip ? present.filter((p) => p.word.test(trip)) : [],
      day: day > 0 && day <= 31 ? day : undefined,
    };
  }
  const cache = new Map<Evidence, ReturnType<typeof extract>>();
  function details(item: Evidence) {
    if (!cache.has(item)) cache.set(item, extract(item));
    return cache.get(item)!;
  }
  // With competing addresses for the same place, keep both as leads.
  function uniqueSite(site: Evidence, trip: Evidence) {
    const x = details(site),
      y = details(trip);
    return (
      !!x.address &&
      y.pickup.some(
        (p) =>
          x.present.includes(p) &&
          !candidates.some(
            (c) =>
              c.source === site.source &&
              Math.abs(Date.parse(c.timestamp) - Date.parse(trip.timestamp)) <= 12 * hour &&
              details(c).address &&
              details(c).address !== x.address &&
              details(c).present.includes(p)
          )
      )
    );
  }
  return (a: Evidence, b: Evidence, delta: number) => {
    if (a.source === b.source || delta > 14 * 24 * hour) return;
    const x = details(a),
      y = details(b);
    if (!x.present.some((p) => y.present.includes(p))) return;
    if (
      delta <= 15 * 60000 &&
      (x.alert.some((p) => y.explanation.includes(p)) || y.alert.some((p) => x.explanation.includes(p)))
    )
      return "incident_detail";
    if (wantsPlace && delta <= 12 * hour && (uniqueSite(a, b) || uniqueSite(b, a))) return "pickup_address";
    if (
      wantsTime &&
      delta <= 6 * hour &&
      (x.meeting.some((p) => y.handoff.includes(p)) || y.meeting.some((p) => x.handoff.includes(p)))
    )
      return "meeting_handoff";
    const [early, late] = a.timestamp < b.timestamp ? [x, y] : [y, x];
    if (delta > 0 && early.preparing.some((p) => late.checking.includes(p))) return "document_followup";
    if (
      delta <= 6 * hour &&
      (x.instructions.some((p) => y.access.includes(p)) || y.instructions.some((p) => x.access.includes(p)))
    )
      return "delivery_instructions";
    if (
      (x.list && y.details.some((p) => x.present.includes(p))) ||
      (y.list && x.details.some((p) => y.present.includes(p)))
    )
      return "roster_details";
    if (
      delta <= 24 * hour &&
      x.travel.some((p) => y.travel.includes(p)) &&
      (x.day || y.day) &&
      (!x.day || !y.day || x.day === y.day)
    )
      return "departure_date";
  };
}
