import { foldText } from "../db/fold.js";
import { localForms } from "./variants.js";

// Additional whole-word forms for the opt-in restricted reader. Keep separate
// from the public probe vocabulary, contact recognition and identity links.
const translations = new Map<string, string[]>();
for (const line of [
  // Calendars, schedules and journeys.
  "dimineață dimineața dimineții morning mornings matin",
  "seară seara serii evening evenings tonight soir",
  "devreme early earlier",
  "lunea monday mondays",
  "marțea marți tuesday tuesdays",
  "miercurea miercuri wednesday wednesdays",
  "joia joi thursday thursdays",
  "vinerea vineri friday fridays",
  "vine venim venit veniți sosit coming comes come",

  "merg merge mergem mergi mergeam mers",
  "lună luni lunile lunilor month months",
  "săptămâni săptămânile săptămânilor weeks",
  "sfert quarter",
  "ora ore orele orei time times timings",
  "orar orarul program programul schedule timetable timings",
  "estimare estimarea estimată estimat estimări estimate estimates estimated eta",
  "sosire sosirea sosirii sosit ajunge ajung ajungi ajungem ajungă ajunși ajuns arrive arrived arriving arrival eta",
  "plecare plecat pleca plec plecăm pleacă plece pleci plecarea plecării leaving leave departing depart departed left",
  "programat programată programați programate rezervat booked scheduled planned",
  "confirmat confirmare confirmată confirmate confirmed confirm confirmation definitely",
  "organizare organizarea organizat organizez organizează arrange arranged arranging organise organize",
  "preluare preluări preluarea preluările ridicare ridicări collect pickup collection collected",
  "colectare colectări colectarea colectările collection collections collect collecting",
  "recuperare recuperat recuperez recupereze recuperăm recover retrieve collect",
  "predare livrare livrez livrezi livra livrat livrăm livrează deliver delivering delivered delivery",
  "călătoresc călătorește călători călătorit travel travelling traveling travelled",
  "drum drumul drumuri călătorie journey trip road route trajet",
  "conduc conducem conduci conduce condus conducă conduceam drive drives driving drove driven conduire",
  "prudent prudentă prudență atent atentă carefully careful safely safe",
  "defecțiune defecțiunea defectare defectarea defectării stricat strică stricăciune breakdown broken broke fault",
  "avarie avaria avarii urgență urgența avariat emergency backup damage",
  "înlocuitor înlocuitoare rezervă replacement substitute backup spare",
  "conducător conducătorul driver șofer șoferul",
  "aviație aviația aviației aviation airforce",
  "lesă lesa lesei lead leash",
  "zgardă zgarda collar",
  "benzinărie benzinăria benzinării petrol gas fuel station services",
  "stație stația stații station stations arrêt",
  "schimb schimbul schimbat change swap exchange switch handover",
  "oprire oprirea opriri stop drop stops",
  "întârziere întârziat întârzia întârziam întârzie delayed late delay delays",
  "traseu traseul itinerar rută route itinerary trajet",
  "alternativă variantă variante opțiune opțiuni option options alternative alternatives",
  "londra londrei london londres",
  "bucurești bucureștiul bucureștiului bucharest bucarest",
  "paris parisul parisului",
  "viena vienei vienna wien",
  "bruxelles brussels brussel",
  "egipt egiptul egiptului egypt",
  "italia italiei italy italie",
  "spania spaniei spain espagne",
  // Conversation, follow-ups and informal spelling.
  "urmărire urmărirea urmărit urmăresc urmărește tracking tracker trackers track tracked",
  "adresă adrese adresele adresa address addresses adresses adress",
  "avertisment avertizare avertizat avertiza avertismente avertizări warning warnings alert warn warned",
  "verificare verificări verificat verific verifice verifică verifica checks check checked checking verify",
  "situație situația situației situații situation situations",
  "greșeală greșeli greșit mistake mistakes error errors wrong",
  "nelămurire nelămuriri confuz confuzie confuză confused confusion unclear",
  "scuză scuze scuzele scuzat iertare sorry apologies apologise apologize apology",
  "grijă griji îngrijora îngrijorat îngrijorată îngrijorare worry worried worrying concerns concerned",
  "vesti veste vestea noutăți noutate news update updates",
  "insist insistă insistat insistam insistau insisted insisting",
  "cerere cerea cerut cereau cere cerusem ceruse ask asked request requested requesting",
  "aștept aștepta așteaptă așteptat așteptare așteptate wait waiting waited",
  "trimis trimite trimisese trimitem trimit send sent posted",
  "șters ștergere șterg șterse deleted delete",
  "răspuns răspunsul răspund răspunsuri reply answer response replies",
  "anunț anunțat anunța anunțe anunțam announce announced notify notified",
  "colaborare colaborarea colaborat colaborează colaborăm collaboration collaborate partnership",
  "nou noul new",
  "șef șeful șefi boss manager",
  "descurc descurci descurcă descurcat manage managing",
  "plâns plânge plângea plângeam complained complain complaining",
  "ușor ușoară ușoare easy easily easier",
  "puțin puțini puține puțină less fewer little",
  "păstrat păstra păstreze păstrează păstrez keep kept",
  "stres stresez stresa stresat stress stressed",
  "trage tragi trag tragă tras",
  "înainte înaintea before beforehand",
  // Work, expenses and household.
  "serviciu serviciul muncă slujbă job work working",
  "servicii serviciile serviciilor services",
  "lucrat lucrez lucrează lucrăm lucram munca worked working work",
  "echipă echipa echipei team teams",
  "echipament echipamente equipment",
  "montaj montare montarea montat montate montează install installed installing fit fitted fitting",
  "curent curentul electricitate electricității electricity electric power",
  "repară reparat repar reparații repair repairs fix fixed",
  "plătit plătise plătite plătea plătește plătesc achitat payment paid pay paying",
  "restant restantă restante restantele restanță restanțe restanțele arrears outstanding overdue unpaid",
  "bacșiș bacșișuri tips tip",
  "împart împărțit împărțire împarte împărțim partajare share sharing split divide divided",
  "prelungire prelungit prelungi prelungesc extindere extend extended extension",
  "tarif tarife tarifare cost preț prețuri price prices rate rates",
  "lire liră lirele pounds gbp pound",
  "euro eur euros",
  "părinte părinți părinții părinților parent parents",
  "mărime mărimi mărimea dimensiune dimensiuni dimensiunile talie taliile size sizes dimensions",
  "mic mică mici micuț small smaller little",
  "mediu medii medie medium average",
  "mare mari marile large big bigger",
  "pijama pijamale pajamas pyjamas",
  "mâncat mănânc mănâncă mâncase eat ate eaten eating",
  "orez orezul rice",
  "carne carnea meat",
  "pește peștele fish",
  "legume legumele vegetables",
  // Documents and animal care.
  "probă probe proba probele probelor sample samples specimen specimens",
  "retestare retestări retestarea retestat retestate retest retesting retested",
  "carantină carantina carantinei quarantine",
  "vaccin vaccinuri vaccinul vaccinare vaccinat vaccination vaccine vaccinated",
  "antirabic antirabică rabic rabie rabies",
  "veterinar veterinarul veterinarului veterinari vet vets veterinary",
  "canisă canisa canise adăpost kennel kennels chenil",
  "pui puii puilor căței cățeii cățeilor puppy puppies babies pups chiots",
  "rasă rasa rase rasele breed breeds",
  "cip cipuri microcip microcipuri chiplist chiplistul chips chip microchip",
]) {
  const words = [...new Set(foldText(line).split(" "))].filter((word) => /^[\p{L}\p{N}]{1,40}$/u.test(word));
  for (const word of words) if (!translations.has(word)) translations.set(word, words);
}

// Generate only complete alternative tokens. The definite article can attach
// to previously unseen nouns, including product names. Don't truncate arbitrary
// prefixes or infer new forms of abbreviations, account numbers or short names.
function inflections(word: string) {
  const forms: string[] = [];
  if (!/^[a-z]{5,40}$/u.test(word)) return forms;
  const article = /^([a-z]{4,}[bcdfghjklmnpqrstvxz])(?:ul|ului)$/u.exec(word);
  if (article) forms.push(article[1]);
  else if (!/(?:ul|ului)$/u.test(word) && /^[a-z]{5,35}[bcdfghjklmnpqrstvxz]$/u.test(word))
    forms.push(word + "ul", word + "ului");
  const plural = /^([a-z]{4,})(uri|e|i)(?:le|lor)$/u.exec(word);
  if (plural) forms.push(plural[1] + plural[2]);
  // Regular neuter plurals, with or without the definite article.
  const neutral = /^([a-z]{4,}[bcdfghjklmnpqrstvxz])(?:uri|urile|urilor|ele|elor)$/u.exec(word);
  if (neutral) forms.push(neutral[1], neutral[1] + "ul");
  const past = /^([a-z]{3,})([aiu])se(?:m|si|ra|ram|rati)?$/u.exec(word);
  if (past) forms.push(past[1] + past[2] + "t");
  const irregular = /^([a-z]{3,}s)ese(?:m|si|ra|ram|rati)?$/u.exec(word);
  if (irregular) forms.push(irregular[1]);
  return forms;
}

export function restrictedForms(word: string, query: string) {
  // Romanian "luni" also means Monday. Add duration alternatives only
  // with a quantity cue, retaining the reader's original weekday tokens.
  if (
    word === "luni" &&
    !/\b(?:\d+|cate\w*|doua|trei|patru|cinci|sase|sapte|opt|noua|zece|multe|putine|ultimele) (?:de )?luni\b/u.test(
      query
    )
  )
    return [];
  const extra = [...(translations.get(word) ?? [])];
  if (word === "lunea") extra.push("luni");
  for (const variant of inflections(word)) {
    extra.push(variant, ...(translations.get(variant) ?? []), ...localForms(variant));
  }
  if (word === "pui" && /\b(?:manc\w*|carne\w*|gatit\w*|supa|orez|cartofi|legume|gratar|reteta)\b/u.test(query))
    extra.push("chicken");
  return extra.filter((t) => /^[\p{L}\p{N}]{1,40}$/u.test(t));
}
