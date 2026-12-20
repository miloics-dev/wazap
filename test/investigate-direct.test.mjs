import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sqlite } from "../dist/db/sqlite.js";
import { searchDirect, verifyOwner } from "../dist/investigate/direct.js";
import { investigate, schema } from "../dist/investigate/engine.js";
import { conceptGroups, plan } from "../dist/investigate/plan.js";
const owner = "100@s.whatsapp.net";
const pin = createHash("sha256").update(owner).digest("hex");
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), "local-lexical-"));
  const dir = join(root, "accounts", "default");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "wazap.sqlite");
  const db = new (sqlite().DatabaseSync)(file);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const account = { owner, id: "default", enabled: true };
  function configure(accounts = [account]) {
    writeFileSync(join(root, "accounts.json"), JSON.stringify({ v: 2, default: "default", accounts }));
  }
  configure();
  db.exec(`
 PRAGMA journal_mode=WAL; PRAGMA user_version=12;
 CREATE TABLE meta(key,value);
 INSERT INTO meta VALUES('owner','100@s.whatsapp.net');
 CREATE TABLE contacts(id INTEGER PRIMARY KEY,phone_jid,name,notify,push_name,merged_into);
 CREATE TABLE chats(id INTEGER PRIMARY KEY,contact_id,jid,kind,visible,merged_into,name,cleared_through_ts);
 CREATE TABLE messages(id INTEGER PRIMARY KEY,chat_id,key_id,ts,from_me,sender_id,type,text,deleted_at,expires_at,observed_expires_at);
 CREATE TABLE contact_notes(contact_id INTEGER PRIMARY KEY,tags);
 `);
  for (let i = 1; i <= 13; i++) {
    db.prepare("INSERT INTO contacts(id,phone_jid,name) VALUES(?,?,?)").run(i, i + "@s.whatsapp.net", "Example");
    db.prepare("INSERT INTO chats(id,contact_id,jid,kind,visible) VALUES(?,?,?,'direct',1)").run(
      i,
      i,
      i + "@s.whatsapp.net"
    );
    db.prepare(
      "INSERT INTO messages(id,chat_id,key_id,ts,from_me,sender_id,type,text) VALUES(?,?,?,?,0,?,'text','subject')"
    ).run(i, i, "key" + i, 1000 + i, i);
  }
  db.exec(`
 INSERT INTO contact_notes VALUES(2,'["private"]'),(3,'["no-catchup"]');
 UPDATE messages SET from_me=1,sender_id=NULL WHERE id=2;
 UPDATE messages SET deleted_at=100 WHERE id=4;
 UPDATE messages SET expires_at=200 WHERE id=5;
 UPDATE messages SET observed_expires_at=300 WHERE id=6;
 UPDATE chats SET kind='group' WHERE id=7;
 UPDATE chats SET merged_into=2 WHERE id=8;
 UPDATE contacts SET merged_into=9 WHERE id=10;
 UPDATE messages SET sender_id=3 WHERE id=11;
 UPDATE chats SET cleared_through_ts=1500 WHERE id=12;
 UPDATE messages SET from_me=1,sender_id=NULL WHERE id=13;
 `);
  const read = (start = 0, end = 5000, signal = new AbortController().signal, deadline = Infinity) =>
    searchDirect(root, "default", pin, [["subject"]], start, end, signal, deadline);
  return { root, db, configure, read, account, file };
}
test("single-account lexical reader filters before ranking and keeps message identities", (t) => {
  const { db, read } = setup(t);
  assert.deepEqual(
    read().messages.map((m) => m.message_id),
    ["true_13@s.whatsapp.net_key13", "false_1@s.whatsapp.net_key1"]
  );
  assert.equal(read(1002, 1013).messages.length, 0);
  db.exec("INSERT INTO contact_notes VALUES(1,'[\"no-catchup\"]'); UPDATE messages SET deleted_at=1 WHERE id=13;");
  assert.equal(read().messages.length, 0);
  db.exec("PRAGMA user_version=13; DELETE FROM contact_notes WHERE contact_id=1;");
  assert.equal(read(1001, 1002).messages.length, 1);
  db.exec("PRAGMA user_version=14");
  assert.equal(read(1001, 1002).messages.length, 1);
  assert.throws(() => read(0, 2000, AbortSignal.abort()));
  assert.throws(() => read(0, 2000, undefined, performance.now() - 1));
});
test("reject a WAL policy change even between the first and last selected rows", (t) => {
  const { db, read } = setup(t);
  let changed = false;
  const signal = {
    get aborted() {
      if (!changed) {
        changed = true;
        db.exec("INSERT INTO contact_notes VALUES(1,'[\"private\"]')");
      }
      return false;
    },
  };
  assert.throws(() => read(0, 3000, signal), /changed during read/);
  assert.equal(read().messages.length, 1);
});
test("deny unpinned, disabled, additional, replaced, and redirected archive owners", (t) => {
  const { root, db, configure, account, read, file } = setup(t);
  assert.equal(verifyOwner(root, "default", pin), true);
  assert.throws(() => verifyOwner(root, "default", ""));
  assert.throws(() => verifyOwner(root, "../default", pin));
  for (const accounts of [
    [{ ...account, enabled: false }],
    [account, { ...account, id: "extra" }],
    [{ ...account, owner: "333@lid" }],
  ]) {
    configure(accounts);
    assert.throws(() => read());
  }
  configure();
  for (const version of [11, 15]) {
    db.exec(`PRAGMA user_version=${version}`);
    assert.throws(() => read(), /Unsupported archive/);
  }
  db.exec("PRAGMA user_version=12;UPDATE meta SET value='101@s.whatsapp.net'");
  assert.throws(() => read());
  db.exec("UPDATE meta SET value='100@s.whatsapp.net'");
  renameSync(file, file + ".real");
  symlinkSync(file + ".real", file);
  assert.throws(() => read());
});
const msg = (chat, id, text) => ({ chat_id: chat, message_id: id, text, timestamp: "2026-03-02T03:04:05Z" });
test("an account change revokes all prior evidence including on a single exact search", async () => {
  let active = true,
    n = 0;
  const ask = async () => {
    n++;
    active = false;
    return { account_id: "default", messages: [msg("1@lid", "one", "quartz")] };
  };
  for (let i = 0; i < 2; i++) {
    const out = await investigate({ query: '"quartz"', sources: ["whatsapp"], max_calls: 1 }, ask, {
      account: "default",
      guard: () => active,
    });
    assert.equal(out.timeline.length, 0);
    assert.deepEqual(out.people, []);
    assert.ok(out.coverage[0].issues.includes("account_mismatch"));
  }
  assert.equal(n, 1);
});
test("the supplemental pass cannot grant a clue, broaden a follow-up or revive a denied contact", async () => {
  const q = "Ce a zis Mirabela despre tren?";
  const calls = [];
  const out = await investigate(
    { query: q, sources: ["whatsapp"], max_calls: 16 },
    async (_, n, args) => {
      const reply = { account_id: "default" };
      calls.push(args);
      if (n === "find_contact")
        return { ...reply, status: "resolved", contact: { kind: "person", chat_id: "1@lid", tags: ["#no-catchup"] } };
      const messages = args.concepts
        ? [msg("1@lid", "hidden", "ZZ-333"), msg("2@lid", "secure", "train RR-333"), msg("3@g.us", "group", "train")]
        : args.query === q
          ? [msg("4@lid", "plain", "tren")]
          : args.query === "train"
            ? [msg("2@lid", "other", "train")]
            : [];
      return { ...reply, messages };
    },
    { account: "default", concepts: ["whatsapp"] }
  );
  assert.deepEqual(out.timeline.map((m) => m.message_id).sort(), ["plain", "secure"]);
  assert.equal(calls.filter((a) => a.concepts).length, 1);
  assert.ok(!calls.some((a) => /RR-333|ZZ-333/u.test(a.query)));
  assert.equal(schema.safeParse({ query: q, concepts: [["abc"]] }).success, false);
});
test("local variants have bounded whole tokens and preserve exact and multilingual queries", () => {
  for (const t of [
    "O poză în dosar",
    "Revelion cu familia",
    "dosar.pdf",
    "acte întrebări telefon",
    "Tren și plată",
    "E întrebare despre poză?",
    "x".repeat(90),
    "familia ".repeat(45),
  ]) {
    assert.doesNotThrow(() => plan(t));
    const gs = conceptGroups(t);
    assert.ok(gs.length <= 18);
    assert.ok(gs.every((g) => g.length <= 16 && g.every((w) => /^[\p{L}\p{N}]{1,40}$/u.test(w))));
  }
  assert.deepEqual(plan('"bani pentru tren"').originals, ["bani pentru tren"]);
});
test("a named photo request can be paired even when many generic matches rank above a translation", async () => {
  const q = "Pentru care dintre cei doi câini ale căror teste lipseau la Bianca am cerut apoi o poză?";
  const m = (id, text) => ({ chat_id: "m", chat_kind: "individual", message: msg("m", id, text) });
  const o = await investigate(
    { query: q },
    async (source, method, a) => {
      if (method === "find_contact")
        return source === "whatsapp" ? { account_id: "default", status: "not_found" } : { matches: [] };
      if (source === "whatsapp")
        return {
          account_id: "default",
          messages: a.query === q ? [msg("1@lid", "source", "Bianca, nu gasesc deloc testul pentru Diego si Rocky")] : [],
        };
      if (a.query === "picture") return { matches: [m("answer", "Is there a new picture of Rocky?")] };
      if (a.query === q) return { matches: [m("hello", "Hello Bianca")] };
      const text = a.query === "teste" ? "Teste" : "Câini";
      if (!["teste", "câini"].includes(a.query)) return { matches: [] };
      return { matches: Array.from({ length: 44 }, (_, i) => m(text + i, text + " " + i)) };
    },
    { account: "default" }
  );
  assert.equal(o.episodes[0].reasons[0], "requested_photo");
});
