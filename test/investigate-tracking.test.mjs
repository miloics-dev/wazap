import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, chmodSync, symlinkSync, writeFileSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { sqlite } from "../dist/db/sqlite.js";
import { publishTracking, feedback, trackingReport, signalFor, recordSearch } from "../dist/investigate/tracking.js";

const dirFor = (t) => {
  const d = mkdtempSync(join(tmpdir(), "local-track-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const start = new Date(2026, 0, 31, 9).getTime();
test("only explicit votes count, correction replaces a vote, stop is exclusive even after clock rollback", (t) => {
  const dir = dirFor(t);
  const r = trackingReport(dir, true, start);
  assert.throws(() => trackingReport(dir, true, start + 1));
  assert.equal(r.stop, new Date(2026, 1, 28, 9).toISOString());
  const end = Date.parse(r.stop);
  assert.equal(recordSearch(dir, "empty", start - 1), undefined);
  const a = recordSearch(dir, "empty", start);
  assert.equal(trackingReport(dir, false, start).reported_misses, 0);
  assert.ok(feedback(dir, a.id, "miss", start));
  assert.ok(feedback(dir, a.id, "miss", start));
  assert.equal(trackingReport(dir, false, start).reported_misses, 1);
  assert.ok(feedback(dir, a.id, "recovered", start));
  const b = recordSearch(dir, "results", end - 1);
  assert.ok(feedback(dir, b.id, "wrong_chat", end - 1));
  assert.ok(!feedback(dir, "a".repeat(24), "found", end - 1));
  assert.throws(() => feedback(dir, b.id, "sensitive text", end - 1));
  assert.throws(() => recordSearch(dir, "sensitive text", end - 1));
  assert.ok(!feedback(dir, b.id, "found", end));
  assert.equal(recordSearch(dir, "empty", start + 1), undefined);
  const final = trackingReport(dir, false, end);
  assert.equal(final.searches, 2);
  assert.equal(final.reported_misses, 1);
  assert.equal(final.outcomes.recovered, 1);
  assert.equal(final.active, false);
  publishTracking(dir, final);
  const report = readFileSync(join(dir, "Raport.md"), "utf8");
  assert.match(report, /raport final/u);
  assert.match(report, /Ratări raportate · 1/u);
  assert.ok(!report.includes(a.id));
  assert.deepEqual(trackingReport(dir, false, end + 1), final);
  const file = join(dir, "trial.sqlite");
  assert.equal(lstatSync(file).mode & 0o077, 0);
  const db = new (sqlite().DatabaseSync)(file, { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) n FROM tests").get().n, 0);
  db.close();
  assert.ok(!readFileSync(file).includes(a.id));
});
test("signals describe first retrieval, not guessed answers", () => {
  const q = "Ce a răspuns?";
  const hit = { timeline: [{ text: "?" }], coverage: [{ issues: ["call_limit"] }] };
  assert.equal(signalFor(q, hit), "no_reply_link");
  assert.equal(signalFor(q, { ...hit, memory: { follow_ups: [{ relation: "same_sender" }] } }), "no_reply_link");
  assert.equal(signalFor(q, { ...hit, memory: { possible_replies: [{}] } }), "results");
  assert.equal(signalFor(q, { ...hit, timeline: [] }), "empty");
  assert.equal(signalFor(q, { ...hit, coverage: [{ issues: ["account_mismatch"] }] }), "source_error");
});
test("reject links, shared directory, absent enrollment and broad permissions", (t) => {
  const dir = dirFor(t),
    file = join(dir, "trial.sqlite");
  assert.throws(() => recordSearch(dir, "empty"));
  chmodSync(dir, 0o755);
  assert.throws(() => trackingReport(dir, true));
  chmodSync(dir, 0o700);
  const alt = join(dir, "other");
  writeFileSync(alt, "do not change");
  symlinkSync(alt, file);
  assert.throws(() => trackingReport(dir, true));
  assert.throws(() => recordSearch(dir, "source_error"));
  symlinkSync(alt, join(dir, "Raport.md"));
  assert.throws(() => publishTracking(dir, trackingReport(dirFor(t), true)));
  assert.equal(readFileSync(alt, "utf8"), "do not change");
});
test("local CLI excludes probes, never stores query text and works without storage", (t) => {
  const dir = dirFor(t);
  const run = (args, env = dir) =>
    spawnSync(process.execPath, ["dist/investigate/index.js", ...args], {
      env: { HOME: dir, PATH: process.env.PATH, INVESTIGATE_TRIAL_DIR: env },
      input: JSON.stringify({ query: "SensitiveCanary123", sources: ["whatsapp"] }),
      encoding: "utf8",
    });
  const json = (args) => {
    const r = run(args);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal(json(["--track-month"]).searches, 0);
  assert.equal(json(["--no-track", "--json"]).tracking, undefined);
  const first = json(["--json"]);
  assert.equal(first.tracking.signal, "source_error");
  assert.equal(json(["--feedback", first.tracking.id, "partial"]).saved, true);
  const report = json(["--tracking-report"]);
  assert.equal(report.searches, 1);
  assert.equal(report.outcomes.partial, 1);
  assert.ok(!readFileSync(join(dir, "trial.sqlite")).includes("SensitiveCanary"));
  assert.equal(run(["--json"], join(dir, "missing")).status, 0);
});
