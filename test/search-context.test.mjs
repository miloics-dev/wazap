import test from "node:test";
import assert from "node:assert/strict";
import { WhatsAppService } from "../dist/whatsapp.js";
import { assessSearch, planSearch } from "../dist/search-query.js";
import { startEmbedStub } from "../scripts/eval/embed-stub.mjs";
import { contextExcerpt, contextRows } from "../dist/service/search-context.js";
import { connectedService, schemaCheckedTools } from "./helpers.mjs";
import { openTemp, textMessage, PEER, PEER_LID, T0, sid } from "./db-fixtures.mjs";

const ME = "40700000001@s.whatsapp.net";
const OTHER = "40700000003@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";

async function setup(t, recall = true) {
  const stub = recall ? await startEmbedStub() : null;
  const keys = ["WAZAP_RECALL", "WAZAP_EMBED_URL", "WAZAP_EMBED_MODEL", "WAZAP_RECALL_MIN_SIMILARITY"];
  const saved = keys.map((key) => [key, process.env[key]]);
  const env = {
    WAZAP_RECALL: recall ? "local" : "off",
    WAZAP_EMBED_MODEL: "embeddinggemma-300m",
    WAZAP_RECALL_MIN_SIMILARITY: "0.3",
  };
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, env, stub ? { WAZAP_EMBED_URL: stub.url } : {});
  let f;
  try {
    f = connectedService(WhatsAppService, {
      prefix: "wazap-context-",
      id: ME,
      name: "Owner",
      config: { persistHistory: true },
    });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  t.after(async () => {
    await f.svc.stop();
    await stub?.close();
  });
  await f.svc.bootStorage();
  let seq = 0;
  const arrive = (chat, body, over = {}) => {
    const key = {
      remoteJid: chat,
      fromMe: false,
      id: `C${++seq}`,
      ...(chat === GROUP ? { participant: PEER } : {}),
      ...over.key,
    };
    const raw = {
      messageTimestamp: Math.floor(Date.now() / 1000) - 600 + seq * 5,
      message: typeof body === "string" ? { conversation: body } : body,
      ...over,
      key,
    };
    f.sock.ev.emit("messages.upsert", { type: "notify", messages: [raw] });
    return `${Boolean(key.fromMe)}_${chat}_${key.id}`;
  };
  return { ...f, arrive, ...schemaCheckedTools(f.svc, { allowWrite: false, legacyReads: true }) };
}

test("cached connector searches a paraphrase by meaning and reports the actual mode", async (t) => {
  const f = await setup(t);
  const expected = f.arrive(PEER, "Factura este pe email.");
  await f.svc.recallIdle();
  const answer = (await f.call("search_messages", { query: "invoice", limit: 3 })).structuredContent;
  assert.equal(answer.mode, "hybrid");
  assert.equal(answer.messages[0].message_id, expected);
  assert.equal(answer.next_before, null);
  assert.equal(answer.accounts[0].mode, "hybrid");
  assert.equal(answer.contexts[0].account_id, "default");
});

test("final search refresh batches mark queries and keeps the final privacy snapshot synchronous", async (t) => {
  const f = await setup(t, false);
  const ids = Array.from({ length: 20 }, (_, i) => f.arrive(PEER, `invoice ${i}`));
  const sources = ids.map((id) => f.svc.views.viewOfStored(f.svc.db.messages.get(id)));
  const connection = f.svc.db.connection;
  const original = connection.all.bind(connection);
  let markQueries = 0;
  connection.all = (sql, ...args) => {
    if (/FROM (reactions|votes|receipts)\b/.test(sql)) markQueries++;
    return original(sql, ...args);
  };
  t.after(() => {
    connection.all = original;
  });
  const fresh = f.svc.refreshSearch(sources, PEER, {}, "invoice");
  assert.equal(typeof fresh.then, "undefined");
  assert.equal(fresh.rows.length, 20);
  assert.ok(markQueries >= 1 && markQueries <= 3);
  markQueries = 0;
  assert.deepEqual(f.svc.refreshSearch([], PEER, {}, "invoice"), { rows: [], dropped: 0 });
  assert.equal(markQueries, 0);
  f.svc.db.messages.delete(ids[0]);
  const edited = f.svc.db.messages.get(ids[1]);
  f.svc.db.messages.upsert({ ...textMessage(PEER, edited.keyId, edited.ts, "changed"), editedAt: Date.now() });
  const changed = f.svc.refreshSearch(sources, PEER, {}, "invoice");
  assert.equal(changed.rows.length, 18);
  assert.equal(changed.dropped, 2);
  connection.all = () => {
    throw new Error("storage unavailable");
  };
  assert.throws(() => f.svc.refreshSearch(sources, PEER, {}, "invoice"), /storage unavailable/);
});

test("one search includes the answer in a later message and the subsequent correction, with exact chronological sources", async (t) => {
  const f = await setup(t);
  const question = f.arrive(PEER, "Unde descărcăm transportul de câini pentru Alba?");
  const old = f.arrive(PEER, "Strada Florilor 12.");
  const corrected = f.arrive(PEER, "Corectez: Strada Lalelelor 18, intrarea din spate.");
  await f.svc.recallIdle();
  // A broad read must not be needed to collect the evidence.
  f.svc.readMessages = () => {
    throw new Error("unexpected chat rescan");
  };
  const result = await f.call("search", { query: "transport caini Alba", limit: 3 });
  assert.equal(result.isError, undefined);
  const context = result.structuredContent.contexts.find((c) => c.anchor_id === question);
  assert.deepEqual(
    context.messages.map((m) => m.message_id),
    [question, old, corrected]
  );
  assert.match(result.content[0].text, /Corectez: Strada Lalelelor 18/);
  assert.equal(result.structuredContent.assessment.state, "candidates");
});

test("context obeys explicit dates, bounds its size and exposes truncation", async (t) => {
  const f = await setup(t, false);
  const now = Math.floor(Date.now() / 1000);
  f.arrive(PEER, "OUTSIDE-PAST", { messageTimestamp: now - 4000 });
  const anchor = f.arrive(PEER, "EXACT-ANCHOR", { messageTimestamp: now - 100 });
  for (let i = 0; i < 12; i++) f.arrive(PEER, `${i} ${"long ".repeat(200)}`, { messageTimestamp: now - 90 + i });
  f.arrive(PEER, "OUTSIDE-FUTURE", { messageTimestamp: now - 50 });
  const result = await f.call("search", {
    query: "EXACT-ANCHOR",
    match: "words",
    since: new Date((now - 100) * 1000).toISOString(),
    until: new Date((now - 80) * 1000).toISOString(),
  });
  const context = result.structuredContent.contexts.find((c) => c.anchor_id === anchor);
  assert.ok(context.messages.length <= 7);
  assert.equal(context.messages[1].text.length, 600);
  assert.equal(context.messages[1].text_truncated, true);
  assert.doesNotMatch(JSON.stringify(result), /OUTSIDE-PAST|OUTSIDE-FUTURE/);
  const plain = await f.call("search", { query: "EXACT-ANCHOR", match: "words", include_context: false });
  assert.equal(plain.structuredContent.contexts, undefined);
});

test("album expansion respects both time bounds for out-of-order imports in the same second", (t) => {
  const { db } = openTemp();
  t.after(() => db.close());
  for (const [key, ms] of [["late", 900], ["anchor", 500], ["early", 100]]) {
    db.messages.upsert(textMessage(PEER, key, T0 + ms, key, { type: "image" }));
  }
  const anchor = db.messages.get(sid(false, PEER, "anchor"));
  const window = { sinceMs: T0 + 300, untilMs: T0 + 600 };
  for (const light of [false, true]) {
    const rows = contextRows(db, anchor, window, null, undefined, light);
    assert.deepEqual(rows.map((m) => m.keyId), ["anchor"]);
  }
});

test("a quoted source outside the nearby window is read only when visible and within explicit dates", async (t) => {
  const f = await setup(t, false);
  const now = Math.floor(Date.now() / 1000);
  const original = f.arrive(PEER, "Adresa pentru transport este Strada Iasomiei 9.", { messageTimestamp: now - 7200 });
  const reply = f.arrive(
    PEER,
    {
      extendedTextMessage: {
        text: "Confirm transportul de vineri",
        contextInfo: {
          stanzaId: original.split("_").pop(),
          participant: PEER,
          quotedMessage: { conversation: "Adresa pentru transport este Strada Iasomiei 9." },
        },
      },
    },
    { messageTimestamp: now - 100 }
  );
  const result = await f.call("search", { query: "Confirm transportul", match: "words" });
  assert.deepEqual(
    result.structuredContent.contexts.find((c) => c.anchor_id === reply).messages.map((m) => m.message_id),
    [original, reply]
  );
  f.sock.ev.emit("messages.delete", { keys: [{ remoteJid: PEER, fromMe: false, id: original.split("_").pop() }] });
  const after = await f.call("search", { query: "Confirm transportul", match: "words" });
  assert.doesNotMatch(JSON.stringify(after), /Iasomiei/);
});

test("finalizing a search cannot restore a quote erased while reading metadata", async (t) => {
  const f = await setup(t, false);
  const original = f.arrive(PEER, "Retracted private detail");
  f.arrive(PEER, {
    extendedTextMessage: {
      text: "Confirm transportul de vineri",
      contextInfo: {
        stanzaId: original.split("_").pop(),
        participant: PEER,
        quotedMessage: { conversation: "Retracted private detail" },
      },
    },
  });
  const search = f.svc.searchMessages.bind(f.svc);
  f.svc.searchMessages = async (...args) => {
    const found = await search(...args);
    assert.equal(found.data[0].quoted.text, "Retracted private detail");
    f.svc.db.messages.delete(original);
    return found;
  };
  const result = await f.call("search", { query: "Confirm transportul", match: "words" });
  assert.equal(result.structuredContent.count, 1);
  assert.doesNotMatch(JSON.stringify(result), /Retracted private detail/);
});

test("private neighbours and their quotes never leak; a named private author authorizes only that author", async (t) => {
  const f = await setup(t, false);
  f.arrive(GROUP, "ANCHOR public transport", { key: { participant: OTHER } });
  const secret = f.arrive(GROUP, "SECRET-ALPHA transport", { key: { participant: PEER } });
  f.arrive(GROUP, "SECRET-BETA", { key: { participant: ME } });
  f.svc.db.identity.updateFields(PEER, { addTags: ["private"] });
  f.svc.db.identity.updateFields(ME, { addTags: ["private"] });
  const broad = await f.call("search", { query: "ANCHOR", match: "words" });
  assert.equal(broad.structuredContent.private_authors_filtered, true);
  assert.doesNotMatch(JSON.stringify(broad), /SECRET-ALPHA|SECRET-BETA/);
  const named = await f.call("search", { query: "SECRET-ALPHA", match: "words", from: PEER });
  assert.equal(named.structuredContent.private_authors_filtered, undefined);
  assert.equal(named.structuredContent.messages[0].message_id, secret);
  assert.match(JSON.stringify(named.structuredContent.contexts), /SECRET-ALPHA/);
  assert.doesNotMatch(JSON.stringify(named), /SECRET-BETA/);
  const whole = await f.call("search", { query: "ANCHOR", match: "words", chat_id: GROUP });
  assert.equal(whole.structuredContent.private_authors_filtered, undefined);
  assert.match(JSON.stringify(whole), /SECRET-BETA/);
});

test("context is fresh after edit, deletion, expiry and private-tag changes", async (t) => {
  const f = await setup(t, false);
  f.arrive(PEER, "ANCHOR");
  const id = f.arrive(PEER, "OLD-WORDS");
  assert.match(JSON.stringify(await f.call("search", { query: "ANCHOR", match: "words" })), /OLD-WORDS/);
  f.sock.ev.emit("messages.update", [
    {
      key: { remoteJid: PEER, fromMe: false, id: id.split("_").pop() },
      update: { message: { editedMessage: { message: { conversation: "NEW-WORDS" } } } },
    },
  ]);
  const edited = await f.call("search", { query: "ANCHOR", match: "words" });
  assert.doesNotMatch(JSON.stringify(edited), /OLD-WORDS/);
  assert.match(JSON.stringify(edited), /NEW-WORDS/);
  f.svc.db.messages.setExpiry(id, Date.now() - 1);
  assert.doesNotMatch(JSON.stringify(await f.call("search", { query: "ANCHOR", match: "words" })), /NEW-WORDS/);
  f.svc.db.identity.updateFields(PEER, { addTags: ["private"] });
  assert.equal((await f.call("search", { query: "ANCHOR", match: "words" })).structuredContent.count, 0);
});

test("literal planning avoids embeddings; explicit hybrid and lexical cursors remain explicit", async (t) => {
  const f = await setup(t, false);
  f.arrive(PEER, "Factura INV-2026-104 este achitată.");
  f.svc.recall = () => {
    throw new Error("literal started the model");
  };
  for (const query of ["INV-2026-104", '"INV-2026-104"', "  INV-2026-104  "]) {
    const answer = await f.call("search_messages", { query });
    assert.equal(answer.structuredContent.mode, "words");
    assert.equal(answer.structuredContent.count, 1);
  }
  assert.equal(planSearch("unde era adresa?", "auto").match, "hybrid");
  assert.equal(planSearch("INV-2026-104", "hybrid").match, "hybrid");
  assert.throws(() => planSearch("invoice", "hybrid", "id"), /cursor requires match words/);
});

test("automatic identifiers cannot match a different value's prefix; quoted pages retain their literal", async (t) => {
  const f = await setup(t, false);
  const first = f.arrive(PEER, "Factura INV-2026-104 este achitată.");
  const second = f.arrive(PEER, "Factura INV-2026-104 a fost trimisă.");
  f.arrive(PEER, "Factura INV-2026-1040 este alta.");
  const found = await f.call("search_messages", { query: '"INV-2026-104"', limit: 1 });
  assert.equal(found.structuredContent.messages[0].message_id, second);
  const older = await f.call("search_messages", {
    query: '"INV-2026-104"',
    before: found.structuredContent.next_before,
    limit: 1,
  });
  assert.equal(older.structuredContent.messages[0].message_id, first);
  const substring = await f.call("search", { query: "INV-2026-104", match: "words", limit: 5 });
  assert.equal(substring.structuredContent.count, 3, "explicit words still supports fragments");
});

test("vague questions with several chats ask for clarification without pretending cosine is confidence", () => {
  const hits = [
    { chat_id: PEER, message_id: "a" },
    { chat_id: OTHER, message_id: "b" },
  ];
  assert.equal(assessSearch("unde era adresa?", hits).state, "ambiguous");
  assert.equal(assessSearch("adresa transportului Alba", hits).state, "candidates");
  assert.equal(assessSearch("unde era adresa?", hits.slice(0, 1)).state, "candidates");
  assert.equal(assessSearch("unde era adresa?", []).state, "ambiguous");
  assert.equal(assessSearch("unde era adresa?", [], true).state, "no_matches");
  assert.equal(assessSearch("cod ZXQ-123", []).state, "no_matches");
});

test("quoted combining-mark queries agree between small-chat scans and global FTS", async (t) => {
  const f = await setup(t, false);
  for (const text of ["câine", "ca\u0302ine", "ca\u0302inele", "cain\u0302", "cain\u0302ele", "ca\u0302", "ca\u0302l"])
    f.arrive(PEER, text);
  for (const literal of ["câine", "ca\u0302ine", "cain\u0302", "ca\u0302"]) {
    const query = JSON.stringify(literal);
    const indexed = await f.call("search", { query });
    const scoped = await f.call("search", { query, chat_id: PEER });
    assert.equal(indexed.isError, undefined);
    assert.equal(scoped.isError, undefined);
    assert.deepEqual(
      scoped.structuredContent.messages.map((m) => m.message_id),
      indexed.structuredContent.messages.map((m) => m.message_id),
      query
    );
    if (literal === "ca\u0302")
      assert.equal(scoped.structuredContent.messages.length, 0, "two folded characters cannot form an FTS trigram");
  }
});

test("conversation windows cannot revive a live LID twin of a retracted canonical message during a fold", async () => {
  const { db } = openTemp({ chunkSize: 1 });
  try {
    db.messages.upsert(textMessage(PEER, "A", T0, "ANCHOR"));
    db.messages.upsert(textMessage(PEER, "D", T0 + 1000, "RETRACTED"));
    db.messages.upsert(textMessage(PEER_LID, "D", T0 + 1000, "RETRACTED"));
    db.messages.delete(sid(false, PEER, "D"));
    const folding = db.learnLidPhone(PEER_LID, PEER);
    assert.ok(db.messages.around(sid(false, PEER, "A")).every((m) => m.keyId !== "D"));
    await folding;
    assert.ok(db.messages.around(sid(false, PEER, "A")).every((m) => m.keyId !== "D"));
  } finally {
    db.close();
  }
});

test("long context excerpts keep the relevant contiguous source span and its offset", () => {
  const text =
    "Introducere fără legătură. ".repeat(60) +
    "Important: transport Alba, descărcarea este pe Strada Lalelelor 18." +
    " Restul discuției. ".repeat(60);
  const excerpt = contextExcerpt(text, "transport Alba");
  assert.ok(excerpt.text_offset > 0);
  assert.equal(excerpt.text, text.slice(excerpt.text_offset, excerpt.text_offset + 600));
  assert.match(excerpt.text, /Strada Lalelelor 18/);
});

test("named evidence rejects a different subject but preserves translated months and title-case questions", async (t) => {
  const f = await setup(t);
  const id = f.arrive(PEER, "Doctorul a operat-o pe Luna. Factura pentru chiria din septembrie este achitată.");
  await f.svc.recallIdle();
  const message = f.svc.db.messages.get(id);
  f.svc.db.vectors.hybrid = () => ({
    hits: [{ message, score: 1, lexicalRank: null, semanticRank: 1, similarity: 0.99 }],
    semantic: true,
    lexicalCapped: false,
  });
  assert.equal((await f.call("search", { query: "doza de insulină pentru Rex" })).structuredContent.count, 0);
  for (const query of ["ce tratament este pentru Luna", "invoice for September", "Invoice For Rent"]) {
    assert.equal((await f.call("search", { query })).structuredContent.count, 1, query);
  }
});

test("search renders returned context only once, after identity work, for modern and cached clients", async (t) => {
  const f = await setup(t);
  f.arrive(PEER, "Unde descărcăm transportul de câini pentru Alba?");
  f.arrive(PEER, "Strada Florilor 12.");
  f.arrive(PEER, "Corectez: Strada Lalelelor 18.");
  await f.svc.recallIdle();
  const view = f.svc.views.viewOfStored.bind(f.svc.views);
  let rendered = 0;
  f.svc.views.viewOfStored = (...args) => {
    rendered++;
    return view(...args);
  };
  for (const tool of ["search", "search_messages"]) {
    rendered = 0;
    const answer = (await f.call(tool, { query: "transport caini Alba", limit: 1 })).structuredContent;
    const context = answer.contexts.reduce((n, c) => n + c.messages.length, 0);
    assert.equal(rendered, 2 * answer.count + context, tool);
  }
});

test("many rejected literal prefixes stop within a bounded candidate budget and report partial coverage", async (t) => {
  const f = await setup(t, false);
  const now = Date.now();
  f.svc.db.transaction(() =>
    f.svc.db.messages.upsertMany(
      Array.from({ length: 3000 }, (_, i) => ({
        chatJid: PEER,
        keyId: `PREFIX${i}`,
        fromMe: false,
        ts: now - 4000 + i,
        type: "text",
        text: `Other invoice INV-10${String(i).padStart(4, "0")}`,
      }))
    )
  );
  const search = f.svc.db.search.text.bind(f.svc.db.search);
  let scans = 0;
  f.svc.db.search.text = (...args) => {
    scans++;
    return search(...args);
  };
  for (const tool of ["search", "search_messages"]) {
    scans = 0;
    const answer = (await f.call(tool, { query: "INV-10", limit: 1 })).structuredContent;
    assert.equal(answer.count, 0);
    assert.ok(scans <= 40, `${tool} made ${scans} candidate queries`);
    assert.ok(
      answer.scan_capped === true || answer.partial === true,
      "a bounded miss must declare its incomplete coverage"
    );
  }
});

test("a plan changed two weeks on comes back under later, without the question's words", async (t) => {
  const f = await setup(t, false);
  const now = Math.floor(Date.now() / 1000);
  const day = 86_400;
  const plan = f.arrive(PEER, "Pentru ziua mamei luăm tortul de la Patiseria Ana, îl comand eu.", {
    messageTimestamp: now - 20 * day,
  });
  f.arrive(PEER, "Ok, perfect.", { key: { fromMe: true }, messageTimestamp: now - 20 * day + 600 });
  const change = f.arrive(PEER, "Schimbare: Patiseria Ana nu mai face torturi. Am comandat de la Cofetăria Dalia.", {
    messageTimestamp: now - 6 * day,
  });
  f.arrive(PEER, "Bună ziua, mulțumesc mâine!", { messageTimestamp: now - 5 * day });
  f.arrive(PEER, "Vii sâmbătă la meci?", { messageTimestamp: now - 2 * day });
  f.arrive(OTHER, "Patiseria Ana are torturi noi, am comandat unul.", { messageTimestamp: now - day });

  const result = await f.call("search", { query: "ziua mamei", match: "words" });
  const context = result.structuredContent.contexts.find((c) => c.anchor_id === plan);
  assert.deepEqual(
    context.later.map((m) => m.message_id),
    [change],
    "only the same chat's message on the same subject"
  );
  assert.match(result.content[0].text, /Later in this chat, same subject[^\n]*\n- [^\n]*Cofetăria Dalia/);

  const before = await f.call("search", {
    query: "ziua mamei",
    match: "words",
    until: new Date((now - 10 * day) * 1000).toISOString(),
  });
  assert.equal(
    before.structuredContent.contexts.find((c) => c.anchor_id === plan).later,
    undefined,
    "until bounds what came later"
  );
});

test("lowercase homonyms keep separate chats, literal spans and topical words in a long question", async (t) => {
  const { extractPersonBoost } = await import("../dist/service/search-context.js");
  const f = await setup(t, false);
  for (const [jid, name] of [
    [PEER, "Mara Nord"],
    [OTHER, "Mara Sud"],
  ]) {
    f.svc.db.identity.upsertContact({ jid, name });
    f.arrive(jid, "atelier");
  }
  const boost = (query) => extractPersonBoost(f.svc.db, f.svc.identity, query, null);
  const ro = boost(
    "Poți să îmi cauți ce mi-a zis mara despre lanternele care nu merg în mai 2026 la Cluj cu AL-71 și „nu uita asta”?"
  );
  assert.deepEqual(new Set(ro?.chats), new Set([PEER, OTHER]));
  assert.doesNotMatch(ro.strippedQuery, /cauți|zis|mara/u);
  for (const part of ["lanternele", "nu merg", "mai 2026", "Cluj", "AL-71", "„nu uita asta”"]) {
    assert.ok(ro.strippedQuery.includes(part), ro.strippedQuery);
  }
  const en = boost(
    'Could you please find what mara told me about the batteries that did not arrive on 2025-03-07 for ZX/41 and "please find this"?'
  );
  assert.doesNotMatch(en.strippedQuery, /Could|told|mara/);
  for (const part of ["batteries", "not arrive", "2025-03-07", "ZX/41", '"please find this"']) {
    assert.ok(en.strippedQuery.includes(part), en.strippedQuery);
  }
  assert.equal(boost('find "mara nord" telescope'), null);
  assert.equal(boost("mara-17 telescope"), null);
});

test("keyword fallback reaches older topic variants in both named chats and obeys the actual scope", async (t) => {
  const f = await setup(t, false);
  for (const [jid, name] of [
    [PEER, "Mara Nord"],
    [OTHER, "Mara Sud"],
  ])
    f.svc.db.identity.upsertContact({ jid, name });
  const a = f.arrive(PEER, "O lanternă pentru tabără");
  const b = f.arrive(OTHER, "Lanterna albastră");
  for (let i = 0; i < 112; i++) f.arrive(GROUP, "Lanternele pentru depozit " + i);
  const query = "Vezi te rog dacă poți să cauți ce îmi spusese odată mara despre lanternele de expediție pentru Oslo";
  for (const tool of ["search", "search_messages"]) {
    const result = await f.call(tool, { query, limit: 3 });
    const data = result.structuredContent;
    assert.equal(data.mode, "keyword_fallback");
    assert.equal(data.recall_unavailable.code, "RECALL_UNAVAILABLE");
    assert.deepEqual(new Set(data.messages.slice(0, 2).map((m) => m.message_id)), new Set([a, b]));
    assert.equal(data.query, query);
  }
  f.svc.db.identity.updateFields(OTHER, { addTags: ["private"] });
  const hidden = await f.call("search", { query });
  assert.doesNotMatch(JSON.stringify(hidden), /albastră/);
  assert.equal(hidden.structuredContent.messages[0].message_id, a);
  const explicit = await f.call("search", { query: "lanternele", chat_id: OTHER, match: "words" });
  assert.equal(explicit.structuredContent.count, 0);
  const constrained = await f.call("search", { query, since: new Date().toISOString(), from: "me" });
  assert.equal(constrained.structuredContent.count, 0);
});

test("a photo and its deictic explanation carry a later reminder past the newest chat page", async (t) => {
  const f = await setup(t, false);
  const day = 86400;
  const start = Math.floor(Date.now() / 1000) - 48 * day;
  const put = (body, offset) => f.arrive(PEER, body, { messageTimestamp: start + offset });
  const header = put({ albumMessage: { expectedImageCount: 6 } }, 0);
  const photos = Array.from({ length: 6 }, (_, i) => put({ imageMessage: { mimetype: "image/jpeg" } }, 1 + i));
  assert.ok(f.svc.db.messages.setOcrText(photos[0], "Trepied carbon"));
  const note = put("Din astea pentru observator", 9);
  const reminder = put("Nu uita trepiedul!", 18 * day);
  put("Trepiedul muzeului este verde", 19 * day);
  f.arrive(OTHER, "Nu uita trepiedul străin", { messageTimestamp: start + 20 * day });
  for (let i = 0; i < 220; i++) put("altceva " + i, 30 * day + i);
  const search = async (args = {}) => {
    const result = await f.call("search", { query: "observator", match: "words", ...args });
    return result.structuredContent.contexts[0];
  };
  const ctx = await search();
  assert.deepEqual(
    ctx.messages.map((m) => m.message_id),
    [header, ...photos, note]
  );
  assert.match(ctx.messages[1].text, /Trepied carbon/);
  assert.deepEqual(
    ctx.later?.map((m) => m.message_id),
    [reminder]
  );
  const reverse = await search({ query: "Nu uita trepiedul", chat_id: PEER });
  assert.ok(reverse.messages.some((m) => m.message_id === photos[0]));
  const until = new Date((start + day) * 1000).toISOString();
  assert.equal((await search({ until })).later, undefined);
  const since = new Date((start + 4) * 1000).toISOString();
  const cut = await search({ since });
  assert.equal(cut.later, undefined);
  assert.ok(!cut.messages.some((m) => m.message_id === photos[0]));
  f.svc.db.messages.delete(photos[0]);
  assert.equal((await search()).later, undefined);
});

test("a question surfaces its direct reply without widening sender, word or date filters", async (t) => {
  const f = await setup(t, false);
  const ts = Math.floor(Date.now() / 1000) - 300;
  const query = "Care este codul dulapului de la recepție?";
  const question = f.arrive(PEER, query, { key: { fromMe: true }, messageTimestamp: ts });
  const reply = f.arrive(PEER, "Maro 7230.", { messageTimestamp: ts + 60 });
  for (const name of ["search", "search_messages"]) {
    const result = await f.call(name, { query, limit: 2 });
    assert.equal(result.structuredContent.messages[1].matched, "context");
    if (name === "search") assert.match(result.content[0].text, /\[context\]/);
  }
  const ids = async (args) =>
    (await f.call("search", { query, limit: 2, ...args })).structuredContent.messages.map((m) => m.message_id);
  assert.deepEqual(await ids({}), [question, reply]);
  assert.deepEqual(await ids({ from: "me" }), [question]);
  assert.deepEqual(await ids({ match: "words" }), [question]);
  assert.deepEqual(await ids({ until: new Date((ts + 30) * 1000).toISOString() }), [question]);
});

test("a context-only reply loses its rank if the matching question was removed during lookup", async (t) => {
  const f = await setup(t, false);
  const query = "Care este codul dulapului de la recepție?";
  const question = f.arrive(PEER, query, { key: { fromMe: true } });
  f.arrive(PEER, "Maro 7230.");
  const recall = f.svc.recall.bind(f.svc);
  f.svc.recall = async (...args) => {
    const found = await recall(...args);
    assert.equal(found.data.hits[1].matched, "context");
    f.svc.db.messages.delete(question);
    return found;
  };
  const result = await f.call("search", { query });
  assert.equal(result.structuredContent.count, 0);
  assert.doesNotMatch(JSON.stringify(result), /Maro 7230/);
});

test("an album reference bridges a busy chat in both directions inside the requested dates", async (t) => {
  const f = await setup(t, false);
  const day = 86400;
  const start = Math.floor(Date.now() / 1000) - 42 * day;
  const add = (body, n) => f.arrive(PEER, body, { messageTimestamp: start + n });
  const photo = add({ imageMessage: { mimetype: "image/jpeg" } }, 0);
  assert.ok(f.svc.db.messages.setOcrText(photo, "Atelier florale"));
  add("Astea le ducem la VXT", 10);
  for (let n = 0; n < 480; n++) add("știre " + n, 60 + n);
  const later = add("Nu uita plantele pentru VXT", 13 * day);
  add("Nu uita cutiile pentru HJK", 14 * day);
  for (let n = 0; n < 210; n++) add("știre " + n, 20 * day + n);
  const find = async (query, filters = {}) =>
    (await f.call("search", { query, match: "words", ...filters })).structuredContent.contexts[0];
  const album = await find("Atelier florale");
  assert.deepEqual(
    album.later?.map((m) => m.message_id),
    [later]
  );
  assert.ok((await find("Nu uita plantele")).messages.some((m) => m.message_id === photo));
  assert.equal(
    (await find("Atelier florale", { until: new Date((start + day) * 1000).toISOString() })).later,
    undefined
  );
  assert.ok(
    !(await find("Nu uita plantele", { since: new Date((start + day) * 1000).toISOString() })).messages.some(
      (m) => m.message_id === photo
    )
  );
});

test("borrowed hyphenated expressions and first-person wording survive query planning", async () => {
  const { simplifyQuestion } = await import("../dist/search-query.js");
  assert.equal(simplifyQuestion("Când încheiem sign outul?"), "Când încheiem sign-out?");
  assert.equal(simplifyQuestion('"check outul"'), '"check outul"');
  assert.equal(simplifyQuestion("https://example.test/sign-inul"), "https://example.test/sign-inul");
});

test("the semantic model receives the complete question even when lexical planning drops framing", async (t) => {
  const f = await setup(t);
  f.arrive(PEER, "Am pus documentele în dulap.");
  await f.svc.recallIdle();
  const query = "Where can I find the documents?";
  const answer = await f.call("search", { query });
  assert.equal(answer.structuredContent.mode, "hybrid");
  assert.ok(f.svc.recallIndex.queryVectors.has(query));
});

test("everyday paraphrases retrieve answers that omit the wording of the question", async (t) => {
  const f = await setup(t, false);
  const receipts = f.arrive(PEER, "Nu putem accepta factura fără chitanță.");
  const stay = f.arrive(PEER, "Aș putea sta la voi cât timp bunicul e în spital?");
  const objects = f.arrive(PEER, "We found the bag in the guest room.");
  const fee = f.arrive(OTHER, "Pentru rezervare este necesar un avans de 120 euro.");
  f.arrive(OTHER, "Somebody left the hotel behind us.");
  f.arrive(PEER, "Am întrebat cât costă aniversarea.");
  for (const [query, expected] of [
    ["De ce refuză firma să accepte refacturarea?", receipts],
    ["Cui am cerut găzduire cât timp bunicul era internat?", stay],
    ["Did the hotel find anything I left behind in the room?", objects],
    ["Câți bani au cerut dinainte ca să ținem pensiunea?", fee],
  ]) {
    const { messages } = (await f.call("search", { query })).structuredContent;
    assert.ok(
      messages.slice(0, 3).some((m) => m.message_id === expected),
      query
    );
  }
  const exact = await f.call("search", { query: '"refacturarea"' });
  assert.equal(exact.structuredContent.count, 0);
});

test("cached search never pages ranked fallback as if it were chronological", async (t) => {
  const f = await setup(t, false);
  f.arrive(PEER, "Pentru rezervare este necesar un avans de 120 euro.");
  for (const name of ["search", "search_messages"]) {
    const ranked = (await f.call(name, { query: "Câți bani au cerut dinainte ca să ținem pensiunea?", limit: 1 })).structuredContent;
    assert.equal(ranked.mode, "keyword_fallback");
    assert.equal(ranked.count, 1);
    assert.equal(ranked.next_before, null);
    const literal = (await f.call(name, { query: "rezervare", limit: 1 })).structuredContent;
    assert.equal(literal.next_before, literal.messages[0].message_id);
  }
});

test("a general query cannot promote an answer from an excluded conversation", async (t) => {
  const f = await setup(t, false);
  const q = "Câți bani au cerut dinainte ca să ținem pensiunea?";
  f.arrive(PEER, "Rezervarea are avans de 300 lei pentru pensiune. SECRET-DEPOSIT");
  f.svc.db.identity.updateFields(PEER, { addTags: ["no-catchup"] });
  f.arrive(GROUP, "Solicităm avans de 400 lei pentru pensiune. SECRET-GROUP", { key: { participant: OTHER } });
  f.svc.db.identity.updateFields(OTHER, { addTags: ["private"] });
  const result = await f.call("search", { query: q });
  assert.doesNotMatch(JSON.stringify(result), /SECRET-/);
  const scoped = await f.call("search", { query: q, chat_id: PEER });
  assert.match(JSON.stringify(scoped), /SECRET-DEPOSIT/);
});

test("the immediate correction of a proposal can be selected, but no unrelated or out-of-range update", async (t) => {
  const f = await setup(t, false);
  const ts = Math.floor(Date.now() / 1000) - 300;
  const proposal = f.arrive(PEER, "Prima întâlnire pentru atelierul de vitralii este pe 11 martie.", {
    messageTimestamp: ts,
  });
  const corrected = f.arrive(PEER, "Rectificare, vitraliile se fac pe 12 martie.", { messageTimestamp: ts + 69 });
  const unrelated = f.arrive(PEER, "Rectificare, trenul vine vineri.", { messageTimestamp: ts + 87 });
  const query = "Când este în final întâlnirea pentru atelierul de vitralii?";
  const find = async (filters = {}) =>
    (await f.call("search", { query, ...filters })).structuredContent.messages.map((m) => m.message_id);
  const results = await find();
  assert.ok(results.includes(proposal));
  assert.ok(results.includes(corrected));
  assert.ok(!results.includes(unrelated));
  assert.ok(!(await find({ until: new Date((ts + 50) * 1000).toISOString() })).includes(corrected));
  assert.ok(!(await find({ include_context: false })).includes(corrected));
  assert.ok(!(await find({ from: PEER })).includes(corrected));
});

test("a requested reason can be a refusal even in an older, crowded thread", async (t) => {
  const f = await setup(t, false);
  const id = f.arrive(PEER, "Nu putem accepta factura până nu e semnată.");
  for (let i = 0; i < 120; i++) {
    f.arrive(OTHER, "Am trimis factura numărul " + i);
    f.arrive(OTHER, "Acceptăm cererea " + i);
  }
  const r = await f.call("search", { query: "De ce nu voiau să accepte refacturarea serviciilor?" });
  assert.ok(r.structuredContent.messages.slice(0, 3).some((m) => m.message_id === id));
});

test("calendar coincidence alone never links a correction to a different subject", async () => {
  const { followUp } = await import("../dist/service/search-context.js");
  const item = (id, text) => ({
    id,
    ts: id * 5000,
    chatJid: PEER,
    type: "text",
    text,
    transcript: null,
    docText: null,
    ocrText: null,
  });
  for (const date of ["luni", "martie", "vendredi", "Februar", "2028"]) {
    const plan = item(1, "Întâlnirea pentru expoziție era în " + date);
    assert.equal(
      followUp("Când avem în final întâlnirea?", plan, [plan, item(2, "Rectificare, trenul vine în " + date)]),
      undefined
    );
  }
});

test("dates, quantities and names have separate answer cues", async () => {
  const { answerSignals } = await import("../dist/search-signals.js");
  const time = answerSignals("Care este ora întâlnirii la garaj?");
  assert.equal(time("ana si maria ajung in garaj.", "Ana și Maria ajung în garaj."), 0);
  assert.ok(time("ne intalnim la garaj la 18:30.", "") > 0);
  const number = answerSignals("How many subscribers?");
  for (const s of ["https://example.test/3383/abc", "@12345678 hello"]) assert.equal(number(s, s), 0);
  assert.ok(number("approximately 125 people", "") > 0);
});

test("offline search checks a translated candidate against visible context before discarding it", async (t) => {
  const f = await setup(t, false);
  const query = "summer concert tickets";
  const id = f.arrive(GROUP, "Am cumpărat bilete.", { key: { participant: PEER } });
  const find = async (filters = {}) =>
    (await f.call("search", { query, ...filters })).structuredContent.messages.map((m) => m.message_id);
  assert.deepEqual(await find(), []);
  f.arrive(GROUP, "Pentru concert.", { key: { participant: OTHER } });
  assert.ok((await find()).includes(id));
  assert.deepEqual(await find({ include_context: false }), []);
  f.svc.db.identity.updateFields(OTHER, { addTags: ["private"] });
  assert.deepEqual(await find(), []);
});

test("one translated word needs a second visible topic or independent meaning", async () => {
  const { scoreAndFilterContexts } = await import("../dist/service/search-context.js");
  const item = (id, text) => ({
    id,
    chatJid: PEER,
    senderJid: null,
    text,
    transcript: null,
    docText: null,
    ocrText: null,
  });
  const message = item(1, "Am două bilete de tren");
  const rank = (reply, similarity = 0.57) =>
    scoreAndFilterContexts(
      [{ message, translationOnly: "tickets", similarity, lexicalRank: 1, semanticRank: 1, score: 0.03 }],
      "summer concert tickets",
      new Map([[1, [message, item(2, reply)]]]),
      { displayName: () => "Summer" },
      undefined,
      undefined,
      { model: "bge-m3", meaningOnlyMinSimilarity: 0.62 }
    );
  assert.equal(rank("two tickets").length, 0);
  assert.equal(rank("for the concert").length, 1);
  assert.equal(rank("two tickets", 0.65).length, 1);
});

test("Romanian case endings can recover whole nouns without changing name resolution", async () => {
  const { searchWordForms } = await import("../dist/db/vectors.js");
  assert.ok(searchWordForms("editiei").includes("editie"));
  assert.deepEqual(searchWordForms("elenei"), ["elenei", "elena"]);
  assert.deepEqual(searchWordForms("andrei"), ["andrei"]);
  assert.ok(!searchWordForms("editiei").includes("edit"));
});

test("questions about commitments can connect weekday and action across languages", async (t) => {
  const f = await setup(t, false);
  const target = f.arrive(PEER, "I promise to send the ticket on Wednesday.");
  f.arrive(OTHER, "I can send the parcel on Tuesday.");
  const query = "Cine a promis să trimită biletul miercuri?";
  const res = await f.call("search", { query });
  assert.equal(res.structuredContent.messages[0]?.message_id, target);
});

test("explicit voice and group cues only favor evidence with the right source and topic", async () => {
  const { scoreAndFilterContexts } = await import("../dist/service/search-context.js");
  const hit = (id, chatJid, text, transcript = null) => ({
    message: {
      id,
      chatJid,
      senderJid: null,
      type: transcript ? "voice" : "text",
      text,
      transcript,
      ocrText: null,
      docText: null,
    },
    lexicalRank: id,
    semanticRank: null,
    similarity: null,
    score: 0.03,
  });
  const results = (query) =>
    scoreAndFilterContexts(
      [
        hit(1, PEER, "Livrare colet"),
        hit(2, GROUP, "Livrare colet"),
        hit(3, PEER, null, "Livrare colet"),
        hit(4, GROUP, null, "Struguri roșii"),
      ],
      query,
      new Map(),
      { displayName: () => "" }
    ).map((row) => row.message.id);
  assert.equal(results("Ce am zis în mesajul vocal despre livrare colet?")[0], 3);
  assert.equal(results("Ce au zis pe grup despre livrare colet?")[0], 2);
  assert.equal(results("Livrare colet")[0], 1);
  assert.equal(results("Livrare colet echipament audio")[0], 1);
  assert.equal(results("Ce au zis pe grup în mesajul vocal despre livrare colet?").at(-1), 4);
});
