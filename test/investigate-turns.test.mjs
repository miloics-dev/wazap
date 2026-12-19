import test from "node:test";
import assert from "node:assert/strict";
import { Sequences } from "../dist/investigate/sequence.js";
import { investigate } from "../dist/investigate/engine.js";
import { display } from "../dist/investigate/display.js";

const start = Date.parse("2026-03-28T21:40:00Z");
function row(id, minutes, from_me, text, props = {}) {
  return {
    source: "whatsapp",
    account_id: "default",
    chat_id: "123@lid",
    chat_name: "Mara",
    message_id: id,
    text,
    from_me,
    timestamp: new Date(start + minutes * 60000).toISOString(),
    match: "concept",
    ...props,
  };
}
const question = "Ce a răspuns Mara când am întrebat de factura pentru pachet?";
const a = row("a", 0, true, "Ai primit factura pentru pachet?");
const b = row("b", 1321, false, "Da");
function seq(items, query = question) {
  const s = new Sequences(query);
  s.extend("whatsapp", { messages: [] }, items, [["factura"], ["pachet"], ["mara"]]);
  return s;
}
async function result(query, item) {
  return investigate(
    { query, sources: ["whatsapp"] },
    async (_source, tool) =>
      tool === "search" ? { account_id: "default", messages: [item] } : { status: "not_found", account_id: "default" },
    { account: "default" }
  );
}
test("a delayed change of speaker is a scoped lead even when the answer has no search words", () => {
  const s = seq([b, a]);
  for (const d of [s.details([a], a), s.details([a], undefined, [0], "automatic")]) {
    assert.equal(d.context[0]?.message_id, "b");
    assert.equal(d.context[0]?.sender, "other");
    assert.deepEqual(d.follow_ups, [
      { index: 0, context_index: 0, elapsed_seconds: 1321 * 60, relation: "possible_reply" },
    ]);
    assert.equal(d.possible_replies, undefined);
  }
  const visible = s.details([a, b], a);
  assert.deepEqual(visible.context, []);
  assert.deepEqual(visible.follow_ups, [
    { index: 0, timeline_index: 1, elapsed_seconds: 1321 * 60, relation: "possible_reply" },
  ]);
});
test("no expansion on a stale anchor, ambiguous ordering, another thread, direction or intervening turn", () => {
  for (const change of [
    { account_id: "other" },
    { source: "mezzenger" },
    { chat_id: "234@lid" },
    { chat_kind: "group" },
    { anchor_id: "forged" },
    { from_me: true },
    { from_me: undefined },
    { timestamp: new Date(start + 48 * 3600000 + 1).toISOString() },
  ]) {
    assert.deepEqual(seq([a, { ...b, ...change }]).details([a], a).context, []);
  }
  for (const middle of [
    row("new", 60, true, "Alt subiect?"),
    row("tied", 1321, false, "Salut"),
    row("tied", 0, true, "Altă întrebare?"),
    row("unknown", 33, undefined, "Poate"),
  ]) {
    assert.equal(seq([a, middle, b]).details([a], a).follow_ups, undefined);
  }
  assert.equal(seq([a, { ...b, timestamp: a.timestamp }]).details([a], a).follow_ups, undefined);
  for (const change of [{ from_me: false }, { text: "edited" }, { timestamp: b.timestamp }, { chat_kind: "group" }]) {
    assert.deepEqual(seq([a, b]).details([{ ...a, ...change }], a).context, []);
  }
  for (const change of [
    { from_me: true },
    { text: "edited" },
    { timestamp: a.timestamp },
    { chat_kind: "group" },
    { anchor_id: "other" },
  ]) {
    assert.equal(seq([a, b]).details([a, { ...b, ...change }], a).follow_ups, undefined);
  }
  assert.equal(seq([a, b]).details([a], { ...a, message_id: "wrong" }).follow_ups, undefined);
});
test("delayed context is bounded, manual on topic searches and never bypasses the selected anchor", () => {
  const answer = row("end", 48 * 60, false, "yes ".repeat(200));
  const s = seq([a, answer], "Factura pentru pachet");
  assert.deepEqual(s.details([a], undefined, [0], "automatic").context, []);
  const d = s.details([a], a);
  assert.equal(d.context[0]?.text.length, 480);
  assert.equal(d.context[0]?.truncated, true);
  assert.equal(d.follow_ups[0].elapsed_seconds, 48 * 3600);
  assert.deepEqual(s.details([a], undefined, false).context, []);
});
test("sender comes from the source even with a false premise, quoted text or a missing flag", async () => {
  for (const [q, sender, conflict] of [
    ["Când i-am scris Marei de factura pentru pachet?", false, true],
    ["Când mi-a scris Mara de factura pentru pachet?", true, true],
    ["Ce a venit întâi, mesajul pentru Mara despre factura pentru pachet sau scrisoarea lui Ion?", false, true],
    ["Cine a zis „i-am scris de factura pentru pachet”?", false, false],
    ["Când am trimis factura pentru pachet?", undefined, false],
  ]) {
    const d = await result(q, { ...a, from_me: sender });
    assert.equal(d.timeline.length, 1);
    assert.equal(d.timeline[0].sender, sender === undefined ? "unknown" : sender ? "self" : "other");
    assert.equal(d.timeline[0].author_check === "possible_mismatch", conflict);
    assert.match(display(d), sender === undefined ? /autor necunoscut/ : sender ? /trimis de tine/ : /primit/);
  }
});
test("an embedded statement about receiving something does not flip the writer", async () => {
  const d = await result("Când i-am scris Marei că nu am primit factura pentru pachet?", {
    ...a,
    from_me: false,
    text: "Nu am primit factura pentru pachet",
  });
  assert.equal(d.timeline[0].author_check, "possible_mismatch");
});
test("prefer the named conversation before opening another conversation about the same invoice", () => {
  const unrelated = { chat_name: "Sonia", chat_id: "234@lid" };
  const a2 = row("c", 0, true, a.text, unrelated);
  const b2 = row("d", 50, false, "Other", unrelated);
  const d = seq([a2, b2, a, b]).details([a2, a], undefined, [0, 1], "automatic");
  assert.deepEqual(
    d.context.map((x) => x.message_id),
    ["b"]
  );
  assert.equal(d.follow_ups[0].index, 1);
});
test("an intervening question blocks a tempting time match even in simple lookups", () => {
  const second = row("second", 2, true, "Când închide magazinul?");
  const third = row("third", 3, false, "18:30");
  const s = seq([a, second, third], "La ce oră au expediat factura pentru pachet?");
  assert.deepEqual(s.details([a], undefined, [0], "automatic").context, []);
});
test("a Messenger continuation is labelled by direction and never treated as a late response", () => {
  const chat = { source: "mezzenger", chat_id: "m", account_id: undefined };
  const x = row("a", 0, false, "Factura pentru pachet", chat);
  const y = row("b", 2, false, "O vei primi azi", chat);
  const s = new Sequences("Ce a adăugat după factura pentru pachet?");
  s.extend("mezzenger", { matches: [] }, [x, y], [["factura"], ["pachet"]]);
  const d = s.details([x], x);
  assert.equal(d.context[0].sender, "other");
  assert.deepEqual(d.follow_ups, [{ index: 0, context_index: 0, elapsed_seconds: 120, relation: "same_sender" }]);
});
