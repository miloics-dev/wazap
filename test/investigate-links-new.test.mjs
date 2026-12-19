import test from "node:test";
import assert from "node:assert/strict";
import { organize } from "../dist/investigate/episodes.js";

const hour = 3600000;
function link(query, left, right, hours = 1, extra = {}) {
  const hits = [left, right].map((text, i) => ({
    score: 10,
    item: {
      text,
      source: i ? "mezzenger" : "whatsapp",
      message_id: String(i),
      chat_id: i ? "peer" : "example@lid",
      timestamp: new Date(i * hours * hour).toISOString(),
      match: "query",
      from_me: Boolean(i),
      ...(i ? extra : {}),
    },
  }));
  const result = organize(hits, query, [], 5);
  return result.episodes.find((e) => e.sources.length === 2)?.reasons[0];
}

test("sending boilerplate and distinct subjects on the same form remain separate", () => {
  assert.equal(
    link("Ce trimit imediat după ce vine oferta?", "Trimit imediat după ofertă", "Trimit imediat niște poze", 25),
    undefined
  );
  assert.equal(
    link(
      "Ce lipsea din import paperwork pentru Tovo și pentru Rilo?",
      "For Tovo's import paperwork please confirm the registered address and number",
      "For Rilo's import paperwork please confirm the registered address and number"
    ),
    undefined
  );
});

test("several named roster entries survive delays, a single name cannot establish a link", () => {
  const q = "Cine a fost pe lista cu Rilo și Tovo?";
  const roster = "Tovo\nOrvi\nRilo\nNeko";
  assert.equal(link(q, roster, "Rilo și Tovo sunt împreună?", 24 * 22), "named_roster");
  assert.equal(link(q, "Rilo și Tovo sunt împreună?", roster, 24 * 22), "named_roster");
  assert.equal(link(q, roster, "Numai Rilo", 24 * 22), undefined);
  assert.equal(link(q, roster, "Rilo și Tovo", 24 * 46), undefined);
  assert.equal(link(q, roster, "Rilo și Tovo", 24 * 22, { chat_kind: "group" }), undefined);
  assert.equal(link(q, roster, "Rilo și Tovo", 24 * 22, { anchor_id: "x", match: "context" }), undefined);
  assert.equal(link(q, roster + "\nZX-045", "Rilo și Tovo AB-635", 24 * 22), undefined);
  assert.equal(
    link("Cine era pe lista de plecare după testul pentru Rilo?", roster, "Rilo tested negative, is travel confirmed?", 48),
    "roster_result"
  );
});

test("contact forwarding requires exact cards, a direction and a contact question", () => {
  const q = "Ce contact am trimis mai departe?";
  const number = "0".repeat(10);
  const card = number + " Tovo";
  const forward = "Contact:\n" + card;
  assert.equal(link(q, card, forward, 1 / 60), "forwarded_contact");
  assert.equal(link(q, card, forward, 1 / 60, { from_me: false }), undefined);
  assert.equal(link(q, card, forward, 1 / 60, { truncated: true }), undefined);
  assert.equal(link(q, card, forward, 0.5), undefined);
  assert.equal(link(q, card, forward.replace("0", "1"), 1 / 60), undefined);
  assert.equal(link(q, card, forward.replace("Tovo", "Rilo"), 1 / 60), undefined);
  assert.equal(link(q, "Invoice " + card, forward, 1 / 60), undefined);
  assert.equal(link("Ce am trimis?", card, forward, 1 / 60), undefined);
});

test("dates and plans require two compatible roles for the same subject", () => {
  assert.equal(
    link("Ce oră era în program pentru Tovo?", "Rilo 22:24\nTovo 10:35\nOrvi 12:30", "TOVO\nExample\nXX2 1ZZ"),
    "scheduled_destination"
  );
  assert.equal(
    link(
      "Când urcam spre Lumara și cum era întoarcerea?",
      "Urcăm înspre Lumara",
      "La întoarcerea din Lumara ajung la 20:40."
    ),
    "return_schedule"
  );
  assert.equal(
    link(
      "Când urcam spre Lumara și cum era întoarcerea?",
      "Urcăm înspre Lumara",
      "La întoarcerea din Garto ajung la 20:40. Lumara e departe."
    ),
    undefined
  );
  assert.equal(link("Cu cine fac schimb pentru Tovo?", "Tovo vine la mine", "We can swap with Tovo."), "handoff_plan");
  assert.equal(
    link("Cu cine fac schimb pentru Tovo?", "Tovo vine la mine", "We can swap with Rilo. Tovo travels later."),
    undefined
  );
  assert.equal(
    link(
      "Ce estimare era la predare pentru Tovo?",
      "The ETA will follow. Check the email for Tovo.",
      "Last drop is Tovo, what time?",
      72
    ),
    "delivery_schedule"
  );
});

test("a request for a photo must name the subject of the missing tests", () => {
  const q = "Pentru cine lipseau testele și cine cerea o poză?";
  const tests = "Nu găsesc testul pentru Tovo și Rilo";
  assert.equal(link(q, tests, "Any picture of Rilo?", 120), "requested_photo");
  assert.equal(link(q, tests, "Any picture of Orvi?", 120), undefined);
  assert.equal(link(q, tests, "Any picture of Rilo?", 240), undefined);
});

test("a close bilingual relay needs a specific reason or expense in each excerpt", () => {
  assert.equal(
    link(
      "De ce nu e gata câinele de la Tovo?",
      "One from Tovo is not ready because of rabies",
      "De la Tovo nu e gata unul din cauza rabiei",
      0.1
    ),
    "departure_issue"
  );
  assert.equal(
    link(
      "De ce nu e gata câinele de la Tovo?",
      "One from Tovo is ready",
      "De la Tovo nu e gata unul din cauza rabiei",
      0.1
    ),
    undefined
  );
  assert.equal(
    link("Cine plătește trenul?", "Cine plătește trenul?", "Will they reimburse the train?", 0.3),
    "travel_expense"
  );
  assert.equal(
    link("Cine plătește trenul?", "Cine plătește trenul?", "They reimburse the flight. The train is late.", 0.3),
    undefined
  );
  assert.equal(
    link("Ce rol avea Tovo la colectare?", "Tovo Derino aduce tot", "Our coordinator is Derino Tovo"),
    "named_handoff"
  );
  assert.equal(
    link("Ce rol avea Tovo la colectare?", "Tovo Derino aduce tot", "Our coordinator is Orvi Tovo"),
    undefined
  );
  assert.equal(
    link(
      "Ce scria după retestare despre inconclusive?",
      "The retest was inconclusive",
      "Please explain the inconclusive finding"
    ),
    "test_followup"
  );
  assert.equal(
    link(
      "Ce trebuie să restituie pentru Tovo?",
      "For Tovo: refund the adoption fees.",
      "I'll return Tovo's adoption fee",
      96
    ),
    "fee_followup"
  );
});
test("unrelated names in greetings, negations and prose are not matching roles", () => {
  for (const [q, a, b] of [
    ["Cu cine fac schimb pentru Tovo?", "Tovo vine la mine", "No swap with Tovo."],
    [
      "Cine era pe lista cu Rilo și Tovo?",
      "Tovo nu vine.\nRilo nu este aici.\nTe rog nu îi căuta.",
      "Rilo și Tovo, vă așteptăm.",
    ],
    ["Ce contact am trimis mai departe?", "0000000000 Tovo", "Invoice: 0000000000 Tovo"],
    [
      "Pentru cine lipseau testele și cine cerea o poză?",
      "Hello Tovo, I cannot find tests for Rilo.",
      "Any picture of Tovo?",
    ],
    [
      "Ce trebuie să restituie pentru Tovo?",
      "Tovo, hello. Need to refund adoption fee for Rilo.",
      "Return Tovo adoption fee.",
    ],
    [
      "Ce lipsea din import paperwork pentru tovo și pentru rilo?",
      "For Tovo's import paperwork please confirm the registered address and number",
      "For Rilo's import paperwork please confirm the registered address and number",
    ],
  ])
    assert.equal(link(q, a, b, 1 / 60), undefined, q);
});

test("conflicting subjects, explicit roster exclusions and shared identifiers", () => {
  assert.equal(
    link("Cine a fost pe lista cu Rilo și Tovo?", "Rilo\nFifi\nTovo", "Rilo și Tovo nu sunt pe listă", 22 * 24),
    undefined
  );
  assert.equal(
    link("Cum am folosit factura între Ana și Sorina?", "Ana INV-5832", "Sorina INV-5832", 2),
    "shared_reference"
  );
  assert.equal(
    link(
      "Cine plătește trenul pentru Ioana?",
      "Will Ana pay for the train in Dublin?",
      "Will they reimburse the train to Bristol for Simon?",
      0.3
    ),
    undefined
  );
  assert.equal(
    link(
      "De ce a fost retestare pentru Noah după inconclusive?",
      "Milo retest was inconclusive",
      "Please explain the inconclusive finding for Ben",
      24
    ),
    undefined
  );
});
test("a named pickup requires a matching destination, never a partial postcode", () => {
  const q = "Ce adresă aveam pentru Rilo în Eastford după preluare?";
  const a = "Rilo\n10 Test Lane\nEastford XX1 2YZ";
  const b = "I collected Rilo last week. Near Eastford xx1 2yz";
  assert.equal(link(q, a, b, 24 * 20), "pickup_destination");
  assert.equal(link(q, a, b.replace("2yz", "4yz"), 24 * 20), undefined);
  assert.equal(link(q, a, b + " Other shipment AA1 1AB", 24 * 20), undefined);
  assert.equal(link(q, a, b.replace("Rilo", "Tovo"), 24 * 20), undefined);
});
test("separate clauses must not transfer a different person's role or time", () => {
  assert.equal(
    link(
      "Ce rol avea Tovo la colectare?",
      "Tovo Derino m-a sunat. Sorin aduce tot",
      "Nadia is the coordinator. Derino Tovo needs to pay",
      18
    ),
    undefined
  );
  assert.equal(
    link(
      "Când urcam spre Lumara și cum era întoarcerea?",
      "Urcăm înspre Lumara",
      "La întoarcerea din Lumara nu am nicio oră stabilită. Zborul de mâine pleacă la 11:42."
    ),
    undefined
  );
  assert.equal(
    link(
      "Ce estimare era la predare pentru Tovo?",
      "The ETA is only for Orla. I received the email for Tovo.",
      "Last drop is Tovo, what time?",
      72
    ),
    undefined
  );
});
test("two boilerplate documents need more than one incidental detail from a long question", () => {
  const q = "Ce discount era la asigurarea full și când apărea codul de reducere?";
  const caption = "Full name. Contact details. Business license form. Full application";
  const hits = ["whatsapp", "mezzenger"].map((source, i) => ({
    score: 10,
    item: {
      source,
      chat_id: "test",
      message_id: "m" + i,
      doc_text: caption,
      timestamp: "2026-03-01T10:01:00Z",
      match: "keyword",
    },
  }));
  assert.equal(organize(hits, q, [], 12).episodes.length, 2);
});
test("a detailed comparison cannot link generic templates for an unrequested third subject", () => {
  assert.equal(
    link(
      "Ce acte lipseau din import paperwork la Orvi și ce mai trebuia pentru Rilo?",
      "For Orvi's import paperwork please confirm the registered address and number",
      "For Tovo's import paperwork please confirm the registered address and number"
    ),
    undefined
  );
  assert.equal(
    link(
      "Când închiriam o mașină pentru vacanța în Scoția?",
      "I took the car past the airport",
      "The car stayed near the airport",
      1
    ),
    undefined
  );
});
