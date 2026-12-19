import { strict as assert } from "node:assert";
import test from "node:test";
import { comparisons } from "../dist/investigate/comparisons.js";
import { groupingIntent } from "../dist/investigate/grouping-intent.js";
import { questionParts } from "../dist/investigate/question-parts.js";

const hour = 3600000;
const day = 24 * hour;
const base = Date.UTC(2026, 1, 15, 11);
function message(text, chat_name, delay = 0) {
  return {
    text,
    chat_name,
    source: delay ? "mezzenger" : "whatsapp",
    message_id: String(delay),
    chat_id: "chat-" + delay,
    timestamp: new Date(base + delay).toISOString(),
    from_me: true,
  };
}
function pair(query, a, b) {
  const match = questionParts(query, "UTC");
  const delta = Math.abs(Date.parse(a.timestamp) - Date.parse(b.timestamp));
  assert.equal(match?.(a, b, delta), match?.(b, a, delta));
  return match?.(a, b, delta);
}

test("a day with independently matching participants does not connect disjoint requests", () => {
  const q = "Pe 15 februarie, ce contract am trimis lui Ovidiu și ce hotel a rezervat Tiberiu?";
  const a = message("Contract pe doi ani", "Ovidiu");
  const b = message("Hotel pentru copii", "Tiberiu", 5000);
  assert.equal(pair(q, a, b), undefined);
  assert.equal(
    pair(q, { ...a, text: a.text + " https://firma.test" }, { ...b, text: b.text + " info@firma.test" }),
    undefined
  );
});

test("shared direct wording on a requested local day supports comparing two updates", () => {
  const q = "Pe 15 februarie 2026 ce mesaj i-am dat lui Ovidiu despre vapor și pe cine am anunțat că ies de pe vapor?";
  const a = message("Sunt pe vapor", "Ovidiu");
  const b = message("O să sun când ies de pe vapor", "Corina", 5 * hour);
  assert.equal(pair(q, a, b), "two_clauses");
  assert.equal(pair(q.replace("2026", "2025"), a, b), undefined);
  for (const change of [{ anchor_id: "other" }, { chat_kind: "group" }, { ocr_text: "vapor" }, { text: "O să sun" }])
    assert.equal(pair(q, a, { ...b, ...change }), undefined);
});

test("an explicit comparison of two dates requires both days and the two named conversations", () => {
  const q = "Pe 15 și 16 februarie, ce cameră i-am cerut lui Marc și ce documente a cerut Tulia?";
  const a = message("Camera aceea e liberă?", "Marc");
  const b = message("Am nevoie de documente", "Tulia", day);
  assert.equal(pair(q, a, b), "two_clauses");
  assert.equal(pair(q, a, { ...b, chat_name: "Horia" }), undefined);
  assert.equal(pair(q.replace("15 și", "14 și"), a, b), undefined);
});

test("greetings, homonyms and explicit contrasts cannot stand in for shared subjects", () => {
  const q = "Ce zicea Irina de ajutorul de la Laurențiu și de cine se vorbea în lista de la Laurențiu?";
  const a = message("Laurențiu a dat un ajutor", "Irina");
  const b = message("Hello Laurentiu, lista mai este deschisă?", "Laurențiu", hour);
  const intent = groupingIntent(q);
  assert.equal(intent.compatible(a, b), false);
  assert.equal(intent.compatible(b, a), false);
  assert.equal(intent.compatible(a, { ...b, text: "Hello Laurentiu, pe listă este și Laurențiu D." }), true);
  assert.equal(pair(q, a, b), undefined);
  for (const other of [
    "Care mesaj despre Lucian se referea la gară și care la birou?",
    "Cu cine vorbeam despre Lucian de la gară și cine mi-a zis de cățelul Lucian de la birou?",
  ]) {
    const x = message("Am fost cu Lucian la gară", "Corina");
    const y = message("A fost Lucian la birou", "Horia", day);
    assert.ok(groupingIntent(other).contrast);
    assert.equal(comparisons(other)(x, y, day), undefined);
    assert.equal(pair(other, x, y), undefined);
  }
});

test("an older comparison needs independent details in both primary texts", () => {
  const q = "Când am cerut contacte pentru restaurare și cui i-am sugerat mai târziu să caute ateliere de restaurare?";
  const a = message("Caut contacte pentru restaurare.", "Dan");
  const b = message("Mai sunt ateliere de restaurare în zona ta?", "Rita", 210 * day);
  assert.equal(pair(q, a, b), "two_clauses");
  for (const change of [
    { truncated: true },
    { from_me: false },
    { text: "Doar restaurare" },
    { text: "Mai sunt ateliere în zona ta?" },
    { text: "Ateliere https://restaurare.test" },
  ])
    assert.equal(pair(q, a, { ...b, ...change }), undefined);
});

test("repeated postcodes stay a postal comparison and cannot override conflicting units", () => {
  const q = "Adresa din Riverside primită de la Silvia pentru Lea e tot cea pe care am primit-o pentru Marc?";
  const a = message("Lea\n61 Lime Lane\nRiverside\nAB2 4XY\nAB24XY", "Silvia");
  const b = message("Marc\n61 Lime Lane, Riverside, AB2 4XY", "Silvia", 220 * day);
  assert.equal(pair(q, a, b), "postal_comparison");
  for (const text of [
    b.text.replace("61", "62"),
    b.text.replace("AB2", "CD3"),
    "Flat 2\n" + b.text,
    b.text + "\nCD1 6YZ",
  ])
    assert.equal(pair(q, a, { ...b, text }), undefined);
});

test("the day of a scheduled event can differ from the date of the two messages", () => {
  const q = "Câte locuri aveam pentru Nadia pe 22 februarie și cui i-am cerut în ziua următoare factura?";
  const a = message("Nadia are două locuri pe 22 feb.", "Dan");
  const b = message("Ai făcut factura pentru nadia?", "Rita", 29 * hour);
  assert.equal(pair(q, a, b), "requested_subject");
  for (const change of [
    { text: "Ai făcut factura pentru Laura?" },
    { text: "Ai auzit de Nadia?" },
    { timestamp: new Date(base + 49 * hour).toISOString() },
  ])
    assert.equal(pair(q, a, { ...b, ...change }), undefined);
  assert.equal(pair(q.replace("22 februarie", "23 februarie"), a, b), undefined);
});

test("repeated subjects in informal lowercase still need specific details for both clauses", () => {
  const q = "Ce a zis Dan despre contractul pentru Felix și când a cerut Rita plata pentru Felix?";
  const a = message("Trebuie să depun contractul pentru Felix", "Dan");
  const b = message("Ce mai știi de plata pentru felix?", "Rita", day * 6);
  assert.equal(pair(q, a, b), "two_clauses");
  for (const change of [
    { text: "Ai mai auzit de felix?" },
    { text: "Aștept plata pentru Felixandru." },
    { text: "Aștept plata, nu pentru Felix." },
    { text: "Aștept plata la info@felix.test." },
  ])
    assert.equal(pair(q, a, { ...b, ...change }), undefined);
});

test("a contrast between two uses of a word is not a request for a common episode", () => {
  const q = "Unde era vorba de Rapid la sport și unde apărea Rapid ca nume de firmă?";
  assert.ok(groupingIntent(q).contrast);
  assert.ok(groupingIntent("Pe ce Cristian îl chema Ioana la gară și cu cine era Cristian la film?").contrast);
  assert.ok(groupingIntent("Când l-am sunat pe Tobi și unde era numele pisicii lui Mircea?").contrast);
  assert.equal(groupingIntent("Pe ce poziție era Tobi și când a plecat?").contrast, false);
  assert.equal(groupingIntent("Ce două nume am scris pe listă și când am trimis-o?").contrast, false);
});
