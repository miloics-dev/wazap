import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { proto } from "baileys";
import { AccountDb } from "../dist/db/index.js";
import { MIGRATIONS } from "../dist/db/schema.js";
import { sqlite } from "../dist/db/sqlite.js";
import { localMapText } from "../dist/map-links.js";
import { resolveMapLink } from "../dist/map-link.js";
import { mapPreviewOf } from "../dist/messages.js";
import { WhatsAppService } from "../dist/whatsapp.js";
import { bootedService, schemaCheckedTools } from "./helpers.mjs";
import { ME, PEER, T0, openTemp, tempDir, textMessage } from "./db-fixtures.mjs";

const short = "https://maps.app.goo.gl/ABcdef12345?g_st=aw";
const long = "https://www.google.com/maps/place/Gara+de+Nord/@40,20,16z/data=!3d41.125!4d21.3?entry=private123";
const extended = {
  text: short,
  matchedText: short,
  title: "Cafeneaua Șoimului · Google Maps",
  description: "Aleea Fagului 9",
};
const encode = (message) => proto.WebMessageInfo.encode({ key: { id: "K", remoteJid: PEER }, message }).finish();
const raw = encode({ extendedTextMessage: extended });

test("Maps labels preserve an opaque link as a lead and prefer a pin to the viewport", () => {
  assert.equal(localMapText(short), "Google Maps");
  assert.equal(localMapText("https://google.com/maps/" + ".".repeat(5000) + "z"), null);
  assert.equal(localMapText("Pin (" + long + ")."), "Google Maps\nGara de Nord\n41.125,21.3");
  assert.equal(localMapText("https://maps.google.ro/?q=Pia%C8%9Ba+Unirii"), "Google Maps\nPiața Unirii");
  assert.equal(
    localMapText("https://google.com/maps/dir/Start/Garage+Central/@40,20,16z"),
    "Google Maps\nGarage Central\n40,20"
  );
  assert.equal(
    localMapText("https://www.google.fr/maps/@?api=1&map_action=pano&viewpoint=42.5%2C-3.1"),
    "Google Maps\nStreet View\n42.5,-3.1"
  );
  assert.equal(localMapText("https://www.google.com/maps/?q=95,190"), "Google Maps");
  assert.equal(localMapText("https://google.com.example/maps/place/Fake"), null);
  assert.equal(localMapText("https://www.google.com/maps/place/%E0%A4"), "Google Maps");
});

test("Maps refuses mismatched, quoted, view-once and damaged previews", () => {
  assert.equal(localMapText(short, raw, mapPreviewOf), "Google Maps\nCafeneaua Șoimului\nAleea Fagului 9");
  for (const sample of [
    encode({ extendedTextMessage: { ...extended, matchedText: long } }),
    encode({ extendedTextMessage: { text: short, contextInfo: { quotedMessage: { extendedTextMessage: extended } } } }),
    encode({ viewOnceMessageV2: { message: { extendedTextMessage: extended } } }),
    encode({ extendedTextMessage: { ...extended, viewOnce: true } }),
    new Uint8Array([0xff, 0xff]),
  ])
    assert.equal(localMapText(short, sample, mapPreviewOf), "Google Maps");
  assert.equal(localMapText(short + " " + long, raw, () => ({ title: "Ambiguous" }))?.includes("Ambiguous"), false);
});

test("Maps lookup makes one explicit HTTPS HEAD with no tracking data, never follows or reads a redirect body", async () => {
  const requests = [];
  const request = async (url, opts) => {
    requests.push({ url: url.href, ...opts });
    return new Response(null, { status: 302, headers: { location: long } });
  };
  assert.equal(await resolveMapLink(short + "#tracking", request), "Gara de Nord\n41.125,21.3");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, short.split("?")[0]);
  assert.equal(requests[0].method, "HEAD");
  assert.equal(requests[0].redirect, "manual");
  assert.equal(requests[0].credentials, "omit");
  assert.equal(requests[0].referrerPolicy, "no-referrer");
  for (const input of [
    long,
    "https://maps.app.goo.gl.evil.test/abcd",
    "https://guest@maps.app.goo.gl/abcd",
    "http://goo.gl/maps/abcd",
    "https://maps.app.goo.gl:444/abcd",
    "https://goo.gl/notmaps/test",
  ]) {
    await assert.rejects(resolveMapLink(input, request), /Expected/);
  }
  assert.equal(requests.length, 1);
  for (const location of [
    short,
    "https://maps.google.com.evil.test/maps/place/Fake",
    "http://google.com/maps/place/Fake",
    "https://www.google.com/other",
    "https://google.com/maps/?next=private123",
    "https://google.com/maps/?map_action=pano",
  ]) {
    let calls = 0;
    await assert.rejects(
      resolveMapLink(short, async () => {
        calls++;
        return new Response(null, { status: 302, headers: { location } });
      }),
      /No direct|No readable/
    );
    assert.equal(calls, 1);
  }
});

test("version 12 upgrades in two passes without replaying messages or replacing vectors", () => {
  const file = join(tempDir(), "maps.sqlite");
  const old = new (sqlite().DatabaseSync)(file);
  old.exec("BEGIN IMMEDIATE");
  for (const m of MIGRATIONS.filter((m) => m.version <= 12)) {
    old.exec(m.sql);
    old.exec("PRAGMA user_version=" + m.version);
  }
  old.prepare("INSERT INTO chats(id,jid,kind) VALUES(1,?,'direct')").run(PEER);
  const id = Math.floor(T0 / 1000) * 1048576;
  const put = old.prepare(
    "INSERT INTO messages(id, chat_id, key_id, from_me, ts, type, text, raw, expires_at) VALUES (?,1,?,0,?,'text',?,?,?)"
  );
  put.run(id, "K", T0, short, raw, null);
  put.run(id + 1, "EXPIRED", T0, short, raw, T0 + 1);
  old
    .prepare("INSERT INTO embeddings(message_id,model,content_hash,vec) VALUES(?,'existing','hash',x'00000000')")
    .run(id);
  old.exec("INSERT INTO meta(key,value) VALUES ('embed_model','existing')");
  const before = old.prepare("SELECT change_seq FROM messages WHERE id=?").get(id);
  old.exec("COMMIT");
  old.close();
  const db = AccountDb.open(file);
  assert.equal(db.getMeta("map_backfill"), "previews");
  assert.equal(db.search.text({ query: "Google Maps", limit: 10 }).items.length, 1);
  db.close();
  const readonly = AccountDb.open(file, { readOnly: true, mapPreview: mapPreviewOf });
  assert.equal(readonly.getMeta("map_backfill"), "previews");
  readonly.close();
  const full = AccountDb.open(file, { mapPreview: mapPreviewOf });
  assert.equal(full.getMeta("map_backfill"), null);
  assert.deepEqual(
    full.search.text({ query: "SOIMULUI", limit: 10 }).items.map((m) => m.keyId),
    ["K"]
  );
  assert.deepEqual(full.integrityCheck(), { ok: true, problems: [] });
  full.close();
  const check = new (sqlite().DatabaseSync)(file, { readOnly: true });
  assert.deepEqual(check.prepare("SELECT change_seq FROM messages WHERE id=?").get(id), before);
  assert.equal(check.prepare("SELECT map_text FROM messages WHERE key_id='EXPIRED'").get().map_text, null);
  assert.equal(check.prepare("SELECT model FROM embeddings WHERE message_id=?").get(id).model, "existing");
  assert.equal(check.prepare("SELECT count(*) n FROM embed_queue").get().n, 0);
  check.close();
});

test("Maps destination changes keep the same author, chat and message. Retracting removes it from the index", () => {
  const { db } = openTemp({ mapPreview: mapPreviewOf });
  const msg = textMessage(PEER, "K", T0, short, { raw });
  const { sid } = db.messages.upsert(msg);
  const find = (query) => db.search.text({ query, limit: 10 }).items.map((m) => m.sid);
  assert.deepEqual(find("SOIMULUI"), [sid]);
  assert.deepEqual(find("șo"), [sid]);
  assert.equal(
    db.vectors.hybrid({ query: "Cafeneaua Soimului", model: "offline", limit: 5, minSimilarity: 0.5 }).hits[0]?.message
      .sid,
    sid
  );
  db.messages.upsert({ ...msg, text: long, editedAt: T0 + 500 });
  db.messages.upsert(msg);
  assert.deepEqual(find("SOIMULUI"), []);
  assert.deepEqual(find("gara de nord"), [sid]);
  db.messages.delete(sid);
  assert.deepEqual(find("gara de nord"), []);
  assert.equal(db.messages.get(sid, { includeHidden: true })?.mapText, null);
  assert.deepEqual(db.integrityCheck(), { ok: true, problems: [] });
  db.close();
});

test("MCP returns Maps metadata next to the original link and applies privacy to derived matches", async (t) => {
  const previous = process.env.WAZAP_RECALL;
  process.env.WAZAP_RECALL = "off";
  t.after(() => {
    if (previous === undefined) delete process.env.WAZAP_RECALL;
    else process.env.WAZAP_RECALL = previous;
  });
  const { svc, sock } = await bootedService(WhatsAppService, {
    prefix: "wazap-maps-",
    id: ME,
    name: "Owner",
    config: { persistHistory: true, share: false, ocr: "off" },
  });
  t.after(async () => svc.stop());
  const { call } = schemaCheckedTools(svc, { allowWrite: false });
  sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { remoteJid: PEER, fromMe: false, id: "K" },
        messageTimestamp: Math.floor(Date.now() / 1000) - 10,
        message: { extendedTextMessage: extended },
      },
    ],
  });
  await svc.storageIdle();
  const query = '"Cafeneaua Șoimului"';
  const hit = await call("search", { query });
  assert.equal(hit.structuredContent?.count, 1, hit.content?.[0]?.text);
  assert.match(hit.content[0].text, /Cafeneaua Șoimului/);
  const [message] = hit.structuredContent.messages;
  assert.equal(message.text, short);
  assert.match(message.map_text, /Aleea Fagului/);
  const opened = await call("get_message", { message_id: message.message_id });
  assert.match(opened.structuredContent.map_text, /Cafeneaua Șoimului/);
  await svc.updateContactDetails(PEER, { addTags: ["private"], fields: {} });
  const hidden = await call("search", { query });
  assert.equal(hidden.structuredContent.count, 0);
  assert.doesNotMatch(JSON.stringify(hidden), /Aleea Fagului/);
  assert.equal((await call("search", { query, chat_id: PEER })).structuredContent.count, 1);
});
