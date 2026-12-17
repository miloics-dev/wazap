/**
 * new_since: the messages that arrived or changed after a cursor, across every
 * chat, in the order they changed (messages.change_seq). Driven through the
 * registered tool, each answer checked against its output schema the way an
 * SDK client checks it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { proto } from "baileys";

import { reconcilePrivate } from "../dist/catchup.js";
import { WhatsAppService } from "../dist/whatsapp.js";
import { connectedService, offlineConfig, schemaCheckedTools } from "./helpers.mjs";

const ME = "40700000001@s.whatsapp.net";
const ANA = "40700000002@s.whatsapp.net";
const DAN = "40700000003@s.whatsapp.net";
const GROUP = "120363000000000001@g.us";
const STATUS = "status@broadcast";
const MINUTE = 60_000;

function account({ allowWrite = false, config = {} } = {}) {
  const { svc, sock } = connectedService(WhatsAppService, { prefix: "wazap-newsince-", id: ME, name: "Răzvan", config });
  sock.ev.emit("contacts.upsert", [
    { id: ANA, name: "Ana" },
    { id: DAN, name: "Dan" },
  ]);
  sock.ev.emit("chats.upsert", [{ id: GROUP, name: "Echipa" }]);
  const { call, tools } = schemaCheckedTools(svc, { allowWrite, changeFeed: true });
  let seq = 0;
  const event = (chat, content, { fromMe = false, participant, at, key = `M${++seq}` } = {}) => ({
    key: { remoteJid: chat, fromMe, id: key, ...(participant ? { participant } : {}) },
    message: typeof content === "string" ? { conversation: content } : content,
    messageTimestamp: Math.floor((at ?? Date.now()) / 1000),
  });
  const arrive = (chat, content, options = {}) => {
    const message = event(chat, content, options);
    sock.ev.emit("messages.upsert", { type: "notify", messages: [message] });
    return `${message.key.fromMe}_${chat}_${message.key.id}`;
  };
  return { svc, sock, call, tools, arrive, event };
}

const ids = (result) => result.structuredContent.messages.map((m) => m.message_id);

test("messages come in the order they reached the account, not the time they were sent", async () => {
  const { call, arrive } = account();
  const now = Date.now();
  const first = arrive(ANA, "sosit primul, trimis mai târziu", { at: now - MINUTE });
  const second = arrive(ANA, "sosit al doilea, trimis mai devreme", { at: now - 30 * MINUTE });
  const result = await call("new_since", {});
  assert.deepEqual(ids(result), [first, second]);
  assert.deepEqual([result.structuredContent.after, result.structuredContent.more, result.structuredContent.count], [0, false, 2]);
  assert.equal(result.structuredContent.through, result.structuredContent.top, "an exhausted window ends at the top");
  assert.match(result.content[0].text, /sosit al doilea/);
});

test("limit pages the window: through is the last number listed while more remain, then the top, with no overlap and no gap", async () => {
  const { call, arrive } = account();
  const sent = [1, 2, 3, 4, 5].map((n) => arrive(n % 2 ? ANA : GROUP, `mesaj ${n}`, { participant: n % 2 ? undefined : DAN }));
  const seen = [];
  let after = 0;
  const pages = [];
  for (;;) {
    const page = await call("new_since", { after, limit: 2 });
    pages.push([page.structuredContent.count, page.structuredContent.more]);
    seen.push(...ids(page));
    assert.equal(page.structuredContent.after, after);
    if (!page.structuredContent.more) {
      assert.equal(page.structuredContent.through, page.structuredContent.top);
      break;
    }
    assert.ok(page.structuredContent.through > after && page.structuredContent.through < page.structuredContent.top);
    after = page.structuredContent.through;
  }
  assert.deepEqual(pages, [[2, true], [2, true], [1, false]]);
  assert.deepEqual(seen, sent);
  const nothing = await call("new_since", { after: after + 100 });
  assert.deepEqual([nothing.structuredContent.count, nothing.structuredContent.more], [0, false]);
});

test("an edit, a deletion for everyone and a late transcript list the message again, in its current state; the same message stored again does not", async () => {
  const { svc, sock, call, arrive, event } = account();
  const sentAt = Date.now() - MINUTE;
  const text = arrive(ANA, "prima versiune", { at: sentAt });
  const note = arrive(ANA, { audioMessage: { ptt: true, seconds: 4 } });
  const doomed = arrive(DAN, "va dispărea");
  const checkpoint = async () => (await call("new_since", {})).structuredContent.through;

  let mark = await checkpoint();
  // The same message again changes nothing a reader sees.
  sock.ev.emit("messages.upsert", { type: "notify", messages: [event(ANA, "prima versiune", { key: "M1", at: sentAt })] });
  const replay = await call("new_since", { after: mark });
  assert.deepEqual(ids(replay), [], "a replay is not a change");

  sock.ev.emit("messages.update", [{ key: { remoteJid: ANA, fromMe: false, id: "M1" }, update: { message: { editedMessage: { message: { conversation: "a doua versiune" } } } } }]);
  const edited = await call("new_since", { after: mark });
  assert.deepEqual(edited.structuredContent.messages.map((m) => [m.message_id, m.text, m.edited]), [[text, "a doua versiune", true]]);
  assert.ok(edited.structuredContent.through > mark);
  mark = edited.structuredContent.through;

  svc.db.messages.setTranscript(note, "am uitat umbrela");
  const transcribed = await call("new_since", { after: mark });
  assert.deepEqual(transcribed.structuredContent.messages.map((m) => [m.message_id, m.transcript]), [[note, "am uitat umbrela"]]);
  mark = transcribed.structuredContent.through;

  sock.ev.emit("messages.update", [{ key: { remoteJid: DAN, fromMe: false, id: "M3" }, update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE } }]);
  const revoked = await call("new_since", { after: mark });
  assert.deepEqual(revoked.structuredContent.messages.map((m) => [m.message_id, m.deleted, m.text]), [[doomed, true, "[deleted]"]]);
  assert.match(revoked.content[0].text, /\[deleted\]/);
  assert.ok(!JSON.stringify(revoked.structuredContent).includes("va dispărea"), "the words are gone");
  assert.equal(revoked.structuredContent.messages[0].private, undefined);

  // From the start, each message comes once, in the state it is in now.
  const all = await call("new_since", {});
  assert.deepEqual(
    all.structuredContent.messages.map((m) => [m.message_id, m.deleted ?? false]),
    [[text, false], [note, false], [doomed, true]],
    "ordered by the last time each changed"
  );
});

test("stories and cleared chats are hidden, while expired messages list content-free removals", async () => {
  const { svc, call, arrive } = account();
  const visible = arrive(ANA, "rămâne");
  const expiring = arrive(DAN, "expiră");
  const cleared = arrive(GROUP, "dispare cu ștergerea", { participant: DAN });
  const before = await call("new_since", {});
  assert.deepEqual(ids(before), [visible, expiring, cleared], "the story is no chat's message");

  svc.db.messages.setExpiry(expiring, Date.now() - 1000);
  const expiryTop = svc.db.messages.changeTop();
  arrive(STATUS, "o poveste", { participant: DAN });
  await svc.db.messages.clearChat(GROUP, Date.now() + MINUTE);
  const after = await call("new_since", {});
  assert.deepEqual(after.structuredContent.messages, [before.structuredContent.messages[0], { key: "false_M2", chat_id: DAN, expired: true }]);

  const tail = await call("new_since", { after: before.structuredContent.through - 1 });
  assert.deepEqual([tail.structuredContent.count, tail.structuredContent.more], [1, false], "the expiry remains past the cursor");
  assert.equal(tail.structuredContent.through, tail.structuredContent.top);
  assert.ok(tail.structuredContent.through > expiryTop, "a hidden tail still moves through to the top");
});

test("a message that changes after the call started waits for the next call", async () => {
  const { svc, call, arrive } = account();
  const first = arrive(ANA, "unu");
  const top = svc.db.messages.changeTop();
  arrive(ANA, "doi");
  // What the service reads is bounded by the top fixed at the start of the call.
  assert.deepEqual(svc.db.messages.changedSince(0, top, 100).map((entry) => entry.message.sid), [first]);
  const next = await call("new_since", { after: top });
  assert.equal(next.structuredContent.count, 1);
});

test("someone tagged #private is listed without words and marked private, in their chat and in a group, a deletion too; a quote of theirs loses its words", async () => {
  const { svc, sock, call, arrive } = account();
  svc.db.identity.updateFields(ANA, { addTags: ["private"] });
  const direct = arrive(ANA, "rezultatele de la analize");
  const inGroup = arrive(GROUP, "nu spuneți nimănui", { participant: ANA });
  const reply = arrive(
    GROUP,
    { extendedTextMessage: { text: "te sun diseară", contextInfo: { stanzaId: "M2", participant: ANA, quotedMessage: { conversation: "nu spuneți nimănui" } } } },
    { participant: DAN }
  );
  const open = arrive(DAN, "salut");
  const result = await call("new_since", {});
  const byId = new Map(result.structuredContent.messages.map((m) => [m.message_id, m]));
  assert.deepEqual([...byId.keys()], [direct, inGroup, reply, open], "every message stays listed");
  assert.deepEqual([direct, inGroup].map((id) => [byId.get(id).text, byId.get(id).private]), [["[private]", true], ["[private]", true]]);
  assert.deepEqual([byId.get(reply).text, byId.get(reply).private, byId.get(reply).quoted.text], ["te sun diseară", undefined, "[private]"]);
  assert.equal(byId.get(open).text, "salut");
  for (const words of ["analize", "nimănui"]) assert.ok(!JSON.stringify(result.structuredContent).includes(words), words);
  assert.ok(!result.content[0].text.includes("analize"));

  sock.ev.emit("messages.update", [{ key: { remoteJid: ANA, fromMe: false, id: "M1" }, update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE } }]);
  const gone = await call("new_since", { after: result.structuredContent.through });
  assert.deepEqual(gone.structuredContent.messages.map((m) => [m.message_id, m.text, m.private, m.deleted]), [[direct, "[private]", true, true]]);
});

test("a session without writes can call it, and it is a read tool", async () => {
  const { tools, call, arrive } = account({ allowWrite: false });
  assert.ok(tools.has("new_since"));
  assert.equal(tools.get("new_since").meta.annotations.readOnlyHint, true);
  assert.ok(tools.get("new_since").meta.inputSchema.account_id);
  assert.deepEqual(Object.keys(tools.get("new_since").meta.inputSchema).sort(), ["account_id", "after", "limit"]);
  arrive(ANA, "salut");
  assert.equal((await call("new_since", { limit: 200 })).structuredContent.count, 1);
  await assert.rejects(call("new_since", { limit: 201 }));
  await assert.rejects(call("new_since", { after: -1 }));
});

// ------------------------------------------------------------ review fixes

const LID = "555666777888999@lid";

/** A consumer: pages from `after` to the end and keeps each message by its `key`; returns the cursor. */
async function syncInto(call, store, after) {
  for (;;) {
    const page = (await call("new_since", { after, limit: 2 })).structuredContent;
    for (const message of page.messages) store.set(message.key, message);
    after = page.through;
    if (!page.more) return after;
  }
}

test("every message carries a key that survives a lid pairing, which renames its chat or folds it into the number's", async () => {
  for (const folds of [false, true]) {
    const { svc, call, arrive, sock } = account();
    if (folds) arrive(ANA, "pe număr");
    const lidMessage = arrive(LID, "pe lid");
    const store = new Map();
    const seen = new Set();
    let cursor = await syncInto(call, store, 0);
    for (const message of store.values()) seen.add(message.message_id);
    assert.ok(seen.has(lidMessage));

    await svc.db.learnLidPhone(LID, ANA);
    cursor = await syncInto(call, store, cursor);
    const moved = [...store.values()].find((message) => message.key === "false_M" + (folds ? 2 : 1));
    assert.notEqual(moved.message_id, lidMessage, `the id now reads under the number (folds: ${folds})`);
    assert.equal(moved.chat_id, ANA);
    assert.equal(store.size, folds ? 2 : 1, "keyed by key, one record for it");

    sock.ev.emit("messages.update", [{ key: { remoteJid: ANA, fromMe: false, id: moved.key.slice("false_".length) }, update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE } }]);
    cursor = await syncInto(call, store, cursor);
    const final = store.get(moved.key);
    assert.equal(final.deleted, true, `the revoke reaches the one record (folds: ${folds})`);
    assert.equal(store.size, folds ? 2 : 1);
    assert.equal(typeof cursor, "number");
  }
});

test("a replay that differs only in status, receipts or push name is not a change; a quote scrub and an edit are", async () => {
  const { call, arrive, event, sock } = account();
  const at = Date.now() - MINUTE;
  const mine = arrive(ANA, "al meu", { fromMe: true, at });
  const quoted = arrive(ANA, "citat", { at: at + 1000 });
  const reply = arrive(
    ANA,
    { extendedTextMessage: { text: "răspuns", contextInfo: { stanzaId: "M2", participant: ANA, quotedMessage: { conversation: "citat" } } } },
    { at: at + 2000 }
  );
  const mark = (await call("new_since", {})).structuredContent.through;
  const replay = (extra) => sock.ev.emit("messages.upsert", { type: "notify", messages: [{ ...event(ANA, "al meu", { fromMe: true, key: "M1", at }), ...extra }] });
  replay({ status: 3 });
  replay({ userReceipt: [{ userJid: ANA, receiptTimestamp: Math.floor(at / 1000) + 5 }] });
  replay({ pushName: "Ana Nouă" });
  assert.deepEqual(ids(await call("new_since", { after: mark })), [], "none of them changes what a reader sees");

  sock.ev.emit("messages.update", [{ key: { remoteJid: ANA, fromMe: false, id: "M2" }, update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE } }]);
  const scrubbed = await call("new_since", { after: mark });
  assert.deepEqual(ids(scrubbed).sort(), [quoted, reply].sort(), "the deleted message, and the reply that lost its embedded copy");
  assert.ok(mine);
});

test("the answer names its epoch, and a cursor past the top comes back to the top", async () => {
  const { call, arrive } = account();
  arrive(ANA, "salut");
  const first = (await call("new_since", {})).structuredContent;
  assert.match(first.epoch, /^[0-9a-f]{16}$/);
  const ahead = (await call("new_since", { after: first.top + 50 })).structuredContent;
  assert.equal(ahead.epoch, first.epoch);
  assert.deepEqual([ahead.count, ahead.more, ahead.through, ahead.top], [0, false, first.top, first.top]);
});

test("a change that lands while the call learns names waits for the next call", async () => {
  const { svc, sock, call, arrive } = account();
  const edited = arrive(ANA, "prima versiune");
  const other = arrive(DAN, "alt mesaj");
  const learn = svc.identity.learnLidPhones.bind(svc.identity);
  let once = true;
  svc.identity.learnLidPhones = async (jids) => {
    if (once) {
      once = false;
      sock.ev.emit("messages.update", [{ key: { remoteJid: ANA, fromMe: false, id: "M1" }, update: { message: { editedMessage: { message: { conversation: "a doua versiune" } } } } }]);
    }
    return learn(jids);
  };
  const during = await call("new_since", {});
  assert.deepEqual(ids(during), [other], "its old number is gone and its new one lies past the top");
  const next = await call("new_since", { after: during.structuredContent.through });
  assert.deepEqual(next.structuredContent.messages.map((m) => [m.message_id, m.text]), [[edited, "a doua versiune"]]);
});

test("the content hash ignores what varies between copies of a message and sees what a reader would", async () => {
  const { contentHashOf } = await import("../dist/message-content-hash.js");
  const encode = (message) => proto.WebMessageInfo.encode({ key: { id: "X" }, message }).finish();
  const plain = { extendedTextMessage: { text: "salut", contextInfo: { stanzaId: "Q", quotedMessage: { conversation: "citat" } } } };
  const same = { ...plain, messageContextInfo: { deviceListMetadata: { senderTimestamp: 7 } } };
  const refreshed = { imageMessage: { mimetype: "image/jpeg", fileLength: 4, url: "https://a", directPath: "/a", mediaKey: new Uint8Array([1]), jpegThumbnail: new Uint8Array([9]) } };
  const relinked = { imageMessage: { mimetype: "image/jpeg", fileLength: 4, url: "https://b", directPath: "/b", mediaKey: new Uint8Array([2]) } };
  const scrubbed = { extendedTextMessage: { text: "salut", contextInfo: { stanzaId: "Q" } } };
  assert.equal(contentHashOf(encode(plain)), contentHashOf(encode(same)));
  assert.equal(contentHashOf(encode(refreshed)), contentHashOf(encode(relinked)));
  assert.notEqual(contentHashOf(encode(plain)), contentHashOf(encode(scrubbed)));
  assert.equal(contentHashOf(new Uint8Array([0xff, 0xff])), null);
});

test("the content hash pins what it leaves out: each of those fields can change and the hash stays, while a caption or a poll option still moves it", async () => {
  const { contentHashOf } = await import("../dist/message-content-hash.js");
  const encode = (message) => proto.WebMessageInfo.encode({ key: { id: "X" }, message }).finish();
  const hash = (message) => contentHashOf(encode(message));
  const image = (extra = {}) => ({ imageMessage: { mimetype: "image/jpeg", fileLength: 4, caption: "meniul", ...extra } });
  const bytes = (...values) => new Uint8Array(values);
  const variants = {
    url: ["https://a", "https://b"],
    directPath: ["/a", "/b"],
    mediaKey: [bytes(1), bytes(2)],
    mediaKeyTimestamp: [1, 2],
    fileEncSha256: [bytes(1), bytes(2)],
    jpegThumbnail: [bytes(1), bytes(2)],
    thumbnailDirectPath: ["/a", "/b"],
    thumbnailSha256: [bytes(1), bytes(2)],
    thumbnailEncSha256: [bytes(1), bytes(2)],
    streamingSidecar: [bytes(1), bytes(2)],
    midQualityFileSha256: [bytes(1), bytes(2)],
    midQualityFileEncSha256: [bytes(1), bytes(2)],
    scansSidecar: [bytes(1), bytes(2)],
    scanLengths: [[1, 2], [3, 4]],
    firstScanSidecar: [bytes(1), bytes(2)],
    firstScanLength: [1, 2],
    mediaKeyDomain: [1, 2],
  };
  // streamingSidecar belongs to audio and video messages, the rest to the image message.
  const carrying = (field, value) => (field === "streamingSidecar" ? { videoMessage: { mimetype: "video/mp4", caption: "meniul", [field]: value } } : image({ [field]: value }));
  for (const [field, [one, two]] of Object.entries(variants)) {
    assert.notDeepEqual(encode(carrying(field, one)), encode(carrying(field, two)), `${field} is a field of its message`);
    assert.equal(hash(carrying(field, one)), hash(carrying(field, two)), field);
  }
  const outer = { messageContextInfo: { deviceListMetadata: { senderTimestamp: 1 } }, senderKeyDistributionMessage: { groupId: "g", axolotlSenderKeyDistributionMessage: bytes(1) } };
  const other = { messageContextInfo: { deviceListMetadata: { senderTimestamp: 2 } }, senderKeyDistributionMessage: { groupId: "h", axolotlSenderKeyDistributionMessage: bytes(2) } };
  assert.notDeepEqual(encode({ ...image(), ...outer }), encode({ ...image(), ...other }));
  assert.equal(hash({ ...image(), ...outer }), hash({ ...image(), ...other }), "the sender's envelope");

  assert.notEqual(hash(image()), hash(image({ caption: "alt meniu" })), "a caption");
  const poll = (...names) => ({ pollCreationMessage: { name: "Pizza?", options: names.map((optionName) => ({ optionName })), selectableOptionsCount: 1 } });
  assert.notEqual(hash(poll("da", "nu")), hash(poll("da", "poate")), "a poll option");
  assert.notEqual(hash({ extendedTextMessage: { text: "a", contextInfo: { stanzaId: "Q" } } }), hash({ extendedTextMessage: { text: "a", contextInfo: { stanzaId: "R" } } }), "a quote's own context info is content");

  // Wrappers the message view looks through are looked through here; one it shows (view once) is not.
  assert.equal(hash(image()), hash({ ephemeralMessage: { message: image() } }));
  assert.equal(hash(image()), hash({ documentWithCaptionMessage: { message: image() } }));
  assert.equal(hash(image()), hash({ deviceSentMessage: { destinationJid: "x@s.whatsapp.net", message: image() } }));
  assert.notEqual(hash(image()), hash({ viewOnceMessage: { message: image() } }), "view once is a difference a reader sees");
});

test("new_since declares and returns expiry and view-once metadata only when applicable, including private rows", async () => {
  const { svc, call, tools, arrive } = account();
  const plain = arrive(ANA, "plain");
  const expiring = arrive(DAN, "temporary");
  const once = arrive(ANA, { viewOnceMessageV2: { message: { imageMessage: { viewOnce: true, caption: "once" } } } });
  const deadline = Math.floor(Date.now() / 1000) * 1000 + 60_000;
  svc.db.messages.setExpiry(expiring, deadline);
  svc.db.identity.updateFields(ANA, { addTags: ["private"] });
  svc.db.identity.updateFields(DAN, { addTags: ["private"] });
  const rows = (await call("new_since", {})).structuredContent.messages;
  const byId = new Map(rows.map((row) => [row.message_id, row]));
  assert.equal(Date.parse(byId.get(expiring).expires_at), deadline);
  assert.match(byId.get(expiring).expires_at, /[+-]\d{2}:\d{2}$/);
  assert.equal(byId.get(once).view_once, true);
  assert.equal(byId.get(once).private, true);
  assert.ok(!("expires_at" in byId.get(plain)));
  assert.ok(!("view_once" in byId.get(plain)));
  const shape = tools.get("new_since").meta.outputSchema.messages.element.options[0].shape;
  assert.ok(shape.expires_at && shape.view_once, "both fields are declared, not just passed through");
});

test("setting and changing expiry re-lists once, while the same deadline does not", async () => {
  const { svc, call, arrive } = account();
  const id = arrive(ANA, "temporary");
  let mark = (await call("new_since", {})).structuredContent.through;
  for (const deadline of [60_000, 30_000].map((delta) => Math.floor(Date.now() / 1000) * 1000 + delta)) {
    svc.db.messages.setExpiry(id, deadline);
    const changed = await call("new_since", { after: mark });
    assert.deepEqual(ids(changed), [id]);
    assert.equal(Date.parse(changed.structuredContent.messages[0].expires_at), deadline);
    mark = changed.structuredContent.through;
    svc.db.messages.setExpiry(id, deadline);
    assert.deepEqual(ids(await call("new_since", { after: mark })), []);
  }
});

test("private tag transitions re-list the sender's group rows and both directions of their direct chat, without unrelated or no-op changes", async () => {
  const { svc, call, arrive } = account();
  const expected = [arrive(ANA, "incoming"), arrive(ANA, "outgoing", { fromMe: true }), arrive(GROUP, "group", { participant: ANA })];
  arrive(GROUP, "other", { participant: DAN });
  let mark = (await call("new_since", {})).structuredContent.through;
  for (const [step, privateNow] of [true, false, true, false].entries()) {
    const edit = privateNow ? { addTags: ["private"] } : { removeTags: ["private"] };
    svc.db.identity.updateFields(ANA, edit);
    const changed = await call("new_since", { after: mark });
    assert.deepEqual(ids(changed).sort(), [...expected].sort());
    assert.equal(new Set(changed.structuredContent.messages.map((m) => m.key)).size, 3);
    for (const row of changed.structuredContent.messages) {
      assert.equal(row.private, privateNow ? true : undefined);
      assert.equal(row.text === "[private]", privateNow);
    }
    mark = changed.structuredContent.through;
    svc.db.identity.updateFields(ANA, edit);
    if (step > 0) svc.db.identity.updateFields(ANA, { addTags: ["friend"] });
    assert.deepEqual(ids(await call("new_since", { after: mark })), []);
  }
});

function linkedTools(personal, work) {
  const bindings = [{ id: "personal", wa: personal.svc }, { id: "work", wa: work.svc }];
  const records = bindings.map(({ id }) => ({ id, name: id, enabled: true, owner: null }));
  const hub = {
    bindings: () => bindings.filter((b) => records.some((r) => r.id === b.id && r.enabled)),
    defaultBinding: () => bindings[0], binding: (id) => bindings.find((b) => b.id === id),
    records: () => records, record: (id) => records.find((r) => r.id === id),
    recordOnDisk: (id) => records.find((r) => r.id === id),
    findByChat: (jid) => bindings.filter((b) => b.wa.hasChat(jid)),
    findByMessage: (id) => bindings.filter((b) => b.wa.hasMessage(id)),
    findByDraft: () => [], reload: () => {}, noteOwner: () => {},
  };
  return { ...schemaCheckedTools(hub, { allowWrite: false, allowLocalEdits: true, changeFeed: true }), bindings, records, hub };
}

const tag = (call, accountId, edit) => call("remember", { account_id: accountId, chat_id: ANA, ...edit });

test("test_transient_account_outage_never_unprivates", async () => {
  const personal = account();
  const work = account();
  const { call, records, hub } = linkedTools(personal, work);
  await tag(call, "personal", { add_tags: ["private"] });
  work.arrive(ANA, "secret words one");
  work.arrive(ANA, "secret words two");
  const read = async (after = 0) => (await call("new_since", { account_id: "work", after })).structuredContent;
  const first = await read();
  assert.ok(first.messages.every((m) => m.private));
  const snapshot = work.svc.db.getMeta("change_private_others");
  assert.notEqual(snapshot, null, "the tag write stored what the other account tagged");
  const real = personal.svc.catchUpTags.bind(personal.svc);
  personal.svc.catchUpTags = async () => { throw new Error("preparing"); };
  const during = await read(first.through);
  assert.deepEqual(during.messages, [], "an outage must not re-list private history with words");
  assert.equal(during.top, first.top, "an outage cannot renumber history as untagged");
  await reconcilePrivate(hub);
  assert.equal(work.svc.db.getMeta("change_private_others"), snapshot, "a reconcile that cannot hear every account stores nothing");
  assert.equal(work.svc.db.messages.changeTop(), first.top);
  work.arrive(ANA, "secret during outage");
  const added = await read(during.through);
  assert.deepEqual(added.messages.map((m) => [m.text, m.private]), [["[private]", true]]);
  assert.ok((await read()).messages.every((m) => m.private), "listing uses the stored union too");
  personal.svc.catchUpTags = real;
  await reconcilePrivate(hub);
  assert.deepEqual((await read(added.through)).messages, [], "recovery does not renumber unchanged tags");
  // Disabling the account retires its tags even if it cannot answer: the roster change reconciles, a read does not.
  records[0].enabled = false;
  assert.deepEqual((await read(added.through)).messages, [], "a read renumbers nothing");
  await reconcilePrivate(hub);
  const retired = await read(added.through);
  assert.deepEqual(retired.messages.map((m) => m.text), ["secret words one", "secret words two", "secret during outage"]);
});

test("a healthy linked account's real untag re-lists with words, as soon as the tag is removed", async () => {
  const personal = account();
  const work = account();
  const { call } = linkedTools(personal, work);
  await tag(call, "personal", { add_tags: ["private"] });
  const id = work.arrive(ANA, "restored words");
  const first = (await call("new_since", { account_id: "work" })).structuredContent;
  assert.equal(first.messages[0].private, true);
  await tag(call, "personal", { remove_tags: ["private"] });
  assert.ok(work.svc.db.messages.changeTop() > first.top, "the tag write numbered the rows, before any read");
  const untagged = (await call("new_since", { account_id: "work", after: first.through })).structuredContent;
  assert.deepEqual(untagged.messages.map((m) => [m.message_id, m.text, m.private]), [[id, "restored words", undefined]]);
});

test("tagging #private on another account re-lists that person on this one, without a new_since call doing it", async () => {
  const personal = account();
  const work = account();
  const { call } = linkedTools(personal, work);
  const id = work.arrive(ANA, "said before the tag");
  work.arrive(DAN, "someone else");
  const first = (await call("new_since", { account_id: "work" })).structuredContent;
  assert.deepEqual(first.messages.map((m) => m.private), [undefined, undefined]);
  const top = work.svc.db.messages.changeTop();
  // The same tag filed with another note, or a tag that is not #private, moves nothing.
  await tag(call, "personal", { add_tags: ["friend"] });
  assert.equal(work.svc.db.messages.changeTop(), top);
  await tag(call, "personal", { add_tags: ["Private"] });
  const listed = work.svc.db.messages.changedSince(first.through, work.svc.db.messages.changeTop(), 10);
  assert.deepEqual(listed.map((row) => row.message.keyId), [id.split("_").at(-1)], "only the tagged person's messages are numbered again");
  const relisted = (await call("new_since", { account_id: "work", after: first.through })).structuredContent;
  assert.deepEqual(relisted.messages.map((m) => [m.message_id, m.text, m.private]), [[id, "[private]", true]]);
  // Filing it again takes no number.
  await tag(call, "personal", { add_tags: ["private"] });
  assert.equal(work.svc.db.messages.changeTop(), relisted.top);
});

test("linked-account private tag transitions re-list rows when they are reconciled, not when a read finds them", async () => {
  const personal = account();
  const workConfig = offlineConfig("wazap-newsince-work-", { persistHistory: true });
  let work = account({ config: workConfig });
  const { call, bindings, hub } = linkedTools(personal, work);
  await work.svc.db.learnLidPhone(LID, ANA);
  const expected = [work.arrive(ANA, "incoming"), work.arrive(ANA, "outgoing", { fromMe: true }), work.arrive(GROUP, "group", { participant: ANA })];
  work.arrive(DAN, "public");
  const read = async (after = 0) => call("new_since", { account_id: "work", after });
  let mark = (await read()).structuredContent.through;
  for (const privateNow of [true, false]) {
    personal.svc.db.identity.updateFields(LID, privateNow ? { addTags: ["private"] } : { removeTags: ["private"] });
    const unseen = await read(mark);
    assert.deepEqual(ids(unseen), [], "a read does not find a tag nobody reconciled");
    assert.equal(unseen.structuredContent.top, mark);
    await reconcilePrivate(hub);
    const changed = await read(mark);
    assert.deepEqual(ids(changed).sort(), [...expected].sort());
    for (const row of changed.structuredContent.messages) {
      assert.equal(row.private, privateNow ? true : undefined);
      assert.equal(row.text === "[private]", privateNow);
    }
    mark = changed.structuredContent.through;
    assert.deepEqual(ids(await read(mark)), []);
    await reconcilePrivate(hub);
    assert.equal((await read(mark)).structuredContent.top, mark, "reconciling an unchanged set renumbers nothing");
    if (privateNow) {
      await work.svc.stop();
      work = connectedService(WhatsAppService, { prefix: "wazap-newsince-reopen-", id: ME, name: "Răzvan", config: workConfig });
      bindings[1].wa = work.svc;
      await work.svc.bootStorage();
      const unchanged = await read(mark);
      assert.deepEqual(ids(unchanged), [], "the external tag snapshot survives reopening");
      assert.equal(unchanged.structuredContent.top, mark, "restart does not re-number unchanged privacy");
    }
  }
  await work.svc.stop();
});

test("a tag changed while an account was not running is reconciled when the accounts start", async () => {
  const personal = account();
  const workConfig = offlineConfig("wazap-newsince-offline-", { persistHistory: true });
  let work = account({ config: workConfig });
  const { call, bindings, hub } = linkedTools(personal, work);
  personal.svc.db.identity.updateFields(ANA, { addTags: ["private"] });
  await reconcilePrivate(hub);
  const id = work.arrive(ANA, "kept words");
  const mark = (await call("new_since", { account_id: "work" })).structuredContent.through;
  await work.svc.stop();
  personal.svc.db.identity.updateFields(ANA, { removeTags: ["private"] });
  work = connectedService(WhatsAppService, { prefix: "wazap-newsince-offline2-", id: ME, name: "Răzvan", config: workConfig });
  bindings[1].wa = work.svc;
  await work.svc.bootStorage();
  assert.deepEqual(ids(await call("new_since", { account_id: "work", after: mark })), [], "booting does not read the other accounts");
  await reconcilePrivate(hub);
  const relisted = await call("new_since", { account_id: "work", after: mark });
  assert.deepEqual(relisted.structuredContent.messages.map((m) => [m.message_id, m.text]), [[id, "kept words"]]);
  await work.svc.stop();
});

test("a new_since call writes nothing: it prunes no removal and reconciles no tag", async (t) => {
  const personal = account();
  const work = account();
  const { call, hub } = linkedTools(personal, work);
  const doomed = work.arrive(ANA, "temporary");
  work.svc.db.messages.setExpiry(doomed, Date.now() + MINUTE);
  await work.svc.db.messages.clearChat(ANA, Date.now() + MINUTE);
  const removedAt = work.svc.db.connection.get("SELECT max(at) AS at FROM expired_removals").at;
  work.arrive(DAN, "public");
  // A removal past its 90 days and a tag nobody reconciled: the two things a read used to settle.
  t.mock.method(work.svc.db.connection, "now", () => removedAt + 91 * 86400000);
  personal.svc.db.identity.updateFields(DAN, { addTags: ["private"] });
  const changes = () => work.svc.db.connection.get("SELECT total_changes() AS n").n;
  const removals = () => work.svc.db.connection.get("SELECT count(*) AS n FROM expired_removals").n;
  const before = { changes: changes(), removals: removals(), top: work.svc.db.messages.changeTop(), snapshot: work.svc.db.getMeta("change_private_others") };
  assert.equal(before.removals, 1);
  for (const after of [0, 0, before.top]) {
    const result = await call("new_since", { account_id: "work", after });
    assert.equal(result.isError, undefined);
  }
  assert.equal(changes(), before.changes, "no row changed on this connection");
  assert.deepEqual(
    { removals: removals(), top: work.svc.db.messages.changeTop(), snapshot: work.svc.db.getMeta("change_private_others") },
    { removals: before.removals, top: before.top, snapshot: before.snapshot }
  );
  // The expiry sweep and the tag write do them.
  await work.svc.db.messages.expireDue();
  assert.equal(removals(), 0);
  await reconcilePrivate(hub);
  assert.ok(work.svc.db.messages.changeTop() > before.top);
});

test("an expiry physically removed before polling is listed once, with mixed pages bounded by top", async () => {
  const { svc, call, arrive } = account();
  const doomed = arrive(ANA, "words to forget");
  const mark = (await call("new_since", {})).structuredContent.through;
  const first = arrive(DAN, "first live row");
  svc.db.messages.setExpiry(doomed, Date.now() - 1000);
  await svc.db.messages.expireDue();
  // The ordinary expiry sweep keeps a tombstone; clearing physically removes it.
  await svc.db.messages.clearChat(ANA, Date.now());
  assert.equal(svc.db.messages.get(doomed, { includeHidden: true }), null);
  const fixedTop = svc.db.messages.changeTop();
  const last = arrive(DAN, "last live row");
  const bounded = svc.db.messages.changedSince(mark, fixedTop, 10);
  assert.equal(bounded.length, 2, "the later message lies outside the fixed window");
  const pages = [];
  let after = mark;
  for (let n = 0; n < 3; n++) {
    const page = (await call("new_since", { after, limit: 1 })).structuredContent;
    assert.equal(page.count, 1);
    assert.equal(page.after, after);
    assert.equal(page.more, n < 2);
    assert.equal(page.top, svc.db.messages.changeTop());
    if (page.more) assert.ok(page.through < page.top);
    else assert.equal(page.through, page.top);
    pages.push(page.messages[0]);
    after = page.through;
  }
  assert.equal(pages[0].message_id, first);
  assert.deepEqual(pages[1], { key: "false_M1", chat_id: ANA, expired: true });
  assert.equal(pages[2].message_id, last);
  assert.deepEqual((await call("new_since", { after })).structuredContent.messages, []);
});

test("folding an expiring duplicate does not tell the consumer to forget the surviving message", async () => {
  const { svc, call, arrive } = account();
  const lid = "123456789012345@lid";
  const phoneCopy = arrive(ANA, "still live", { key: "SAME" });
  const lidCopy = arrive(lid, "still live", { key: "SAME" });
  const deadline = Date.now() + MINUTE;
  svc.db.messages.setExpiry(phoneCopy, deadline);
  svc.db.messages.setExpiry(lidCopy, deadline);
  const mark = (await call("new_since", {})).structuredContent.through;
  await svc.db.learnLidPhone(lid, ANA);
  assert.equal(svc.db.messages.get(phoneCopy).text, "still live");
  const page = (await call("new_since", { after: mark })).structuredContent;
  assert.ok(page.messages.every((row) => row.expired !== true), "the duplicate's removal cannot erase its live twin");
  assert.equal(page.through, page.top);
  const all = (await call("new_since", {})).structuredContent.messages;
  assert.deepEqual(all.map((row) => [row.key, row.text, row.expired]), [["false_SAME", "still live", undefined]]);
});

for (const retention of [false, true]) {
  test(`new_since observes disappearing deadlines with retention ${retention ? "on" : "off"}`, async (t) => {
    const { svc, sock, call, event } = account({ config: { retention } });
    const start = Math.floor(Date.now() / 1000) * 1000;
    let now = start;
    t.mock.method(svc.db.connection, "now", () => now);
    const raw = { ...event(ANA, "temporary", { at: start }), ephemeralStartTimestamp: start / 1000, ephemeralDuration: 60 };
    sock.ev.emit("messages.upsert", { type: "notify", messages: [raw] });
    const first = (await call("new_since", {})).structuredContent;
    assert.equal(Date.parse(first.messages[0].expires_at), start + 60_000);
    assert.equal(svc.db.connection.get("SELECT observed_expires_at FROM messages").observed_expires_at, start + 60_000);
    const stored = svc.db.messages.get(`false_${ANA}_M1`);
    assert.equal(stored.expiresAt, retention ? start + 60_000 : null, "retention enforcement stays separate");
    sock.ev.emit("messages.update", [{ key: raw.key, update: { ephemeralDuration: 30 } }]);
    const changed = (await call("new_since", { after: first.through })).structuredContent;
    assert.equal(Date.parse(changed.messages[0]?.expires_at), start + 30_000);
    sock.ev.emit("messages.update", [{ key: raw.key, update: { ephemeralDuration: 30 } }]);
    assert.deepEqual((await call("new_since", { after: changed.through })).structuredContent.messages, []);
    now = start + 30_000;
    const full = (await call("new_since", {})).structuredContent.messages;
    if (retention) assert.deepEqual(full, [{ key: "false_M1", chat_id: ANA, expired: true }]);
    else {
      // Without retention nothing is removed, so a fresh sync and an incremental one agree on the words.
      assert.deepEqual([full[0]?.text, Date.parse(full[0]?.expires_at)], ["temporary", start + 30_000]);
      assert.deepEqual((await call("new_since", { after: changed.through })).structuredContent.messages, []);
    }
    assert.equal(svc.db.messages.get(`false_${ANA}_M1`) !== null, !retention, "ordinary reads still follow retention");
    await svc.db.messages.clearChat(ANA, now);
    assert.deepEqual((await call("new_since", { after: changed.through })).structuredContent.messages, [{ key: "false_M1", chat_id: ANA, expired: true }]);
  });
}

test("new_since refuses a cursor older than pruned expiry removals and allows a full restart", async (t) => {
  const { svc, call, arrive } = account();
  const id = arrive(ANA, "temporary");
  const first = (await call("new_since", {})).structuredContent;
  svc.db.messages.setExpiry(id, Date.now() + MINUTE);
  await svc.db.messages.clearChat(ANA, Date.now() + MINUTE);
  const removal = (await call("new_since", { after: first.through })).structuredContent;
  const removedAt = svc.db.connection.get("SELECT max(at) AS at FROM expired_removals").at;
  t.mock.method(svc.db.connection, "now", () => removedAt + 91 * 86400000);
  assert.equal((await call("new_since", { after: first.through })).isError, undefined, "a read does not prune: the record is still there");
  await svc.db.messages.expireDue();
  const refused = await call("new_since", { after: first.through });
  assert.equal(refused.isError, true);
  const error = JSON.parse(refused.content[0].text);
  assert.equal(error.error, "CURSOR_EXPIRED");
  assert.match(error.message, /cursor predates pruned removal records/i);
  assert.match(error.fix, /after.*0/);
  assert.equal(svc.db.getMeta("expired_removals_pruned_through"), String(removal.through));
  const boundary = await call("new_since", { after: removal.through });
  assert.deepEqual(boundary.structuredContent.messages, []);
  const restarted = await call("new_since", { after: 0 });
  assert.equal(restarted.isError, undefined);
});

test("a removal record past its 90 days is pruned when storage boots, with retention off and no expiry pending", async (t) => {
  const { svc, arrive } = account();
  const id = arrive(ANA, "temporary");
  svc.db.messages.setExpiry(id, Date.now() + MINUTE);
  await svc.db.messages.clearChat(ANA, Date.now() + MINUTE);
  const removedAt = svc.db.connection.get("SELECT max(at) AS at FROM expired_removals").at;
  const records = () => svc.db.connection.get("SELECT count(*) AS n FROM expired_removals").n;
  assert.equal(records(), 1);
  assert.equal(svc.db.messages.nextExpiry(), null, "no sweep would run");
  t.mock.method(svc.db.connection, "now", () => removedAt + 91 * 86400000);
  svc.storage.storageBoot = null;
  await svc.bootStorage();
  assert.equal(records(), 0);
  assert.ok(Number(svc.db.getMeta("expired_removals_pruned_through")) > 0);
});

test("new_since refuses if removal records are pruned while it learns identities", async (t) => {
  const { svc, call, arrive } = account();
  const id = arrive(ANA, "temporary");
  const mark = (await call("new_since", {})).structuredContent.through;
  svc.db.messages.setExpiry(id, Date.now() + MINUTE);
  await svc.db.messages.clearChat(ANA, Date.now() + MINUTE);
  const learn = svc.identity.learnLidPhones.bind(svc.identity);
  const removedAt = svc.db.connection.get("SELECT max(at) AS at FROM expired_removals").at;
  t.mock.method(svc.identity, "learnLidPhones", async (jids) => {
    t.mock.method(svc.db.connection, "now", () => removedAt + 91 * 86400000);
    await svc.db.messages.pruneExpiredRemovals();
    return learn(jids);
  });
  const result = await call("new_since", { after: mark });
  assert.equal(result.isError, true, "cannot advance a cursor over a removal pruned during the call");
  assert.equal(JSON.parse(result.content[0].text).error, "CURSOR_EXPIRED");
});

test("new_since carries a location row's coordinates at full precision, with name and address only when present", async () => {
  const { svc, call, tools, arrive } = account();
  const place = arrive(ANA, { locationMessage: { degreesLatitude: 25.197197123, degreesLongitude: 55.274376987, name: "Café Test", address: "1 Example Road" } });
  const pin = arrive(ANA, { locationMessage: { degreesLatitude: -33.8567844, degreesLongitude: 151.213108 } });
  const blank = arrive(ANA, { locationMessage: { degreesLatitude: 10.123456, degreesLongitude: 20.654321, name: "  ", address: "" } });
  const live = arrive(ANA, { liveLocationMessage: { degreesLatitude: 1.23456789, degreesLongitude: 2.3456789, caption: "on my way" } });
  const text = arrive(ANA, "salut");
  const bad = arrive(ANA, { locationMessage: { degreesLatitude: 91, degreesLongitude: 10 } });
  const stored = (keyId) => {
    svc.db.messages.upsert({ chatJid: ANA, keyId, fromMe: false, ts: Date.now() - MINUTE, type: "location", text: "[location] Old", transcript: null, raw: null });
    return `false_${ANA}_${keyId}`;
  };
  const historical = stored("H1");
  const rows = (await call("new_since", {})).structuredContent.messages;
  const by = new Map(rows.map((row) => [row.message_id, row]));
  assert.deepEqual(by.get(place).location, { latitude: 25.197197123, longitude: 55.274376987, live: false, name: "Café Test", address: "1 Example Road" });
  assert.match(by.get(place).text, /^\[location\] /, "text is unchanged");
  assert.deepEqual(by.get(pin).location, { latitude: -33.8567844, longitude: 151.213108, live: false });
  assert.deepEqual(by.get(blank).location, { latitude: 10.123456, longitude: 20.654321, live: false });
  assert.deepEqual(by.get(live).location, { latitude: 1.23456789, longitude: 2.3456789, live: true });
  assert.ok(!("location" in by.get(text)));
  assert.ok(!("location" in by.get(bad)), "an out-of-range coordinate is dropped, not guessed");
  assert.ok(!("location" in by.get(historical)), "a row stored without its protobuf has no coordinates to give");
  assert.ok(tools.get("new_since").meta.outputSchema.messages.element.options[0].shape.location, "declared, not just passed through");
});

test("new_since gives no location for a private or deleted location row", async () => {
  const { svc, sock, call, arrive } = account();
  svc.db.identity.updateFields(DAN, { addTags: ["private"] });
  const secret = arrive(DAN, { locationMessage: { degreesLatitude: 25.197197123, degreesLongitude: 55.274376987, name: "Hidden" } });
  const gone = arrive(ANA, { locationMessage: { degreesLatitude: 25.197197123, degreesLongitude: 55.274376987, name: "Gone" } });
  const groupSecret = arrive(GROUP, { locationMessage: { degreesLatitude: 25.197197123, degreesLongitude: 55.274376987, name: "Hidden Group" } }, { participant: DAN });
  const mark = (await call("new_since", {})).structuredContent.through;
  sock.ev.emit("messages.update", [{ key: { remoteJid: ANA, fromMe: false, id: gone.split("_").at(-1) }, update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE } }]);
  const revoked = (await call("new_since", { after: mark })).structuredContent.messages;
  // A revoked row has its raw nulled, so this proves only the outcome, not the deletedAt guard.
  assert.deepEqual(revoked.map((m) => [m.message_id, m.deleted, "location" in m]), [[gone, true, false]]);
  const rows = (await call("new_since", {})).structuredContent.messages;
  const by = new Map(rows.map((row) => [row.message_id, row]));
  assert.equal(by.get(secret).private, true);
  assert.ok(!("location" in by.get(secret)));
  assert.ok(!JSON.stringify(by.get(secret)).includes("Hidden"));
  assert.equal(by.get(groupSecret).private, true);
  assert.ok(!("location" in by.get(groupSecret)));
  assert.ok(!JSON.stringify(by.get(groupSecret)).includes("Hidden Group"));
});
