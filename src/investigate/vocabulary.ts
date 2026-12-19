import { foldText } from "../db/fold.js";
import { family } from "../search-vocabulary.js";

// Investigate compares whole tokens across languages. Keep explicit inflections
// here rather than stripping endings from names, identifiers and short words.
// The planner tries the second form first for a Romanian query.
const vocabulary = [
  "document paperwork documents acte actele actelor documente documentele documentelor documentation papers doc docs",
  "pașaport passport passeport pașaportul pașapoarte pașapoartele passports",
  "listă list liste lista listele lists listed",
  "poză photo picture pics poze photos pictures pic pozele pozelor fotografiile",
  "înregistrare registered registration înregistrarea înregistrat înregistrată înscrisă register",
  "aprobare approval approved aprobări aprobările",
  "adresă address adresse adrese adresele adreselor addresses",
  "ridicat collect pickup preluare preluarea preluării prelua ridicare ridicarea collection collecting",
  "întâlnire meeting meet întâlnirea întâlnirii întâlnim",
  "rezervare booking book booked bookings rezervări rezervările rezerve",
  "tren train trains trenul trenului trenu trenuri",
  "avion plane airplane avionul planes",
  "întârziere delay delayed întârzierea întârzia întârzieri delays",
  "șofer driver chauffeur șoferi șoferul șoferii șoferilor drivers",
  "închiriere rental rent închirieri închiriez închirieze închiriat rentals",
  "frână brakes brake frâne frânele frein freins",
  "anvelopă tyre tyres anvelopele cauciucurile",
  "parcare parking parked park parcat parcarea parcării parcări parchez",
  "lăsat left leave lăsăm lăsasem lăsate lăsată",
  "plată payment pay pays reimbursement plății plătesc plătește plăti plăți paying payments",
  "bani money banii banilor",
  "numerar cash numerarul espèces",
  "taxă fee fees taxele taxe taxei",
  "bancă bank banque băncile bănci banks",
  "transferul transfer transfers transferăm transferului transferat",
  "restituire refund refunded restituie returnez rambursare rambursat reimburse reimbursement",
  "scumpire increase scumpirea increased",
  "adopție adoption adopția adopției adoptions",
  "adoptator adopter adopters adoptatori adoptatorii adoptatorilor",
  "adăpost shelter kennels kennel adăpostului shelters",
  "cip chip microchip cipul cipu cipului cipuri microcip microcipul chips",
  "căpușe ticks tick căpușă căpușele tiques",
  "pastile pills tablets pastilă pastilele pill tablet",
  "separat separate separately separați separată",
  "lucru work muncă munca working muncii",
  "somn sleep sleeping dorm dormi dormit doarme adormit slept",
  "familie family famille familia familiei",
  "tată father dad tatăl tatălui tătic tăticule tăticul",
  "ploaie rain raining ploii ploua plouat rainy",
  "sandviș sandwich sandvișul sandvișuri sandwiches",
  "băuturi drinks drink băutură băuturile",
  "publicare publish published publica publicat publicăm",
  "reproș reproach reproșat criticat mustrat greșit urât",
  "negociere negotiation negocieri negotiations",
  "așteptare waiting wait aștept aștepta așteptat așteptam",
  "volum volume volumul volumele",
  "lună month lunar lunară monthly",
  "transport delivery transportul transportului transporturile călătorie cursa curse cursei run runs trips trip cursă",
  "publicitate advertising promovarea promovare",
  "număr number count numărul numarului",
  "întrebare question asked întrebarea întrebat întrebau",
  "firmă company business firma firmei",
  "combustibil fuel petrol combustibilul carburant carburantul",
  "liniștit quiet quietest liniștită liniștite",
  "vină fault blame vinovați vinovat",
  "răspuns reply answer răspunsul answered",
  "îndepărtat remove removed scos scoatem scoate scoasă",
  "rezultat result results rezultatele",
  "renunțare withdrew renunțase renunțaseră renunțat",
  "livrare deliveries deliver livrăm livrează livrarea",
  "clar clear understand înțeles înțeleg",
  "revelion 31 revelionul",
  "factură invoice invoices factura facturi facturile facturii",
  "restricție restriction restrictions restricții restricțiile",
  "mulțumit happy pleased fericit",
  "merge works mergea",
  "amânare postpone postponed amânarea amânat amânată",
  "lucrări construction renovations lucrările lucrare renovare construcție",
  "adoptat adopted adoptați adoptate adoptată",
  "cumpărat bought buy buying cumpăr cumpăra",
  "terminat finish termin termini finished termina",
  "scanare scan scanned scanat",
  "schimbat change changed schimba schimbare",
  "păstrat keep kept ținut ținuți ținem ținute",
  "împreună together",
  "casă home acasă",
  "iar again nou",
  "înainte before",
  "restul rest",
  "an year anul",
  "acces access accesul",
  "consum consumption consumul",

  "limbă language limba",
  "anglia england angliei",
  "traversare cross crossing trecerea trecere",
  "duminică sunday dimanche",
  "site website site-ul site-ului siteul siteului websites",
  "cod code codes codul coduri codurile",
  "conectare connect login conectarea conectez conecta conectat connected",
  "blocare blocked block blocarea blocate blocat blocau",
].map((line) => line.split(" "));

const words = new Map<string, string[]>();
const extensions = new Map<string[], string[]>();
for (const forms of vocabulary) {
  for (const word of forms) words.set(foldText(word), forms);
}
for (const forms of vocabulary) {
  const base = family(forms[0]);
  if (!base) continue;
  extensions.set(base, forms);
  // Don't suggest an inherited translation assigned to a different concept.
  for (const word of base) {
    if (!words.has(foldText(word)) && family(word) === base) forms.push(word);
  }
}

export function recallFamily(word: string): string[] | undefined {
  const match = words.get(foldText(word));
  if (match) return match;
  const base = family(word);
  return base && (extensions.get(base) ?? base);
}
