import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildMessages, people, makePhoto, crew } from "./suite.mjs";

async function writeArchive(dir, messages) {
  for (const [chat, rows] of Object.entries(Object.groupBy(messages, (m) => m.chat))) {
    const path = "inbox/" + chat;
    const folder = join(dir, "messages", path);
    mkdirSync(folder, { recursive: true });
    const names = chat === "crew" ? ["me", "host", "secret"] : ["me", chat];
    const thread = {
      title: chat === "crew" ? crew : people[chat],
      participants: names.map((key) => ({ name: people[key] })),
      thread_path: path,
      messages: [],
    };
    for (const m of rows.reverse()) {
      const message = { sender_name: people[m.sender], timestamp_ms: m.ts };
      if (m.photo) {
        const name = m.key + ".jpg";
        writeFileSync(join(folder, name), await makePhoto(m.body));
        message.photos = [{ uri: `messages/${path}/${name}` }];
      } else message.content = m.body;
      thread.messages.push(message);
    }
    writeFileSync(join(folder, "message_1.json"), JSON.stringify(thread));
  }
}

// Import generates native IDs. Only seed fields the export format lacks,
// before any serving or embedding starts, in this newly created DB.
function seed(dbPath, messages) {
  const db = new DatabaseSync(dbPath);
  const refs = {};
  try {
    const lookup = db.prepare("SELECT chat_id,id,kind,sender_id,text,from_me FROM messages WHERE ts=?");
    const ocr = db.prepare(
      "INSERT INTO message_media_text(chat_id,message_id,kind,text,text_folded,updated_ms) VALUES(?,?,'ocr',?,?,?)"
    );
    const secret = db.prepare("SELECT id FROM contacts WHERE name=?").get(people.secret);
    db.prepare("INSERT INTO contact_tags(contact_id,tag,source,created_at) VALUES(?,'private','manual',?)").run(
      secret.id,
      messages[0].ts
    );
    assert.equal(db.prepare("SELECT count(*) n FROM messages").get().n, messages.length);
    for (const m of messages) {
      const row = lookup.get(m.ts);
      assert.equal(row?.chat_id, "fb:inbox/" + m.chat, m.key);
      assert.equal(!!row.from_me, m.sender === "me", m.key);
      if (m.sender === "secret") assert.equal(row.sender_id, secret.id, m.key);
      refs[m.key] = { chat: row.chat_id, id: row.id };
      if (m.photo) {
        assert.equal(row.kind, "photo", m.key);
        const folded = m.body.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
        ocr.run(row.chat_id, row.id, m.body, folded, m.ts);
      } else assert.equal(row.text, m.body, m.key);
    }
    return refs;
  } finally {
    db.close();
  }
}

export async function mezzenger({ root, env, binary, bge, timeout }) {
  const dbPath = join(root, "archive.sqlite");
  const dir = join(root, "export");
  const messages = buildMessages();
  await writeArchive(dir, messages);
  execFileSync(binary, ["import", "-db", dbPath, "-dir", dir, "-me", people.me], { cwd: root, env, timeout: 60000 });
  const refs = seed(dbPath, messages);
  const client = new Client({ name: "shared-evaluation", version: "1" });
  const transport = new StdioClientTransport({
    command: binary,
    args: ["serve", "-archive-only", "-db", dbPath],
    cwd: root,
    env: {
      ...env,
      MEZZENGER_ANSWER_FORMAT: "full",
      ...(bge ? { MEZZENGER_EMBED_URL: bge + "/v1/embeddings", MEZZENGER_EMBED_MODEL: "bge-m3" } : {}),
    },
  });
  const call = (input, ms) => client.callTool({ name: "search", arguments: input }, undefined, { timeout: ms });
  try {
    await client.connect(transport);
    // Warm up the default hash index, or wait for the background neural index.
    const deadline = Date.now() + 120000;
    let info;
    for (;;) {
      const answer = await call(
        { query: "warmup indexing readiness", match: "hybrid", limit: 1, include_context: false },
        30000
      );
      if (answer.isError) throw new Error(answer.content[0].text);
      info = answer.structuredContent;
      assert.ok(
        info?.model?.startsWith(bge ? "http:bge-m3@" : "local-hash"),
        "Check the Mezzenger binary, search mode and embedding server"
      );
      if (info.indexed === messages.length && !info.pending) break;
      if (Date.now() > deadline) throw new Error(`Incomplete Mezzenger index: ${info.indexed}/${messages.length}`);
      await sleep(500);
    }
    return {
      refs,
      model: info.model,
      indexed: info.indexed,
      search: (input) => call(input, timeout),
      close: () => client.close(),
    };
  } catch (error) {
    await client.close();
    throw error;
  }
}
