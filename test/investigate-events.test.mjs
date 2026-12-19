import test from "node:test";
import assert from "node:assert/strict";
import { investigate } from "../dist/investigate/engine.js";
import { display } from "../dist/investigate/display.js";

const start = Date.parse("2026-03-04T10:00:00Z");
const hour = 3600000;
const where = "Unde era preluarea lui Pixel în Leeds?";
const when = "La ce oră mă vedeam cu Sorina și ce trebuia să-i dau?";
const docs = "Ce mai trebuia verificat la actele pentru Pongo?";
const address = "45 Abbey Street, Leeds";
const collection = "Pixel will be picked up in Leeds.";
const preparing = "We're preparing Pongo's paperwork. Please double-check the address.";
const checking = "Pongo’s adopters did not receive the documentation, can you check?";
const meet = "Hi Sorina, I'll be there at 11:35";
const handover = "I left a folder for Sorina. Could you pass it on?";

async function pair(query, left, right, gap, { wa = {}, me = {}, more = [], input = {} } = {}) {
  const first = new Date(start).toISOString(),
    second = new Date(start + gap * hour).toISOString();
  const result = await investigate({ query, ...input }, async (s, name) => {
    if (name === "find_contact") return s === "whatsapp" ? { account_id: "a", status: "not_found" } : { matches: [] };
    return s === "whatsapp"
      ? {
          account_id: "a",
          messages: [
            { chat_id: "1@lid", message_id: "a", timestamp: first, text: left, ...wa },
            ...more.map((text, i) => ({ chat_id: i + 2 + "@lid", message_id: "m" + i, timestamp: first, text })),
          ],
        }
      : {
          matches: [
            {
              chat_id: "peer",
              chat_kind: "individual",
              message: { id: "b", chat_id: "peer", time: second, text: right, ...me },
            },
          ],
        };
  });
  assert.deepEqual(result.confirmed_links, []);
  return result;
}
for (const [query, left, right, hours, reason] of [
  [where, address, collection, 8, "pickup_address"],
  [docs, preparing, checking, 11 * 24, "document_followup"],
  [when, meet, handover, -0.5, "meeting_handoff"],
]) {
  test("evidence can answer different parts of a question: " + reason, async () => {
    for (const [a, b, t] of [
      [left, right, hours],
      [right, left, -hours],
    ]) {
      const result = await pair(query, a, b, t);
      assert.equal(result.assessment, "possible_connection");
      assert.deepEqual(result.episodes[0].reasons, [reason]);
      assert.deepEqual(result.episodes[0].indices, [0, 1]);
      assert.match(display(result), /Posibil episod comun/);
    }
  });
}

test("a place, a person, a date or generic paperwork alone is insufficient", async () => {
  for (const [q, a, b, h] of [
    [where, address, "See you in Leeds", 1],
    [where, address, "Another parcel will be picked up in Leeds", 1],
    [where, "I live in Leeds", collection, 1],
    [where, address, collection, 70],
    [docs, preparing, checking, 40 * 24],
    [docs, "Pongo's home address", checking, 9 * 24],
    [docs, preparing, "Nico's paperwork, can you check?", 11 * 24],
    [docs, "Pongo's paperwork", "Pongo's documentation", 11 * 24],
    [when, meet, "I am visiting Sorina", 0.5],
    [when, "Good morning Sorina", handover, 0.5],
    [when, meet, "Please give the folder to Andrei. Sorina rang me.", 0.5],
    [when, meet, handover, 48],
    [when, meet + " AB-445", handover + " GH-978", 0.5],
  ])
    assert.equal((await pair(q, a, b, h)).assessment, "separate_evidence", a + " / " + b);
});

test("restricted evidence, hidden chats and orphan context cannot establish an event", async () => {
  for (const extra of [
    { me: { private: true } },
    { wa: { tags: ["#no-catchup"] } },
    { wa: { matched: "context" } },
    { wa: { account_id: "b" } },
    { input: { since: "2026-03-05" } },
    { input: { limit: 1 } },
  ]) {
    const r = await pair(where, address, collection, 7, extra);
    assert.ok(!r.episodes.some((e) => e.sources.length > 1));
  }
});

test("owner, recipient and action must belong together, with an unambiguous date order", async () => {
  for (const [q, a, b, h] of [
    [docs, preparing, "Nico's documents were missing. The toy for Pongo arrived.", 11 * 24],
    [docs, preparing, checking, 0],
    [docs, checking, preparing, 0],
    [when, meet, "Please give the files to Andrei. I have a question for Sorina instead.", 0.5],
    [when, meet, "Can you give my best regards to Sorina?", 0.5],
    [when, meet, "I sent a boarding pass to Sorina last winter.", 0.5],
    [where, "Pixel, 52 Oak Street, York", collection, 1],
    [where, address, "Pixel is not being picked up in Leeds.", 1],
    [where, address, "Pixel will be picked up in York. Leeds is too far.", 1],
  ])
    assert.equal((await pair(q, a, b, h)).assessment, "separate_evidence", a + " / " + b);
  assert.equal(
    (await pair(where, address, collection, 2, { more: ["12 Different Street, Leeds"] })).assessment,
    "separate_evidence"
  );
});
test("the same code supports an appointment even when there is a competing time", async () => {
  const answer = await pair(when, meet + " AB-456", handover + " AB-456", 1, {
    more: ["Hi Sorina, I'll be there at 13:15"],
    input: { limit: 2 },
  });
  assert.ok(answer.timeline.some((x) => x.message_id === "a"));
});
test("lowercase questions, Romanian clock hours and handoffs", async () => {
  for (const [q, a, b, h] of [
    [
      when.toLowerCase(),
      "Salut Sorina, ne vedem la ora 11.",
      "I-am lăsat dosarul pentru Sorina, poți să i-l dai?",
      0.5,
    ],
    [docs.toLowerCase(), preparing, checking, 11 * 24],
    [where.toLowerCase(), address, collection, 1],
  ])
    assert.equal((await pair(q, a, b, h)).assessment, "possible_connection");
});
test("a multi-stop request requires the requested codes, not a single coincidental stop", async () => {
  const q = "Ce traseu are opririle NW17 și TR33?";
  const answer = await pair(q, "NW17 PL45 ST13 TR33", "First TR33, then NW17, finally LP75", 2);
  assert.deepEqual(answer.episodes[0].reasons, ["requested_references"]);
  assert.equal((await pair(q, "NW17", "NW17", 2)).assessment, "separate_evidence");
});
test("date, delivery instructions and requested details can be spread across languages", async () => {
  for (const [q, a, b, h, why] of [
    [
      "În ce zi pleacă terrier-ul în februarie?",
      "Ai un terrier care pleacă în februarie?",
      "The terrier is travelling on 17th February.",
      4,
      "departure_date",
    ],
    [
      "Ce trebuia ținut minte când îl lăsam pe Pongo?",
      "Pongo are un colet, nu uitați să-l dați",
      "For Pongo, our house is hard to find.",
      4,
      "delivery_instructions",
    ],
    [
      "Cu cine era trecut Pongo și ce date mi se cereau?",
      "Albert, Pongo și Molly",
      "Am nevoie de datele pentru Pongo.",
      9 * 24,
      "roster_details",
    ],
  ]) {
    const answer = await pair(q, a, b, h);
    assert.deepEqual(answer.episodes[0].reasons, [why], q);
    assert.equal((await pair(q, a, b, 40 * 24)).assessment, "separate_evidence");
  }
});

test("two disjoint corroborated pairs survive a bridge that only agrees with part of the second pair", async () => {
  const { organize } = await import("../dist/investigate/episodes.js");
  const hits = ["concert pian", "concert pian", "concert pian opera", "concert opera"].map((text, i) => ({
    item: {
      source: i % 2 ? "mezzenger" : "whatsapp",
      chat_id: i % 2 ? "peer" : "1@lid",
      message_id: String(i),
      timestamp: new Date(start + i * 1000).toISOString(),
      text,
      match: "query",
    },
    score: 40 - i * 5,
  }));
  const result = organize(hits, "concert pian opera", [], 12);
  assert.deepEqual(
    result.episodes.map((e) => e.indices),
    [
      [0, 1],
      [2, 3],
    ]
  );
});
test("boilerplate in unrelated OCR and attachments cannot connect a named case", async () => {
  const boilerplate = "Data emiterii certificatului european pentru deplasarea animalelor";
  const a = await pair("Ce date se cereau pentru Pongo?", "[image]", "[file]", 0.5, {
    wa: { ocr_text: boilerplate },
    me: { doc_text: boilerplate },
  });
  assert.equal(a.assessment, "separate_evidence");
  const b = await pair("Ce date se cereau pentru Pongo?", "[image]", "[file]", 0.5, {
    wa: { ocr_text: boilerplate + " AB-122" },
    me: { doc_text: boilerplate + " AB-122" },
  });
  assert.equal(b.assessment, "separate_evidence");
});
test("a greeting in a caption does not authorize the time from a different media field", async () => {
  const result = await pair(when, "Hi Sorina", handover, 1, { wa: { transcript: "I'll be there at 11:35" } });
  assert.equal(result.assessment, "separate_evidence");
});

test("repeated address questions compare the whole address, without implying the same trip", async () => {
  const q = "Ce adresă din Yorkshire apărea de două ori?";
  const block = "56 Cedar Street\nLeeds\nYorkshire\nLS1 2AB";
  const first = "Lucas\n" + block;
  const second = "Mara\n\n" + block.toUpperCase();
  const same = await pair(q, first, second, 8 * 24);
  assert.equal(same.episodes[0].association, "shared_location");
  assert.deepEqual(same.episodes[0].reasons, ["repeated_address"]);
  assert.match(display(same), /Adresă repetată/);
  assert.deepEqual(same.confirmed_links, []);
  for (const different of [
    second.replace("56", "156"),
    second.replace("2AB", "2AC"),
    second.replace("CEDAR", "ELM"),
    second.replace("LEEDS", "YORK"),
  ])
    assert.equal((await pair(q, first, different, 8 * 24)).assessment, "separate_evidence");
  assert.equal((await pair("Când pleacă Mara din Yorkshire?", first, second, 8 * 24)).assessment, "separate_evidence");
});

test("the Romanian word for a municipality doesn't switch ordinary questions into address comparisons", async () => {
  const answer = await pair("În ce comună era adresa pentru preluarea lui Pixel în Leeds?", address, collection, 2);
  assert.deepEqual(answer.episodes[0].reasons, ["pickup_address"]);
});

test("do not collapse different units or assign a handoff to an excluded recipient", async () => {
  const q = "Ce adresă din Yorkshire apărea de două ori?";
  const block = "56 Cedar Street\nLeeds\nYorkshire\nLS1 2AB";
  for (const prefix of ["Flat ", "Apt #", "Unit "]) {
    const r = await pair(q, prefix + "3\n" + block, prefix + "4\n" + block, 8 * 24);
    assert.equal(r.assessment, "separate_evidence");
  }
  for (const s of [
    "The folder is for Andrei, not for Sorina.",
    "I will give the folder to Andrei, not to Sorina.",
    "Dosarul este pentru Dan, nu pentru Sorina.",
  ]) {
    assert.equal((await pair(when, meet, s, 0.5)).assessment, "separate_evidence");
  }
});
test("departure dates come from the travel sentence and agree across both date orders", async () => {
  const q = "În ce zi pleacă Sorina în februarie?";
  const first = "Sorina pleacă pe 12 februarie.";
  const second = "Sorina is travelling on February 17.";
  assert.equal((await pair(q, first, second, 3)).assessment, "separate_evidence");
  assert.equal(
    (
      await pair(
        q,
        "Sorina pleacă în februarie.",
        "02 February is a bank holiday. Sorina is travelling in February.",
        3
      )
    ).assessment,
    "separate_evidence"
  );
  assert.deepEqual((await pair(q, "Sorina pleacă în februarie.", second, 3)).episodes[0].reasons, ["departure_date"]);
});

test("date options in a travel question survive planning and must be corroborated together", async () => {
  const q = "Ce variante de transport erau pentru 05.03 și 21.03?";
  const probes = [];
  const r = await investigate({ query: q }, async (s, name, args) => {
    if (name === "find_contact") return s === "whatsapp" ? { account_id: "a", status: "not_found" } : { matches: [] };
    probes.push(args.query);
    const valid = args.query === "05.03" || args.query === "21.03";
    const row = {
      text: s === "whatsapp" ? "05.03 sau 21.03" : "Seats available\n21.03\n05.03",
      timestamp: new Date(start).toISOString(),
    };
    return s === "whatsapp"
      ? { account_id: "a", messages: valid ? [{ chat_id: "1@lid", message_id: "a", ...row }] : [] }
      : {
          matches: valid
            ? [{ chat_id: "peer", chat_kind: "individual", message: { id: "b", chat_id: "peer", ...row } }]
            : [],
        };
  });
  assert.ok(probes.includes("05.03") && probes.includes("21.03"));
  assert.deepEqual(r.episodes[0].reasons, ["date_options"]);
  for (const other of [
    "05.03 or 22.03",
    "05.03.2027 or 21.03.2027",
    "https://example.invalid/05.03/21.03",
    "05.03 EUR and 21.03 EUR",
  ]) {
    assert.equal((await pair(q, "05.03 or 21.03", other, 1)).assessment, "separate_evidence");
  }
});
test("a short alert needs an immediate problem explanation about the named subject and the question", async () => {
  const q = "Ce problemă a avut Nela de nu a putut pleca?";
  const alert = "Nela has a problem";
  const cause = "Nela nu poate pleca, lipsește documentul";
  assert.deepEqual((await pair(q, alert, cause, 0.05)).episodes[0].reasons, ["incident_detail"]);
  for (const [a, b, t] of [
    [alert, cause, 2],
    [alert, "Nela nu are timp de altele", 0.05],
    [alert, "Maria nu poate pleca", 0.05],
    ["No problem with Nela", cause, 0.05],
  ]) {
    assert.equal((await pair(q, a, b, t)).assessment, "separate_evidence");
  }
});
test("politeness and generic calendar phrases cannot join unrelated bookings", async () => {
  const q = "În ce lună mi s-au cerut date disponibile?";
  assert.equal(
    (
      await pair(
        q,
        "Bună ziua, aveți date pentru transport în luna martie?",
        "Bună ziua, în luna aprilie ce date aveți pentru aniversare?",
        70
      )
    ).assessment,
    "separate_evidence"
  );
});
