import assert from "node:assert/strict";
import test from "node:test";
import { adaptiveGroups, adaptiveRank } from "../dist/investigate/adaptive.js";
import { timeSignals } from "../dist/investigate/question-signals.js";
import { conceptGroups, plan, relevance } from "../dist/investigate/plan.js";

test("local reader handles Romanian articles and verb tenses as whole words", () => {
  const q = "Când plecaseră cu proiectorul după ce primiseră pachetele?";
  const match = relevance(q, adaptiveGroups(q));
  assert.equal(match("Am primit pachete, am plecat după proiector").size, 4);
  assert.equal(match("proiectorist pachețel primitivi neplecat").size, 0);
  assert.ok(adaptiveGroups("cerere pentru regulator").flat().includes("regulatorul"));
  assert.ok(
    !adaptiveGroups("AB27 PCR XX004")
      .flat()
      .some((t) => t.endsWith("ul") && t.includes("27"))
  );
});

test("restricted bilingual alternatives stay out of public probes and keep the original ownership", () => {
  const q = "Când seara a apărut avertismentul că șoferii conduc prudent?";
  const base = conceptGroups(q);
  const expanded = adaptiveGroups(q);
  assert.deepEqual(
    expanded.map((g, i) => g.slice(0, base[i].length)),
    base
  );
  assert.equal(new Set(expanded.flat()).size, expanded.flat().length);
  assert.equal(relevance(q, expanded)("Evening warning, the drivers drive safely").size, 5);
  for (const word of ["drive", "evening", "safely"]) {
    assert.ok(!plan(q).originals.includes(word));
    assert.ok(!plan(q).translated.includes(word));
  }
  assert.equal(plan('"conduc prudent"').exact, true);
});

test("adaptive ranking prefers neighbouring query concepts to independent distant mentions", () => {
  const q = "Pentru ce lucrare am plătit montajul camerelor din curtea hotelului?";
  const make = (text) => ({ match: "concept", text });
  const a = make("Montajul camerelor");
  const b = make("Montajul a durat. Mai târziu a venit confirmarea hotelului");
  const c = { ...a, chat_kind: "group" };
  const d = { ...a, anchor_id: "aux" };
  const rank = adaptiveRank(q, adaptiveGroups(q), [a, b, c, d]);
  assert.ok(rank(a) > rank(b));
  assert.equal(rank(c), 0);
  assert.equal(rank(d), 0);
});

test("query phrases survive translation and clause breaks are respected", () => {
  const q = "Care era culoarea cutiei albe și a garajului gol?";
  const a = { text: "White box" };
  const b = { text: "White garage" };
  const r = adaptiveRank(q, adaptiveGroups(q), [a, b]);
  assert.ok(r(a) > r(b));
});

test("short durations and calendar dates have separate evidence", () => {
  const hint = timeSignals("Pe ce dată din mai am așteptat un sfert de oră?", "Europe/Bucharest");
  const score = (text, n = 1) => hint({ timestamp: "2026-04-04T20:01:00Z", text }, n);
  assert.ok(score("15 mins") > score("15 zile"));
  assert.ok(score("20th May") > score("20 lei"));
  assert.equal(score("20th March"), score("20 lei"));
  assert.equal(score("20th May, 15 mins", 0), 0);
  assert.equal(score("20th May, 15 mins"), score("20 mai, 15min"));
  assert.equal(score("20th May, 15 mins"), score("20 mai, 15 minute"));
  assert.equal(score("20th May"), score("Around the 20th May"));
  assert.equal(score("20th May"), score("luni 20 mai"));
  assert.equal(score("20 lei"), score("2.15minute"));
  assert.equal(score("20 lei"), score("ora 18:15 mins"));
  const units = timeSignals("După o jumătate de oră", "Europe/Bucharest");
  assert.ok(units({ text: "30mins" }, 1) > units({ text: "30kg" }, 1));
});

test("weekday, duration and culinary terms retain their context", () => {
  const hints = (q) => adaptiveGroups(q).flat();
  assert.ok(hints("Ce am livrat în câteva luni?").includes("months"));
  assert.ok(!hints("Ajung luni sau marți?").includes("months"));
  assert.ok(!hints("Câți pui au fost adoptați?").includes("chicken"));
  assert.ok(hints("Cum găteam pui cu legume?").includes("chicken"));
  assert.ok(!hints("Care era orașul?").includes("orasulul"));
});

test("a written month can answer a date request in the requested chat", () => {
  const q = "Ce dată i-am propus lui Valentin pentru întâlnirea din iulie?";
  const ask = { chat_name: "Valentin", text: "Can we do July 15th?" };
  const empty = { chat_name: "Valentin", text: "Bună" };
  const elsewhere = { chat_name: "Altul", text: "July" };
  const generic = { chat_name: "Altul", text: "Hello" };
  const rank = adaptiveRank(q, adaptiveGroups(q), [ask, empty, elsewhere, generic]);
  assert.ok(rank(ask) > rank(elsewhere));
  assert.equal(rank(empty), 0);
  assert.equal(rank(elsewhere), 0);
  const statement = "Factura pentru Valentin din iulie";
  assert.equal(adaptiveRank(statement, adaptiveGroups(statement), [ask])(ask), 0);
});

test("a shared month applies to both named calendar days, in the chosen zone", () => {
  const score = timeSignals("Pe 4 și pe 7 septembrie", "Europe/Bucharest");
  const hint = (timestamp) => score({ text: "Un mesaj", timestamp }, 1);
  assert.equal(hint("2026-09-03T22:00:00Z"), hint("2026-09-07T08:00:00Z"));
  assert.ok(hint("2026-09-03T22:00:00Z") > hint("2026-09-03T20:00:00Z"));
});
