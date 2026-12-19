import test from "node:test";
import assert from "node:assert/strict";
import { repeatedAddress } from "../dist/investigate/event-details.js";
import { organize } from "../dist/investigate/episodes.js";

const query = "Se repetă adresa de pe Rowan Road din East Meadow în rezervarea pentru Pip?";
const inline = "42 Rowan Road, East Meadow, EM1 2AZ";
const single = "Adresă: " + inline;
const entry = "42 Rowan Road\nEast Meadow\nCounty Maple\nEM1 2AZ";
const list = "5 Other Road\nHilltop\nHT1 9XX\n\nPIP\nDestination is\nSam\n" + entry + "\nTel: 123";
const compare = repeatedAddress(query);

test("a labelled destination can repeat within a booking list, with an optional county", () => {
  for (const [left, right] of [
    [single, list],
    [list, single],
  ]) {
    const hits = [left, right].map((text, i) => ({
      score: 1,
      item: {
        text,
        source: i ? "whatsapp" : "mezzenger",
        chat_id: String(i),
        message_id: String(i),
        timestamp: "2026-03-04T10:00:00Z",
      },
    }));
    const { episodes } = organize(hits, query, [], 4);
    assert.equal(episodes.length, 1);
    assert.equal(episodes[0].association, "shared_location");
    assert.deepEqual(episodes[0].reasons, ["repeated_address"]);
  }
  assert.ok(compare({ text: "Address: Flat 4, " + inline }, { text: "Flat 4\n" + entry }));
});

test("street, unit, locality, postcode and explicit counties must not conflict", () => {
  for (const other of [
    entry.replace("42", "142"),
    entry.replace("42", "42A"),
    entry.replace("Rowan", "Willow"),
    entry.replace("East", "West"),
    entry.replace("2AZ", "3AZ"),
    entry.replace("EM1 2AZ", ""),
    "Flat 6\n" + entry,
    "Flat 6\n\n" + entry,
    entry + "\nFlat 6",
    "Adresă: Apt 3\n" + entry,
    entry.replace("County Maple", "Unit 5"),
    entry.replace("County Maple", "Upper District"),
  ])
    assert.equal(compare({ text: single }, { text: other }), false, other);
  assert.equal(compare({ text: entry }, { text: entry.replace("Maple", "Birch") }), false);
  assert.equal(compare({ text: "Flat 3\n" + entry }, { text: "Flat 4\n" + entry }), false);
});

test("no splicing incomplete addresses, choosing between competing entries or matching generic street words", () => {
  for (const other of [
    "42 Rowan Road\n12 Cedar Street\nEast Meadow\nEM1 2AZ",
    "42 Rowan Road\n\nEast Meadow\nEM1 2AZ",
    entry + "\n\n" + entry.replace("42", "56"),
  ])
    assert.equal(compare({ text: single }, { text: other }), false, other);
  const mismatch = { text: "7 Cedar Road\nHilltop\nHT1 9XX" };
  assert.equal(compare(mismatch, mismatch), false);
  const sameTown = { text: entry.replace("Rowan", "Willow") };
  assert.equal(compare(sameTown, sameTown), false);
});

test("an incidental address does not turn a question about the same trip into an address comparison", () => {
  assert.equal(repeatedAddress("Era aceeași cursă la adresa din East Meadow?"), undefined);
  assert.equal(repeatedAddress("Was it the same person at this address?"), undefined);
});
