import test from "node:test";
import assert from "node:assert/strict";
import { recallFamily } from "../dist/investigate/vocabulary.js";
import { family } from "../dist/search-vocabulary.js";

test("investigate uses a stable concept per inflection and tries English first", () => {
  for (const [word, english, ...aliases] of [
    ["pașaportul", "passport", "pasapoarte", "passeport"],
    ["actele", "paperwork", "documents", "doc", "documentelor"],
    ["ȘOFERII", "driver", "sofer", "drivers", "chauffeur"],
    ["frâne", "brakes", "frana", "brake"],
    ["banii", "money", "banilor", "bani"],
    ["pozele", "photo", "poza", "pictures", "pics", "fotografie"],
    ["taxei", "fee", "fees"],
  ]) {
    const forms = recallFamily(word);
    assert.equal(forms?.[1], english);
    for (const term of [word, english, ...aliases]) assert.equal(recallFamily(term), forms, term);
  }
});

test("investigate extends base forms locally and leaves shared vocabulary intact", () => {
  const base = family("poză");
  assert.ok(base);
  assert.notEqual(recallFamily("pics"), base);
  assert.equal(base.includes("pics"), false);
  assert.equal(family("pics"), undefined);
  assert.equal(recallFamily("tahograf"), family("tahograf"));
  assert.equal(recallFamily("fotografiilor"), recallFamily("pics"));
});

test("a shared stem or related subject is not sufficient to merge concepts", () => {
  assert.notEqual(recallFamily("adoptatori"), recallFamily("adopția"));
  assert.notEqual(recallFamily("parcare"), recallFamily("lăsat"));
  assert.notEqual(recallFamily("numerar"), recallFamily("număr"));
  assert.equal(recallFamily("passportXYZ"), undefined);
  assert.equal(recallFamily("DL9714"), undefined);
});

test("suggestions inherited from an ambiguous family round-trip to the same concept", () => {
  for (const word of ["parcare", "lăsat", "întâlnire", "aprobare", "document"]) {
    const forms = recallFamily(word);
    for (const form of forms) assert.equal(recallFamily(form), forms, form);
  }
});
