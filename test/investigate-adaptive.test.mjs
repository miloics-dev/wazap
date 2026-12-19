import test from "node:test";
import assert from "node:assert/strict";
import { investigate, schema, searchRange } from "../dist/investigate/engine.js";
import { adaptiveGroups, adaptivePlan, adaptiveRank, calendarHint } from "../dist/investigate/adaptive.js";
import { conceptGroups, plan } from "../dist/investigate/plan.js";

const wa = "whatsapp",
  me = "mezzenger",
  opts = { account: "main", adaptive: [wa, me], concepts: [wa, me] };
const at = "2026-03-04T20:01:05Z";
function msg(message_id, text, chat_id = "23@lid", timestamp = at) {
  return { message_id, text, chat_id, timestamp };
}
const result = (messages) => ({ account_id: "main", messages });
const query = "factură și tren";

test("the optional protected vocabulary stays within the native reader protocol", () => {
  const q = "Ce tarif pe cardurile pentru două camere la hotel cu mic dejun și o mașină electrică?";
  const base = conceptGroups(q);
  const expanded = adaptiveGroups(q);
  assert.deepEqual(
    expanded.map((g, i) => g.slice(0, base[i].length)),
    base
  );
  assert.equal(new Set(expanded.flat()).size, expanded.flat().length);
  for (const t of ["chambres", "cards", "breakfast", "electric", "rooms"]) assert.ok(expanded.flat().includes(t), t);
  const all = adaptiveGroups(q.repeat(6));
  assert.ok(all.length <= 18 && all.every((g) => g.length <= 16 && g.every((t) => /^[\p{L}\p{N}]{1,40}$/u.test(t))));
  for (const field of ["adaptive", "boost", "related", "concepts"])
    assert.equal(schema.safeParse({ query, [field]: [wa] }).success, false);
});

test("secondary probes adapt to missing terms but local-only hits or neighbours cannot trigger them", () => {
  const p = plan(query),
    groups = adaptiveGroups(query);
  const given = (match) => ({ ...msg("x", "tren"), match });
  const plain = adaptivePlan(p, groups, []);
  for (const hit of [
    given("concept"),
    given("context"),
    given("later"),
    { ...given("query"), chat_kind: "group" },
    { ...given("query"), anchor_id: "b" },
  ]) {
    assert.deepEqual(adaptivePlan(p, groups, [hit]), plain);
  }
  const refined = adaptivePlan(p, groups, [given("query")]);
  assert.equal(refined.keywords[0], "factură");
  assert.ok(refined.combination);
  for (const term of refined.combination.split(" ")) assert.ok(p.translated.includes(term));
});

test("word combinations cannot disclose new chats, hidden results or feed another lookup", async () => {
  const calls = [];
  const r = await investigate(
    { query, sources: [wa], max_calls: 15 },
    async (s, n, a) => {
      if (n === "find_contact") return { account_id: "main", status: "not_found" };
      calls.push(a);
      if (a.concepts) return result([msg("local", "train LOT-222", "31@lid")]);
      if (a.query === query) return result([msg("first", "tren")]);
      if (a.query === "invoice train")
        return result([
          msg("ok", "invoice train AL-298"),
          msg("hidden", "invoice train", "31@lid"),
          { ...msg("hidden2", "invoice train"), tags: ["#no-catchup"] },
        ]);
      return result([]);
    },
    opts
  );
  assert.ok(r.coverage[0].refinements.includes("combined_terms"));
  assert.ok(r.coverage[0].refinements.includes("missing_terms"));
  assert.ok(calls.some((a) => a.query === "invoice train" && a.include_context === false && a.match === "words"));
  assert.ok(!calls.some((a) => /AL-298|LOT-222/u.test(a.query)));
  assert.deepEqual(r.timeline.map((m) => m.message_id).sort(), ["first", "local", "ok"]);
});

test("a saturated keyword can be retried on an explicit local day without widening access or crossing midnight", async () => {
  const req = {
    query: "Ce tren din 29 martie 2026?",
    timezone: "Europe/Bucharest",
    since: "2026-03-01",
    until: "2026-03-31",
    sources: [wa],
  };
  const start = "2026-03-28T22:00:00.000Z",
    end = "2026-03-29T21:00:00.000Z";
  const calls = [];
  const r = await investigate(
    req,
    async (s, n, a) => {
      if (n === "find_contact") return { account_id: "main", status: "not_found" };
      calls.push(a);
      if (a.since === start)
        return result([
          msg("yes", "tren principal", "23@lid", start),
          msg("other", "tren", "86@lid", start),
          msg("edge", "tren", "23@lid", end),
          msg("earlier", "tren"),
        ]);
      if (a.query === "tren") return result(Array.from({ length: 50 }, (_, i) => msg("n" + i, "tren " + i)));
      return result([]);
    },
    opts
  );
  assert.ok(r.coverage[0].refinements.includes("calendar_day"));
  assert.equal(calls.filter((a) => a.since === start && a.until === end && a.include_context === false).length, 1);
  assert.ok(r.timeline.some((t) => t.message_id === "yes"));
  assert.ok(!r.timeline.some((t) => ["other", "edge", "earlier"].includes(t.message_id)));
  assert.ok(r.calls <= 18);
});
test("no guesswork for dates and invalid or conflicting bounds", () => {
  assert.equal(calendarHint("31 februarie 2026"), undefined);
  assert.equal(calendarHint("29 ianuarie"), undefined);
  assert.equal(calendarHint("29 ianuarie", "2025-12-26", "2026-01-30"), undefined);
  assert.equal(calendarHint("29 ianuarie și 12 februarie 2026"), undefined);
  assert.equal(calendarHint("29 ianuarie", "2026-01-01", "2026-03-01"), "2026-01-29");
  assert.throws(() => searchRange({ query, since: "2026-01-31", until: "2026-01-12" }));
});

test("extra results require explicit trusted opt-in, a protected source, and an eligible unscoped request", async () => {
  const q = "costurile pentru câteva camere";
  const many = Array.from({ length: 102 }, (_, i) =>
    msg("item" + i, i === 74 ? "costurile pentru câteva camere" : "misc " + i)
  );
  const run = (o, extra = {}) =>
    investigate(
      { query: q, sources: [wa], max_calls: 8, ...extra },
      async (s, n, a) => {
        if (n === "find_contact")
          return { account_id: "main", status: "resolved", contact: { kind: "person", chat_id: "23@lid" } };
        if (a.concepts) assert.equal(a.limit, 50);
        return result(a.concepts ? many : []);
      },
      o
    );
  const active = await run(opts);
  assert.ok(active.timeline.some((t) => t.message_id === "item74"));
  assert.ok(active.coverage[0].issues.includes("limited_coverage"));
  for (const lost of [
    await run({ ...opts, adaptive: [me] }),
    await run({ ...opts, concepts: [] }),
    await run(opts, { include_groups: true }),
    await run(opts, { query: '"' + q + '"' }),
    await run(opts, { person: "Pavel" }),
  ]) {
    assert.ok(!lost.timeline.some((t) => t.message_id === "item74"));
    assert.equal(lost.coverage[0].refinements, undefined);
  }
  const disabled = await run({ ...opts, guard: () => false });
  assert.equal(disabled.timeline.length, 0);
  assert.equal(disabled.calls, 0);
});

test("ranking looks for supporting details in direct text, never names alone", () => {
  const q = "Ce cameră am rezervat cu Valentin și cât a costat?";
  const visible = { ...msg("full", "Chambre 100 euros"), chat_name: "Valentin" };
  const short = { ...msg("single", "Chambre"), chat_name: "Alina" };
  const greeting = { ...msg("other", "Hello friends"), chat_name: "Valentin" };
  const neighbor = { ...visible, anchor_id: "anchor" };
  const rank = adaptiveRank(q, adaptiveGroups(q), [short, visible, greeting, neighbor]);
  assert.ok(rank(visible) > rank(short));
  assert.equal(rank(greeting), 0);
  assert.equal(rank(neighbor), 0);
});
test("an explicitly numbered postal destination can corroborate an otherwise weak ordinal", () => {
  const q = "La oprirea patru, ce cod poștal trebuia să notăm pentru Cornelia?";
  const note = { ...msg("n", "4. AB1 2CD"), chat_name: "Cornelia" };
  const generic = { ...msg("m", "Am notat 4"), chat_name: "Cornelia" };
  const rank = adaptiveRank(q, adaptiveGroups(q), [note, generic]);
  assert.ok(Number.isFinite(rank(note)));
  assert.ok(rank(note) > rank(generic));
  assert.equal(rank(generic), 0);
});
test("translating a missing detail must not turn a restricted chat into a ranking or relation hint", async () => {
  const seen = [];
  const r = await investigate(
    { query, sources: [wa] },
    async (s, n, a) => {
      if (n === "find_contact") return { account_id: "main", status: "not_found" };
      if (a.concepts) return result([{ ...msg("private", "invoice train", "99@lid"), private: true }]);
      return result(a.query === query ? [msg("ok", "tren")] : []);
    },
    {
      ...opts,
      boost: (item) => {
        seen.push(item.message_id);
        return 1;
      },
      related: (a, b) => {
        seen.push(a.message_id, b.message_id);
      },
    }
  );
  assert.equal(r.timeline.length, 1);
  assert.deepEqual(seen, ["ok"]);
});
