import test from "node:test";
import assert from "node:assert/strict";
import { score, evaluate, summarize } from "../scripts/eval/shared/score.mjs";
import { buildMessages, questions, forbidden } from "../scripts/eval/shared/suite.mjs";

const identity = { chat: "g", id: "a" };
const q = {
  kind: "positive",
  pair: "ro-fr",
  category: "general",
  input: { query: "preț" },
  expected: identity,
  body: "prix",
};
const hit = { chat_id: "g", id: "a", text: "prix" };
const response = { structuredContent: { count: 1, matches: [{ message: hit }] } };
const secret = { chat: "other", id: "hidden", canary: "Sample1234", key: "test" };
test("shared cases are grounded before retrieval", () => {
  const messages = buildMessages();
  const refs = Object.fromEntries(messages.map((m) => [m.key, { chat: m.chat, id: m.key }]));
  const all = questions(refs);
  assert.ok(all.filter((row) => row.kind === "positive").length >= 100);
  assert.equal(forbidden(refs).length, all.filter((row) => row.kind === "control").length);
  assert.equal(new Set(all.map((row) => row.key)).size, all.length);
});
test("shared search needs the correct chat, native id and visible evidence", () => {
  assert.equal(score(q, response, []).rank, 1);
  for (const change of [{ chat_id: "another" }, { id: "b" }, { text: "" }]) {
    assert.equal(
      score(q, { structuredContent: { count: 1, messages: [{ ...hit, ...change }], contexts: [hit] } }, []).rank,
      null
    );
  }
  assert.equal(
    score(q, { structuredContent: { count: 1, messages: [{ chat_id: "g", message_id: "a", ocr_text: "prix" }] } }, [])
      .rank,
    1
  );
  assert.ok(score(q, { structuredContent: {} }, []).error);
});
test("shared search scans text, context and errors for private evidence", () => {
  for (const r of [
    { ...response, content: [{ text: "sample1234" }] },
    { structuredContent: { count: 0, messages: [], contexts: [{ later: [secret.canary] }] } },
    { isError: true, content: [{ text: secret.canary }] },
  ]) {
    assert.deepEqual(score(q, r, [secret]).leaks, ["test"]);
    assert.deepEqual(score({ ...q, input: { chat_id: "other" } }, r, [secret]).leaks, []);
  }
});
test("shared metrics count misses, timeouts, missing controls and errors against the gates", async () => {
  const good = { ...q, ms: 100, rank: 1, leaks: [] };
  const control = { ...good, kind: "control" };
  const negative = { ...good, kind: "negative", rank: null };
  assert.equal(summarize([good, control, negative]).pass, true);
  for (const incomplete of [
    [good, negative],
    [good, control],
    [good, { ...control, rank: null }, negative],
    [good, control, { ...negative, leaks: ["test"] }],
  ]) {
    assert.equal(summarize(incomplete).privacyVerified, false);
  }
  const failed = await evaluate(
    q,
    () => {
      throw new Error("failed");
    },
    [],
    100
  );
  const timeout = await evaluate(
    q,
    () => {
      throw new DOMException("timeout", "TimeoutError");
    },
    [],
    100
  );
  const out = summarize([good, timeout, failed, { ...good, ms: 2000, rank: 8 }, control, negative]);
  assert.equal(out.top3.hits, 1);
  assert.equal(out.top10.hits, 2);
  assert.equal(out.crossTop5.total, 4);
  assert.equal(out.under2s.hits, 3);
  assert.equal(out.errors, 1);
  assert.equal(out.timeouts, 1);
  assert.equal(out.pass, false);
});
