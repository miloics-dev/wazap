import test from "node:test";
import assert from "node:assert/strict";
import { organize } from "../dist/investigate/episodes.js";
import { display } from "../dist/investigate/display.js";
const day = 86400000;
function check(query, left, right, delta, from = [true, true], names = ["First", "Second"], extra = {}) {
  const hits = [left, right].map((text, i) => ({
    score: 20,
    item: {
      source: i ? "mezzenger" : "whatsapp",
      chat_id: i ? "one" : "123@lid",
      chat_name: names[i],
      message_id: "m" + i,
      timestamp: new Date(1773000000000 + delta * i).toISOString(),
      text,
      from_me: from[i],
      match: "keyword",
      ...(i ? extra : {}),
    },
  }));
  return organize(hits, query, [], 12);
}
const cases = [
  [
    "Ce timp cere firma din Londra și când am confirmat înregistrarea în UK?",
    "Am deschis firma în Londra și îmi ia timp",
    "The UK company is now registered.",
    day,
  ],
  [
    "Câți pui plecau din adăpost și câte animale au avut probleme cu autoritatea DEFRA?",
    "Today 23 puppies leaving Riverside",
    "18 animals going, problems with DEFRA on 5 others",
    day,
  ],
  [
    "Ce volum lunar trebuie pentru livrări la adresă cu restricții?",
    "We can offer door to door deliveries with 40 dogs per month",
    "Livrați la adresă cu restricții?",
    19 * day,
    [true, false],
  ],
  ["Ce nu era clar despre Nora și câinii ei?", "I do not understand Nora", "Ce câini are Nora?", 42000],
  [
    "Ce aprobare mai așteptam după întrebarea despre actele lui Rusty?",
    "Victor sent these. Is Rusty's paperwork OK?",
    "Aștept aprobare pe documente",
    4 * day,
    [false, true],
    ["Mary", "Victor"],
  ],
  [
    "Cine putea prelua cursa când căutam alt transport?",
    "Caut un alt transport disponibil",
    "Vorbește cu Mira dacă face ea cursa",
    55000,
  ],
  [
    "În calculul pentru Ilinca cu 2 teste și 315, ce serviciu costa 185?",
    "Transport local pentru 185 euro",
    "2×315 1×185 si 2 teste",
    3 * day,
    [true, false],
    ["Ilinca Demo", "Simona"],
  ],
];
for (const [i, args] of cases.entries())
  test("related details need independent support " + i, () => {
    const result = check(...args);
    assert.equal(result.episodes[0].association, "related_details");
    assert.equal(check(...args.slice(0, 3), 50 * day).episodes.length, 2);
    assert.equal(check(...args.slice(0, 4), args[4], args[5], { chat_kind: "group" }).episodes.length, 2);
    const out = display({
      ...result,
      assessment: "possible_connection",
      coverage: [],
      uncertainties: [],
      shared_mentions: [],
      contradictions: [],
    });
    assert.match(out, /Detalii de comparat/);
    assert.doesNotMatch(out, /undefined/);
  });
test("a near coincidence doesn't make a comparison", () => {
  for (const [i, replacement] of [
    [0, "The UK company is not yet registered"],
    [1, "10 animals going, problems with DEFRA on 5 others"],
    [2, "Livrați la adresă?"],
    [3, "Ce câini are Alice?"],
    [4, "Aștept să primesc ceva"],
    [5, "Vorbesc cu Victor despre preț"],
    [6, "2×325 1×185 si 2 teste"],
  ]) {
    const args = [...cases[i]];
    args[2] = replacement;
    assert.equal(check(...args).episodes.length, 2, String(i));
  }
  assert.equal(check(...cases[4].slice(0, 5), ["Mary", "Adrian"]).episodes.length, 2);
  assert.equal(check(...cases[6].slice(0, 5), ["Pavel", "Simona"]).episodes.length, 2);
});
test("a complaint following a post is a comparison only, not a confirmed recipient", () => {
  const question = "Despre postarea lui Victor pe Facebook, ce am încercat să aflu și ce i-am reproșat apoi direct?";
  const left = "Did you speak to Victor? I tried calling him to understand why I'm mentioned in his Facebook post.";
  const right = "Nu este corect să vorbești urât despre mine.";
  const compare = (x = left, y = right, ms = 6 * 60000) => check(question, x, y, ms);
  assert.equal(compare().episodes[0].association, "related_details");
  for (const res of [
    compare(left.replace("Victor", "Henry")),
    compare(left, "Nu mi-a plăcut spectacolul"),
    compare(left, right, 3 * 3600000),
    compare(left, right.replace("mine", "proiect")),
  ]) {
    assert.equal(res.episodes.length, 2);
  }
});
test("two broad terms cannot join unrelated answers to a detailed question", () => {
  const unrelated = check(
    "Când lăsăm coletul la primul câine?",
    "Mă tem pentru un câine, lasă subiectul",
    "Did the dogs already leave the park?",
    day
  );
  assert.equal(unrelated.episodes.length, 2);
  const form = check(
    "Când mi-a dat Andrei programul pentru asigurarea firmei?",
    "Programul pentru asigurarea companiei a sosit",
    "Programul pentru asigurarea mașinii s-a modificat",
    3600000
  );
  assert.equal(form.episodes.length, 2);
});
