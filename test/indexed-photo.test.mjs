import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WhatsAppService } from "../dist/whatsapp.js";
import { registerTools } from "../dist/tools.js";
import { asToolSource, connectedService, schemaCheckedTools, textError } from "./helpers.mjs";

const source = "15550000100@s.whatsapp.net";
const peer = "15550000101@s.whatsapp.net";
const hidden = "15550000102@s.whatsapp.net";
const muted = "15550000103@s.whatsapp.net";
const opts = { allowWrite: false, visualIndex: true, allowLocalFiles: false };
const window = { timezone: "America/New_York", since: "2024-11-03", until: "2024-11-03" };

function setup(t) {
  const { svc } = connectedService(WhatsAppService, {
    prefix: "indexed-photo-",
    id: "15550000999@s.whatsapp.net",
    name: "Owner",
    config: { persistHistory: true, visualIndex: "local" },
  });
  t.after(() => svc.stop());
  for (const jid of [source, peer, hidden, muted]) svc.db.identity.upsertContact({ jid, listed: true, name: "Fixture" });
  svc.db.identity.updateFields(hidden, { addTags: ["private"] });
  svc.db.identity.updateFields(muted, { addTags: ["no-catchup"] });
  const put = (chatJid, keyId, stamp = "2024-11-03T05:30:00Z") => {
    svc.db.messages.upsert({ chatJid, keyId, ts: Date.parse(stamp), type: "image", fromMe: false, text: keyId });
    const sid = "false_" + chatJid + "_" + keyId;
    assert.ok(svc.db.visual.put({
      sid, model: "fixture", sourceKind: "preview", sourceHash: "fixture", dhash: "aabbccddeeff0011",
      dims: 4, fullVec: Int8Array.from([127, 0, 3, 5]),
    }));
    return sid;
  };
  const id = put(source, "REF");
  put(peer, "COPY", "2024-11-03T06:30:00Z");
  put(peer, "TOMORROW", "2024-11-04T05:00:00Z");
  svc.db.messages.upsert({ chatJid: peer, keyId: "neighbor", ts: Date.parse("2024-11-03T06:29:00Z"), type: "text", fromMe: false, text: "neighbor" });
  const privateId = put(hidden, "HIDDEN");
  const mutedId = put(muted, "MUTED");
  svc.visualQueryRunner = () => assert.fail("indexed lookup must never extract or open a photo");
  return { svc, id, privateId, mutedId, ...schemaCheckedTools(svc, opts) };
}

test("visual capability reflects registration and remote catalogue, separately from indexed counts", async (t) => {
  const { svc, call, id } = setup(t);
  const remote = registerTools.catalogue(opts).find((tool) => tool.name === "search_by_image");
  assert.ok(remote.inputSchema.properties.message_id);
  assert.equal(remote.inputSchema.properties.file_path, undefined);
  const status = (await call("get_status")).structuredContent;
  assert.equal(status.capabilities.search_by_image.registered, true);
  assert.deepEqual(status.capabilities.search_by_image.inputs, ["message_id", "data_base64"]);
  assert.match(status.capabilities.search_by_image.hint, /image:<message_id>/);
  const off = schemaCheckedTools(svc, { allowWrite: false });
  const inactive = (await off.call("get_status")).structuredContent;
  assert.ok(inactive.visual.indexed > 0);
  assert.equal(inactive.capabilities.search_by_image.registered, false);
  assert.equal(textError(await off.call("search", { query: "image:" + id })).error, "INVALID_ID");
});

test("indexed and compatible image search preserve filters, limits and zoned context without reading files", async (t) => {
  const { call, id } = setup(t);
  for (const [tool, arg] of [["search_by_image", { message_id: id }], ["search", { query: "image:" + id }]]) {
    const response = await call(tool, { ...arg, ...window });
    assert.ok(!response.isError, response.content[0].text);
    const data = response.structuredContent;
    assert.equal(data.mode, tool === "search" ? "image" : "auto");
    assert.deepEqual(data.messages.map((m) => m.text), ["COPY"]);
    assert.equal(data.messages[0].timestamp, "2024-11-03T01:30:00-05:00");
    assert.equal(data.messages[0].match_kind, "exact");
    assert.ok(data.contexts[0].messages.some((m) => m.timestamp === "2024-11-03T01:29:00-05:00"));
    assert.doesNotMatch(JSON.stringify(response), /TOMORROW|HIDDEN|MUTED/);
    assert.equal((await call(tool, { ...arg, from: "me" })).structuredContent.count, 0);
    const scoped = (await call(tool, { ...arg, chat_id: peer, limit: 1, include_context: false })).structuredContent;
    assert.equal(scoped.count, 1);
    assert.equal(scoped.contexts, undefined);
  }
  assert.equal((await call("search", { query: "image:" + id, match: "words" })).structuredContent.mode, "words");
  assert.equal(textError(await call("search_by_image", { message_id: id, file_path: "/fixture" })).error, "MEDIA_ACCESS_DENIED");
  assert.equal(textError(await call("search_by_image", { message_id: id, data_base64: "ABC" })).error, "INVALID_ID");
  for (const bad of [{ cursor: "abcde" }, { limit: 31 }, { match: "hybrid" }]) {
    assert.equal(textError(await call("search", { query: "image:" + id, ...bad })).error, "INVALID_ID");
  }
});

test("a photo caption with a Maps link survives the final visibility check on both image routes", async (t) => {
  const { call, id, svc } = setup(t);
  const text = "Meet here https://maps.google.com/?q=Riverside";
  svc.db.messages.upsert({
    chatJid: peer, keyId: "COPY", ts: Date.parse("2024-11-03T06:30:00Z"),
    type: "image", fromMe: false, text, editedAt: Date.now(),
  });
  for (const [tool, arg] of [["search_by_image", { message_id: id }], ["search", { query: "image:" + id }]]) {
    const result = await call(tool, { ...arg, ...window });
    assert.deepEqual(result.structuredContent.messages.map((m) => m.text), [text]);
    assert.match(result.structuredContent.messages[0].map_text, /Riverside/);
  }
});

test("private, muted and deleted query photos fail like unknown photos outside an explicit source chat", async (t) => {
  const { call, id, privateId, mutedId, svc } = setup(t);
  svc.db.messages.delete(id, Date.now());
  const missing = textError(await call("search_by_image", { message_id: id + "UNKNOWN" }));
  assert.equal(missing.error, "INVALID_ID");
  for (const message_id of [privateId, mutedId, id]) {
    for (const scope of [{}, { chat_id: peer }, { from: peer }]) {
      assert.deepEqual(textError(await call("search_by_image", { message_id, ...scope })), missing);
      assert.deepEqual(textError(await call("search", { query: "image:" + message_id, ...scope })), missing);
    }
  }
  const visible = await call("search_by_image", { message_id: privateId, chat_id: [hidden, peer] });
  assert.equal(visible.structuredContent.count, 2);
});

test("a query or hit hidden during a metadata read is omitted before rendering", async (t) => {
  const { svc, call, id } = setup(t);
  const search = svc.searchByImage.bind(svc);
  let target = peer;
  svc.searchByImage = async (...args) => {
    const result = await search(...args);
    svc.db.identity.updateFields(target, { addTags: ["private"] });
    return result;
  };
  const out = await call("search_by_image", { message_id: id });
  assert.equal(out.structuredContent.count, 0);
  assert.doesNotMatch(JSON.stringify(out), /COPY|TOMORROW|neighbor/);
  target = source;
  assert.equal(textError(await call("search_by_image", { message_id: id })).error, "INVALID_ID");
});


test("a remote text MCP client lists the active tool and can use either route", async (t) => {
  const { svc, id } = setup(t);
  const server = new McpServer({ name: "test", version: "1" });
  registerTools(server, asToolSource(svc), { ...opts, legacyReads: true, format: "text" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "codex", version: "1" });
  t.after(() => client.close());
  await server.connect(a);
  await client.connect(b);
  const tool = (await client.listTools()).tools.find((entry) => entry.name === "search_by_image");
  assert.ok(tool.inputSchema.properties.message_id);
  assert.equal(tool.inputSchema.properties.file_path, undefined);
  assert.equal(tool.outputSchema, undefined);
  const status = await client.callTool({ name: "get_status", arguments: {} });
  assert.match(status.content[0].text, /search_by_image registered.*image:<message_id>/);
  for (const [name, arg] of [["search_by_image", { message_id: id }], ["search", { query: "image:" + id }]]) {
    const res = await client.callTool({ name, arguments: { ...window, ...arg } });
    assert.ok(!res.isError, res.content[0].text);
    assert.equal(res.structuredContent, undefined);
    assert.match(res.content[0].text, /COPY/);
    assert.doesNotMatch(res.content[0].text, /HIDDEN|MUTED|TOMORROW/);
  }
  const denied = await client.callTool({ name: "search_by_image", arguments: { file_path: "/fixture" } });
  assert.ok(denied.isError);
  assert.match(denied.content[0].text, /MEDIA_ACCESS_DENIED/);
});
