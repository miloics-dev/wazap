import assert from "node:assert/strict";
import test from "node:test";
import { organize } from "../dist/investigate/episodes.js";
import { alignment } from "../dist/investigate/alignment.js";
import { adaptiveRank, adaptiveGroups } from "../dist/investigate/adaptive.js";

const hour = 3600000;
function pair(texts, { gap = 24 * hour, names = ["Sofia", "Lucian"] } = {}) {
  return texts.map((text, i) => ({
    text,
    source: i ? "mezzenger" : "whatsapp",
    chat_id: i ? "other" : "123@lid",
    chat_name: names[i],
    timestamp: new Date(Date.UTC(2026, 1, 1, 7) + i * gap).toISOString(),
    message_id: "m" + i,
    from_me: true,
    match: "keyword",
  }));
}
function run(q, items) {
  return organize(
    items.map((item) => ({ item, score: 60 })),
    q,
    [],
    12,
    () => undefined,
    "UTC"
  ).episodes;
}

test("a requested name in two relevant clauses can support a comparison, never an identity link", () => {
  const q = "Ce contract i-a dat Sofia lui Felix și când a trimis Lucian certificatul?";
  const items = pair(["Am dat contractul pentru Felix", "În februarie am trimis certificatul pentru felix"]);
  const [episode] = run(q, items);
  assert.equal(episode.association, "related_details");
  assert.equal(episode.indices.length, 2);
  for (const change of [
    { anchor_id: "missing" },
    { chat_kind: "group" },
    { text: "https://felix.example/test" },
    { text: "Certificatul nu este pentru Felix" },
  ]) {
    assert.ok(run(q, [items[0], { ...items[1], ...change }]).every((e) => e.sources.length === 1));
  }
});

test("in local mode the addressee, a separate sentence or chat labels cannot replace a subject", () => {
  const q = "Ce contract i-a dat Sofia lui Felix și când a trimis Lucian certificatul?";
  for (const texts of [
    ["Felix a venit.", "Felix era îngrijorat."],
    ["Felix, am un contract pentru Bruno.", "Felix, am un certificat pentru Carla."],
    ["Contractul este pentru Bruno. Felix ajunge azi.", "Certificatul este pentru Carla. Felix doarme."],
    ["Contractul este pentru Bruno, nu pentru Felix.", "Certificatul este pentru Carla, nu pentru Felix."],
  ]) {
    assert.equal(run(q, pair(texts)).length, 2);
    assert.equal(run("Ce contract trebuia pentru Felix și când a primit certificatul?", pair(texts)).length, 2);
  }
});

test("explicit alternatives, code conflicts and unrelated place names stay separate", () => {
  const q = "Ce i-am spus Sofiei despre Felix și ce plan a propus Lucian pentru Felix?";
  const items = pair(["Felix are contractul AB12345", "Plan pentru Felix CD34567"]);
  assert.equal(run(q, items).length, 2);
  assert.equal(
    run(
      "Era vorba de două nume diferite sau de o coincidență legată de Felix?",
      pair(["Felix în tabără", "Felix la munte"])
    ).length,
    2
  );
  assert.equal(
    run(
      "Ce avion am luat spre Brașov și cine a trimis contractul din Brașov?",
      pair(["Avion spre Brașov", "Am trimis contractul din Brașov"])
    ).length,
    2
  );
});

test("local comparisons respect the requested calendar day, including the year", () => {
  const q = "Pe 3 februarie 2026 ce contract am trimis Sofiei pentru Felix și ce acte i-am cerut lui Lucian?";
  assert.equal(run(q, pair(["Contractul pentru Felix", "Acte pentru Felix"], { gap: hour })).length, 2);
});

test("next day is determined by local civil dates, including the short day after daylight saving", () => {
  const q = "Ce i-am scris lui Lucian despre seminar și ce mi-a zis Sofia a doua zi despre seminar?";
  const a = alignment(q, "Europe/Bucharest");
  const [x, y] = pair(["Seminar de biologie", "Seminar de botanică"]);
  x.timestamp = "2026-03-28T21:59:00Z";
  y.timestamp = "2026-03-28T22:01:00Z";
  const close = a.bonus(x, y, 120000);
  const same = a.bonus(x, { ...y, timestamp: "2026-03-28T21:57:00Z" }, 120000);
  assert.ok(close > same);
});

test("a requested language and a repeated final letter only affect admitted evidence", () => {
  const query = "Ce detalii i-am trimis în franceză despre seminar?";
  const messages = [
    "Vă scriu despre seminar",
    "Bonjour, je vous confirme le seminar",
    "Seminar și detaliii",
    "Bonjour, je vous confirme",
    "Seminar și detaliiXYZ",
  ].map((text) => ({ text }));
  const score = adaptiveRank(query, adaptiveGroups(query), messages);
  const [base, fr, stretched, empty, collision] = messages.map(score);
  assert.equal(empty, 0);
  assert.ok(fr > base);
  assert.ok(stretched > collision);
});

test("two disjoint subjects cannot substitute for the requested recipient", () => {
  const q = "Ce documente i-a cerut Sofia lui Bruno și ce documente i-a cerut Lucian lui Bruno?";
  const items = pair(["Sofia: documente pentru Carla", "Lucian: documente pentru Sorin"], { gap: hour });
  for (const from_me of [true, false])
    assert.equal(
      run(
        q,
        items.map((i) => ({ ...i, from_me }))
      ).length,
      2
    );
});

test("in local memory an incidental code should not displace two strong hits on the requested subject", () => {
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
      timestamp: new Date(1762000000000 + i * 60000).toISOString(),
      from_me: true,
      match: "keyword",
    },
  }));
  assert.deepEqual(organize(hits, query, [], 12, () => undefined).episodes[0].indices, [0, 1]);
});
