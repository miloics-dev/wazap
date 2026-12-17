/**
 * Regression tests for the performance optimization audit fixes:
 * - Merger.shareBarrier across >2 chats in a fold family
 * - htmlText / text extraction with maxCharsOnly on leading-whitespace inputs
 * - AccountIdentity.learnLid persistedLids cache across rolled-back tx & rejected learnLidPhone
 * - AccountReads.recentMessageRefs when LID chats fold or rename during prepareRecentActive
 * - AccountRecall.recall #private / #no-catchup tag added while query embedding is in flight
 * - Contacts.addressBook bookCache with system last_message_id and in-transaction reads
 * - Sends.hasAnyUnknown / unknownIn inside transactions and across ROLLBACK
 * - Vectors.queued multi-connection WAL concurrent edit safety
 * - detectMessageLanguage / theirLanguageIn quoted/reported-speech stripping
 * - recall/variety.ts NFD vs NFC diacritic deduplication
 * - extractPersonBoost cache invalidation on empty->active chat, clearChat, and readOnly DB
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";

import { AccountDb, contentHash, detectMessageLanguage, messageStyle } from "../dist/db/index.js";
import { extractText, htmlText } from "../dist/document-text.js";
import { theirLanguageIn } from "../dist/draft-style.js";
import { diversify } from "../dist/recall/variety.js";
import { EmbedFeed } from "../dist/recall/feed.js";
import { extractPersonBoost } from "../dist/service/search-context.js";
import { WhatsAppService } from "../dist/whatsapp.js";
import { ME, PEER, PEER_LID, T0, openTemp, textMessage } from "./db-fixtures.mjs";
import { bootedService } from "./helpers.mjs";

const LID_2 = "999888777666555@lid";
const GROUP = "120363000000000009@g.us";

test("Merger.shareBarrier raises barrier across all >2 chats in a fold family before recomputing keep.last_*", async () => {
  const { db, dir } = openTemp();
  try {
    db.messages.upsert(textMessage(PEER, "P1", T0 + 5_000, "phone msg"));
    db.messages.upsert(textMessage(PEER_LID, "L1", T0 + 8_000, "lid1 newer msg"));
    db.messages.upsert(textMessage(LID_2, "L2", T0 + 9_000, "lid2 msg"));
    db.messages.clearChat(PEER, T0 + 1_000);
    db.messages.clearChat(PEER_LID, T0 + 1_000);
    db.messages.clearChat(LID_2, T0 + 9_000);

    // Pair first LID without draining yet (simulate batched pair before background fold runs):
    // call internal pair via transaction by pairing PEER_LID then LID_2 before awaiting drain.
    let p1;
    let p2;
    db.transaction(() => {
      p1 = db.learnLidPhone(PEER_LID, PEER);
      p2 = db.learnLidPhone(LID_2, PEER);
    });
    // Immediately after pair(), before drain completes, PEER's last_message_id must NOT point at L1 (ts = T0+8000 <= barrier T0+9000).
    const chatBeforeDrain = db.identity.chat(PEER);
    assert.ok(chatBeforeDrain !== null);
    assert.equal(chatBeforeDrain.clearedThroughTs, T0 + 9_000);
    assert.equal(chatBeforeDrain.lastMessageId, null, "cleared sibling message must not leak into keep.last_message_id");
    assert.equal(chatBeforeDrain.lastTs, null);

    await Promise.all([p1, p2]);
    const chatAfterDrain = db.identity.chat(PEER);
    assert.equal(chatAfterDrain?.lastMessageId, null);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractText maxCharsOnly handles pretty-printed HTML and leading-whitespace text identically to full extraction", async () => {
  const prettyHtml =
    "<html><head>\n" +
    '  <meta name="x" content="y">\n'.repeat(400) +
    "</head><body>" +
    "    \n".repeat(2000) +
    "<p>&nbsp;&nbsp;Invoice #9942 Total 1500 EUR due Friday</p></body></html>";
  const full = await extractText({ format: "html", bytes: Buffer.from(prettyHtml), pages: { from: 1, to: null }, budget: 4000 });
  const indexed = await extractText({ format: "html", bytes: Buffer.from(prettyHtml), pages: { from: 1, to: null }, budget: 4000, maxCharsOnly: true });
  assert.equal(full.text, "Invoice #9942 Total 1500 EUR due Friday");
  assert.equal(indexed.text, full.text);
  assert.equal(indexed.truncated, false);

  // HTML that actually exceeds budget must truncate cleanly and report truncated: true.
  const longHtml = "<html><body>" + "    \n".repeat(1500) + "<p>" + "alpha ".repeat(1500) + "</p></body></html>";
  const longIndexed = await extractText({ format: "html", bytes: Buffer.from(longHtml), pages: { from: 1, to: null }, budget: 4000, maxCharsOnly: true });
  assert.equal(longIndexed.truncated, true);
  assert.equal(longIndexed.text.length, 4000);
  assert.equal(longIndexed.text, htmlText(longHtml).trim().slice(0, 4000));

  // Leading-whitespace plain text file > 32 KB before visible content must not index as empty.
  const spacedText = " \n".repeat(25_000) + "Contract 2026 signed by Maria";
  const textIndexed = await extractText({ format: "text", bytes: Buffer.from(spacedText), pages: { from: 1, to: null }, budget: 4000, maxCharsOnly: true });
  assert.equal(textIndexed.text, "Contract 2026 signed by Maria");
  assert.equal(textIndexed.truncated, false);

  // UTF-8 with BOM where byteCap (32_768) splits a 2-byte NBSP (\u00a0) after space padding must not emit U+FFFD and drop trailing text.
  const splitNbsp = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from("Title\n" + " ".repeat(32_758), "utf8"),
    Buffer.from("\u00a0\nContract 2026 signed by Maria", "utf8"),
  ]);
  const bomIndexed = await extractText({ format: "text", bytes: splitNbsp, pages: { from: 1, to: null }, budget: 4000, maxCharsOnly: true });
  assert.equal(bomIndexed.text, "Title\n\nContract 2026 signed by Maria");
  assert.equal(bomIndexed.truncated, false);
});

test("AccountIdentity.learnLid does not poison persistedLids on rolled-back outer transaction or rejected learnLidPhone", async () => {
  const { svc } = await bootedService(WhatsAppService, { prefix: "wazap-lid-tx-", id: ME, name: "Me" });
  const dir = svc.config.dataDir;
  try {
    const db = svc.db;
    // Case A: rolled-back outer transaction with duplicate learnLid inside same tx
    assert.throws(() => {
      db.transaction(() => {
        svc.identity.learnLid(PEER_LID, PEER);
        svc.identity.learnLid(PEER_LID, PEER);
        throw new Error("rollback");
      });
    }, /rollback/);
    await svc.foldsSettled();
    assert.equal(db.identity.phoneOfLid(PEER_LID), null, "rolled-back tx left lid_phones empty");

    // Retry must NOT hit a poisoned persistedLids cache.
    svc.identity.learnLid(PEER_LID, PEER);
    await svc.foldsSettled();
    assert.equal(db.identity.phoneOfLid(PEER_LID), PEER);

    // Case B: rejected learnLidPhone on a new LID must not poison persistedLids.
    const origLearn = db.learnLidPhone.bind(db);
    let failOnce = true;
    db.learnLidPhone = (lid, phone) => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error("transient write failure"));
      }
      return origLearn(lid, phone);
    };
    svc.identity.learnLid(LID_2, PEER);
    await svc.foldsSettled();
    assert.equal(db.identity.phoneOfLid(LID_2), null);

    svc.identity.learnLid(LID_2, PEER);
    await svc.foldsSettled();
    assert.equal(db.identity.phoneOfLid(LID_2), PEER);
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AccountReads.recentMessageRefs re-queries active chats after LID fold during prepareRecentActive", async () => {
  const { svc, sock } = await bootedService(WhatsAppService, { prefix: "wazap-recent-fold-", id: ME, name: "Me" });
  const dir = svc.config.dataDir;
  try {
    const now = Date.now();
    // Phone chat has only an older message (outside 24h cutoff).
    svc.db.messages.upsert(textMessage(PEER, "OLD1", now - 48 * 3_600_000, "old phone message"));
    // LID chat has a recent message (inside 24h cutoff).
    svc.db.messages.upsert(textMessage(PEER_LID, "NEW1", now - 10 * 60_000, "recent lid message"));
    // Uncached active group causes a second await after learnLidPhones, giving foldChat time to complete.
    svc.db.messages.upsert(textMessage(GROUP, "GRP1", now - 5 * 60_000, "group message"));

    sock.signalRepository = {
      lidMapping: {
        getPNsForLIDs: async () => [{ lid: PEER_LID, pn: PEER }],
      },
    };
    sock.groupMetadata = async () => ({ id: GROUP, subject: "Team", participants: [] });

    const refs = await svc.recentMessageRefs({ hours: 24, filter: "all", includeSystem: false });
    const peerEntry = refs.data.find((r) => r.chat_id === PEER);
    assert.ok(peerEntry, "folded LID conversation must appear under canonical phone chat_id, not be dropped");
    assert.equal(peerEntry.ids.some((id) => id.key === "NEW1"), true);
    assert.equal(refs.data.some((r) => r.chat_id === PEER_LID), false, "stale LID jid must not be emitted after fold");
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AccountRecall.recall hides contact tagged #private while embedQueryPair is in flight (cache off)", async () => {
  const prevRecall = process.env.WAZAP_RECALL;
  const prevCache = process.env.WAZAP_RECALL_CACHE_MAX_MB;
  process.env.WAZAP_RECALL = "on";
  delete process.env.WAZAP_RECALL_CACHE_MAX_MB;
  const { svc } = await bootedService(WhatsAppService, { prefix: "wazap-recall-priv-", id: ME, name: "Me" });
  const dir = svc.config.dataDir;
  try {
    const bob = "40700000010@s.whatsapp.net";
    const alice = "40700000011@s.whatsapp.net";
    const now = Date.now();
    svc.db.messages.upsert(textMessage(bob, "B1", now - 60_000, "contract confidential alpha"));
    svc.db.messages.upsert(textMessage(alice, "A1", now - 50_000, "contract public beta"));
    assert.equal(svc.db.vectors.cacheStatus(), undefined, "vector cache must be off by default");

    // Stub embedQueryPair to tag Bob #private mid-flight while query embedding is awaited.
    svc.recallIndex.readyRecall = () => ({
      settings: { model: "embeddinggemma-300m", minSimilarity: 0.25, meaningOnlyMinSimilarity: 0.45 },
      status: { enabled: true, state: "ready", model: "embeddinggemma-300m", indexed: 0, queued: 0, total: 2 },
    });
    svc.recallIndex.embedQueryPair = async () => {
      svc.db.identity.updateFields(bob, { addTags: ["private"] });
      return { vector: undefined, strippedVector: undefined };
    };

    const res = await svc.recall("contract", undefined, 10, {
      includeContext: true,
      private: { others: [] },
      noCatchup: { others: [] },
    });
    assert.deepEqual(
      res.data.hits.map((h) => h.message.chat_id),
      [alice],
      "Bob's messages must be hidden when #private was added during embedQueryPair"
    );
    assert.equal(res.data.privateOmitted, 1);
  } finally {
    if (prevRecall === undefined) delete process.env.WAZAP_RECALL;
    else process.env.WAZAP_RECALL = prevRecall;
    if (prevCache === undefined) delete process.env.WAZAP_RECALL_CACHE_MAX_MB;
    else process.env.WAZAP_RECALL_CACHE_MAX_MB = prevCache;
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Contacts.addressBook handles system last_message_id with higher stored_seq older text and in-transaction writes", () => {
  const { db, dir } = openTemp();
  try {
    db.identity.upsertContact({ jid: PEER, name: "Ana Popescu", listed: 1 });
    // M1: newer ts, system notice, inserted FIRST (lower stored_seq).
    db.messages.upsert(textMessage(PEER, "SYS1", T0 + 20_000, "security code changed", { type: "system" }));
    const seqAfterSys = db.digest.storedTop();
    // M2: older ts, text message, inserted LATER (higher stored_seq).
    db.messages.upsert(textMessage(PEER, "TXT1", T0 + 10_000, "hello"));
    const seqAfterTxt = db.digest.storedTop();
    assert.ok(seqAfterTxt > seqAfterSys);

    // Call 1 with older cursor asOfSeq = seqAfterSys sees last = null.
    const older = db.contacts.addressBook({ order: "recent", limit: 20, asOfSeq: seqAfterSys });
    assert.equal(older.entries.length, 1);
    assert.equal(older.entries[0].last, null);

    // Call 2 with fresh asOfSeq = seqAfterTxt (no intervening writes!) must NOT reuse stale isLatest cache.
    const fresh = db.contacts.addressBook({ order: "recent", limit: 20, asOfSeq: seqAfterTxt });
    assert.equal(fresh.entries.length, 1);
    assert.deepEqual(fresh.entries[0].last, { at: T0 + 10_000, fromMe: false });

    // In-transaction write-then-read must see the uncommitted message.
    const inTxLast = db.transaction(() => {
      db.messages.upsert(textMessage(PEER, "TXT2", T0 + 30_000, "newest in tx"));
      const top = db.digest.storedTop();
      return db.contacts.addressBook({ order: "recent", limit: 20, asOfSeq: top }).entries[0].last;
    });
    assert.deepEqual(inTxLast, { at: T0 + 30_000, fromMe: false });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Sends.hasAnyUnknown / unknownIn stay accurate inside transactions and after ROLLBACK", () => {
  const { db, dir } = openTemp();
  try {
    const now = T0 + 1000;
    const draft = {
      draftId: "d1",
      owner: null,
      chatJid: PEER,
      kind: "text",
      payload: JSON.stringify({ text: "hi" }),
      keyId: "K1",
      createdAt: now,
      expiresAt: now + 60_000,
    };
    db.sends.insertDraft(draft, 10, 50);
    db.sends.claim("d1", null, now);
    // Warm cache with hasAnyUnknown = false.
    assert.equal(db.sends.hasAnyUnknown(), false);

    // Write-then-read inside open transaction must see uncommitted unknown state.
    const seenInTx = db.transaction(() => {
      db.sends.unsettle("d1", "TIMEOUT", now + 1, now + 60_000);
      return db.sends.unknownIn([PEER], 10);
    });
    assert.equal(seenInTx.length, 1);
    assert.equal(db.sends.hasAnyUnknown(), true);

    // Rolled-back settle inside transaction must NOT poison unknownCache to false.
    assert.throws(() => {
      db.transaction(() => {
        db.sends.settle("d1", "{}", now + 2, now + 60_000);
        assert.equal(db.sends.hasAnyUnknown(), false);
        throw new Error("abort settle");
      });
    }, /abort settle/);
    assert.equal(db.sends.hasAnyUnknown(), true, "rolled-back settle must leave unknown visible");
    assert.equal(db.sends.unknownIn([PEER], 10).length, 1);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Vectors.queued skips dequeue when another WAL connection commits between SELECT and write", () => {
  const { db: dbA, path, dir } = openTemp();
  const dbB = AccountDb.open(path, { checkpointDelayMs: 0 });
  try {
    const model = "test-model";
    dbA.vectors.feed(model);
    const msg = dbA.messages.upsert(textMessage(PEER, "E1", T0 + 1000, "original words"));
    dbA.vectors.refill();
    const firstBatch = dbA.vectors.queued({ model, limit: 10 });
    assert.equal(firstBatch.items.length, 1);
    dbA.vectors.put(msg.sid, model, new Float32Array([1, 0, 0, 0]), firstBatch.items[0].contentHash);
    // Re-queue manually so queued() will see embeddedHash === hash and add msg.id to `done`.
    dbA.connection.run("INSERT OR IGNORE INTO embed_queue(message_id) VALUES (?)", msg.id);

    // Intercept dbA.vectors.dequeueIfUnchanged to simulate Connection B editing the message right between SELECT and write.
    const origDequeue = dbA.vectors.dequeueIfUnchanged.bind(dbA.vectors);
    dbA.vectors.dequeueIfUnchanged = (ids, dvBefore) => {
      dbB.messages.upsert(textMessage(PEER, "E1", T0 + 1000, "edited words by connection B", { editedAt: T0 + 2000 }));
      return origDequeue(ids, dvBefore);
    };

    const page = dbA.vectors.queued({ model, limit: 10 });
    assert.equal(page.items.length, 0);
    // Because Connection B edited msg in between, msg MUST still be in embed_queue!
    const after = dbA.vectors.queued({ model, limit: 10 });
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].text, "edited words by connection B");
  } finally {
    dbB.close();
    dbA.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("detectMessageLanguage and theirLanguageIn strip quoted and reported speech like messageStyle", () => {
  const roQuotingEn =
    'Mi-a scris: "Please confirm that you will get the invoice for the order and let me know if there is anything else we should do"';
  assert.equal(messageStyle(roQuotingEn).language, "ro");
  assert.equal(detectMessageLanguage(roQuotingEn), "ro");

  const { db, dir, clock } = openTemp();
  try {
    const now = clock.now;
    for (let i = 0; i < 4; i++) {
      db.messages.upsert(textMessage(PEER, `Q${i}`, now - (4 - i) * 60_000, roQuotingEn, { fromMe: false }));
    }
    const res = theirLanguageIn(db, PEER);
    assert.deepEqual(res, { language: "ro", messages: 4 });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recall diversify deduplicates NFD vs NFC Romanian text", () => {
  const nfc = "S\u00e2mb\u0103t\u0103 avem \u0219edin\u021b\u0103 la cafenea";
  const nfd = "Sa\u0302mba\u0306ta\u0306 avem s\u0326edint\u0326a\u0306 la cafenea";
  const other = "Trimitem factura luni dimineață";
  const hits = [
    { id: 1, chat: PEER, text: nfc },
    { id: 2, chat: "40700000099@s.whatsapp.net", text: nfd },
    { id: 3, chat: "40700000098@s.whatsapp.net", text: other },
  ];
  const out = diversify(hits, (h) => ({ chat: h.chat, text: h.text }), undefined, 2);
  assert.deepEqual(
    out.slice(0, 2).map((h) => h.id),
    [1, 3],
    "NFD copy must be demoted behind distinct hit"
  );

  // Non-Latin scripts (Japanese dakuten/handakuten, Arabic hamza) must NOT shatter into colliding fragments.
  const jp = diversify(
    [
      { id: 1, chat: "c1", text: "\u30d0\u30b9" },
      { id: 2, chat: "c2", text: "\u30d1\u30b9" },
      { id: 3, chat: "c3", text: "unrelated" },
    ],
    (h) => ({ chat: h.chat, text: h.text })
  );
  assert.deepEqual(jp.map((h) => h.id), [1, 2, 3]);

  const ar = diversify(
    [
      { id: 1, chat: "c1", text: "\u0623\u0645\u0644" },
      { id: 2, chat: "c2", text: "\u0625\u0645\u0644" },
      { id: 3, chat: "c3", text: "unrelated" },
    ],
    (h) => ({ chat: h.chat, text: h.text })
  );
  assert.deepEqual(ar.map((h) => h.id), [1, 2, 3]);
});

test("extractPersonBoost invalidates when direct chat transitions empty->active, is cleared, or DB is readOnly", async () => {
  const { svc } = await bootedService(WhatsAppService, { prefix: "wazap-boost-cache-", id: ME, name: "Me" });
  const dir = svc.config.dataDir;
  let roDb = null;
  try {
    const ion = "40700000022@s.whatsapp.net";
    svc.db.identity.upsertContact({ jid: ion, name: "Ion Popescu", listed: 1 });
    svc.db.identity.upsertChat({ jid: ion, name: "Ion Popescu" });

    // Empty chat (last_message_id IS NULL): no person boost yet.
    assert.equal(extractPersonBoost(svc.db, svc.identity, "Ion factura", null), null);

    // First message arrives without changing contact names -> must invalidate cache and boost Ion!
    svc.db.messages.upsert(textMessage(ion, "I1", T0 + 1000, "salut"));
    const boosted = extractPersonBoost(svc.db, svc.identity, "Ion factura", null);
    assert.ok(boosted !== null);
    assert.deepEqual(boosted.chats, [ion]);
    assert.equal(boosted.strippedQuery, "factura");

    // Read-only DB handle must never hold stale cache across external writes.
    roDb = AccountDb.open(svc.db.path, { readOnly: true, checkpointDelayMs: 0 });
    assert.ok(extractPersonBoost(roDb, svc.identity, "Ion factura", null) !== null);

    // Clear chat -> last_message_id becomes NULL -> both writable & read-only must stop boosting Ion.
    svc.db.messages.clearChat(ion, T0 + 2000);
    assert.equal(extractPersonBoost(svc.db, svc.identity, "Ion factura", null), null);
    assert.equal(extractPersonBoost(roDb, svc.identity, "Ion factura", null), null);
  } finally {
    roDb?.close();
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Messages.raiseBarrier and clearChat/deleteChat clear and physically purge folding siblings too", async () => {
  const { db, dir } = openTemp();
  try {
    db.messages.upsert(textMessage(PEER, "P1", T0 + 500, "phone msg"));
    db.messages.upsert(textMessage(PEER_LID, "L1", T0 + 1_000, "lid newer msg"));
    const phoneChat = db.identity.chat(PEER);
    const lidChat = db.identity.chat(PEER_LID);
    assert.ok(phoneChat && lidChat);
    // Simulate mid-fold state right after pair() commits merged_into and before foldChat drains.
    db.connection.run("UPDATE chats SET merged_into = ? WHERE id = ?", phoneChat.id, lidChat.id);
    db.connection.mergesChanged();

    // Synchronous barrier raise inside clearChat must leave phoneChat.last_message_id === null immediately.
    const purgePromise = db.messages.clearChat(PEER, T0 + 2_000);
    const afterClear = db.identity.chat(PEER);
    assert.equal(afterClear?.clearedThroughTs, T0 + 2_000);
    assert.equal(afterClear?.lastMessageId, null, "cleared folding sibling message must not survive in keep.last_message_id");
    assert.equal(afterClear?.lastTs, null);

    // Awaiting clearChat must physically purge BOTH canonical chat and folding sibling.
    const purged = await purgePromise;
    assert.equal(purged.count, 2);
    assert.equal(db.messages.purgePending(), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("EmbedFeed preserves concurrently OCR-enriched message instead of unconditionally dequeuing it", async () => {
  const { db, dir } = openTemp();
  try {
    const model = "test-model";
    db.vectors.feed(model);
    // Captionless image (words === null -> goes to `nothing`), followed by two large text messages to trigger mid-page embedBatch await.
    const img = db.messages.upsert(textMessage(PEER, "IMG1", T0 + 3_000, "[image]", { type: "image" }));
    db.messages.upsert(textMessage(PEER, "BIG1", T0 + 2_000, "x".repeat(5000)));
    db.messages.upsert(textMessage(PEER, "BIG2", T0 + 1_000, "y".repeat(5000)));
    db.vectors.refill();

    let ocrAdded = false;
    const feed = new EmbedFeed({
      db: () => db,
      model,
      words: (m) => {
        if (m.type === "image") return m.ocrText ? m.ocrText : null;
        return m.text;
      },
      embed: async (texts) => {
        if (!ocrAdded) {
          ocrAdded = true;
          // While first embedBatch is awaiting, OCR enriches IMG1!
          db.messages.setOcrText(img.sid, "Invoice #4821 Total 900 EUR");
        }
        return texts.map(() => [1, 0, 0, 0]);
      },
    });
    const page = db.vectors.queued({ model, limit: 32 });
    assert.equal(page.items.length, 3);
    await feed.embedItems(db, page.items);

    // IMG1 must still be queued (not dropped!) because its contentHash changed while embedBatch awaited.
    const remaining = db.vectors.queued({ model, limit: 10 });
    assert.deepEqual(
      remaining.items.map((it) => it.id),
      [img.id]
    );
    assert.equal(remaining.items[0].ocrText, "Invoice #4821 Total 900 EUR");
    await feed.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AccountVisualIndex.status invalidates across adoptDatabase switch and bypasses cache inside transactions", async () => {
  const { svc } = await bootedService(WhatsAppService, { prefix: "wazap-vis-cache-", id: ME, name: "Me" });
  const dir = svc.config.dataDir;
  const second = openTemp();
  try {
    // Seed 1 local image on dbA so total_local_images === 1.
    const msg = svc.db.messages.upsert(textMessage(PEER, "V1", T0 + 1000, "[image]", { type: "image" }));
    svc.db.messages.setMedia(msg.sid, "original", "/tmp/fake-v1.jpg");
    const s1 = svc.visualIndex.status();
    assert.equal(s1.total_local_images, 1);

    // Inside transaction: adding a second local image must be immediately visible (bypass cache).
    const inTxTotal = svc.db.transaction(() => {
      const m2 = svc.db.messages.upsert(textMessage(PEER, "V2", T0 + 2000, "[image]", { type: "image" }));
      svc.db.messages.setMedia(m2.sid, "original", "/tmp/fake-v2.jpg");
      return svc.visualIndex.status().total_local_images;
    });
    assert.equal(inTxTotal, 2);

    // Switch to a brand-new empty DB with the SAME writeVersion (e.g., owner switch): adoptDatabase must clear cachedStats.
    const oldDb = svc.db;
    // Match dbA's writeVersion on second.db so writeVersion alone would collide without db identity / clearStatusCache.
    while (second.db.writeVersion < oldDb.writeVersion) second.db.setMeta("bump", String(second.db.writeVersion));
    assert.equal(second.db.writeVersion, oldDb.writeVersion);
    svc.storage.accountDb = second.db;
    svc.adoptDatabase(second.db);
    const s2 = svc.visualIndex.status();
    assert.equal(s2.total_local_images, 0);
    // Restore oldDb so svc.stop() closes cleanly.
    svc.storage.accountDb = oldDb;
  } finally {
    second.db.close();
    rmSync(second.dir, { recursive: true, force: true });
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Merger.mergeTwin preserves ocr_text/doc_text and migrates 4-field contentHash embeddings accurately", async () => {
  const { db, dir } = openTemp();
  try {
    const model = "test-model";
    db.vectors.feed(model);
    // Case 1: drop twin (LID) has ocr_text + matching embedding; keep twin (phone) has null ocr_text.
    const keepImg = db.messages.upsert(textMessage(PEER, "OCR_TWIN", T0 + 1000, "[image] receipt", { type: "image" }));
    const dropImg = db.messages.upsert(textMessage(PEER_LID, "OCR_TWIN", T0 + 1000, "[image] receipt", { type: "image" }));
    db.messages.setOcrText(dropImg.sid, "Invoice #4821 Total 900 EUR");
    const ocrHash = contentHash("[image] receipt", null, "Invoice #4821 Total 900 EUR", null);
    db.vectors.put(dropImg.sid, model, new Float32Array([1, 0, 0, 0]), ocrHash);

    // Case 2: keep twin has doc_text without embedding; drop twin has stale non-doc embedding -> must NOT migrate stale embedding!
    const keepDoc = db.messages.upsert(textMessage(PEER, "DOC_TWIN", T0 + 2000, "[document] contract.pdf", { type: "document" }));
    const dropDoc = db.messages.upsert(textMessage(PEER_LID, "DOC_TWIN", T0 + 2000, "[document] contract.pdf", { type: "document" }));
    db.messages.setDocText(keepDoc.sid, "Rental agreement 2026");
    const staleHash = contentHash("[document] contract.pdf", null, null, null);
    db.vectors.put(dropDoc.sid, model, new Float32Array([0, 1, 0, 0]), staleHash);

    await db.learnLidPhone(PEER_LID, PEER);

    const mergedImg = db.messages.get(keepImg.sid);
    assert.equal(mergedImg?.ocrText, "Invoice #4821 Total 900 EUR");
    assert.ok(db.vectors.get(keepImg.sid) !== null, "valid OCR embedding from drop twin must migrate to survivor");

    const mergedDoc = db.messages.get(keepDoc.sid);
    assert.equal(mergedDoc?.docText, "Rental agreement 2026");
    assert.equal(db.vectors.get(keepDoc.sid), null, "stale non-doc embedding from drop twin must NOT migrate onto doc-enriched survivor");
    const queuedIds = db.vectors.queued({ model, limit: 10 }).items.map((it) => it.id);
    assert.equal(queuedIds.includes(keepDoc.id), true, "survivor missing valid embedding must stay queued");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VisualIndex.cache stays fresh after LID twin merge (writable & readOnly) and never caches rolled-back transactions", async () => {
  const { db, path, dir } = openTemp();
  const roDb = AccountDb.open(path, { readOnly: true, checkpointDelayMs: 0 });
  try {
    const model = "vis-m1";
    const vecA = new Int8Array([127, 0, 0, 0]);
    const vecB = new Int8Array([0, 127, 0, 0]);
    const keep = db.messages.upsert(textMessage(PEER, "VIS_TWIN", T0 + 1000, "[image]", { type: "image" }));
    const drop = db.messages.upsert(textMessage(PEER_LID, "VIS_TWIN", T0 + 1000, "[image]", { type: "image" }));
    db.visual.put({
      sid: drop.sid,
      model,
      sourceKind: "original",
      sourceHash: "h_drop",
      dhash: "0000000000000000",
      dims: 4,
      fullVec: vecA,
    });

    // Warm caches on BOTH writable and read-only connections BEFORE learnLidPhone folds the twins.
    assert.equal(db.visual.search({ model, mode: "similar", dhash: "0000000000000000", fullVec: vecA, limit: 5 }).length, 1);
    assert.equal(roDb.visual.search({ model, mode: "similar", dhash: "0000000000000000", fullVec: vecA, limit: 5 }).length, 1);

    await db.learnLidPhone(PEER_LID, PEER);

    const hitsWritable = db.visual.search({ model, mode: "similar", dhash: "0000000000000000", fullVec: vecA, limit: 5 });
    const hitsReadOnly = roDb.visual.search({ model, mode: "similar", dhash: "0000000000000000", fullVec: vecA, limit: 5 });
    assert.equal(hitsWritable.length, 1, "writable cache must invalidate after twin merge");
    assert.equal(hitsWritable[0].message.id, keep.id);
    assert.equal(hitsReadOnly.length, 1, "readOnly cache must detect external commit via PRAGMA data_version");
    assert.equal(hitsReadOnly[0].message.id, keep.id);

    // Separate read-only connection must also see a same-millisecond preview -> original overwrite via put().
    db.visual.put({
      sid: keep.sid,
      model,
      sourceKind: "original",
      sourceHash: "h_upgraded",
      dhash: "ffffffffffffffff",
      dims: 4,
      fullVec: vecB,
    });
    const hitsReadOnlyUpgraded = roDb.visual.search({ model, mode: "similar", dhash: "ffffffffffffffff", fullVec: vecB, limit: 5 });
    assert.equal(hitsReadOnlyUpgraded.length, 1);
    assert.ok(hitsReadOnlyUpgraded[0].score > 0.9, "readOnly cache must see upgraded vecB even at fixed clock now");
    // Restore vecA for rollback check below.
    db.visual.put({
      sid: keep.sid,
      model,
      sourceKind: "original",
      sourceHash: "h_restored",
      dhash: "0000000000000000",
      dims: 4,
      fullVec: vecA,
    });

    // Rolled-back transaction that overwrites visual feature and searches mid-tx must NOT poison cache.
    assert.throws(() => {
      db.transaction(() => {
        db.visual.put({
          sid: keep.sid,
          model,
          sourceKind: "original",
          sourceHash: "h_tx",
          dhash: "ffffffffffffffff",
          dims: 4,
          fullVec: vecB,
        });
        const midTx = db.visual.search({ model, mode: "similar", dhash: "ffffffffffffffff", fullVec: vecB, limit: 5 });
        assert.equal(midTx.length, 1);
        throw new Error("rollback visual");
      });
    }, /rollback visual/);
    const afterRollback = db.visual.search({ model, mode: "similar", dhash: "0000000000000000", fullVec: vecA, limit: 5 });
    assert.equal(afterRollback.length, 1);
    assert.ok(afterRollback[0].score > 0.9, "rolled-back vecB must not remain in VisualIndex.cache");
  } finally {
    roDb.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("closed AccountDb throws StorageError(CLOSED) on visual.search, contacts.addressBook, sends.hasAnyUnknown, vectors.queued", () => {
  const { db, dir } = openTemp();
  try {
    db.close();
    const isClosed = (err) => err?.code === "CLOSED";
    assert.throws(
      () => db.visual.search({ model: "vis-m1", mode: "similar", dhash: "0000000000000000", fullVec: new Int8Array([127, 0, 0, 0]), limit: 5 }),
      isClosed
    );
    assert.throws(() => db.contacts.addressBook({ order: "recent", limit: 10, asOfSeq: 0 }), isClosed);
    assert.throws(() => db.sends.hasAnyUnknown(), isClosed);
    assert.throws(() => db.vectors.queued({ model: "m1", limit: 10 }), isClosed);
    assert.throws(() => db.schemaVersion, isClosed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AccountReads.recentMessageRefs awaits already-in-flight LID folds so unread filter sees merged unread_count", async () => {
  const { svc, sock } = await bootedService(WhatsAppService, { prefix: "wazap-recent-inflight-", id: ME, name: "Me" });
  const dir = svc.config.dataDir;
  try {
    const now = Date.now();
    sock.ev.emit("chats.upsert", [
      { id: PEER, conversationTimestamp: Math.floor((now - 48 * 3_600_000) / 1000), unreadCount: 0 },
      { id: PEER_LID, conversationTimestamp: Math.floor((now - 60_000) / 1000), unreadCount: 3 },
    ]);
    svc.db.messages.upsert(textMessage(PEER_LID, "U1", now - 60_000, "unread lid msg"));
    // Trigger fold via contacts.upsert (leaves lidChat.merged_into = phoneChat.id immediately, fold draining async).
    sock.ev.emit("contacts.upsert", [{ id: PEER, name: "Ana", lid: PEER_LID, phoneNumber: PEER }]);

    const refs = await svc.recentMessageRefs({ hours: 24, filter: "unread", includeSystem: false });
    const entry = refs.data.find((r) => r.chat_id === PEER);
    assert.ok(entry, "unread conversation must not be dropped while LID fold is draining");
    assert.equal(entry.ids.some((id) => id.key === "U1"), true);
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AccountIngest.ingestMessages tolerates malformed entry with key: undefined without aborting the batch", async () => {
  const { svc } = await bootedService(WhatsAppService, { prefix: "wazap-ingest-malformed-", id: ME, name: "Me" });
  const dir = svc.config.dataDir;
  try {
    const good = {
      key: { remoteJid: PEER, fromMe: false, id: "GOOD1" },
      messageTimestamp: Math.floor(Date.now() / 1000),
      message: { conversation: "hello valid" },
    };
    svc.ingest.ingestMessages([{ messageTimestamp: 1 }, good]);
    assert.ok(svc.db.messages.get(`false_${PEER}_GOOD1`) !== null, "valid message after malformed key:undefined entry must be stored");
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
