import test from "node:test";
import assert from "node:assert/strict";
import { investigate } from "../dist/investigate/engine.js";
import { plan, relevance } from "../dist/investigate/plan.js";

const timestamp = "2025-01-03T13:00:00Z";
const msg = (id, text, chat = "111@lid") => ({ message_id: id, text, chat_id: chat, timestamp });
const result = (messages) => ({ account_id: "example", messages });

test("secondary spellings may corroborate an admitted chat, never open another", async () => {
  for (const [query, base] of [
    ["Ce scria în email-ul acela?", "email"],
    ["Ce scria în oferta Marinei?", "marina"],
    ["Unde s-a stabilit prețul de 4.500 de euro?", "4500"],
  ]) {
    const calls = [];
    const seen = await investigate({ query, sources: ["whatsapp"] }, async (_, name, args) => {
      if (name === "find_contact") return { account_id: "example", status: "not_found" };
      calls.push(args.query);
      if (args.query === query) return result([msg("first", "first")]);
      if (args.query === base) return result([msg("yes", base), msg("other", base, "222@lid")]);
      return result([]);
    });
    assert.ok(calls.includes(base), base);
    assert.deepEqual(seen.timeline.map((x) => x.message_id).sort(), ["first", "yes"]);
  }
});
test("platform framing, short names and numbers survive within the keyword budget", () => {
  const p = plan("Ce spunea pe WhatsApp Di despre cele 375 de bilete și ce cost apărea pe Messenger?");
  assert.ok(p.originals.includes("Di") && p.originals.includes("375"));
  assert.ok(!p.originals.includes("WhatsApp") && !p.originals.includes("Messenger"));
  assert.ok(p.originals.length <= 7);
  assert.deepEqual(plan('"bilet pentru Di"').originals, ["bilet pentru Di"]);
  assert.equal(relevance("Poza actelor și prețul de 4.500")("photo picture paperwork 4500").size, 3);
  assert.equal(relevance("Programul Marinei")("Marina schedule").size, 2);
});
test("a crowded source leaves room for strong primary hits in both archives", async () => {
  const q = "stoc inventar";
  const r = await investigate({ query: q, limit: 12 }, async (s, _name, args) => {
    const rows =
      args.query === q
        ? Array.from({ length: 14 }, (_, i) => msg(String(i), "stoc inventar", String(100 + i) + "@lid"))
        : [];
    return s === "whatsapp"
      ? result(rows)
      : {
          matches:
            args.query === q ? [{ chat_id: "m", chat_kind: "individual", message: msg("rare", "inventar", "m") }] : [],
        };
  });
  assert.ok(r.timeline.some((x) => x.message_id === "rare"));
  assert.equal(r.timeline.length, 12);
  assert.ok(r.calls <= 18);
});

test("lowercase voice contact revokes even outgoing evidence before expansions", async () => {
  const calls = [];
  const r = await investigate(
    { query: "Ce mi-a zis mirabela despre tren?", sources: ["whatsapp"] },
    async (_, name, args) => {
      calls.push(args.query ?? args.name);
      if (name === "find_contact")
        return {
          account_id: "example",
          status: "resolved",
          contact: { kind: "person", chat_id: "111@lid", tags: ["#no-catchup"] },
        };
      return result([msg("redact", "mirabela tren ZX-333")]);
    }
  );
  assert.ok(calls.includes("mirabela"));
  assert.equal(r.timeline.length, 0);
  assert.ok(!calls.includes("ZX-333"));
});
test("an explicit choice of months retains both named options", () => {
  const p = plan("În ce lună era transportul, aprilie sau august?");
  assert.ok(p.originals.includes("aprilie") && p.originals.includes("august"));
});
test("new vocabulary must not suppress the existing nickname lookup", () => {
  for (const word of ["Cip", "Chip", "Doc"]) assert.equal(plan("Ce mi-a zis " + word + " despre tren?").name, word);
});
