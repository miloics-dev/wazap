import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  chmodSync,
  rmSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMemory, refreshMemory } from "../dist/investigate/memory-index.js";
import { entities } from "../dist/investigate/entity-signals.js";

const local = process.getuid ? test : test.skip;
const wa = {
  source: "whatsapp",
  account_id: "default",
  message_id: "synthetic123",
  chat_id: "123@s.whatsapp.net",
  chat_name: "Alexandru Test",
  text: "Factură AB-456 la Londra, 130,50 euro",
  timestamp: "2026-03-05T13:59:00Z",
  from_me: true,
};
const mz = {
  source: "mezzenger",
  message_id: "other-message",
  chat_id: "thread-A",
  chat_name: "Other",
  text: "Invoice AB-456 at London €130.50",
  timestamp: "2026-03-05T14:02:00Z",
  from_me: false,
};
const q = "Cine a primit factura AB-456?";
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), "synthetic-entities-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, "events");
  return { dir, scope: "owner-a/source-b" };
}

local("cache stores keyed tags only and is bound to the private scope and current row", async (t) => {
  const config = fixture(t);
  assert.equal(openMemory(config, q), undefined);
  assert.deepEqual(await refreshMemory(config, [wa, mz]), { messages: 2, bursts: 2 });
  assert.equal(statSync(config.dir).mode & 0o077, 0);
  for (const file of readdirSync(config.dir)) {
    const path = join(config.dir, file);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const bytes = readFileSync(path);
    for (const s of [
      config.scope,
      wa.text,
      wa.chat_name,
      wa.chat_id,
      mz.message_id,
      "AB-456",
      "ab-456",
      "Alexandru",
      wa.timestamp,
    ])
      assert.equal(bytes.includes(s), false);
  }
  assert.equal(openMemory({ ...config, scope: "owner-b/source-a" }, q), undefined);
  const memory = openMemory(config, q);
  assert.equal(memory.matches(wa), true);
  assert.equal(memory.matches(mz), true);
  assert.equal(memory.related(wa, mz), "shared_entities");
  for (const mutation of [
    { text: wa.text + " edited" },
    { timestamp: mz.timestamp },
    { from_me: false },
    { account_id: "other" },
    { chat_id: "234@s.whatsapp.net" },
    { message_id: "new" },
    { chat_name: "renamed" },
    { private: true },
    { tags: ["no-catchup"] },
    { deleted: true },
    { chat_kind: "group" },
    { truncated: true },
  ]) {
    const changed = { ...wa, ...mutation };
    assert.equal(memory.matches(changed), false);
    assert.deepEqual(memory.kinds(changed), []);
    assert.equal(memory.related(changed, mz), undefined);
  }
});

local("overlapping same-chat windows cross the hour without crossing account, source or conversation", async (t) => {
  const config = fixture(t);
  const recent = { ...wa, message_id: "recent", timestamp: mz.timestamp, text: "OK" };
  const late = { ...recent, message_id: "late", timestamp: "2026-03-05T14:29:00Z" };
  const other = { ...recent, chat_id: "234@s.whatsapp.net" };
  const account = { ...recent, account_id: "elsewhere" };
  const rows = [wa, recent, late, other, account];
  await refreshMemory(config, rows);
  const memory = openMemory(config, "OK");
  assert.equal(memory.related(wa, recent), "same_burst");
  for (const r of [wa, late, other, account]) assert.equal(memory.related(wa, r), undefined);
});

local("diminutives match without chaining aliases or inferring identity from names", async (t) => {
  const config = fixture(t);
  const a = { ...wa, text: "Thanks!" };
  const b = { ...mz, chat_name: "Alex", text: "Thanks!" };
  await refreshMemory(config, [a, b]);
  const memory = openMemory(config, "Ce zicea Sandu?");
  assert.equal(memory.matches(a), true);
  assert.equal(memory.matches(b), false);
  assert.equal(memory.related(a, b), undefined);
});

local(
  "a failed refresh preserves the prior complete generation, a successful rebuild removes revoked hits",
  async (t) => {
    const config = fixture(t);
    await refreshMemory(config, [wa]);
    async function* failing() {
      yield mz;
      throw new Error("archive changed");
    }
    await assert.rejects(refreshMemory(config, failing()), /archive changed/u);
    assert.equal(openMemory(config, q).matches(wa), true);
    assert.equal(openMemory(config, q).matches(mz), false);
    const result = await refreshMemory(config, [
      mz,
      { ...wa, private: true },
      { ...wa, tags: ["no_catchup"] },
      { ...wa, chat_kind: "group" },
    ]);
    assert.equal(result.messages, 1);
    assert.equal(openMemory(config, q).matches(wa), false);
    assert.equal(openMemory(config, q).matches(mz), true);
  }
);

local("untrusted cache files, symlinks, tampering, expiration and loose permissions disable the index", async (t) => {
  const config = fixture(t);
  await refreshMemory(config, [wa]);
  const index = join(config.dir, "events.bin");
  const key = join(config.dir, "memory.key");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 25 * 60 * 60 * 1000);
  assert.equal(openMemory(config, q), undefined);
  t.mock.restoreAll();
  for (const path of [config.dir, index, key]) {
    const mode = statSync(path).mode & 0o777;
    chmodSync(path, mode | 0o044);
    assert.equal(openMemory(config, q), undefined);
    chmodSync(path, mode);
  }
  assert.ok(openMemory(config, q));
  const bytes = readFileSync(index);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(index, bytes);
  assert.equal(openMemory(config, q), undefined);
  await refreshMemory(config, [wa]);
  const seed = readFileSync(key);
  rmSync(key);
  const target = join(config.dir, "other");
  writeFileSync(target, seed, { mode: 0o600 });
  symlinkSync(target, key);
  assert.equal(openMemory(config, q), undefined);
  await assert.rejects(refreshMemory(config, [wa]));
});

local(
  "typed values support queries across languages without pairing a lone amount or conflicting identifiers",
  async (t) => {
    const config = fixture(t);
    const alternatives = [
      { ...mz, message_id: "a", text: "Invoice CD-123, €130.50" },
      { ...mz, message_id: "b", text: "Paid €130.50" },
      { ...mz, message_id: "c", text: "Invoice AB-456, €170" },
      { ...mz, message_id: "d", timestamp: "2026-03-16T14:00:00Z" },
    ];
    await refreshMemory(config, [wa, mz, ...alternatives]);
    const money = openMemory(config, "130,50 EUR");
    assert.equal(money.matches(wa), true);
    assert.equal(money.matches(mz), true);
    assert.equal(money.related(wa, mz), "shared_entities");
    for (const other of alternatives) assert.equal(money.related(wa, other), undefined);
    assert.equal(openMemory(config, "How are you?").related(wa, mz), undefined);
  }
);

test("structured values are distinct; a date or price is not an invoice number", () => {
  const values = (text) => entities(text).map(({ kind, value }) => [kind, value]);
  assert.deepEqual(values("Booking 2026-04-04"), [["date", "2026-04-04"]]);
  assert.deepEqual(values("Invoice 1500 EUR"), [["money", "eur/1500"]]);
  assert.deepEqual(values("https://example.test/booking/URL-123 33.02.2026"), []);
  assert.deepEqual(values("Rezervarea nr. 12345"), [["booking", "12345"]]);
  assert.deepEqual(values("Contract CD-123"), [["document", "cd-123"]]);
  assert.deepEqual(values("B 40 ZZZ"), [["plate", "b40zzz"]]);
  assert.deepEqual(values("AB42 3XF"), [["postcode", "ab423xf"]]);
  assert.deepEqual(values("în Brașov"), [["place", "brasov"]]);
  assert.deepEqual(values("Strada Florilor 7"), [["place", "florilor"]]);
});

local("a later completed refresh wins over an older reader still in flight", async (t) => {
  const config = fixture(t);
  await refreshMemory(config, [wa]);
  async function* slow() {
    yield wa;
    await refreshMemory(config, [mz]);
  }
  await assert.rejects(refreshMemory(config, slow()), /changed/u);
  const latest = openMemory(config, q);
  assert.equal(latest.matches(wa), false);
  assert.equal(latest.matches(mz), true);
});

local("matching amounts cannot substitute a different reference explicitly requested", async (t) => {
  const config = fixture(t);
  await refreshMemory(config, [wa, mz]);
  const memory = openMemory(config, "Factura YY-345 cu prețul de 130,50 euro");
  assert.equal(memory.related(wa, mz), undefined);
});

local("editing an indexed message in place never preserves cached entity or association hints", async (t) => {
  const config = fixture(t);
  const first = { ...wa },
    second = { ...mz };
  await refreshMemory(config, [first, second]);
  const memory = openMemory(config, q);
  assert.equal(memory.related(first, second), "shared_entities");
  first.text = "Am pus altă factură AB-456";
  assert.equal(memory.related(first, second), undefined);
  assert.equal(memory.score(first), 0);
});
local("vehicle types are multilingual search cues only and attached currency is never a document number", async (t) => {
  const config = fixture(t);
  const a = { ...wa, text: "Invoice 1500EUR for the van" };
  const b = { ...mz, text: "Factură 1500EUR pentru dubă" };
  await refreshMemory(config, [a, b]);
  const memory = openMemory(config, "Factura de 1500EUR pentru dubă");
  assert.deepEqual(memory.kinds(a).sort(), ["contact", "money", "vehicle"]);
  assert.equal(memory.related(a, b), undefined);
  assert.ok(openMemory(config, "Ce s-a întâmplat cu duba?").matches(a));
  assert.equal(openMemory(config, "Cine a luat mașina?").matches(a), false);
});
