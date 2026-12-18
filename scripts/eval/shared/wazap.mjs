// Private child process. The parent provides a new cwd, HOME and a clean env.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";
import { singletonSource } from "../../../dist/account-hub.js";
import { socketFactory } from "../../../dist/pairing.js";
import { registerTools } from "../../../dist/tools.js";
import { WhatsAppService } from "../../../dist/whatsapp.js";
import { bootedService } from "../../../test/helpers.mjs";
import { buildMessages, people, makePhoto, crew } from "./suite.mjs";

assert.ok(process.send && process.cwd() === process.env.HOME, "Use shared/run.mjs");
socketFactory.open = () => {
  throw new Error("Live socket disabled");
};
const contacts = Object.entries(people).map(([key, name], i) => ({
  key,
  name,
  id: `15550100${100 + i}@s.whatsapp.net`,
}));
const jid = Object.fromEntries(contacts.map((c) => [c.key, c.id]));
jid.crew = "120363000000000001@g.us";
const { svc, sock } = await bootedService(WhatsAppService, {
  id: jid.me,
  name: people.me,
  prefix: "fixture-",
  config: { persistHistory: true, ocr: "off", share: false },
});
const messages = buildMessages();
sock.ev.emit(
  "contacts.upsert",
  contacts.slice(1).map(({ id, name }) => ({ id, name }))
);
sock.ev.emit(
  "chats.upsert",
  [...new Set(messages.map((m) => m.chat))].map((chat) => ({
    id: jid[chat],
    name: chat === "crew" ? crew : people[chat],
    conversationTimestamp: messages.findLast((m) => m.chat === chat).ts / 1000,
  }))
);

const refs = {};
const history = [];
for (const m of messages) {
  const chat = jid[m.chat];
  const fromMe = m.sender === "me";
  const id = createHash("sha256").update(m.key).digest("hex").slice(0, 20).toUpperCase();
  refs[m.key] = { chat, id: `${fromMe}_${chat}_${id}` };
  const image = m.photo ? await makePhoto(m.body) : null;
  history.push({
    key: { remoteJid: chat, fromMe, id, ...(m.chat === "crew" ? { participant: jid[m.sender] } : {}) },
    messageTimestamp: m.ts / 1000,
    message: image
      ? { imageMessage: { mimetype: "image/jpeg", fileLength: image.length, jpegThumbnail: image } }
      : { conversation: m.body },
  });
}
sock.ev.emit("messages.upsert", { type: "append", messages: history });
await svc.storageIdle();
await svc.updateContactDetails(jid.secret, { addTags: ["private"], fields: {} });
for (const m of messages) {
  const { id } = refs[m.key];
  const saved = svc.db.messages.get(id);
  assert.ok(saved, m.key);
  if (m.photo) {
    assert.equal(saved.type, "image");
    assert.ok(svc.db.messages.setOcrText(id, m.body), m.key);
  } else assert.equal(saved.text, m.body, m.key);
}
svc.recallIndex.embedFeed?.kick();
await svc.recallIdle();
const status = svc.recallIndex.recallStatus();
if (process.env.WAZAP_EMBED_URL) {
  assert.equal(status.indexed, messages.length, `Incomplete bge-m3 index: ${JSON.stringify(status)}`);
}
const tools = new Map();
registerTools({ registerTool: (name, meta, handler) => tools.set(name, { meta, handler }) }, singletonSource(svc), {
  allowWrite: false,
});
const { meta, handler } = tools.get("search");
const schema = z.object(meta.inputSchema);
process.on("message", async ({ seq, input }) => {
  if (!input) {
    await svc.stop();
    process.exit(0);
  }
  try {
    const result = await handler(schema.parse(input));
    process.send({ seq, result });
  } catch (error) {
    process.send({ seq, error: error.message });
  }
});
process.send({ seq: 0, result: { refs, indexed: status.indexed, model: process.env.WAZAP_EMBED_MODEL ?? "off" } });
