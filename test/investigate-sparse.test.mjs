import test from "node:test";
import assert from "node:assert/strict";
import { Sequences } from "../dist/investigate/sequence.js";
import { adaptiveGroups } from "../dist/investigate/adaptive.js";

function question(id, name, text, props = {}) {
  return {
    source: "whatsapp",
    account_id: "default",
    chat_id: id + "@lid",
    chat_name: name,
    message_id: id,
    text,
    from_me: true,
    timestamp: "2026-03-10T12:00:00Z",
    match: "concept",
    ...props,
  };
}
function pair(a) {
  return [
    a,
    { ...a, message_id: a.message_id + "b", from_me: false, timestamp: "2026-03-10T12:40:00Z", text: "Mai târziu" },
  ];
}
function lookup(query, entries, groups) {
  const s = new Sequences(query);
  s.extend("whatsapp", { messages: [] }, entries, groups);
  return s;
}
test("a destination in the question is not an explicit conversation label", () => {
  const a = question("123", "Dan", "La ce oră duci lada la Mara?");
  const b = question("456", "Mara", "E de la Mara lada?");
  const groups = [["ora"], ["lada"], ["mara"]];
  for (const [query, expected] of [
    ["Ce a zis de ora la care ducem lada la Mara?", 0],
    ["Ce a zis Mara despre ora la care ducem lada?", 1],
    ["Ce răspuns am primit de la Mara despre ora la care ducem lada?", 1],
    ["În conversația cu Mara ce a zis de ora la care ducem lada la Mara?", 1],
  ]) {
    const s = lookup(query, [...pair(a), ...pair(b)], groups);
    const d = s.details([a, b], undefined, [0, 1], "automatic");
    assert.deepEqual(
      d.context.map((t) => t.index),
      [expected]
    );
  }
});
test("a single unusual topic can locate a question without a contact or calendar hint", () => {
  const a = question("123", "Dan", "Au ajuns proiectoarele?");
  const b = question("456", "Mara", "Am verificat proiectoarele.");
  const q = "Ce a răspuns despre proiectoare?";
  const s = lookup(q, [...pair(a), ...pair(b)], [["proiectoare", "proiectoarele"]]);
  assert.ok(s.boost(a) > s.boost(b));
  assert.equal(s.details([a, b], undefined, [0, 1], "automatic").context[0]?.message_id, "123b");
  assert.deepEqual(s.details([a, b], b).context, []);
  assert.deepEqual(s.details([{ ...a, text: "edited" }], undefined, [0], "automatic").context, []);
  for (const word of ["avem", "timp", "2026", "Mara", "dimineața", "aprilie"]) {
    const c = question("789", "Dan", word + "?");
    assert.deepEqual(
      lookup("Ce a răspuns despre " + word + "?", pair(c), [[word.toLowerCase()]]).details(
        [c],
        undefined,
        [0],
        "automatic"
      ).context,
      []
    );
  }
});
test("restricted token expansion includes singulars for a plural topic, never a partial match", () => {
  assert.ok(adaptiveGroups("Îți amintești ceva de sertarele alea?").flat().includes("sertar"));
  assert.ok(adaptiveGroups("Unde vorbeam de șuruburi?").flat().includes("surub"));
  assert.ok(!adaptiveGroups("AB123uri").flat().includes("ab123"));
});
test("framing alone cannot crowd out a remembered noun in a vague question", () => {
  const q = "Nu mai știu cu cine s-a discutat, parcă se menționa un fierbător?";
  const groups = adaptiveGroups(q);
  const a = question("123", "Dan", "Se menționa și asta.");
  const b = question("456", "Mara", "Am găsit fierbătorul.");
  const s = lookup(q, [a, b], groups);
  assert.ok(s.boost(b) > s.boost(a));
  assert.equal(s.boost({ ...b, from_me: false }), 0);
  assert.equal(s.boost({ ...b, chat_kind: "group" }), 0);
});
