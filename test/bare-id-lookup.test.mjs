/**
 * Bare stanza ids resolve only for reads, and only when one message matches.
 * Writes retain full message ids. Migration 14 indexes bare lookups.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { rmSync } from "node:fs";

import { WhatsAppService } from "../dist/whatsapp.js";
import { AccountDb, SCHEMA_VERSION } from "../dist/db/index.js";
import { MIGRATIONS } from "../dist/db/schema.js";
import { sqlite } from "../dist/db/sqlite.js";
import { resolveMessageId } from "../dist/message-ref.js";
import { connectedService, schemaCheckedTools, textError } from "./helpers.mjs";
import { GROUP, ME, PEER, PEER_LID, T0, openTemp, sid, tempDir, textMessage } from "./db-fixtures.mjs";

test("bare lookup deduplicates folded copies before counting a distinct third message", async () => {
  const { db } = openTemp({ chunkSize: 2 });
  db.messages.upsert(textMessage(PEER_LID, "FOLD01", T0, "same"));
  db.messages.upsert(textMessage(PEER, "FOLD01", T0, "same"));
  const fold = db.learnLidPhone(PEER_LID, PEER);
  assert.deepEqual(db.identity.findByKeyId("FOLD01").map((row) => row.sid), [sid(false, PEER, "FOLD01")]);
  db.messages.upsert(textMessage(GROUP, "FOLD01", T0, "other"));
  assert.deepEqual(new Set(db.identity.findByKeyId("FOLD01").map((row) => row.sid)), new Set([sid(false, PEER, "FOLD01"), sid(false, GROUP, "FOLD01")]));
  await fold;
  db.close();
});

test("a bare key id finds the one stored message, in the shape a full sid gives", () => {
  const { db } = openTemp();
  db.messages.upsert(textMessage(PEER, "3EB00005", T0, "salut"));
  db.messages.upsert(textMessage(PEER, "OTHER1", T0 + 1000, "altceva"));
  const bare = db.identity.findByKeyId("3EB00005")[0];
  const full = db.identity.findMessage(sid(false, PEER, "3EB00005"));
  assert.ok(bare !== null);
  assert.deepEqual(bare, full);
  assert.equal(bare.sid, sid(false, PEER, "3EB00005"));
  assert.equal(db.messages.get("3EB00005"), null);
  db.close();
});

test("a bare key id finds my own message as well", () => {
  const { db } = openTemp();
  db.messages.upsert(textMessage(PEER, "MINE01", T0, "eu", { fromMe: true }));
  assert.equal(db.identity.findByKeyId("MINE01")[0]?.sid, sid(true, PEER, "MINE01"));
  db.close();
});

test("bare lookup returns distinct chats and findMessage does not resolve a bare id", () => {
  const { db } = openTemp();
  db.messages.upsert(textMessage(PEER, "DUP001", T0, "one"));
  db.messages.upsert(textMessage(GROUP, "DUP001", T0 + 1000, "two"));
  assert.equal(db.identity.findMessage("DUP001"), null);
  assert.deepEqual(new Set(db.identity.findByKeyId("DUP001").map((row) => row.sid)),
    new Set([sid(false, PEER, "DUP001"), sid(false, GROUP, "DUP001")]));
  db.close();
});

test("bare lookup distinguishes my message and theirs in one chat", () => {
  const { db } = openTemp();
  db.messages.upsert(textMessage(PEER, "BOTH01", T0, "one"));
  db.messages.upsert(textMessage(PEER, "BOTH01", T0 + 1000, "two", { fromMe: true }));
  assert.deepEqual(new Set(db.identity.findByKeyId("BOTH01").map((row) => row.sid)),
    new Set([sid(false, PEER, "BOTH01"), sid(true, PEER, "BOTH01")]));
  db.close();
});

test("bare lookup rejects invalid stanza ids", () => {
  const { db } = openTemp();
  for (const id of ["x_ABC123", "ABC123@x", "ABC 123", " ABC123", "ABC123 ", "ABC123\n", "", "A".repeat(65)]) {
    assert.deepEqual(db.identity.findByKeyId(id), [], JSON.stringify(id));
  }
  db.close();
});

test("a v12 upgrade runs Maps migration 13 before creating messages_key_id in migration 14", () => {
  assert.equal(SCHEMA_VERSION, 14);
  const path = join(tempDir("wazap-v12-"), "wazap.sqlite");
  const old = new (sqlite().DatabaseSync)(path);
  old.exec("PRAGMA foreign_keys = ON");
  old.exec("BEGIN IMMEDIATE");
  for (const migration of MIGRATIONS.filter((entry) => entry.version <= 12)) {
    old.exec(migration.sql);
    old.exec(`PRAGMA user_version = ${migration.version}`);
  }
  old.prepare("INSERT INTO meta(key, value) VALUES ('owner', ?)").run(ME);
  old.prepare("INSERT INTO contacts(id, phone_jid, name, updated_at) VALUES (1, ?, 'Ana', ?)").run(PEER, T0);
  old.prepare("INSERT INTO chats(id, jid, kind, contact_id) VALUES (1, ?, 'direct', 1)").run(PEER);
  old.prepare("INSERT INTO messages(id, chat_id, key_id, from_me, ts, type, text) VALUES (?, 1, 'OLD001', 0, ?, 'text', 'vechi')").run((T0 / 1000) * 1048576, T0);
  old.exec("COMMIT");
  const indexes = () => old.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'messages_key_id'").all();
  assert.equal(indexes().length, 0, "a version 12 file has no such index");
  old.close();

  const db = AccountDb.open(path, { now: () => T0 + 86_400_000, checkpointDelayMs: 0 });
  assert.equal(db.schemaVersion, 14);
  assert.equal(db.getMeta("migrated_v13") !== null, true);
  assert.equal(db.getMeta("migrated_v14") !== null, true);
  assert.equal(db.identity.findByKeyId("OLD001")[0]?.sid, sid(false, PEER, "OLD001"), "the lookup works on the migrated file");
  db.close();
  const reader = new (sqlite().DatabaseSync)(path, { readOnly: true });
  try {
    const [index] = reader.prepare("SELECT sql FROM sqlite_master WHERE name = 'messages_key_id'").all();
    assert.match(index.sql.replace(/\s+/g, " "), /CREATE INDEX messages_key_id ON messages\(key_id\)/);
    assert.equal(reader.prepare("SELECT text FROM messages").all()[0].text, "vechi", "no row changed");
    const plan = reader.prepare("EXPLAIN QUERY PLAN SELECT id FROM messages WHERE key_id = ? LIMIT 2").all("OLD001");
    assert.match(plan.map((row) => row.detail).join("\n"), /messages_key_id/, "the lookup reads the index");
  } finally {
    reader.close();
  }
});

test("migration 14 preserves v13 Maps and visual data, with or without an existing index", () => {
  for (const alreadyIndexed of [false, true]) {
    const path = join(tempDir("wazap-v13-visual-"), "wazap.sqlite");
    const old = new (sqlite().DatabaseSync)(path);
    old.exec("PRAGMA foreign_keys = ON; BEGIN IMMEDIATE");
    for (const migration of MIGRATIONS.filter((entry) => entry.version <= 13)) {
      old.exec(migration.sql);
      old.exec(`PRAGMA user_version = ${migration.version}`);
    }
    old.prepare("INSERT INTO meta(key, value) VALUES ('owner', ?)").run(ME);
    old.prepare("INSERT INTO chats(id, jid, kind) VALUES (1, ?, 'direct')").run(PEER);
    old.prepare("INSERT INTO messages(id, chat_id, key_id, from_me, ts, type, map_text) VALUES (?, 1, 'VISUAL1', 0, ?, 'image', 'Google Maps Cluj')").run((T0 / 1000) * 1048576, T0);
    old.prepare("INSERT INTO media_visual(message_id, model, source_kind, source_hash, dhash, dims, full_vec, updated_at) VALUES (?, 'model', 'original', 'hash', '1234', 1, X'01', 42)").run((T0 / 1000) * 1048576);
    if (alreadyIndexed) old.exec("CREATE INDEX messages_key_id ON messages(key_id)");
    old.exec("COMMIT");
    old.close();
    const db = AccountDb.open(path, { now: () => T0 + 86_400_000, checkpointDelayMs: 0 });
    assert.equal(db.schemaVersion, 14);
    db.close();
    const reader = new (sqlite().DatabaseSync)(path, { readOnly: true });
    try {
      assert.equal(reader.prepare("SELECT source_hash FROM media_visual").get().source_hash, "hash");
      assert.equal(reader.prepare("SELECT map_text FROM messages WHERE key_id = 'VISUAL1'").get().map_text, "Google Maps Cluj");
      assert.equal(reader.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'map_text:Cluj'").get().n, 1);
      assert.deepEqual(reader.prepare("PRAGMA index_info(messages_key_id)").all().map((row) => row.name), ["key_id"]);
    } finally {
      reader.close();
    }
  }
});

function setup(t) {
  const { svc, sock } = connectedService(WhatsAppService, { prefix: "wazap-bareid-", id: ME, name: "Me" });
  t.after(() => rmSync(svc.config.dataDir, { recursive: true, force: true }));
  const tools = schemaCheckedTools(svc, { allowWrite: false, allowLocalFiles: false });
  const bytes = new Map();
  svc.mediaBuffer = async (_sock, _sid, raw) => bytes.get(raw.key.id);
  const arrive = (chat, id, message, data) => {
    if (data !== undefined) bytes.set(id, data);
    sock.ev.emit("messages.upsert", {
      type: "notify",
      messages: [{ key: { remoteJid: chat, fromMe: false, id }, message, messageTimestamp: Math.floor(Date.now() / 1000) }],
    });
    return `false_${chat}_${id}`;
  };
  return { svc, ...tools, arrive };
}

const DOC = Buffer.from("not a real pdf, text only");
const doc = { documentMessage: { mimetype: "text/plain", fileName: "nota.txt", fileLength: DOC.length } };

test("get_message and get_media take a bare key id", async (t) => {
  const { svc, call, arrive } = setup(t);
  const full = arrive(PEER, "3EB00005", doc, DOC);
  assert.equal(svc.hasMessage("3EB00005"), false);
  assert.equal(svc.hasMessage("3EB00099"), false);
  assert.equal(await resolveMessageId(svc, "3EB00005"), "3EB00005", "the direct resolver leaves bare ids alone");

  const message = await call("get_message", { message_id: "3EB00005" });
  assert.equal(message.isError, undefined);
  assert.equal(message.structuredContent.message_id, full);

  const media = await call("get_media", { message_id: "3EB00005" });
  assert.equal(media.isError, undefined);
  assert.equal(media.structuredContent.original_filename, "nota.txt");
  assert.equal(media.structuredContent.type, "document");
});

test("through the tools, a bare key id held by two chats is ambiguous and the chat form still opens it", async (t) => {
  const { svc, call, arrive } = setup(t);
  arrive(PEER, "DUP001", doc, DOC);
  arrive(GROUP, "DUP001", doc, DOC);
  assert.equal(svc.hasMessage("DUP001"), false);
  assert.equal(textError(await call("get_media", { message_id: "DUP001" })).error, "AMBIGUOUS_ACCOUNT");
  assert.equal(textError(await call("get_message", { message_id: "DUP001" })).error, "AMBIGUOUS_ACCOUNT");
  const one = await call("get_message", { message_id: `${PEER}_DUP001` });
  assert.equal(one.isError, undefined);
  assert.equal(one.structuredContent.message_id, `false_${PEER}_DUP001`);
});

test("through the tools, a bare key id of a deleted message is MESSAGE_NOT_FOUND, as its full sid is", async (t) => {
  const { svc, call, arrive } = setup(t);
  const full = arrive(PEER, "GONE01", doc, DOC);
  assert.equal(svc.hasMessage("GONE01"), false);
  svc.db.messages.delete(full);
  assert.equal(svc.hasMessage("GONE01"), false);
  assert.equal(textError(await call("get_media", { message_id: full })).error, "MESSAGE_NOT_FOUND");
  assert.equal(textError(await call("get_media", { message_id: "GONE01" })).error, "MESSAGE_NOT_FOUND");
});

test("a bare key id of a message from a #private contact answers as its full sid does", async (t) => {
  const { svc, call, arrive } = setup(t);
  const full = arrive(PEER, "PRIV01", doc, DOC);
  svc.db.identity.updateFields(PEER, { addTags: ["private"] });
  const byFull = await call("get_message", { message_id: full });
  const byBare = await call("get_message", { message_id: "PRIV01" });
  assert.equal(byBare.isError, byFull.isError);
  assert.deepEqual(byBare.structuredContent, byFull.structuredContent);
});
