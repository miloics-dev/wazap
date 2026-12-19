import test from "node:test";
import assert from "node:assert/strict";
import { repeatedAddress } from "../dist/investigate/event-details.js";
import { organize } from "../dist/investigate/episodes.js";

const apartment = "Dora și Otti aveau același apartament în Cedar?";
const one = "Dora\nLee Jones\nGrove Road Apt #32\nCedar\nCD1 9ZX";
const two = "OTTI\n\nLee Jones\nGrove Road Apt #32, Cedar, CD1 9ZX";
const destination = "Se repetă în martie destinația familiei Rivage de lângă Lac?";
const first = "Famille Rivage, 7 rue des Pins, 45120 Saint-Lys-lès-Lac, France";
const second = "RIVAGE\n7 rue des Pins\n45120 Saint Lys les Lac\nFrance";

function compare(q, a, b) {
  const match = repeatedAddress(q);
  assert.equal(typeof match, "function");
  return match({ text: a }, { text: b });
}
test("a named apartment comparison requires the two requested labels and a complete unit", () => {
  assert.ok(compare(apartment, one, two));
  assert.ok(compare(apartment.toLowerCase(), two, one));
  assert.ok(compare("Did Dora and Otti have the same flat in Cedar?", one, two));
  for (const other of [
    two.replace("#32", "#33"),
    two.replace("#32", "#32A"),
    two.replace("Apt #32", "32"),
    two.replace("Cedar", "Spruce"),
    two.replace("OTTI", "EVA"),
    two.replace("OTTI", "DORA"),
    two.replace("OTTI", "Not Otti"),
    two.replace("OTTI", "OTTI\n8 Birch Road\nCB1 1AE\nEva"),
    two.replace("9ZX", "2ZX"),
  ])
    assert.equal(compare(apartment, one, other), false, other);
  const house = "17 Grove Road, Cedar, CD1 9ZX";
  assert.equal(compare(apartment, "Dora\n" + house, "Otti\n" + house), false);
  assert.equal(compare(apartment.replace("Cedar", "Spruce"), one, two), false);
});

test("postal code before locality can match in an explicit destination comparison across months", () => {
  assert.ok(compare(destination, first, second));
  const hits = [first, second].map((text, i) => ({
    score: 2,
    item: {
      text,
      source: i ? "whatsapp" : "mezzenger",
      chat_id: String(i),
      message_id: String(i),
      timestamp: new Date(i * 120 * 86400000).toISOString(),
    },
  }));
  assert.equal(organize(hits, destination, [], 4).episodes[0].association, "shared_location");
  assert.equal(organize(hits, "Era aceeași cursă la destinația de lângă Lac?", [], 4).episodes.length, 2);
  assert.equal(repeatedAddress("Se repetă cursa la destinația din Lac?"), undefined);
  assert.equal(repeatedAddress("Did the same person live at that apartment?"), undefined);
});
test("conflicting French street numbers, names, towns, units and recipients stay distinct", () => {
  for (const other of [
    second.replace("7 rue", "17 rue"),
    second.replace("7 rue", "7 bis rue"),
    second.replace("Pins", "Sapins"),
    second.replace("45120", "45121"),
    second.replace("Saint", "Sainte"),
    second.replace("France", "Belgique"),
    second.replace("45120", "\n45120"),
    second.replace("RIVAGE", "NORD"),
    second.replace("7 rue", "Flat 1\n7 rue"),
    second + "\nUnit 3",
  ])
    assert.equal(compare(destination, first, other), false, other);
});
test("an explicit unit, town or recipient cannot be contradicted by both addresses", () => {
  assert.equal(compare(apartment.replace("apartament", "apartament 72"), one, two), false);
  assert.equal(compare(apartment.toLowerCase().replace("cedar", "spruce"), one, two), false);
  assert.equal(compare(apartment, one, two + "\n\nFlat 6"), false);
  assert.equal(compare(apartment, one.replace("Lee Jones", "Otti"), two), false);
  assert.equal(compare(destination, first, second.replace("RIVAGE", "Not Rivage")), false);
});

test("inline country and postal blocks keep the same locality when the last comma is absent", () => {
  assert.ok(compare(apartment, one, two.replace(", CD1", " CD1")));
});
test("a repeated trip or booking cannot open the separate postal comparison path", () => {
  for (const q of [
    "Se repetă cursa la adresa din Cedar?",
    "A repeated booking at this address?",
    "Did we travel twice to Cedar, and is this the address?",
  ])
    assert.equal(repeatedAddress(q), undefined);
  for (const q of ["Se repetă adresa din Cedar?", "Adresa din Cedar se repetă?", "Which address came up twice?"])
    assert.equal(typeof repeatedAddress(q), "function");
});
