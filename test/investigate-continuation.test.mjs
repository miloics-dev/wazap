import assert from "node:assert/strict";
import test from "node:test";
import { evidencePage } from "../dist/investigate/continuation.js";
import { localSchema } from "../dist/investigate/local.js";
import { investigate } from "../dist/investigate/engine.js";

const scope = JSON.stringify({ query: "When was the train booked?", sources: ["whatsapp"] });
const row = (message_id, text = "train", props = {}) => ({
  source: "whatsapp",
  account_id: "default",
  chat_id: "1234567@s.whatsapp.net",
  timestamp: "2026-03-26T14:00:00Z",
  message_id,
  text,
  match: "concept",
  ...props,
});
const a = row("a"),
  b = row("b"),
  c = row("c", "Tren spre Brașov"),
  d = row("d", "Brașov gară");
const all = [a, b, c, d];
const page = (cursor, focus, items = all, first = [a], n = 1) =>
  evidencePage(items, first, n, { scope, cursor, focus });
test("continuations page fresh primary evidence only, without reusing the original page", () => {
  const one = page();
  assert.equal(one.items, undefined);
  const two = page(one.next_cursor);
  assert.deepEqual(two.items, [b]);
  assert.equal(two.page, 2);
  const three = page(two.next_cursor);
  assert.deepEqual(three.items, [c]);
  const four = page(three.next_cursor);
  assert.deepEqual(four.items, [d]);
  assert.equal(four.next_cursor, undefined);
  assert.deepEqual(page(undefined, undefined, [a, b, c, d], [c, a], 2).page, 1);
  assert.deepEqual(
    page(page(undefined, undefined, [a, b, c, d], [c, a], 2).next_cursor, undefined, all, [c, a], 2).items,
    [b, d]
  );
});
test("a local focus searches the remaining admitted fragments only and never falls back to unrelated text", () => {
  const one = page();
  const two = page(one.next_cursor, "brasov gara");
  assert.deepEqual(two.items, [d]);
  assert.equal(two.next_cursor, undefined);
  assert.deepEqual(page(one.next_cursor, "missing").items, []);
  const natural = page(one.next_cursor, "brașov");
  assert.deepEqual(natural.items, [c]);
  assert.throws(() => page(natural.next_cursor, "gara"));
  assert.deepEqual(page(natural.next_cursor, "brasov").items, [d]);
});
test("a cursor cannot restore a revoked item, change scope or retrieve a group or adjacent context", () => {
  const one = page();
  const two = page(one.next_cursor);
  const other = [a, c, d, row("e", "train", { chat_kind: "group" }), row("f", "train", { anchor_id: "a" })];
  assert.deepEqual(page(one.next_cursor, undefined, other).items, [c]);
  assert.throws(() => page(two.next_cursor, undefined, other));
  assert.throws(() => page(one.next_cursor, undefined, other, [d]));
  assert.throws(() => evidencePage(all, [a], 1, { scope: "other", cursor: one.next_cursor }));
  assert.throws(() => page("2." + "0".repeat(64)));
  assert.equal(page(undefined, undefined, [a, ...other.slice(3)]).next_cursor, undefined);
});
test("the continuation schema rejects malformed input before a backend call", () => {
  for (const bad of [{ cursor: "" }, { cursor: "0." + "a".repeat(64) }, { cursor: "x" }, { focus: "a".repeat(121) }])
    assert.throws(() => localSchema.parse({ query: "train", ...bad }));
});
test("an independent lead stays scoped, sorted, and separate, with no focus in backend calls", async () => {
  const input = { query: "train", sources: ["whatsapp"], limit: 1, max_calls: 2 };
  const calls = [];
  const newer = row("recent", "train ticket at station");
  const later = row("later", "train tomorrow");
  const query = async (useCursor, focus) => {
    const response = await investigate(
      input,
      async (_, name, args) => {
        calls.push([name, args]);
        return {
          account_id: "default",
          messages: [a, newer, later, row("private", "train transfer", { private: true, tags: ["private"] })],
        };
      },
      { account: "default", continuation: { scope, cursor: useCursor, focus } }
    );
    assert.equal(response.calls <= 2, true);
    return response;
  };
  const one = await query();
  assert.equal(one.timeline.length, 1);
  const token = one.investigation.next_cursor;
  const remaining = await query(token);
  assert.equal(remaining.investigation.page, 2);
  assert.equal(remaining.investigation.independent_leads, true);
  assert.notEqual(remaining.timeline[0].message_id, one.timeline[0].message_id);
  assert.equal(remaining.episodes[0].association, "single");
  assert.deepEqual(remaining.episodes[0].indices, [0]);
  const none = await query(token, "transfer");
  assert.deepEqual(none.timeline, []);
  assert.deepEqual(none.episodes, []);
  assert.equal(none.assessment, "no_evidence");
  assert(!JSON.stringify(calls).includes("transfer"));
});
test("local continuation never silently falls back to a normal query in an unsupported mode", async () => {
  const { local } = await import("../dist/investigate/local.js");
  const cursor = "1." + "a".repeat(64);
  for (const input of [
    { query: '"train"', cursor },
    { query: "train", cursor, person: "Lola" },
    { query: "train", cursor, include_groups: true },
    { query: "train", focus: "train" },
  ]) {
    await assert.rejects(local(input), /Continuation requires/);
  }
});
test("a name can reprioritize an independent lead without creating a match or changing the first page", async () => {
  const { leadOrder } = await import("../dist/investigate/continuation.js");
  const named = { ...c, chat_name: "Mara" };
  const pool = [
    { item: b, score: 9 },
    { item: named, score: 7 },
    { item: row("g", "secret", { chat_kind: "group", chat_name: "Mara" }), score: 20 },
  ];
  assert.deepEqual(leadOrder(pool, "Train Mara"), [named, b]);
  assert.deepEqual(leadOrder(pool, "Train Mariana"), [b, named]);
  assert.equal(pool[0].item, b);
});
