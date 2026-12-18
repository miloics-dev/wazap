import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

export const people = {
  me: "Demo Reader",
  bike: "Nico Test",
  stage: "Ivo Test",
  school: "Cleo Test",
  studio: "Lori Test",
  home: "Sebi Test",
  market: "Ema Test",
  garden: "Dinu Test",
  bread: "Lili Test",
  mountain: "Tavi Test",
  alexWood: "Alex Dima",
  alexFlowers: "Alex Dima",
  miaSwim: "Mia Vale",
  miaPhoto: "Mia Vale",
  secret: "Una Test",
  host: "Oti Test",
};
export const crew = "Backstage club";
const file = readFileSync(new URL("../../../eval/shared/cases.jsonl", import.meta.url), "utf8");
export const fingerprint = createHash("sha256").update(file).digest("hex");
export const cases = file
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));

const dayMs = 86400000;
export function buildMessages() {
  const messages = [];
  for (const [i, c] of cases.entries()) {
    const ts = c.after
      ? messages.find((m) => m.key === c.after).ts + 60000
      : c.day
        ? Date.parse(c.day) + 12 * 3600000
        : Date.UTC(2025, 2, 1, 10) + i * 6 * 3600000;
    const photo = c.id.startsWith("ocr-") || !!c.photo;
    const other = c.foilChat ?? c.chat;
    const sender = c.sender ?? c.chat;
    // The correction follows the proposal. In other categories the foil alternates sides.
    const delta = c.day ? dayMs + 60000 : c.id.startsWith("update-") || c.lead || i % 2 ? -180000 : 180000;
    messages.push({
      key: c.id + "-foil",
      chat: other,
      sender: c.foilSender ?? (c.foilChat ? other : sender),
      ts: ts + delta,
      body: c.foil,
      photo,
    });
    if (c.lead)
      messages.push({ key: c.id + "-lead", chat: c.chat, sender: "me", ts: ts - 60000, body: c.lead, photo: false });
    messages.push({ key: c.id, chat: c.chat, sender, ts, body: c.evidence, photo });
  }
  for (const m of messages) {
    assert.ok(people[m.sender] && (m.chat === "crew" || m.sender === "me" || m.sender === m.chat), m.key);
  }
  assert.equal(new Set(messages.map((m) => m.key)).size, messages.length);
  assert.equal(new Set(messages.map((m) => m.ts)).size, messages.length);
  return messages.sort((a, b) => a.ts - b.ts);
}

// Every engine binds these same logical IDs to a (chat, native message ID)
// pair before any query is run. No ground truth comes from a search result.
export function questions(refs) {
  const output = [];
  for (const c of cases) {
    const expected = refs[c.id];
    assert.ok(expected?.chat && expected.id, c.id);
    const input = { query: c.query, limit: 10, include_context: true };
    if (c.scope) input.chat_id = expected.chat;
    if (c.fromMe) input.from = "me";
    if (c.day) {
      input.since = c.day + "T00:00:00Z";
      input.until = new Date(Date.parse(c.day) + dayMs).toISOString().replace(".000Z", "Z");
    }
    const base = { key: c.id, pair: c.pair, category: c.id.split("-")[0], input };
    if (c.probe) {
      // A semantic miss can't prove privacy. Check the same literal both ways.
      output.push({ ...base, kind: "negative" });
      output.push({ ...base, key: c.id + "-literal", kind: "negative", input: { ...input, query: c.probe } });
      output.push({
        ...base,
        key: c.id + "-control",
        kind: "control",
        expected,
        body: c.evidence,
        input: { ...input, query: c.probe, chat_id: expected.chat },
      });
    } else {
      output.push({ ...base, kind: "positive", expected, body: c.evidence });
    }
  }
  return output;
}

export function forbidden(refs) {
  return cases
    .filter((c) => c.probe)
    .map((c) => ({
      key: c.id,
      ...refs[c.id],
      canary: c.evidence.match(/[A-Za-z]+\d{4}/)[0],
    }));
}

export async function makePhoto(body) {
  const { default: sharp } = await import("sharp");
  const escaped = body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="180">
    <rect width="100%" height="100%" fill="white"/>
    <text x="24" y="106" font-size="38" font-family="sans-serif">${escaped}</text></svg>`;
  return sharp(Buffer.from(svg)).jpeg().toBuffer();
}
