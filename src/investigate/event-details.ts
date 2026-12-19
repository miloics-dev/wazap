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

// A postal comparison may span separate trips. Compare the whole block,
// including any building or flat, and never use telephone numbers as keys.
export function repeatedAddress(query: string) {
  const q = clean(query);
  const apartment = /\b(?:acelasi apartament|apartamentul (?:e |este |era )?acelasi|same (?:apartment|flat))\b/u.test(
    q
  );
  const destination =
    /\b(?:aceeasi destinatie|destinatia (?:e |este |era )?aceeasi|repet\w*(?: in [a-z]+)? destinatia|(?:same|repeated) destination)\b/u.test(
      q
    );
  // The repeated thing must be the place. A repeated trip or booking
  // with an incidental address still needs the ordinary event checks.
  const address =
    /\b(?:aceeasi adresa|adresa (?:comuna|(?:e |este |era )?aceeasi)|repet\w*(?: in [a-z]+)? adres[ae]|adres[ae](?: [a-z-]+){0,5} (?:se repeta|(?:doua|2) ori))\b/u.test(
      q
    ) ||
    /\b(?:(?:same|repeated) (?:postal )?address(?:es)?|address(?:es)? (?:is |was )?(?:the same|repeated)|address(?:es)?(?: [a-z-]+){0,5} twice)\b/u.test(
      q
    );
  if (!apartment && !destination && !address) return;
  const street = /\b(?:street|st|road|rd|lane|avenue|drive|crescent|close|calea|strada|str|bulevardul|aleea)\b/u;
  const frenchStreet = /^\d{1,5}[a-z]?(?: bis| ter)? (?:rue|route|chemin|boulevard|impasse|avenue|place|allee) [a-z]/u;
  const subjects = apartment || destination ? q.match(/\b([a-z]{3,}) (?:si|and) ([a-z]{3,})\b/u)?.slice(1) : undefined;
  const flat = /\b(?:unit|flat|apt|apartment|ap|apartament)\.?\s*#?\s*(\d+[a-z]?)\b/u;
  const requestedUnit = flat.exec(q)?.[1];
  const locality = /\b(?:langa|near|in) ([a-z]{3,})[.?!]?$/u.exec(q)?.[1];
  const town = locality && !months.some((m) => m.test(locality)) ? locality : undefined;
  const labels = terms(query)
    .filter((t) => /^\p{Lu}\p{Ll}{2,}$/u.test(t))
    .map(foldText)
    .filter(
      (t) =>
        !subjects?.includes(t) &&
        !months.some((m) => m.test(t)) &&
        !street.test(t) &&
        !/^(?:adrese|adresa|aceeasi|acelasi|apartamentul|destinatia|same|address|addresses|which|repeated|did|does|was|were|destination|apartment|flat)$/u.test(
          t
        )
    );
  const requestedStreet = q.split(" ").find((w, i, words) => labels.includes(w) && street.test(words[i + 1] ?? ""));
  const unit = /^(?:unit|flat|apt|apartment|suite|ap|apartament|bloc|scara)\b/u;
  const postcode = /\b([a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}|\d{6})$/u;
  function block(item: Evidence) {
    const lines = (item.text ?? "")
      .replace(/,[ \t]*(?=\r?\n)/gu, "")
      .split(/\r?\n|,/u)
      .map((s) => clean(s).replace(/^(?:adresa|address)\s*:\s*/u, ""));
    const unitAfter = (end: number) => unit.test(lines[end + 1] || lines[end + 2] || "");
    let found: { value: string; county?: string; subject?: string } | undefined;
    for (let start = 0; start < lines.length; start++) {
      const french = frenchStreet.test(lines[start]);
      if (!french && (!street.test(lines[start]) || !/\d/u.test(lines[start].replace(postcode, "")))) continue;
      if (requestedStreet && !terms(lines[start]).includes(requestedStreet)) continue;
      let first = start;
      while (first > 0 && (!lines[first - 1] || unit.test(lines[first - 1]))) first--;
      let value: string;
      let county: string | undefined;
      if (french) {
        // A five-digit sequence alone is ambiguous. Require an adjacent
        // locality and country, and normalize hyphenation only in the town.
        const city = lines[start + 1];
        if (!/^\d{5} [a-z][a-z '’-]*$/u.test(city ?? "") || lines[start + 2] !== "france" || unitAfter(start + 2))
          continue;
        value =
          lines
            .slice(first, start + 1)
            .filter(Boolean)
            .join(" ") +
          " " +
          city.replace(/-/gu, " ") +
          " france";
      } else {
        const tail = lines.slice(start, start + 6);
        const offset = tail.findIndex((s) => postcode.test(s));
        if (offset === -1 || tail.slice(1, offset + 1).some((s) => !s || street.test(s) || frenchStreet.test(s)))
          continue;
        const end = start + offset;
        if (unitAfter(end)) continue;
        const code = postcode.exec(lines[end])![1];
        const parts = lines.slice(first, end);
        const suffix = lines[end].slice(0, -code.length).trim();
        if (suffix) parts.push(suffix);
        // Keep all but a labelled county, including unlabelled districts.
        if (/^county [a-z'-]+(?: [a-z'-]+){0,2}$/u.test(parts.at(-1) ?? "")) county = parts.pop();
        value = parts.filter(Boolean).join(" ") + " " + code.replace(/\s/gu, "");
      }
      const number = flat.exec(value)?.[1];
      if ((apartment && !number) || (requestedUnit && number !== requestedUnit)) continue;
      // Bind each requested subject to its own block, without borrowing
      // an unrelated heading or accepting both subjects in the same one.
      const heading = lines
        .slice(Math.max(0, first - 3), first)
        .filter(Boolean)
        .slice(-2);
      const matched = subjects?.filter((name) => heading.includes(name));
      if (matched && matched.length !== 1) continue;
      const subject = matched?.[0];
      const words = terms(value);
      if (apartment || destination) {
        const recipient = heading.at(-1) ?? "";
        if ((town && !words.includes(town)) || /\b(?:not|nu|nici|pas)\b/u.test(recipient)) continue;
        const names = terms(recipient);
        if (!labels.every((t) => words.includes(t) || names.includes(t))) continue;
      } else if (labels.length && !labels.some((t) => words.includes(t))) continue;
      if (found && (found.value !== value || found.county !== county || found.subject !== subject)) return;
      found = { value, county, subject };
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
    return (
      !!x &&
      !!y &&
      (!subjects || x.subject !== y.subject) &&
      x.value === y.value &&
      (!x.county || !y.county || x.county === y.county)
    );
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
