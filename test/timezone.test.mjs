import test from "node:test";
import assert from "node:assert/strict";
import { parseMoment } from "../dist/search-query.js";
import { registerTools } from "../dist/tools.js";
import { WhatsAppService } from "../dist/whatsapp.js";
import { connectedService, schemaCheckedTools, textError } from "./helpers.mjs";

const timezone = "America/New_York";
const day = "2024-11-03";
const bounds = { since: day, until: day, timezone };
const chat_id = "15550000123@s.whatsapp.net";

test("MCP describes inclusive calendar dates and the IANA argument on all window tools", () => {
  const catalogue = registerTools.catalogue({ allowWrite: false, visualIndex: true, format: "text" });
  for (const name of ["read_messages", "search", "search_by_image"]) {
    const { properties } = catalogue.find((t) => t.name === name).inputSchema;
    assert.match(properties.since.description, /YYYY-MM-DD/);
    assert.match(properties.until.description, /whole day|inclusive/i);
    assert.match(properties.timezone.description, /IANA/);
  }
});

test("calendar dates span the actual day, including gaps and repeats", () => {
  for (const [date, zone, start, end] of [
    ["2024-03-10", timezone, "2024-03-10T05:00Z", "2024-03-11T04:00Z"],
    [day, timezone, "2024-11-03T04:00Z", "2024-11-04T05:00Z"],
    ["2018-11-04", "America/Sao_Paulo", "2018-11-04T03:00Z", "2018-11-05T02:00Z"],
    ["2024-03-01", "Asia/Kathmandu", "2024-02-29T18:15Z", "2024-03-01T18:15Z"],
  ]) {
    assert.equal(parseMoment(date, "since", false, zone), Date.parse(start));
    assert.equal(parseMoment(date, "until", true, zone), Date.parse(end) - 1);
  }
  assert.equal(parseMoment(day + " 01:30:07.003", "since", false, timezone), Date.parse(day + "T05:30:07.003Z"));
  assert.equal(parseMoment(day + "T01:30:07.003-05:00", "until", true, timezone), Date.parse(day + "T06:30:07.003Z"));
  assert.throws(() => parseMoment("2024-03-10T02:30", "since", false, timezone), /skip/);
  assert.throws(() => parseMoment("2011-12-30", "since", false, "Pacific/Apia"));
});

function setup(t, format = "full") {
  const { svc } = connectedService(WhatsAppService, { prefix: "window-iana-", id: "15550000111@s.whatsapp.net", name: "Owner" });
  t.after(() => svc.stop());
  const times = ["03:59:59", "04:00:00", "05:30:07", "06:30:07", "06:31:00", "28:59:59", "29:00:00"];
  for (const [i, time] of times.entries()) {
    const [h, m, s] = time.split(":").map(Number);
    svc.db.messages.upsert({ chatJid: chat_id, keyId: "M" + i, ts: Date.UTC(2024, 10, 3, h, m, s), type: "text", fromMe: false, text: i === 4 ? "nearby" : "harbor " + i });
  }
  return { svc, ...schemaCheckedTools(svc, { allowWrite: false, format, legacyReads: true }) };
}

test("read and search agree on both edges, print both repeated hours and convert context", async (t) => {
  const { call } = setup(t);
  const read = await call("read_messages", { chat_id, ...bounds });
  assert.equal(read.structuredContent.since, day + "T00:00:00-04:00");
  assert.equal(read.structuredContent.until, day + "T23:59:59-05:00");
  assert.deepEqual(read.structuredContent.messages.map((m) => m.text), ["harbor 1", "harbor 2", "harbor 3", "nearby", "harbor 5"]);
  const search = await call("search", { query: "harbor", match: "words", ...bounds });
  assert.deepEqual(search.structuredContent.messages.map((m) => m.text), ["harbor 5", "harbor 3", "harbor 2", "harbor 1"]);
  assert.equal(search.structuredContent.coverage.newest_at, day + "T23:59:59-05:00");
  assert.doesNotMatch(search.content[0].text, /2024-11-04/);
  assert.match(search.content[0].text, /2024-11-03T01:31:00-05:00.*nearby/);
  for (const result of [read, search]) {
    for (const stamp of [day + "T01:30:07-04:00", day + "T01:30:07-05:00"]) {
      assert.ok(result.content[0].text.includes(stamp));
      assert.ok(result.structuredContent.messages.some((m) => m.timestamp === stamp));
    }
    assert.doesNotMatch(JSON.stringify(result), /harbor [06]/);
  }
  const text = setup(t, "text");
  const after = await text.call("read_messages", { chat_id, after: day + "T01:30:07-05:00", until: day, timezone });
  assert.match(after.content[0].text, /2024-11-03T01:30:07-05:00/);
  assert.doesNotMatch(after.content[0].text, /harbor [126]/);
  assert.equal(after.structuredContent, undefined);
});

test("invalid zones, dates and reversed ranges do not silently widen reads", async (t) => {
  const { call } = setup(t);
  for (const [name, params] of [["read_messages", { chat_id }], ["search", { query: "harbor" }]]) {
    for (const args of [{ timezone: "Wrong/City" }, { timezone: "+03:00" }, { since: "2024-02-31", timezone }, { until: "2024-02-31" }, { since: "2024-11-04", until: day, timezone }]) {
      assert.match(textError(await call(name, { ...params, ...args })).error, /^INVALID_(ID|TIME)$/);
    }
  }
});


test("hybrid hits and cached search_messages retain the requested zone after finalization", async (t) => {
  const { call, svc } = setup(t);
  svc.recall = async (q, chat, limit, opts) => {
    const found = await svc.searchMessages(q, chat, limit, opts);
    return { sync: found.sync, data: { index: { state: "ready", indexed: 7, pending: 0 },
      hits: found.data.map((message) => ({ message, matched: "meaning", from_index: false, score: 1, similarity: 1 })) } };
  };
  for (const name of ["search", "search_messages"]) {
    const out = await call(name, { query: "harbor", match: "hybrid", ...bounds });
    assert.equal(out.structuredContent.mode, "hybrid");
    assert.equal(out.structuredContent.count, 4);
    assert.equal(out.structuredContent.messages[0].timestamp, day + "T23:59:59-05:00");
    assert.match(out.content[0].text, /2024-11-03T01:31:00-05:00/);
  }
});
