import { foldText } from "../db/fold.js";
import { recallFamily } from "./vocabulary.js";

// Additional forms are for whole-word matching inside the restricted local
// readers only. They must never turn into broad search terms or person names.
// Resolve suffixes against a known lexicon, not by comparing word prefixes.
const local = new Map<string, string[]>();
for (const line of [
  "contract contracts agreements contracte contractele contractelor",
  "emit issue issuing issued emise emis emite emitem",
  "etapă stage stages etape etapele",
  "sărbătoare holiday holidays sărbători sărbătorile libere",
  "perioadă period perioada perioade",
  "planificare planning planned plan planul",
  "responsabil responsible responsibility responsabilitate",
  "aproape near nearby",
  "comision comisioane comisionul comisionului comisioanele commission commissions commision",
  "buget bugetul bugetului budget budgets budgeting",
  "trafic traficul traficului traffic congestion jam",
  "comandă comanda comandat comandasem comenzile order ordered ordering orders",
  "traducere traducerea traduce traduc traducea traducător translate translated translating translator traduction",
  "piese piesa piesele pieselor parts pieces",
  "reparație reparații reparat reparăm repare repair repairs repaired fix fixing fixed",
  "blocaj blocat blocați blocarea stuck blocked blockage",
  "urgență urgențe urgente urgent emergency emergencies",
  "expediere expediția shipment shipping expedition dispatch",
  "filmare filmarea filmările filmat video videos filming",
  "răbdare răbdarea patience patient",
  "adăpost adăposturi adăpostul adăposturile shelter shelters",
  "mostră mostre probe probele probelor samples sample",
  "recoltare recoltarea recoltat recoltăm prelevare sampling drawn",
  "vaccin vaccinuri vaccinurile vaccinare vaccinat vaccine vaccines vaccination vaccinated",
  "adresă address addresses adresei adresa adrese",
  "semnat signed semnate semnată semnătura signature",
  "reducere discount discounts reduceri reducerile",
  "preț prices prețuri prețurile",
  "certificat certificate certificates certificatele certificatul certificatelor cert",
  "termen deadline deadlines termenul termene",
  "copie copy copies copiile copia",
  "electronic electronică electronice digital digitală",
  "descriere description descriptions descrieri descrierea",
  "prezentare introduce introduction prezentarea prezint prezentat",
  "promovare promote promoting promoted promovarea promova",
  "recomandare recommend recommendation recomand recomanzi recomandări",
  "închiriere rental rent rentals închirieri închirierea",
  "angajat employee hired employees angajare angajări",
  "muncă work job working jobs lucra lucrezi",
  "jumătate half jumătatea halves",
  "persoană people persons persoane persoanele persoanei",
  "sunteți suntem ești",
  "odihnă rest rested odihnim odihneam odihnit",
  "somn sleep slept dormit dormisem dormeam sleeping adormit",
  "ajutor help helping ajut ajuta ajute",
  "colet parcel parcels packages package colete coletele",
  "donație donation donations donații donațiile",
  "pachet package packages pachete pachetele",
  "cadou gift gifts present presents cadouri cadourile",
  "pat bed beds paturi paturile",
  "hrană food feed mâncare mâncarea",
  "uscat dry uscată uscate",
  "gol empty goală goale",
  "garaj garage garages garajul",
  "palet pallet pallets paleți",
  "camion truck lorry trucks camionul",
  "alb white albă albe",
  "interior inside indoors înăuntru",
  "exterior outside outdoors afară",
  "parc park parks parcul",
  "amendă fine fines amenda amenzi penalizare penalty",
  "sigur safe secure sigură siguranță safety",
  "stadion stadium stadionului",
  "parcare parking parcarea parcări parked parcat parcați",
  "oprire stop stops opriri oprirea",
  "microbuz minibus autocar coach autobuz bus",
  "loc seat seats locuri locurile",
  "cușcă cage cages crate crates kennel kennels cuști cuștile cuștilor",
  "pui puppy puppies puilor puii",
  "adoptator adopter adopters adoptatori adoptatorii adoptatorilor",
  "dublu double dublă duble",
  "logistică logistics logistic logistice",
  "tahograf tachograph tachographs tacho tahografe tahografele tahografelor taho",
  "furtun hose hoses furtunul",
  "defecțiune breakdown fault defecțiunea stricat",
  "feribot ferry ferries bac bacul",
  "bord board boarding onboard îmbarcare îmbarcarea",
  "vamă customs vama vamal vamale",
  "traseu route routes rută ruta traseul rutier",
  "hartă map maps hărți hărțile",
  "orar timetable schedule orarul orele",
  "pauză break breaks pauze pauza",
  "târziu late întârziat",
  "sosire arrival arrive arrives arriving arrived sosirea sosit ajunge ajung",
  "plecare departure leave leaving depart plecării plecarea pleacă plece plecăm",
  "intrare entry enter entering entered intrarea intrării intrat intrasem",
  "casă house home acasă",
  "întoarcere return back înapoi întors revenire",
  "email e-mail emailul emailului mail emailuri emails",
  "confirmare confirm confirmed confirmation confirmat confirma confirmată confirmate",
  "risc risk risks risking riscul riscant",
  "avertizare warning alert avertizarea alertă",
  "meteo weather vreme vremea",
  "căldură heat hot hotter temperature temperatures cald caniculă",
  "frig cold îngheț",
  "zăpadă snow ninsoare ninge",
  "vânt wind windy vântul",
  "scoția scotland scottish scoției",
  "franța france french franței",
  "germania germany german germaniei",
  "românia romania romanian româniei",
  "crăciun christmas xmas crăciunul",
  "paște easter paști",
  "weekend weekends sâmbăta duminica saturdays sundays",
  "luni monday mondays",
  "marți tuesday tuesdays",
  "miercuri wednesday wednesdays",
  "joi thursday thursdays",
  "vineri friday fridays",
  "sâmbătă saturday saturdays",
  "duminică sunday sundays",
  "ianuarie january jan",
  "februarie february feb",
  "martie march mar",
  "aprilie april apr",
  "iunie june jun",
  "iulie july jul",
  "august aug",
  "septembrie september sept sep",
  "octombrie october oct",
  "noiembrie november nov",
  "decembrie december dec",
]) {
  const forms = [...new Set(line.split(" ").map(foldText))];
  for (const word of forms) if (!local.has(word)) local.set(word, forms);
}

export function localForms(token: string) {
  const key = foldText(token);
  if (/^\p{Lu}{2,8}(-(?:uri|urile|urilor|ul|ului))?$/u.test(token)) {
    const [base] = key.split("-");
    return [base, ...["uri", "urile", "urilor", "ul", "ului", "u"].map((end) => base + end)];
  }
  let stem = key;
  if (!local.has(key) && !recallFamily(key)) {
    for (const ending of ["urilor", "elor", "ului", "urile", "ilor", "ele", "uri", "ul", "le", "s"]) {
      if (!key.endsWith(ending)) continue;
      const root = key.slice(0, -ending.length);
      if (root.length >= 4 && (local.has(root) || recallFamily(root))) {
        stem = root;
        break;
      }
    }
  }
  return [...new Set([key, stem, ...(local.get(stem) ?? []), ...(recallFamily(stem) ?? []).map(foldText)])];
}
