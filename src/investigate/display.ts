import type { investigate } from "./engine.js";
import { clip, type Source } from "./evidence.js";

const platforms: Record<Source, string> = { whatsapp: "WhatsApp", mezzenger: "Messenger" };
const reasons = {
  requested_subject: "același nume cerut apare alături de indicii suplimentare, verifică identitatea",
  two_clauses: "indicii diferite pentru fiecare parte a întrebării, verifică interlocutorii",
  indexed_details: "repere comune în textele celor două conversații",
  same_sequence: "același subiect într-o serie de mesaje apropiate",
  postal_comparison: "același cod poștal, verifică separat adresa și apartamentul",
  matching_text: "același text în cele două conversații, verifică destinatarii",
  subject_details: "același nume și detalii complementare, identitatea trebuie verificată",
  named_updates: "detalii din discuțiile cu interlocutorii menționați, legătura trebuie verificată",
  parallel_updates: "aceleași detalii comunicate la interval scurt",
  travel_progress: "etape compatibile ale unei deplasări, verifică ora și destinația",
  pickup_destination: "preluarea și destinația au repere și cod poștal comune",
  forwarded_contact: "aceeași fișă de contact primită și apoi trimisă",
  named_roster: "mai multe nume cerute apar împreună",
  roster_result: "un nume din listă apare și lângă rezultatul testului",
  scheduled_destination: "același nume în program și în fișa de adresă",
  travel_expense: "cereri apropiate despre plata trenului",
  test_followup: "rezultatul retestării și solicitarea unei explicații",
  requested_photo: "același nume în cererea de fotografie și căutarea testului",
  departure_issue: "același motiv de amânare pentru același nume",
  vehicle_drop: "intenția de a lăsa un vehicul și confirmarea ulterioară, obiectul este subînțeles",
  role_split: "posibilă preluare și împărțire a responsabilităților",
  regular_trip: "frecvență propusă și posibilă schimbare de colaborare",
  post_response: "menționare publică și reproș apropiat în timp, destinatar neconfirmat",
  company_registration: "deschidere și înregistrare în aceeași țară, firma nu e identificată complet",
  dispatch_counts: "totalul corespunde numeric, lotul trebuie verificat",
  delivery_terms: "întrebare și condiții pentru livrare, posibil în situații diferite",
  clarification: "nelămurire și întrebare apropiate în timp, cu același prenume",
  approval_question: "întrebare despre acte și aprobare în așteptare, verifică dosarul",
  alternative_trip: "căutarea unui transport și propunerea unei alternative, traseu neconfirmat",
  itemized_cost: "tarif și poziție în calcul, beneficiarul trebuie verificat",
  work_schedule: "observații diferite despre programul de lucru",
  reached_contact: "încercarea de contact și răspunsul ulterior",
  kennel_wait: "ședere înainte de plecare, verifică dacă este aceeași cursă",
  collection_count: "număr și nume compatibile, verifică lista",
  roster_change: "număr anunțat și posibilă actualizare a listei",
  date_acceptance: "aceeași zi din lună, verifică luna și grupul vizat",
  named_handoff: "același nume complet apare în legătură cu preluarea",
  return_schedule: "deplasarea și programul întoarcerii menționează același loc",
  handoff_plan: "primirea și schimbul menționează același nume",
  delivery_schedule: "estimarea și discuția despre predare menționează același nume",
  fee_followup: "mesaje despre restituirea taxei pentru același nume",
  date_options: "aceleași variante de dată în ambele mesaje",
  incident_detail: "semnalarea unei probleme și explicația apropiată în timp",
  repeated_address: "aceeași adresă poștală, posibil în situații diferite",
  requested_references: "toate codurile cerute apar în ambele mesaje",
  departure_date: "aceeași plecare posibilă, cu luna și ziua precizate",
  delivery_instructions: "instrucțiuni de predare și de acces pentru același subiect",
  roster_details: "numele apare într-o listă și într-o solicitare de detalii",
  pickup_address: "adresa și preluarea menționează același loc",
  meeting_handoff: "ora întâlnirii și obiectul de predat apar lângă același nume",
  document_followup: "pregătirea actelor și o verificare ulterioară pentru același nume",
  same_chat_and_topic: "același subiect în aceeași conversație",
  shared_reference: "același cod de referință",
  confirmed_pair_and_topic: "contact confirmat și subiect comun",
  topic_and_time: "detalii comune apropiate în timp",
  distinctive_overlap: "mai multe detalii comune",
};

// Excerpts and contact names are untrusted even when the archive is local.
function line(text: string) {
  return text
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function direction(fromMe: boolean | undefined) {
  return fromMe === true ? "trimis de tine" : fromMe === false ? "primit" : "autor necunoscut";
}
export function display(
  result: Awaited<ReturnType<typeof investigate>> & {
    memory?: ReturnType<import("./sequence.js").Sequences["details"]>;
  }
) {
  const format = new Intl.DateTimeFormat("ro-RO", { dateStyle: "medium", timeStyle: "short" });
  const lines = [
    "Memorie locală · " + format.resolvedOptions().timeZone,
    "Caut în arhivele deja sincronizate. Mesajele recente pot lipsi.",
  ];
  for (const c of result.coverage) {
    const failed = c.issues.some((issue) =>
      [
        "missing_daemon",
        "missing_archive",
        "structured_required",
        "backend_error",
        "timeout",
        "cancelled",
        "account_mismatch",
        "invalid_result",
      ].includes(issue)
    );
    const count = result.timeline.filter((item) => item.source === c.source).length;
    lines.push(
      platforms[c.source] +
        " · " +
        count +
        (count === 1 ? " fragment" : " fragmente") +
        (c.issues.includes("sync_incomplete") ? " · sincronizare incompletă sau întârziată" : "") +
        (failed ? " · sursă indisponibilă sau întreruptă" : c.issues.length ? " · căutare parțială" : "")
    );
  }
  if (result.uncertainties.includes("unconfirmed_identity"))
    lines.push("Identitatea contactului nu e confirmată între aplicații.");
  if (!result.timeline.length) lines.push("Nu am găsit dovezi suficiente în datele disponibile.");
  else if (result.assessment === "possible_connection")
    lines.push("Legăturile sunt posibile. Verifică mesajele originale înainte de a trage concluzii.");
  else lines.push("Nu am găsit o legătură suficient de clară între cele două aplicații.");
  if (result.uncertainties.includes("result_limit")) lines.push("Selecție limitată la cele mai relevante rezultate.");
  if (result.shared_mentions.length) {
    lines.push("", "Mențiuni de verificat separat. Pot fi persoane sau întâmplări diferite.");
    const citations = (indices: number[]) => indices.map((i) => "[" + (i + 1) + "]").join(" ");
    for (const m of result.shared_mentions)
      lines.push(
        "  «" + line(m.term) + "» · WhatsApp " + citations(m.whatsapp) + " · Messenger " + citations(m.mezzenger)
      );
  }
  for (const [n, e] of result.episodes.entries()) {
    const title =
      e.association === "related_details"
        ? "Detalii de comparat"
        : e.association === "shared_location"
          ? "Adresă repetată"
          : e.sources.length > 1
            ? "Posibil episod comun"
            : e.association === "single"
              ? "Rezultat separat"
              : "Posibil episod";
    lines.push(
      "",
      String(n + 1) + ". " + title + (e.reasons.length ? " · " + e.reasons.map((r) => reasons[r]).join(", ") : "")
    );
    for (const i of e.indices) {
      const row = result.timeline[i];
      const where = line(row.chat_name || row.chat_id);
      const note = row.match === "later" ? " · mesaj ulterior" : row.anchor_id ? " · context" : "";
      lines.push(
        "  [" +
          (i + 1) +
          "] " +
          format.format(Date.parse(row.timestamp)) +
          " · " +
          platforms[row.source] +
          " · " +
          where +
          " · " +
          direction(row.from_me) +
          (row.author_check ? " · verifică autorul presupus în întrebare" : "") +
          note
      );
      for (const [label, value] of [
        ["", row.text],
        ["Voce", row.transcript],
        ["Imagine", row.ocr_text],
        ["Document", row.doc_text],
        ["Hartă", row.map_text],
      ]) {
        if (!value) continue;
        const text = line(value);
        lines.push(
          "      " +
            (label ? label + " · " : "") +
            "«" +
            clip(text, 320) +
            (text.length > 320 || row.truncated ? "…" : "") +
            "»"
        );
      }
      lines.push("      ID " + line(row.message_id));
      const turn = result.memory?.follow_ups?.find((x) => x.index === i);
      if (turn) {
        const seconds = turn.elapsed_seconds;
        const wait =
          seconds < 60
            ? seconds + " s"
            : (seconds >= 3600 ? Math.floor(seconds / 3600) + " h " : "") + Math.floor((seconds % 3600) / 60) + " min";
        const ref =
          turn.timeline_index !== undefined
            ? "în fragmentul [" + (turn.timeline_index + 1) + "]"
            : "în context [" + (turn.context_index! + 1) + "]";
        lines.push(
          "      " +
            (turn.relation === "same_sender" ? "Același autor" : "Posibil răspuns") +
            " după " +
            wait +
            " " +
            ref +
            ". Verifică dacă se referă la aceeași întrebare."
        );
      }
      for (const pair of result.memory?.possible_replies ?? []) {
        if (pair.index === i && !turn)
          lines.push("      Posibil răspuns în fragmentul [" + String(pair.reply + 1) + "]. Verifică legătura.");
      }
      for (const [j, near] of (result.memory?.context ?? []).entries()) {
        if (near.index !== i) continue;
        lines.push(
          "      Context [" +
            (j + 1) +
            "] · " +
            format.format(Date.parse(near.timestamp)) +
            " · " +
            direction(near.from_me) +
            " · «" +
            line(near.text) +
            (near.truncated ? "…" : "") +
            "»",
          "      ID " + line(near.message_id)
        );
      }
    }
  }
  for (const change of result.contradictions)
    lines.push("Verifică o posibilă corecție între [" + (change.earlier + 1) + "] și [" + (change.later + 1) + "].");
  return lines.join("\n") + "\n";
}
