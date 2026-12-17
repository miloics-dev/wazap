/**
 * Opt-in local visual image indexing and `search_by_image` (WAZAP_VISUAL_INDEX=off|local, schema v12):
 * - off by default; invalid WAZAP_VISUAL_INDEX refused;
 * - v12 media_visual table stores dhash64 + peak-scaled int8 full/animal vectors,
 *   upgrades preview rows when an original arrives, and deletes features on tombstone;
 * - calibrated scoring separates exact/rotated/thumbnail matches, cross-angle same animal,
 *   background traps and low-hamming receipt collisions;
 * - AccountVisualIndex stays off by default, drains kept images in batches when local;
 * - search_by_image MCP tool supports file_path and data_base64, returns nearby contexts,
 *   respects #private and #no-catchup, and refuses file_path on remote sessions.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { visualIndexOn, visualIndexSetting } from "../dist/config.js";
import { scoreVisualCandidate } from "../dist/visual.js";
import { WhatsAppService } from "../dist/whatsapp.js";
import { connectedService, schemaCheckedTools } from "./helpers.mjs";
import { openTemp, sid, textMessage, PEER, T0 } from "./db-fixtures.mjs";

const ME = "40700000001@s.whatsapp.net";
const MODEL = "apple-vision-fp2";

function unitVec(dims, weights) {
  const raw = new Float64Array(dims);
  let maxAbs = 0;
  for (let i = 0; i < weights.length && i < dims; i++) {
    raw[i] = weights[i];
    if (Math.abs(raw[i]) > maxAbs) maxAbs = Math.abs(raw[i]);
  }
  const out = new Int8Array(dims);
  if (maxAbs === 0) return out;
  const scale = 127 / maxAbs;
  for (let i = 0; i < dims; i++) {
    out[i] = Math.max(-127, Math.min(127, Math.round(raw[i] * scale)));
  }
  return out;
}

test("WAZAP_VISUAL_INDEX setting defaults to off, accepts local, and refuses unknown values", () => {
  assert.equal(visualIndexSetting(undefined), "off");
  assert.equal(visualIndexSetting(""), "off");
  assert.equal(visualIndexSetting("off"), "off");
  assert.equal(visualIndexSetting("0"), "off");
  assert.equal(visualIndexSetting("false"), "off");
  assert.equal(visualIndexSetting("local"), "local");
  assert.equal(visualIndexSetting("LOCAL"), "local");
  assert.throws(() => visualIndexSetting("cloud"), /WAZAP_VISUAL_INDEX must be off or local/);
});

test("calibrated visual scoring separates exact, cross-angle animal, background trap and receipt collision", () => {
  // Exact thumbnail: hamming=2, full=0.75 -> exact
  assert.equal(scoreVisualCandidate("auto", 2, 0.75, 0.7, true)?.matchKind, "exact");
  // Receipt collision: hamming=4, full=0.35 -> rejected
  assert.equal(scoreVisualCandidate("auto", 4, 0.35, undefined, false), null);
  // Same dog different angle: full=0.85, animal=0.92 -> combined 0.892 -> similar
  const sameDog = scoreVisualCandidate("auto", 32, 0.85, 0.92, true);
  assert.equal(sameDog?.matchKind, "similar");
  assert.ok(sameDog.score > 0.88);
  // Same gravel different dog: full=0.84, animal=0.68 -> combined 0.744 -> rejected in auto, kept in similar
  assert.equal(scoreVisualCandidate("auto", 32, 0.84, 0.68, true), null);
  assert.equal(scoreVisualCandidate("similar", 32, 0.84, 0.68, true)?.matchKind, "similar");
});

test("v12 DB: media_visual upserts, upgrades preview to original, searches with filters, and wipes on tombstone", () => {
  const { db } = openTemp();
  try {
    const exactSid = sid(false, PEER, "IMG1");
    const dogSid = sid(false, PEER, "IMG2");
    const trapSid = sid(false, PEER, "IMG3");

    db.messages.upsert({ ...textMessage(PEER, "IMG1", T0, "Kaori"), type: "image" });
    db.messages.upsert({ ...textMessage(PEER, "IMG2", T0 + 1_000, "same dog"), type: "image" });
    db.messages.upsert({ ...textMessage(PEER, "IMG3", T0 + 2_000, "other dog"), type: "image" });
    db.messages.setMedia(exactSid, "preview", "previews/p1.jpg");
    db.messages.setMedia(dogSid, "original", "kept/1700000000000-1111aaaa.jpeg");
    db.messages.setMedia(trapSid, "original", "kept/1700000000001-2222bbbb.jpeg");

    assert.equal(db.visual.pendingImages(MODEL, 10).length, 3);

    const qFull = unitVec(16, [1, 0, 0, 0]);
    const qAnim = unitVec(16, [1, 0, 0, 0]);

    // Store preview first, then record original -> pendingImages picks it up for upgrade!
    db.visual.put({
      sid: exactSid,
      model: MODEL,
      sourceKind: "preview",
      sourceHash: "h1",
      dhash: "ff00ff00ff00ff03",
      dims: 16,
      fullVec: unitVec(16, [0.75, 0.66, 0, 0]),
      animalVec: null,
    });
    assert.equal(db.visual.has(exactSid, MODEL, "preview"), true);
    assert.equal(db.visual.has(exactSid, MODEL, "original"), false);

    db.messages.setMedia(exactSid, "original", "kept/1700000000002-3333cccc.jpeg");
    assert.equal(db.visual.pendingImages(MODEL, 10).some((p) => p.sid === exactSid && p.kind === "original"), true);

    db.visual.putBatch([
      {
        sid: exactSid,
        model: MODEL,
        sourceKind: "original",
        sourceHash: "h1-orig",
        dhash: "ff00ff00ff00ff03",
        dims: 16,
        fullVec: unitVec(16, [0.99, 0.14, 0, 0]),
        animalVec: qAnim,
      },
      {
        sid: dogSid,
        model: MODEL,
        sourceKind: "original",
        sourceHash: "h2",
        dhash: "00ff00ff00ff00ff",
        dims: 16,
        fullVec: unitVec(16, [0.85, 0.527, 0, 0]),
        animalVec: unitVec(16, [0.93, 0.368, 0, 0]),
      },
      {
        sid: trapSid,
        model: MODEL,
        sourceKind: "original",
        sourceHash: "h3",
        dhash: "0f0f0f0f0f0f0f0f",
        dims: 16,
        fullVec: unitVec(16, [0.84, 0.543, 0, 0]),
        animalVec: unitVec(16, [0.68, 0.733, 0, 0]),
      },
    ]);

    const stats = db.visual.stats(MODEL);
    assert.equal(stats.totalLocalImages, 3);
    assert.equal(stats.indexed, 3);
    assert.equal(stats.pending, 0);

    const autoHits = db.visual.search({
      model: MODEL,
      mode: "auto",
      dhash: "ff00ff00ff00ff00",
      dhashRot: ["ff00ff00ff00ff00"],
      fullVec: qFull,
      animalVec: qAnim,
      limit: 10,
    });
    assert.deepEqual(
      autoHits.map((h) => [h.message.sid, h.matchKind]),
      [
        [exactSid, "exact"],
        [dogSid, "similar"],
      ]
    );

    // Tombstone deletes the media_visual row via v12 trigger and drops it from search.
    db.messages.delete(exactSid);
    const afterDelete = db.visual.search({
      model: MODEL,
      mode: "auto",
      dhash: "ff00ff00ff00ff00",
      dhashRot: ["ff00ff00ff00ff00"],
      fullVec: qFull,
      animalVec: qAnim,
      limit: 10,
    });
    assert.deepEqual(afterDelete.map((h) => h.message.sid), [dogSid]);
    assert.deepEqual(db.integrityCheck(), { ok: true, problems: [] });
  } finally {
    db.close();
  }
});

test("AccountVisualIndex indexes kept images when local, search_by_image returns context, respects #private/#no-catchup and remote localFiles=false", async (t) => {
  const offSvc = connectedService(WhatsAppService, {
    prefix: "wazap-vis-off-",
    id: ME,
    name: "Owner",
    config: { persistHistory: true, visualIndex: "off" },
  });
  const onSvc = connectedService(WhatsAppService, {
    prefix: "wazap-vis-on-",
    id: ME,
    name: "Owner",
    config: { persistHistory: true, visualIndex: "local" },
  });
  t.after(async () => {
    await offSvc.svc.stop();
    await onSvc.svc.stop();
  });

  const vec = unitVec(16, [1, 0, 0, 0]);
  let offBatchCalls = 0;
  offSvc.svc.visualInfoRunner = async () => ({
    version: "1.0.0",
    backend: "test",
    model: MODEL,
    dims: 16,
    quant: "int8",
    phash: "dhash64",
    animals: true,
  });
  offSvc.svc.visualBatchRunner = async () => {
    offBatchCalls++;
    return [];
  };

  const scannedPaths = [];
  onSvc.svc.visualInfoRunner = async () => ({
    version: "1.0.0",
    backend: "test",
    model: MODEL,
    dims: 16,
    quant: "int8",
    phash: "dhash64",
    animals: true,
  });
  onSvc.svc.visualBatchRunner = async (paths) => {
    scannedPaths.push(...paths);
    return paths.map((p) => ({
      path: p,
      ok: true,
      model: MODEL,
      dims: 16,
      dhash: "aabbccddeeff0011",
      fullVec: vec,
      animalVec: vec,
      animalLabel: "Dog",
      animalConf: 0.99,
    }));
  };
  onSvc.svc.visualQueryRunner = async (p) => ({
    path: p,
    ok: true,
    model: MODEL,
    dims: 16,
    dhash: "aabbccddeeff0011",
    dhashRot: ["aabbccddeeff0011"],
    fullVec: vec,
    animalVec: vec,
    animalLabel: "Dog",
    animalConf: 0.99,
  });
  onSvc.svc.visualIndex.paceMs = 0;

  const PRIV = "40700000099@s.whatsapp.net";
  const NC = "40700000088@s.whatsapp.net";

  for (const fx of [offSvc, onSvc]) {
    const keptDir = join(fx.svc.config.dataDir, "accounts", "default", "kept");
    mkdirSync(keptDir, { recursive: true });
    const f1 = join(keptDir, "1700000000000-1234abcd.jpeg");
    const f2 = join(keptDir, "1700000000001-2345bcde.jpeg");
    const f3 = join(keptDir, "1700000000002-3456cdef.jpeg");
    writeFileSync(f1, Buffer.from("fake-jpeg-1"));
    writeFileSync(f2, Buffer.from("fake-jpeg-2"));
    writeFileSync(f3, Buffer.from("fake-jpeg-3"));

    fx.svc.db.identity.upsertContact({ jid: PEER, name: "Angela", listed: true });
    fx.svc.db.identity.upsertContact({ jid: PRIV, name: "Secret", listed: true });
    fx.svc.db.identity.upsertContact({ jid: NC, name: "Bot", listed: true });
    fx.svc.db.identity.updateFields(PRIV, { addTags: ["private"] });
    fx.svc.db.identity.updateFields(NC, { addTags: ["no-catchup"] });

    const now = Date.now();
    fx.svc.db.messages.upsert({ chatJid: PEER, keyId: "CTX1", fromMe: false, ts: now - 70_000, type: "text", text: "Kaori chip 642090003900337" });
    fx.svc.db.messages.upsert({ chatJid: PEER, keyId: "IMG1", fromMe: false, ts: now - 60_000, type: "image", text: "[image]" });
    fx.svc.db.messages.upsert({ chatJid: PEER, keyId: "CTX2", fromMe: false, ts: now - 50_000, type: "text", text: "Predat la noua familie" });
    fx.svc.db.messages.upsert({ chatJid: PRIV, keyId: "IMG2", fromMe: false, ts: now - 40_000, type: "image", text: "[image]" });
    fx.svc.db.messages.upsert({ chatJid: NC, keyId: "IMG3", fromMe: false, ts: now - 30_000, type: "image", text: "[image]" });

    fx.svc.db.messages.setMedia(sid(false, PEER, "IMG1"), "original", f1);
    fx.svc.db.messages.setMedia(sid(false, PRIV, "IMG2"), "original", f2);
    fx.svc.db.messages.setMedia(sid(false, NC, "IMG3"), "original", f3);

    fx.svc.visualIndex.boot();
  }

  await offSvc.svc.visualIndexIdle();
  await onSvc.svc.visualIndexIdle();

  assert.equal(offBatchCalls, 0, "visual index stays off by default");
  assert.equal(scannedPaths.length, 3, "all 3 kept images indexed in one batch");
  assert.equal(onSvc.svc.getStatus().visual.indexed, 3);
  assert.equal(onSvc.svc.getStatus().visual.pending, 0);

  const queryPath = join(onSvc.svc.config.dataDir, "query.jpg");
  writeFileSync(queryPath, Buffer.from("fake-query-jpeg"));

  // Local MCP session: file_path works, returns Angela's match + context, omits #private and #no-catchup.
  const localTools = schemaCheckedTools(onSvc.svc, { allowWrite: false, allowLocalFiles: true, visualIndex: true });
  const localRes = await localTools.call("search_by_image", { file_path: queryPath });
  assert.equal(localRes.isError, undefined);
  assert.equal(localRes.structuredContent.count, 1);
  assert.equal(localRes.structuredContent.messages[0].message_id, sid(false, PEER, "IMG1"));
  assert.equal(localRes.structuredContent.messages[0].match_kind, "exact");
  assert.equal(localRes.structuredContent.private_omitted, 1);
  assert.equal(localRes.structuredContent.no_catchup_omitted, 1);
  assert.equal(localRes.structuredContent.contexts.length, 1);
  assert.ok(localRes.structuredContent.contexts[0].messages.some((m) => m.text.includes("642090003900337")));

  // Remote MCP session: file_path is rejected with MEDIA_ACCESS_DENIED, while data_base64 succeeds!
  const remoteTools = schemaCheckedTools(onSvc.svc, { allowWrite: false, allowLocalFiles: false, visualIndex: true });
  const denied = await remoteTools.call("search_by_image", { file_path: queryPath });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /MEDIA_ACCESS_DENIED/);

  const b64Res = await remoteTools.call("search_by_image", {
    data_base64: Buffer.from("fake-query-jpeg").toString("base64"),
    chat_id: PRIV,
  });
  assert.equal(b64Res.isError, undefined);
  assert.equal(b64Res.structuredContent.count, 1);
  assert.equal(b64Res.structuredContent.messages[0].message_id, sid(false, PRIV, "IMG2"));

  // Relative file_path is rejected cleanly on local sessions too.
  const relRes = await localTools.call("search_by_image", { file_path: "relative-query.jpg" });
  assert.equal(relRes.isError, true);
  assert.match(relRes.content[0].text, /absolute path/);

  // noteOpened recovers a message that previously had a dims=0 sentinel and deduplicates concurrent opens.
  const recSid = sid(false, PEER, "IMG_RECOVER");
  onSvc.svc.db.messages.upsert({ chatJid: PEER, keyId: "IMG_RECOVER", fromMe: false, ts: Date.now() - 10_000, type: "image", text: "[image]" });
  onSvc.svc.db.visual.put({ sid: recSid, model: MODEL, sourceKind: "original", sourceHash: "missing", dhash: "", dims: 0, fullVec: new Int8Array(0) });
  assert.equal(onSvc.svc.db.visual.has(recSid, MODEL, "opened"), false, "dims=0 sentinel must not block recovery");
  let queryCalls = 0;
  onSvc.svc.visualQueryRunner = async (p) => {
    queryCalls++;
    await new Promise((r) => setTimeout(r, 20));
    return { path: p, ok: true, model: MODEL, dims: 16, dhash: "aabbccddeeff0011", dhashRot: ["aabbccddeeff0011"], fullVec: vec };
  };
  const buf = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  onSvc.svc.visualIndex.noteOpened(recSid, buf, "image/jpeg");
  onSvc.svc.visualIndex.noteOpened(recSid, buf, "image/jpeg");
  await onSvc.svc.visualIndexIdle();
  assert.equal(queryCalls, 1, "concurrent noteOpened calls for same sid are deduplicated");
  assert.equal(onSvc.svc.db.visual.has(recSid, MODEL, "opened"), true, "recovered image is now indexed");

  // Tombstone invalidates cached visual rows automatically (not kept stale in RAM).
  onSvc.svc.db.messages.delete(recSid, Date.now());
  const afterDel = await localTools.call("search_by_image", { file_path: queryPath });
  assert.equal(afterDel.structuredContent.messages.some((m) => m.message_id === recSid), false);
});

test("mergeTwin preserves media_visual from folded lid twin when survivor lacks one", async (t) => {
  const { db } = openTemp(t);
  const lid = "12345678901234@lid";
  const pn = "40700001111@s.whatsapp.net";
  const now = Date.now();
  db.messages.upsert({ chatJid: lid, keyId: "TWIN1", fromMe: false, ts: now - 5_000, type: "image", text: "[image]" });
  db.messages.upsert({ chatJid: pn, keyId: "TWIN1", fromMe: false, ts: now - 5_000, type: "image", text: "[image]" });
  const v = unitVec(16, [1, 0, 0, 0]);
  db.visual.put({
    sid: sid(false, lid, "TWIN1"),
    model: MODEL,
    sourceKind: "original",
    sourceHash: "h_lid",
    dhash: "ff00ff00ff00ff00",
    dims: 16,
    fullVec: v,
  });
  // Searched once before the fold, so the fold must not leave the cache on the old message.
  const before = db.visual.search({ model: MODEL, mode: "exact", dhash: "ff00ff00ff00ff00", fullVec: v, limit: 5 });
  assert.equal(before.length, 1);
  assert.equal(before[0].message.chatJid, lid);
  await db.learnLidPhone(lid, pn);
  const hits = db.visual.search({
    model: MODEL,
    mode: "exact",
    dhash: "ff00ff00ff00ff00",
    fullVec: v,
    limit: 5,
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].message.chatJid, pn);
});

test("hits a call may not show take no place in the limit: the ranking is read on until it fills", (t) => {
  const { db } = openTemp(t);
  const now = Date.now();
  const v = unitVec(16, [1, 0, 0, 0]);
  // The same photo four times: equal scores rank the newest first, so the three hidden ones come first.
  for (const key of ["SHOWN", "HID1", "HID2", "HID3"]) {
    db.messages.upsert({ chatJid: PEER, keyId: key, fromMe: false, ts: now - 1_000, type: "image", text: "[image]" });
    db.visual.put({ sid: sid(false, PEER, key), model: MODEL, sourceKind: "original", sourceHash: key, dhash: "ff00ff00ff00ff00", dims: 16, fullVec: v });
  }
  const query = { model: MODEL, mode: "exact", dhash: "ff00ff00ff00ff00", fullVec: v, limit: 1 };
  let refused = 0;
  const hits = db.visual.search({ ...query, accept: (m) => (m.keyId === "SHOWN" ? true : (refused++, false)) });
  assert.deepEqual(hits.map((h) => h.message.keyId), ["SHOWN"]);
  assert.equal(refused, 3);
  assert.equal(db.visual.search(query).length, 1, "without accept the limit still holds");
});

test("search_by_image is on only with history kept, which the index lives in", () => {
  assert.equal(visualIndexOn({ visualIndex: "local", persistHistory: true }), true);
  assert.equal(visualIndexOn({ visualIndex: "local", persistHistory: false }), false);
  assert.equal(visualIndexOn({ visualIndex: "off", persistHistory: true }), false);
});

function visualService(t, prefix, config = {}) {
  const fx = connectedService(WhatsAppService, { prefix, id: ME, name: "Owner", config: { persistHistory: true, visualIndex: "local", ...config } });
  t.after(() => fx.svc.stop());
  fx.svc.visualIndex.paceMs = 0;
  return fx;
}

const INFO = { version: "1.0.0", backend: "test", model: MODEL, dims: 16, quant: "int8", phash: "dhash64", animals: true };

test("a helper that cannot start is asked once, not once per photo, and the photos wait for the backlog", async (t) => {
  const { svc } = visualService(t, "wazap-vis-retry-");
  let probes = 0;
  svc.visualInfoRunner = async () => {
    probes++;
    throw new Error("swiftc: no such file");
  };
  svc.visualBatchRunner = async () => assert.fail("nothing is extracted while the helper cannot start");
  const keptDir = join(svc.config.dataDir, "accounts", "default", "kept");
  mkdirSync(keptDir, { recursive: true });
  for (const [key, file] of [["R1", "1700000000000-1234abcd.jpeg"], ["R2", "1700000000001-2345bcde.jpeg"]]) {
    writeFileSync(join(keptDir, file), Buffer.from(key));
    svc.db.messages.upsert({ chatJid: PEER, keyId: key, fromMe: false, ts: Date.now() - 1_000, type: "image", text: "[image]" });
    svc.visualIndex.noteKept(sid(false, PEER, key), join(keptDir, file));
    await svc.visualIndexIdle();
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  await svc.visualIndexIdle();
  assert.equal(probes, 1, "the second photo found the helper resting and asked nothing");
  svc.visualIndex.noteOpened(sid(false, PEER, "R1"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]), "image/jpeg");
  await svc.visualIndexIdle();
  assert.equal(probes, 1, "an opened photo waits too");
});

test("a preview made after the backlog scan is indexed at once", async (t) => {
  const { svc } = visualService(t, "wazap-vis-preview-");
  const v = unitVec(16, [1, 0, 0, 0]);
  svc.visualInfoRunner = async () => INFO;
  const extracted = [];
  svc.visualBatchRunner = async (paths) => {
    extracted.push(...paths);
    return paths.map((p) => ({ path: p, ok: true, model: MODEL, dims: 16, dhash: "aabbccddeeff0011", fullVec: v }));
  };
  svc.visualIndex.boot();
  await svc.visualIndexIdle();
  const key = "PV1";
  svc.db.messages.upsert({ chatJid: PEER, keyId: key, fromMe: false, ts: Date.now() - 1_000, type: "image", text: "[image]" });
  const previews = join(svc.config.dataDir, "accounts", "default", "previews");
  mkdirSync(previews, { recursive: true });
  const path = join(previews, "preview-pv1.jpg");
  writeFileSync(path, Buffer.from("preview"));
  svc.db.messages.setMedia(sid(false, PEER, key), "preview", path);
  svc.visualIndex.notePreview(sid(false, PEER, key), path);
  await svc.visualIndexIdle();
  assert.deepEqual(extracted, [path]);
  assert.equal(svc.db.visual.has(sid(false, PEER, key), MODEL, "preview"), true);
});

test("search_by_image naming a #private sender with from keeps another #private person's quote without words", async (t) => {
  const { svc, sock } = visualService(t, "wazap-vis-quote-");
  const ANA = "40700000002@s.whatsapp.net";
  const DAN = "40700000003@s.whatsapp.net";
  const GROUP = "120363000000000001@g.us";
  const v = unitVec(16, [1, 0, 0, 0]);
  svc.visualInfoRunner = async () => INFO;
  svc.visualQueryRunner = async (p) => ({ path: p, ok: true, model: MODEL, dims: 16, dhash: "ff00ff00ff00ff00", dhashRot: ["ff00ff00ff00ff00"], fullVec: v });
  sock.ev.emit("contacts.upsert", [{ id: ANA, name: "Ana" }, { id: DAN, name: "Dan" }]);
  sock.ev.emit("chats.upsert", [{ id: GROUP, name: "Echipa" }]);
  sock.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { remoteJid: GROUP, fromMe: false, id: "PHOTO1", participant: ANA },
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            fileLength: 4,
            caption: "uite",
            contextInfo: { stanzaId: "Q1", participant: DAN, quotedMessage: { conversation: "diagnosticul meu, pe scurt" } },
          },
        },
        messageTimestamp: Math.floor(Date.now() / 1000) - 60,
      },
    ],
  });
  svc.db.identity.updateFields(ANA, { addTags: ["private"] });
  svc.db.identity.updateFields(DAN, { addTags: ["private"] });
  svc.db.visual.put({ sid: sid(false, GROUP, "PHOTO1"), model: MODEL, sourceKind: "original", sourceHash: "q", dhash: "ff00ff00ff00ff00", dims: 16, fullVec: v });

  const { call } = schemaCheckedTools(svc, { allowWrite: false, visualIndex: true });
  const result = await call("search_by_image", { data_base64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"), from: ANA, include_context: false });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.count, 1);
  const hit = result.structuredContent.messages[0];
  assert.equal(hit.quoted.sender, DAN);
  assert.equal(hit.quoted.text, "[private]");
  assert.ok(!JSON.stringify(result).includes("diagnosticul"), "Dan's words appear nowhere");
});

test("photos left during a helper's pause are indexed when it answers again, with no photo arriving after", async (t) => {
  const v = unitVec(16, [1, 0, 0, 0]);
  const setUp = (prefix) => {
    const { svc } = visualService(t, prefix);
    let healthy = false;
    svc.visualInfoRunner = async () => {
      if (!healthy) throw new Error("swiftc: no such file");
      return INFO;
    };
    svc.visualBatchRunner = async (paths) => paths.map((p) => ({ path: p, ok: true, model: MODEL, dims: 16, dhash: "aabbccddeeff0011", fullVec: v }));
    svc.visualQueryRunner = async (p) => ({ path: p, ok: true, model: MODEL, dims: 16, dhash: "aabbccddeeff0011", dhashRot: ["aabbccddeeff0011"], fullVec: v });
    const keptDir = join(svc.config.dataDir, "accounts", "default", "kept");
    mkdirSync(keptDir, { recursive: true });
    const add = (key, file) => {
      writeFileSync(join(keptDir, file), Buffer.from(key));
      svc.db.messages.upsert({ chatJid: PEER, keyId: key, fromMe: false, ts: Date.now() - 1_000, type: "image", text: "[image]" });
      svc.db.messages.setMedia(sid(false, PEER, key), "original", join(keptDir, file));
      svc.visualIndex.noteKept(sid(false, PEER, key), join(keptDir, file));
    };
    return { svc, add, heal: () => (healthy = true) };
  };

  // The pause ends on its own: a timer wakes the backlog scan.
  const timed = setUp("wazap-vis-heal-timer-");
  timed.svc.visualIndex.retryMs = 40;
  timed.add("T1", "1700000000000-1234abcd.jpeg");
  await timed.svc.visualIndexIdle();
  timed.add("T2", "1700000000001-2345bcde.jpeg");
  timed.heal();
  const deadline = Date.now() + 5_000;
  while (!timed.svc.db.visual.has(sid(false, PEER, "T2"), MODEL) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await timed.svc.visualIndexIdle();
  }
  assert.equal(timed.svc.db.visual.has(sid(false, PEER, "T1"), MODEL), true);
  assert.equal(timed.svc.db.visual.has(sid(false, PEER, "T2"), MODEL), true, "kept during the pause, indexed when it ended");

  // A query that the helper answers ends the pause at once.
  const asked = setUp("wazap-vis-heal-query-");
  asked.add("Q1", "1700000000002-3456cdef.jpeg");
  await asked.svc.visualIndexIdle();
  asked.heal();
  const { call } = schemaCheckedTools(asked.svc, { allowWrite: false, visualIndex: true });
  await call("search_by_image", { data_base64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64") });
  await asked.svc.visualIndexIdle();
  assert.equal(asked.svc.db.visual.has(sid(false, PEER, "Q1"), MODEL), true);
});

test("a wakeup that comes a moment before the pause ends is set again, not lost", async (t) => {
  const { svc } = visualService(t, "wazap-vis-early-");
  let healthy = false;
  svc.visualInfoRunner = async () => {
    if (!healthy) throw new Error("swiftc: no such file");
    return INFO;
  };
  const v = unitVec(16, [1, 0, 0, 0]);
  svc.visualBatchRunner = async (paths) => paths.map((p) => ({ path: p, ok: true, model: MODEL, dims: 16, dhash: "aabbccddeeff0011", fullVec: v }));
  svc.visualIndex.retryMs = 60;
  const keptDir = join(svc.config.dataDir, "accounts", "default", "kept");
  mkdirSync(keptDir, { recursive: true });
  const file = join(keptDir, "1700000000003-4567def0.jpeg");
  writeFileSync(file, Buffer.from("E1"));
  svc.db.messages.upsert({ chatJid: PEER, keyId: "E1", fromMe: false, ts: Date.now() - 1_000, type: "image", text: "[image]" });
  svc.db.messages.setMedia(sid(false, PEER, "E1"), "original", file);
  svc.visualIndex.noteKept(sid(false, PEER, "E1"), file);
  await svc.visualIndexIdle();
  healthy = true;
  // The clock reads a little before the pause's end when the timer fires.
  const realNow = Date.now;
  const index = svc.visualIndex;
  const timer = index.retryTimer;
  assert.notEqual(timer, null, "deferred work has a wakeup");
  clearTimeout(timer);
  index.retryTimer = null;
  Date.now = () => index.retryAt - 1;
  try {
    index.kick();
  } finally {
    Date.now = realNow;
  }
  assert.notEqual(index.retryTimer, null, "the early wakeup set another one");
  const deadline = Date.now() + 5_000;
  while (!svc.db.visual.has(sid(false, PEER, "E1"), MODEL) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await svc.visualIndexIdle();
  }
  assert.equal(svc.db.visual.has(sid(false, PEER, "E1"), MODEL), true);
});
