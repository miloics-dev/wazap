import { foldText } from "../db/fold.js";
import { body, type Evidence } from "./evidence.js";
import { restrictedForms } from "./retrieval-forms.js";
import { conceptGroups, type plan } from "./plan.js";

// Only for retrieval in the restricted reader. These are search hints, not
// evidence of a shared identity, equivalent addresses or a common event.
const forms = new Map<string, string[]>();
for (const line of [
  "cost costuri costul costurile cheltuieli cheltuielile expenses expense costs",
  "tarif tarife tariful tarifele price rate rates prices tarifs charges fees",
  "plată plătesc achit plătească plătim paid paying pay payable",
  "acopăr acoperă acoperim cover covers covering covered",
  "restant restante outstanding remaining unpaid overdue pending",
  "lipsă lipseau lipsește lipsesc lipsuri missing absent unavailable",
  "ocupat ocupată aglomerat aglomerată busy busier busiest",
  "lucru lucrăm muncă muncim workload work working busier",
  "cont contul conturi conturile account accounts compte",
  "extras extrase extrasul extrasele statement statements",
  "încasare încasări încasările încasărilor receipts earnings income",
  "card cardul carduri cardurile cardurilor cards carte",
  "numerar cash numerarul",
  "mie mii thousand thousands 1000",
  "facturare facturarea invoice invoices invoicing billing",
  "TVA VAT tax taxes",
  "firmă firma firmei companii company business firm société ltd srl llc gmbh incorporated",
  "sediu sediul sediului office registered HQ",
  "nume numele numelui denumire denumirea name names nom",
  "dosar dosarul dosare dosarele file files case cases records",
  "istoric istoricul history",
  "fotografie fotografii fotografiile fotografiilor photograph photographs photos pictures",
  "video videoclip videoclipul videoclipuri filmare filmări filmările videos footage clip clips",
  "postare postări postarea post posts posting",
  "pagină paginii pagini pagina page pages",
  "evaluare evaluări rating ratings ratingul review reviews recenzie recenzii",
  "mesaj mesaje mesajul mesajele message messages messaged",
  "citit citise citesc văzut văzuse read seen looked",
  "regulă reguli regulile regulations regulation rule rules",
  "ofertă oferta oferit ofeream offers offer offered offering",
  "contribui contribuie contribuție contribute contributed contribution",
  "răzgândit răzgândeam răzgândești mind reconsider",
  "telefon telefonul telefoane phone mobile cellphone",
  "ajutor ajute ajut help helping helped support",
  "problemă probleme problem problems issues trouble",
  "aplicație aplicația aplicației aplicații software app application apps",
  "intern internă interne internal private",
  "sistem sistemul sistemului system systems",
  "public publice publică publici",
  "date datele datelor data details information",
  "plecare plecări plecărilor plecarea departure departures leave leaving",
  "colectare colectarea colectării colectezi colectez ridicare ridicarea collect collection collecting pickup pick",
  "predare predarea predării handover drop dropped dropping delivery",
  "oprire oprirea opriri opririle opririi stop stops point points",
  "rezervare rezervarea rezervat booking booked reservation reservations",
  "oraș orașul orașului localitate localitatea city town village ville",
  "poștal poștale poștei postcode postcodes postal zip",
  "adresă adresa adresei address addresses adresse",
  "țară țara țării countries country pays",
  "loc locuri locurile locul seats places spaces space",
  "temporar temporară temporare temporary temporarily",
  "prima primul întâi întâiul first 1st",
  "doi două doilea second two 2",
  "trei treilea third three 3",
  "patru patrulea fourth four 4",
  "cinci cincilea fifth five 5",
  "amândoi amândouă ambele ambii both",
  "cameră camera camere camerele room rooms chambre chambres",
  "dejun breakfast déjeuner",
  "preț costă prețul prețurile price costs prix tarif",
  "mașină mașini mașina mașinile mașinilor car cars vehicle vehicles voitures",
  "electric electrică electrice EV electricity électrique",
  "încărcare încărcarea încărcat încarcă charging charger chargers charge",
  "stație stația stații stațiile station stations",
  "benzinărie benzinăria benzinării benzinăriile fuel petrol gas service services",
  "aerotermă aeroterme aerotermele heater heaters heating",
  "aer aerul air AC",
  "condiționat condiționatul conditioning aircon AC",
  "defect defectă defecte stricat stricată stricate strica broken broke breakdown faulty damaged",
  "motor motorul motorului engine engines moteur",
  "răcire răcirea antigel lichid lichidul cooling coolant antifreeze fluid",
  "turbină turbina turbine turbo",
  "mecanic mecanicul mecanici mechanic garage",
  "ore oră ora hours hour hr hrs",
  "minut minute minutele min minutes mins",
  "durată durează dura duratei duration time times timings timing takes",
  "maro brun brown",
  "plic plicul plicuri envelope envelopes",
  "cutie cutia cutiei cutii box boxes",
  "lucruri lucrurile things items stuff",
  "tutun tobacco tabac",
  "țigări țigările cigarettes cigarette",
  "iepure iepuri iepurele rabbit rabbits bunny bunnies",
  "cățea cățeaua cățelușă cățelușa cățelul cățeluș dog doggy bitch girl",
  "pui puii puilor puppy puppies pups pup",
  "cuminte cuminți crescut educat behaved trained",
  "îngrijit îngrijită îngrijire îngrijește care caring",
  "glumă glume glumit glumesc joke joking kidding",
  "reclamație reclamații plângere plângeri complaint complaints",
  "schimb schimbare înlocuire înlocuit replacement replacing replace",
  "garanție garanția garanției warranty guarantee guaranteed",
  "bunuri marfă bunurile goods items cargo",
  "test testare testării testele testarea testat teste tests tested testing",
  "brucella brucellosis bruceloză",
  "trimitere trimiterii trimiterea sent send shipping postage post",
  "urmărire urmărirea urmărit tracking tracked",
  "livrare livrarea livrat livrări livrările delivery deliveries deliver delivered",
  "tahograf tahograful tahografe tacho tachograph tachographs tachometer",
  "pauză pauze pauzei rest break breaks",
  "cumpăr cumpărat cumpăra cumpărături bought buy purchase purchasing shopping",
  "comandă comenzi comanda comenzile order orders ordered",
  "schimbat schimbare schimbări modificat modificări change changed changes update",
  "întârziat întârziere întârzierea întârziem delay delays late delayed",
]) {
  const words = [...new Set(foldText(line).split(" "))];
  for (const word of words) if (!forms.has(word)) forms.set(word, words);
}

export function adaptiveGroups(query: string, standard = conceptGroups(query)) {
  const groups = standard.map((group) => [...group]);
  const seen = new Set(groups.flat());
  const q = foldText(query);
  for (const group of groups) {
    // Preserve all original forms and their ownership. In particular two
    // overlapping translations are never two separate relevance signals.
    const candidates = [...(forms.get(group[0]) ?? [])];
    if (group[0] === "tara" && /\b(?:ce|care) tara\b/u.test(q))
      candidates.unshift(
        "germany",
        "germania",
        "france",
        "franta",
        "romania",
        "belgium",
        "belgia",
        "austria",
        "hungary",
        "ungaria",
        "england",
        "anglia"
      );
    candidates.push(...restrictedForms(group[0], q));
    for (const token of candidates) {
      if (group.length === 16) break;
      if (!seen.has(token)) {
        seen.add(token);
        group.push(token);
      }
    }
  }
  return groups;
}

const words = (s: string) => foldText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
function termIndex(groups: string[][]) {
  const lookup = new Map<string, number>();
  groups.forEach((g, i) => g.forEach((term) => lookup.set(term, i)));
  return lookup;
}

// Change follow-ups for this source only. The broad list never grows or
// receives translated tokens. Only original query and keyword hits can affect
// the plan, so a private contact or a local-only hit cannot steer another call.
export function adaptivePlan(searchPlan: ReturnType<typeof plan>, groups: string[][], initial: Iterable<Evidence>) {
  const lookup = termIndex(groups);
  const known = new Set<number>();
  for (const item of initial) {
    if ((item.match !== "query" && item.match !== "keyword") || item.chat_kind || item.anchor_id) continue;
    for (const word of words(body(item))) {
      const i = lookup.get(word);
      if (i !== undefined) known.add(i);
    }
  }
  const keywords = searchPlan.originals.slice(1);
  const translated = [...searchPlan.translated];
  if (!known.size || known.size >= groups.length) return { keywords, translated };
  const covered = (word: string) => known.has(lookup.get(foldText(word)) ?? -1);
  // Keep the exact labels and quoted fragments first. Reserve an early
  // probe for evidence missing from the first page before paging busy terms.
  const priority = (t: string) => (searchPlan.focus.includes(t) ? -1 : Number(covered(t)));
  keywords.sort((a, b) => priority(a) - priority(b));
  translated.sort((a, b) => Number(covered(a)) - Number(covered(b)));
  // An alternate two-term probe can cut through pages of homonyms.
  // Never transmit vocabulary reserved for the protected readers.
  const uncovered = translated.find((t) => !covered(t) && /^\p{L}{3,}$/u.test(t));
  const other = translated.find((t) => covered(t) && /^\p{L}{3,}$/u.test(t));
  return { keywords, translated, combination: uncovered && other ? uncovered + " " + other : undefined };
}

// Give concise matches with a rare, corroborating detail a chance against
// frequent templates. A chat name is supporting context only. It can never
// turn a generic greeting or a private contact into evidence.
export function adaptiveRank(query: string, groups: string[][], eligible: Evidence[]) {
  const lookup = termIndex(groups);
  const q = foldText(query);
  const postal = /\b(?:postale?|postcode|adresa|adresei|adrese|oras\w*|sedi\w*|street|address)\b/u.test(q);
  const pricing = /\b(?:suma|cat|cost\w*|pret\w*|tarif\w*|how much)\b/u.test(q);
  const hours = /\b(?:ore|ora|minute|pauza|durata|hours|time|minutes)\b/u.test(q);
  const exactWords = new Set(words(query));
  // A requested language helps distinguish parallel translations. Use only
  // a cluster of function words in the visible text, never names or locales.
  const language = /\b(?:in franceza|in french)\b/u.test(q)
    ? /\b(?:bonjour|merci|vous|nous|je|avec|les|des|pour|une|dans|votre|notre|sont|est)\b/gu
    : /\b(?:in engleza|in english)\b/u.test(q)
      ? /\b(?:hello|thanks|you|will|can|the|with|for|your|are|that|this)\b/gu
      : /\b(?:in romana|in romanian)\b/u.test(q)
        ? /\b(?:buna|multumesc|este|pentru|sunt|avem|care|mai|daca|inca|sa|dar)\b/gu
        : undefined;
  const humour = /\b(?:glum\w*|amuzant\w*|joke|funny)\b/u.test(q);
  const grammaticalGender = /\bmasculin\b/u.test(q)
    ? /\b(?:el|lui|he|his|him)\b/u
    : /\bfeminin\b/u.test(q)
      ? /\b(?:ea|ei|she|her|hers)\b/u
      : undefined;
  const countsAsked = /\b(?:cate|cati|numarul|many)\b/u.test(q);
  const names = new Set((query.match(/\p{Lu}\p{Ll}{2,}/gu) ?? []).map(foldText));
  const named = new Set(groups.flatMap(([label], i) => (names.has(label) ? [i] : [])));
  const counts = groups.map(() => 0);
  const signals = new Map<Evidence, { ids: Set<number>; paired: boolean; phrase: boolean }>();
  const generic =
    /^(?:iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie|ianuarie|februarie|martie|aprilie|doi|trei|patru|cinci|data|date|datele|ultima|primul|prima|foarte|pentru|inainte|dupa|avea|acum)$/u;
  const schedule = /\b(?:cand|data|datele|luna|program\w*|rezerv\w*|calendar|date|when|month|booking\w*)\b/u.test(q);
  const months = /^(?:ianuarie|februarie|martie|aprilie|iunie|iulie|august|septembrie|octombrie|noiembrie|decembrie)$/u;
  const monthKeys = new Set(groups.flatMap(([label], i) => (months.test(label) ? [i] : [])));
  const genericKeys = new Set(groups.flatMap(([word], i) => (generic.test(word) ? [i] : [])));
  // A short phrase in the query is a stronger signal than any two
  // nearby words. Translation may reverse the noun and adjective.
  const pairs = new Set<number>();
  const pair = (a: number, b: number) => Math.min(a, b) * groups.length + Math.max(a, b);
  for (const part of q.split(/[,;.!?]|\b(?:si|sau|iar|apoi|dar|and|or|but|then)\b/u)) {
    let previous = -1;
    let at = -10;
    for (const [index, word] of words(part).entries()) {
      const id = lookup.get(word);
      if (id === undefined || genericKeys.has(id)) continue;
      if (index - at <= 2 && previous !== id) pairs.add(pair(previous, id));
      previous = id;
      at = index;
    }
  }
  for (const item of eligible) {
    if (item.chat_kind || item.anchor_id || !item.text) continue;
    const ids = new Set<number>();
    let paired = false;
    let phrase = false;
    let last = -1;
    let at = -10;
    for (const [index, word] of words(item.text).entries()) {
      const id = lookup.get(word);
      if (id === undefined || genericKeys.has(id)) continue;
      if (index - at <= 6 && id !== last) paired = true;
      if (index - at <= 2 && pairs.has(pair(last, id))) phrase = true;
      at = index;
      last = id;
      ids.add(id);
    }
    for (const id of ids) counts[id]++;
    signals.set(item, { ids, paired, phrase });
  }
  return (item: Evidence) => {
    const s = signals.get(item);
    if (!s) return 0;
    const text = foldText(item.text!);
    const location =
      postal &&
      /\b(?:[a-z]{1,2}\d[a-z\d]?\s?\d[a-z]{2}|postcode|zip|strada|street|avenue|boulevard|road|rue)\b/u.test(text);
    // Ordinals alone are generic. Next to a postcode they can identify
    // the requested stop on a numbered itinerary.
    const numbered = location && words(text).some((t) => /^\d{1,2}$/u.test(t) && lookup.has(t));
    const contact = words(item.chat_name ?? "").some((t) => {
      const id = lookup.get(t);
      return id !== undefined && named.has(id) && !s.ids.has(id);
    });
    // A month alone is generic. If the question explicitly asks for a
    // date and names this chat, a written month can itself be the answer.
    // The original chat label alone remains insufficient.
    const dated =
      schedule && contact && monthKeys.size > 0 && words(text).some((t) => monthKeys.has(lookup.get(t) ?? -1));
    if (!s.ids.size && !numbered && !dated) return 0;
    let score = contact ? 7 : 0;
    if (dated) {
      score += s.ids.size ? 3 : 10;
      if (
        /\b(?:\d{1,2}(?:st|nd|rd|th)|need|please|cancel\w*|reschedul\w*|first|prim\w*|aman\w*|anulat\w*)\b/u.test(text)
      )
        score += 6;
    }
    if (language && new Set(text.match(language) ?? []).size >= 3) score += 25;
    // A held key often duplicates the final vowel in chat. Score only an
    // exact correction of a long query word beside another independent hit.
    if (
      s.ids.size &&
      words(text).some(
        (w) => w.length >= 7 && /([a-z])\1$/u.test(w) && !lookup.has(w) && exactWords.has(w.slice(0, -1))
      )
    )
      score += 16;
    if (location) score += 8;
    if (numbered) score += 8;
    if (humour && /(?:😂|🤣|😆|\b(?:haha\w*|lol|glum\w*|jok\w*)\b)/u.test(text)) score += 8;
    if (grammaticalGender?.test(text)) score += 6;
    if (
      pricing &&
      /(?:[£€$]\s*\d|\b\d+[.,]?\d*\s*(?:eur|euro|lei|ron|pounds?|gbp|usd|lire|euros|£|€)|\b\d{3,5}\b)/u.test(text)
    )
      score += 4;
    if (hours && /\b\d{1,2}\s*(?:hr|h|hrs|hours?|ore|mins?|minute?s?)\b/u.test(text)) score += 6;
    if (countsAsked && /\b\d{1,2} \p{L}{3,}\b/u.test(text)) score += 3;
    if (s.paired) score += s.phrase ? 8 : 3;
    const rarest = Math.min(signals.size, ...[...s.ids].map((id) => counts[id]));
    if (contact && s.ids.size === 1 && rarest <= Math.max(2, signals.size * 0.1)) score += 6;
    score += Math.min(9, 1.6 * Math.log2((signals.size + 1) / (rarest + 1)));
    return score;
  };
}

// A secondary probe may narrow a busy keyword page to one unambiguous,
// in-range calendar day. Never guess a year from the clock or a message.
export function calendarHint(query: string, since?: string, until?: string) {
  const clean = foldText(query);
  const months =
    "ianuarie februarie martie aprilie mai iunie iulie august septembrie octombrie noiembrie decembrie".split(" ");
  const hints = [...clean.matchAll(/\b(\d{1,2})\s+([a-z]+)(?:\s+(20\d\d))?\b/gu)].filter((m) => months.includes(m[2]));
  if (hints.length !== 1) return;
  const [, day, month, year] = hints[0];
  const bounded =
    since && until && since.length === 10 && until.length === 10 && since.slice(0, 4) === until.slice(0, 4);
  const y = year ?? (bounded ? since.slice(0, 4) : undefined);
  if (!y) return;
  const iso = [y, String(months.indexOf(month) + 1).padStart(2, "0"), day.padStart(2, "0")].join("-");
  if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString().slice(0, 10) !== iso) return;
  return iso;
}
