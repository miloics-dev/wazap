import test from "node:test";
import assert from "node:assert/strict";
import { organize } from "../dist/investigate/episodes.js";
import { Sequences } from "../dist/investigate/sequence.js";
import { adaptiveGroups } from "../dist/investigate/adaptive.js";

const time = Date.parse("2026-03-28T21:40:00Z");
function row(id, text, minutes = 0, platform = "whatsapp", overrides = {}) {
  const wa = platform === "whatsapp";
  return {
    source: platform,
    account_id: wa ? "default" : undefined,
    chat_id: wa ? "123@lid" : "other",
    chat_name: wa ? "Mara" : "Victor",
    message_id: id,
    text,
    from_me: false,
    timestamp: new Date(time + minutes * 60000).toISOString(),
    match: "concept",
    ...overrides,
  };
}
function organizeLocal(q, ...items) {
  return organize(
    items.map((item) => ({ item, score: 60 })),
    q,
    [],
    12,
    () => undefined,
    "Europe/Bucharest"
  );
}
test("an explicit same-day instruction applies before even strong cross-platform reference rules", () => {
  const q = "Ce am primit de la Mara și ce a confirmat Victor în aceeași zi despre coletul QX45789?";
  const a = row("a", "Am primit coletul QX45789 în depozit.");
  const b = row("b", "Am confirmat coletul QX45789 la depozit.", 21, "mezzenger");
  assert.equal(organizeLocal(q, a, b).episodes.length, 2);
  assert.equal(organizeLocal(q, a, { ...b, timestamp: new Date(time + 19 * 60000).toISOString() }).episodes.length, 1);
});
test("date checks use civil days even across the short DST weekend", () => {
  const q = "Ce spunea Mara și ce a confirmat Victor a doua zi despre coletul QX45789?";
  const a = row("a", "Am primit coletul QX45789 în depozit.");
  const b = row("b", "Am confirmat coletul QX45789 la depozit.", 21, "mezzenger");
  assert.equal(organizeLocal(q, a, b).episodes.length, 1);
  assert.equal(
    organizeLocal(q, a, { ...b, timestamp: new Date(time + 24 * 3600000).toISOString() }).episodes.length,
    2
  );
});
test("independent discussions stay separate even if a product code is repeated", () => {
  const q = "Ce întreba Mara despre coletul QX45789 și ce zicea Victor într-o altă discuție despre coletul QX45789?";
  assert.equal(
    organizeLocal(q, row("a", "Am primit coletul QX45789."), row("b", "Coletul QX45789 a plecat.", 6, "mezzenger"))
      .episodes.length,
    2
  );
});
test("an answer without matching search terms stays attributed to the anchor and is never a primary", () => {
  const q = "Când am comandat piesele pentru Mara?";
  const a = row("a", "Nu uita de piesele de la magazin.");
  const answer = row("b", "Le-am comandat!", 4, "whatsapp", { from_me: true });
  const seq = new Sequences(q);
  const items = [
    a,
    answer,
    row("c", "Am vorbit despre vreme.", 2),
    row("d", "Le-am comandat!", 7, "whatsapp", { chat_id: "456@lid", from_me: true }),
  ];
  seq.extend("whatsapp", { messages: [] }, items, adaptiveGroups(q));
  const result = seq.details([a], undefined, [0], "automatic");
  assert.deepEqual(
    result.context.map((x) => x.message_id),
    ["b"]
  );
  assert.equal(result.context[0].index, 0);
  assert.deepEqual(seq.details([{ ...a, text: "edited" }], undefined, [0], "automatic").context, []);
  assert.deepEqual(seq.details([a], { ...a, message_id: "unknown" }, [0], "automatic").context, []);
  assert.deepEqual(seq.details([a, answer], undefined, [0], "automatic").context, []);
  assert.deepEqual(seq.details([a], undefined, false).context, []);
});
test("an extra question about a different subject does not make two durations a sequence", () => {
  const a = row("a", "Five years already, the advance payment is a novelty for me!");
  const b = row("b", "The older cats have been with me for two years.", 7, "mezzenger");
  const q = "După câți ani i se părea Marei ceva nou plata în avans? De câți ani avea Victor pisicile mai bătrâne?";
  assert.equal(organizeLocal(q, a, b).episodes.length, 2);
});
test("a local pivot is bounded to the same eligible chat and needs new question evidence", () => {
  const q = "Ce am stabilit despre contract și când am livrat pachetul?";
  const a = row("seed", "Contract AB45678");
  const b = row("target", "Pachet AB45678", 40);
  const c = row("other", "Pachet AB45678", 42, "whatsapp", { chat_id: "900@lid" });
  const d = row("plain", "AB45678", 43);
  const e = row("old", "Pachet AB45678", 8 * 24 * 60);
  const f = row("url", "Pachet https://example.invalid/AB45678", 40);
  const seq = new Sequences(q);
  seq.extend("whatsapp", { messages: [a] }, [a, b, c, d, e, f], [["contract"], ["pachet"]]);
  const { hints } = seq.details([a, b, c, d, e, f]);
  assert.deepEqual(
    hints.filter((h) => h.followed_clue).map((h) => h.index),
    [1]
  );
  assert.ok(seq.boost(b) > seq.boost(c));
});
test("auto context cannot inherit a different account or include a command in place of a reply", () => {
  const a = row("a", "Adu-mi factura și contractul");
  const b = row("b", "Le-am comandat!", 2, "whatsapp", { from_me: true, account_id: "other" });
  const c = row("c", "Am comandat https://example.invalid/do", 3, "whatsapp", { from_me: true });
  const d = row("d", "Le-am comandat?", 4, "whatsapp", { from_me: true });
  const e = row("e", "Le-am comandat!", 11, "whatsapp", { from_me: true });
  const seq = new Sequences("Când am comandat factura și contractul?");
  seq.extend("whatsapp", { messages: [] }, [a, b, c, d, e], [["factura"], ["contractul"]]);
  assert.deepEqual(seq.details([a], undefined, [0], "automatic").context, []);
});
test("only the best supported follow-up is opened automatically, preserving the manual window", () => {
  const a = row("a", "Pentru colet și pachet, te rog.");
  const b = row("b", "Am comandat", 4, "whatsapp", { from_me: true });
  const c = row("c", "Pentru colet și pachet mai târziu.", 60);
  const d = row("d", "Am comandat!", 61, "whatsapp", { from_me: true });
  const seq = new Sequences("Când am comandat colet și pachet?");
  seq.extend("whatsapp", { messages: [] }, [a, b, c, d], [["colet"], ["pachet"]]);
  const result = seq.details([a, c], undefined, [1, 0], "automatic");
  assert.deepEqual(
    result.context.map((x) => x.message_id),
    ["d"]
  );
  assert.deepEqual(
    seq.details([a, c], a, [1, 0], "automatic").context.map((x) => x.message_id),
    ["b"]
  );
  assert.deepEqual(seq.details([a, b], undefined, [0], "automatic").possible_replies, [{ index: 0, reply: 1 }]);
});
test("an explicit order between two named chats rejects a reverse sequence", () => {
  const a = row("a", "Am primit coletul QX45789 la depozit.");
  const b = row("b", "Confirm coletul QX45789 la depozit.", -60, "mezzenger");
  const q = "Ce a primit Mara și apoi ce a confirmat Victor despre coletul QX45789?";
  assert.equal(organizeLocal(q, a, b).episodes.length, 2);
  assert.equal(organizeLocal(q, a, { ...b, timestamp: new Date(time + 60000).toISOString() }).episodes.length, 1);
});
test("the day and two requested chat labels cannot link different subjects by themselves", () => {
  const a = row("a", "Ajung la 13-14.", 0);
  const b = row("b", "I need 13 spaces.", 7, "mezzenger");
  const q = "La ce oră zicea Mara că ajunge? Victor câte locuri voia în ziua aia?";
  assert.equal(organizeLocal(q, a, b).episodes.length, 2);
});
test("an adverb about timing cannot support a comparison between unrelated activities", () => {
  const a = row("a", "Plecarea la concert e mai devreme.", 0);
  const b = row("b", "Am ridicat pachetul devreme.", 7, "mezzenger");
  const q = "Când era plecarea la concert pentru Mara mai devreme și ce pachet a ridicat Victor așa devreme?";
  assert.equal(organizeLocal(q, a, b).episodes.length, 2);
});
