import test from "node:test";
import assert from "node:assert/strict";
import { Sequences } from "../dist/investigate/sequence.js";
import { localSchema } from "../dist/investigate/local.js";
import { organize } from "../dist/investigate/episodes.js";
import { questionParts } from "../dist/investigate/question-parts.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory, refreshMemory } from "../dist/investigate/memory-index.js";
const when = Date.UTC(2026, 1, 1, 19);
const wa = (id, min, text, overrides = {}) => ({
  source: "whatsapp",
  account_id: "default",
  chat_id: "123@s.whatsapp.net",
  chat_name: "Oana",
  message_id: id,
  timestamp: new Date(when + min * 60000).toISOString(),
  text,
  from_me: true,
  match: "concept",
  ...overrides,
});
const m = (id, min, text) =>
  wa(id, min, text, { source: "mezzenger", account_id: undefined, chat_id: "abc", chat_name: "Dan" });
const anchor = wa("a", 0, "Am lăsat duba.");
const rows = [
  wa("o", -32, "Old"),
  wa("f", -5, "Depozitul din Nantes"),
  anchor,
  wa("n", 1, "Trimit pinul."),
  wa("g", 2, "Grup", { chat_kind: "group" }),
  wa("u", 1, "Alt chat", { chat_id: "789@s.whatsapp.net" }),
  m("w", 1, "Other app"),
  wa("l", 31, "Late"),
];
const groups = [["duba", "van"], ["nantes"]];
function setup() {
  const seq = new Sequences("Unde e duba în Nantes?");
  seq.extend("whatsapp", { messages: [] }, rows, groups);
  return seq;
}
test("A direct chat sequence corroborates a nearby topic, with no neighbour promoted just for proximity", () => {
  const seq = setup();
  assert.ok(seq.boost(anchor) > 0);
  const d = seq.details([anchor]);
  assert.equal(d.context.length, 0);
  assert.equal(d.hints[0].nearby, 2);
  const focused = seq.details([anchor], anchor);
  assert.equal(focused.anchor_found, true);
  assert.deepEqual(
    focused.context.map((x) => x.message_id),
    ["f", "n"]
  );
  assert.ok(focused.context.every((x) => x.chat_id === anchor.chat_id && x.source === anchor.source));
  assert.deepEqual(
    seq.details([anchor, rows[1]], anchor).context.map((x) => x.message_id),
    ["n"]
  );
  assert.deepEqual(seq.details([anchor], undefined, true).context, focused.context);
});
test("A stale, edited, cross-platform or unselected anchor cannot authorize a window", () => {
  const seq = setup();
  for (const altered of [
    { message_id: "absent" },
    { account_id: "extra" },
    { chat_id: "wrong" },
    { source: "mezzenger" },
    { from_me: false },
    { anchor_id: "a" },
    { timestamp: wa("later", 1, "").timestamp },
    { text: "Edited" },
  ]) {
    assert.deepEqual(seq.details([{ ...anchor, ...altered }], anchor).context, []);
  }
  assert.equal(seq.details([anchor], { ...anchor, chat_id: "wrong" }).anchor_found, false);
  assert.equal(new Sequences("x").details([anchor], anchor).anchor_found, false);
  const valid = { source: "whatsapp", message_id: "a", chat_id: anchor.chat_id };
  assert.ok(localSchema.safeParse({ query: "vehicle", context_for: valid }).success);
  for (const bad of [
    { ...valid, account_id: "x" },
    { ...valid, source: "fake" },
    { ...valid, message_id: " " },
    { ...valid, path: "file" },
  ]) {
    assert.equal(localSchema.safeParse({ query: "vehicle", context_for: bad }).success, false);
  }
});
test("Sequence bounds cap the number of neighbours and excerpt size", () => {
  const seq = new Sequences("duba");
  seq.extend(
    "whatsapp",
    { messages: [] },
    [anchor, ...Array.from({ length: 20 }, (_, i) => wa("r" + i, i - 9.5, "x".repeat(650)))],
    groups
  );
  const { context } = seq.details([anchor], anchor);
  assert.equal(context.length, 6);
  assert.ok(context.every((x) => x.text.length === 480 && x.truncated));
});
test("Only an independently authorized, unchanged reference gains support from the index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "investigate-evidence-"));
  try {
    const config = { dir, scope: "user" };
    const a = wa("q", 0, "Invoice ID QA-1912 is paid.");
    const b = m("p", 4, "Factura QA-1912 a fost înregistrată.");
    await refreshMemory(config, [a, b]);
    const query = "Factura QA-1912";
    const index = openMemory(config, query);
    assert.ok(index);
    const seq = new Sequences(query, index);
    seq.extend("whatsapp", { messages: [] }, [a], [["factura", "invoice"]]);
    assert.ok(seq.boost(a) > 0);
    assert.equal(seq.boost({ ...a, text: "Redacted" }), 0);
    const result = organize(
      [
        { item: a, score: 62 },
        { item: b, score: 55 },
      ],
      query,
      [],
      12,
      index.related
    );
    assert.equal(result.episodes[0].sources.length, 2);
    const revoked = new Sequences(query, index);
    revoked.extend("whatsapp", { messages: [] }, [], groups);
    assert.equal(revoked.boost(a), 0);
    assert.equal(revoked.details([a], a).anchor_found, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("Explicit postal comparison only compares districts when street numbers differ", () => {
  const a = wa("x", 1, "11 Fair Road Oana XY1 1XY");
  const b = m("a", 2, "42 Fair Road Dan XY1 1XY");
  const check = questionParts("La Oana codul poștal era același cu cel dat de Dan?");
  assert.equal(check(a, b, 60000), "postal_comparison");
  assert.equal(check(a, { ...b, text: "42 Fair Road Dan XY1 1XZ" }, 60000), undefined);
  assert.equal(check(a, { ...b, truncated: true }, 60000), undefined);
});
test("Shared subjects cannot bridge group messages, unrelated chat text, or negated recipients", () => {
  const q = "Ce i-am spus Oanei despre program și ce i-am scris lui Dan despre contract pe 1 februarie?";
  const check = questionParts(q, "UTC");
  const a = wa("x", 1, "Program pentru Lidia");
  const b = m("b", 2, "Contractul este pregătit");
  for (const bad of [
    { chat_kind: "group" },
    { anchor_id: "y" },
    { text: "Contract pentru Lidia, nu pentru Dan" },
    { text: "Mulțumesc" },
    { text: "Ok", ocr_text: "contract" },
  ]) {
    assert.equal(check(a, { ...b, ...bad }, 60000), undefined);
  }
  assert.equal(check(a, b, 65 * 86400000), undefined);
});

test("An atomic Messenger archive replacement during a read-only search fails closed with or without memory", async (t) => {
  const { writeFileSync } = await import("node:fs");
  const { local } = await import("../dist/investigate/local.js");
  const dir = mkdtempSync(join(tmpdir(), "investigate-swap-"));
  const db = join(dir, "input.db"),
    bin = join(dir, "source.mjs"),
    helper = join(dir, "bridge.mjs");
  const env = process.env;
  t.after(() => {
    process.env = env;
    rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(db, "original");
  writeFileSync(
    bin,
    `#!${process.execPath}
import {createInterface} from "node:readline";
import {existsSync,writeFileSync,renameSync} from "node:fs";
for await (const line of createInterface({input:process.stdin})) {
 const {id,method,params}=JSON.parse(line);
 if(id===undefined)continue;
 if(method==="tools/call" && process.argv.at(-1).endsWith("plain.db")) {
   const file=process.argv.at(-1);
   writeFileSync(file+".new","replacement");renameSync(file+".new",file);
 }
 if(method==="tools/call" && process.argv.at(-1).endsWith("restore.db")) {
   const file=process.argv.at(-1);
   if(existsSync(file+".saved")) renameSync(file+".saved",file);
   else {
     renameSync(file,file+".saved");
     writeFileSync(file,"replacement");
   }
 }
 const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"mock",version:"1"}}:{content:[],structuredContent:{mode:"words",matches:[]}};
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}`,
    { mode: 0o700 }
  );
  writeFileSync(
    helper,
    `#!${process.execPath}
import {writeFileSync,renameSync} from "node:fs";
const file=process.argv[2];writeFileSync(file+".new","replacement");renameSync(file+".new",file);
console.log(JSON.stringify({rows:[],capped:false}));`,
    { mode: 0o700 }
  );
  process.env = {
    PATH: env.PATH,
    WAZAP_DATA_DIR: dir,
    INVESTIGATE_WAZAP_ACCOUNT: "default",
    INVESTIGATE_WAZAP_OWNER_SHA256: "fixture",
    INVESTIGATE_MEZZENGER_BIN: bin,
    INVESTIGATE_MEZZENGER_DB: db,
    INVESTIGATE_MEMORY_DIR: dir,
    INVESTIGATE_MEZZENGER_CONCEPTS: "1",
    INVESTIGATE_MEZZENGER_READ_ONLY: "1",
    INVESTIGATE_MEMORY_READER: helper,
  };
  await assert.rejects(local({ query: "fleet office", sources: ["mezzenger"], max_calls: 4 }), /backend_error/);

  // A second search has only the MCP reader. Its archive can also be
  // replaced between calls, even with no local memory configured.
  delete process.env.INVESTIGATE_MEMORY_READER;
  // Check a permanent replacement and an alternating swap that restores
  // the original inode after each pair of requests.
  for (const name of ["plain.db", "restore.db"]) {
    process.env.INVESTIGATE_MEZZENGER_DB = join(dir, name);
    writeFileSync(process.env.INVESTIGATE_MEZZENGER_DB, "original");
    await assert.rejects(local({ query: "fleet office", sources: ["mezzenger"], max_calls: 4 }), /backend_error/);
  }
});

test("Cutting a window never leaves half of a supplementary character in the JSON", async () => {
  const { readHit } = await import("../dist/investigate/evidence.js");
  const scope = { source: "whatsapp", account: "default", since: 0, until: Infinity };
  const valid = (s) => assert.doesNotMatch(s, /\p{Cs}/u);
  const end = readHit(
    scope,
    { ...anchor, chat_name: "a".repeat(119) + "🐾", text: "van" + "x".repeat(796) + "🐾x" },
    "keyword",
    "van"
  );
  valid(end.text);
  valid(end.chat_name);
  const start = readHit(
    scope,
    { ...anchor, text: "a".repeat(99) + "🐾" + " ".repeat(219) + "van " + "x".repeat(850) },
    "keyword",
    "van"
  );
  valid(start.text);
  assert.ok(start.text.includes("van"));
  const seq = new Sequences("duba");
  seq.extend("whatsapp", { messages: [] }, [anchor, wa("extra", 1, "a".repeat(479) + "🐾z")], groups);
  const adjacent = seq.details([anchor], anchor);
  valid(adjacent.context[0].text);
});
