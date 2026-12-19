import test from "node:test";
import assert from "node:assert/strict";
import { organize } from "../dist/investigate/episodes.js";
import { conceptGroups, relevance } from "../dist/investigate/plan.js";
import { investigate } from "../dist/investigate/engine.js";
import { timeSignals } from "../dist/investigate/question-signals.js";
const min = 60000,
  day = 1440 * min;
function result(query, texts, delta = 2 * min, names = ["Sofia", "Lucian"], from = [true, true], extra = {}) {
  const hits = texts.map((text, i) => ({
    score: 20,
    item: {
      source: i ? "mezzenger" : "whatsapp",
      chat_id: i ? "other" : "123@lid",
      chat_name: names[i],
      message_id: "m" + i,
      timestamp: new Date(1762000000000 + delta * i).toISOString(),
      text,
      from_me: from[i],
      match: "keyword",
      ...(i ? extra : {}),
    },
  }));
  return organize(hits, query, [], 12).episodes;
}
test("a requested copy must agree in content and sender direction", () => {
  const q = "Ce explicație le-am trimis Sofiei și lui Lucian despre amânarea concertului?";
  const msg =
    "The concert has been postponed because the water pipes burst this morning. The venue is closed. We will arrange replacement tickets and reply to everyone tomorrow.";
  const [pair] = result(q, [msg, msg.replace("pipes burst", "pipes\n burst")]);
  assert.equal(pair.association, "related_details");
  assert.deepEqual(pair.indices, [0, 1]);
  assert.equal(result(q, [msg, msg], day * 5).length, 2);
  assert.equal(result(q, [msg, msg], min, undefined, [false, false]).length, 2);
  assert.equal(result(q, [msg, msg.replace("closed", "open")], min)[0].reasons.includes("matching_text"), false);
  assert.equal(result(q, [msg, msg], min, ["Other", "Unknown"])[0].reasons.includes("matching_text"), false);
});
test("a forwarded request has a source before the outgoing copy", () => {
  const q = "Cine a cerut o copie a biletului și cui i-am transmis cererea?";
  const msg = "Could you please send me the electronic copy of the ticket for the morning performance?";
  assert.equal(result(q, [msg, msg], 4 * min, undefined, [false, true])[0].association, "related_details");
  assert.equal(result(q, [msg, msg], 4 * min, undefined, [true, false])[0].reasons.includes("matching_text"), false);
  assert.equal(result(q, ["ok", "ok"], min, undefined, [false, true]).length, 2);
  assert.equal(result(q, [msg, msg], min, undefined, [false, true], { chat_kind: "group" }).length, 2);
});
test("an explicit subject with complementary evidence can be compared but a name alone is insufficient", () => {
  const q = "Ce contract trebuia pentru Felix și când a primit certificatul?";
  const pair = result(q, ["Felix needs a contract", "Am primit certificatul pentru Felix."], day);
  assert.equal(pair[0].association, "related_details");
  assert.equal(result(q, ["Felix needs a contract", "I met Felix yesterday"], day).length, 2);
  assert.equal(result(q, ["Felix needs a contract", "Am primit certificatul pentru Bruno."], day).length, 2);
  assert.equal(result(q, ["Felix needs a contract", "Am primit certificatul pentru Felix."], 60 * day).length, 2);
});
test("whole-word variants work across number, case, hyphenation and language", () => {
  for (const [text, token] of [
    ["costul tahografelor", "tachographs"],
    ["Ce scria în contractele semnate?", "contracts"],
    ["Când veneau coletele?", "parcel"],
    ["unde erau cuștile?", "cages"],
    ["La bordul ferry-ului", "ferry"],
    ["despre GTF-uri", "gtfurile"],
  ]) {
    assert.ok(
      conceptGroups(text).some((g) => g.includes(token)),
      token
    );
    assert.ok(relevance(text)(token).size, token);
  }
  assert.equal(relevance("contractele")("contractor").size, 0);
  assert.equal(relevance("ABC-332")("ABC-3321").size, 0);
});
test("reserve a local search under pagination within the existing budget", async () => {
  const calls = [];
  const query = "Când au plecat Corina și Lidia de la teatru după repetiția pentru concertul de vioară cu Radu?";
  const r = await investigate(
    { query, sources: ["whatsapp"], max_calls: 9 },
    async (s, n, a) => {
      calls.push(a);
      if (n === "find_contact") return { account_id: "default", candidates: [] };
      const doc = {
        chat_id: "1@lid",
        timestamp: "2025-03-05T12:00:00Z",
        doc_text: "Radu concert",
        text: "Radu concert",
      };
      return {
        account_id: "default",
        mode: "words",
        messages: a.concepts ? [] : Array.from({ length: a.limit }, (_, i) => ({ ...doc, message_id: "doc" + i })),
        next_before: "doc49",
      };
    },
    { account: "default", concepts: ["whatsapp"] }
  );
  assert.ok(r.calls <= 9);
  assert.equal(calls.filter((a) => a.concepts).length, 1);
});
test("two different correspondents can support an explicit comparison without identity inference", () => {
  const q = "Cum le explicam Irinei și lui Marcel logistica în două etape?";
  const texts = [
    "Logistica are două etape, cu livrarea în altă zi.",
    "There are two stages to our logistics, local collection and delivery.",
  ];
  const pair = result(q, texts, 9 * day, ["Irina", "Marcel"]);
  assert.equal(pair[0].association, "related_details");
  assert.equal(result(q, texts, 9 * day, ["Bogdan", "Oana"]).length, 2);
  assert.equal(result(q, [texts[0], "Can I ask you a question?"], 9 * day, ["Irina", "Marcel"]).length, 2);
});
test("subject, sender or date alone do not turn a template into a pair", () => {
  const generic = "Thank you very much for your patience. I will get back to you as soon as possible. Best regards.";
  for (const q of ["Ce preț avea biletul pentru concerte?", "Ce răspuns i-a dat Ana lui Adrian despre contract?"]) {
    const list = result(q, [generic, generic], min, ["Ana", "Adrian"]);
    assert.equal(list.length, 2);
  }
  const query = "Când au trimis Ilinca și Silviu listele?";
  const a = "Lista completă este aici. Vă rog să confirmați că ați primit-o.";
  assert.equal(
    result(query, [a, a], min, ["Ilinca", "Silviu"], [false, false])[0].reasons.includes("matching_text"),
    false
  );
});
test("a comparison stays a pair even if the body also mentions another topic", () => {
  const query = "Ce contract trebuia pentru Felix și când a primit certificatul?";
  const entries = [
    ["whatsapp", "Felix needs a contract", 25],
    ["mezzenger", "Am primit certificatul pentru Felix.", 20],
    ["whatsapp", "Felix needs a contract", 16],
  ];
  const hits = entries.map(([source, text, score], i) => ({
    score,
    item: {
      source,
      text,
      chat_id: "c" + i,
      message_id: "m" + i,
      timestamp: new Date(1762000000000 + i * min).toISOString(),
      from_me: true,
      match: "keyword",
    },
  }));
  const groups = organize(hits, query, [], 12).episodes;
  assert.equal(groups[0].association, "related_details");
  assert.equal(groups[0].indices.length, 2);
  assert.equal(groups.length, 2);
});
test("technical compounds and inflections never relax literal searches or person scope", async () => {
  const run = async (query, extra = {}) => {
    const calls = [];
    const ret = await investigate(
      { query, sources: ["whatsapp"], ...extra },
      async (s, n, a) => {
        calls.push(a);
        if (n === "find_contact") return { account_id: "default", candidates: [] };
        return {
          account_id: "default",
          mode: "words",
          messages: [
            {
              chat_id: "112@lid",
              message_id: "x",
              timestamp: "2025-03-01T10:00:00Z",
              text: "signed contracts for Leon",
            },
          ],
        };
      },
      { account: "default", concepts: ["whatsapp"] }
    );
    return { calls, ret };
  };
  const literal = await run('"contractele semnate"');
  assert.ok(literal.calls.every((a) => !a.concepts));
  assert.equal(literal.ret.timeline.length, 0);
  const privatePerson = await run("contractele semnate", { person: "Leon" });
  assert.equal(privatePerson.ret.timeline.length, 0);
});
test("the bounded excerpt for a local concept match contains the matching detail", async () => {
  const text = "Unrelated introduction. ".repeat(110) + "Signed contracts for the studio were delivered yesterday.";
  const out = await investigate(
    { query: "Cine a primit contractele semnate pentru studio?", sources: ["whatsapp"] },
    async (s, n, a) => ({
      account_id: "default",
      mode: "words",
      messages: a.concepts ? [{ chat_id: "119@lid", message_id: "m", timestamp: "2025-03-01T10:00:00Z", text }] : [],
    }),
    { account: "default", concepts: ["whatsapp"] }
  );
  assert.equal(out.timeline.length, 1);
  assert.ok(out.timeline[0].truncated);
  assert.ok(out.timeline[0].text.length <= 800);
  assert.match(out.timeline[0].text, /Signed contracts/);
});
test("an addressee or excluded party must not become a shared subject", () => {
  const q = "Ce contract trebuia pentru Felix și când a primit certificatul?";
  for (const texts of [
    ["Contractul este pentru Bruno, nu pentru Felix.", "Certificatul este pentru Carla, nu pentru Felix."],
    ["Felix, am un contract pentru Bruno.", "Felix, am un certificat pentru Carla."],
    ["Contractul este pentru Bruno. Felix ajunge azi.", "Certificatul este pentru Carla. Felix doarme."],
  ])
    assert.equal(result(q, texts, day).length, 2);
});
test("boarding requires the same transport kind and an affirmative update", () => {
  const q = "La ce oră era trenul de care m-a întrebat Sofia și când am anunțat că sunt la bord?";
  const ask = "Was the train at 12:30?";
  const check = (s) => result(q, [ask, s], 30 * min, undefined, [false, true]);
  assert.equal(check("I am on board the train.")[0].association, "related_details");
  for (const item of [
    "I am on board the plane.",
    "I am NOT on board the train.",
    "We haven't boarded the train.",
    "Nu sunt la bordul trenului.",
  ])
    assert.equal(check(item).length, 2);
});
test("an identical forward still needs the named subject", () => {
  const q = "Cine a cerut o copie a contractului pentru Felix și cui i-am transmis cererea?";
  const msg = "Please send a copy of the signed contract for Bruno and Alex this afternoon.";
  assert.equal(result(q, [msg, msg], min, undefined, [false, true]).length, 2);
});
test("an overlapping keyword page cannot hide a local multi-concept excerpt", async () => {
  const text =
    "Contractele sunt importante. " +
    "Unrelated introduction. ".repeat(110) +
    "Signed contracts for the studio were delivered yesterday.";
  const out = await investigate(
    { query: "Cine a primit contractele semnate pentru studio?", sources: ["whatsapp"] },
    async (s, n, a) => ({
      account_id: "default",
      mode: "words",
      messages:
        a.concepts || a.query === "contractele"
          ? [{ chat_id: "119@lid", message_id: "m", timestamp: "2025-03-01T10:00:00Z", text }]
          : [],
    }),
    { account: "default", concepts: ["whatsapp"] }
  );
  assert.equal(out.timeline.length, 1);
  assert.match(out.timeline[0].text, /Signed contracts/);
});
test("an ordinary pair cannot absorb a comparison through a third message", () => {
  const query = "Ce contract trebuia pentru Felix și când a primit certificatul la teatru?";
  const text = "Felix are nevoie de contract, semnat de Marcela la teatru.";
  const entries = [
    ["whatsapp", text, 65],
    ["mezzenger", text, 60],
    ["whatsapp", "Am primit certificatul pentru Felix, semnat de Marcela la teatru.", 5],
  ];
  const hits = entries.map(([source, text, score], i) => ({
    score,
    item: {
      source,
      text,
      chat_id: source === "whatsapp" ? "1@lid" : "m",
      message_id: "m" + i,
      timestamp: new Date(1762000000000 + i * min).toISOString(),
      from_me: true,
      match: "keyword",
    },
  }));
  assert.ok(organize(hits, query, [], 12).episodes.every((g) => g.indices.length <= 2));
});
test("an incidental code should not displace two strong hits on the requested subject", () => {
  const query = "Ce email am verificat pentru Larissa și ce i-am confirmat apoi lui Hugo?";
  const hits = [
    ["whatsapp", "Larissa email verification", 52],
    ["mezzenger", "New email verification for Larissa", 52],
    ["whatsapp", "Hugo email GH22", 48],
    ["mezzenger", "Hugo confirm GH22", 48],
  ].map(([source, text, score], i) => ({
    score,
    item: {
      source,
      text,
      chat_id: "c" + i,
      message_id: "m" + i,
      timestamp: new Date(1762000000000 + i * min).toISOString(),
      from_me: true,
      match: "keyword",
    },
  }));
  assert.deepEqual(organize(hits, query, [], 12).episodes[0].indices, [0, 1]);
});

test("time hints respect month, punctuation, time zone and question evidence", () => {
  const calendar = timeSignals("Ce concert aveam pe 7 noiembrie?", "Europe/Bucharest");
  const item = { timestamp: "2026-05-07T07:00:00Z", text: "Concert on the 7th of May" };
  assert.equal(calendar(item, 1), 0);
  assert.ok(calendar({ ...item, timestamp: "2026-11-06T22:15:00Z" }, 1) > 0);
  const quantity = timeSignals("Două luni pentru muzică?", "UTC");
  assert.equal(quantity({ ...item, text: "Încep pe 2, luni e prima zi." }, 1), 0);
  const duration = { ...item, text: "2 months for this." };
  assert.ok(quantity(duration, 1) > 0);
  assert.equal(quantity(duration, 0), 0);
  assert.equal(quantity({ ...duration, anchor_id: "neighbour" }, 1), 0);
});
