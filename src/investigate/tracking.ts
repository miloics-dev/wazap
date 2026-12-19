import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync, renameSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { sqlite, type DatabaseSync } from "../db/sqlite.js";
import { asksForReply } from "./turns.js";
import type { local } from "./local.js";

export const outcomes = [
  "found",
  "recovered",
  "miss",
  "partial",
  "wrong_chat",
  "wrong_author",
  "missing_reply",
  "unclear",
  "retry",
] as const;
type Signal = "empty" | "source_error" | "no_reply_link" | "results";
type Result = Awaited<ReturnType<typeof local>>;

export function signalFor(query: string, result: Result): Signal {
  if (
    result.coverage.some((c) =>
      c.issues.some((i) =>
        [
          "missing_daemon",
          "missing_archive",
          "account_mismatch",
          "timeout",
          "backend_error",
          "cancelled",
          "structured_required",
          "invalid_result",
        ].includes(i)
      )
    )
  )
    return "source_error";
  if (!result.timeline.length) return "empty";
  const memory = "memory" in result ? result.memory : undefined;
  if (
    asksForReply(query) &&
    !memory?.possible_replies?.length &&
    !memory?.follow_ups?.some((x) => x.relation === "possible_reply")
  )
    return "no_reply_link";
  return "results";
}

// One opt-in window, never restarted by reading it or by the refresh timer.
// Only a random feedback handle and fixed categories cross the storage boundary.
function session<T>(dir: string, start: boolean, action: (db: DatabaseSync) => T) {
  const parent = lstatSync(dir);
  if (!isAbsolute(dir) || !parent.isDirectory() || parent.mode & 0o077 || parent.uid !== process.getuid?.())
    throw Error("Unsafe tracker directory");
  const file = join(dir, "trial.sqlite");
  if (start) closeSync(openSync(file, "wx", 0o600));
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== parent.uid || info.mode & 0o077)
    throw Error("Unsafe tracker file");
  const db = new (sqlite().DatabaseSync)(file, { timeout: 500 });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; BEGIN IMMEDIATE");
    const result = action(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}

function windowInfo(db: DatabaseSync, now: number) {
  const row = db.prepare("SELECT start,stop,closed FROM trial").get()!;
  const start = Number(row.start),
    stop = Number(row.stop);
  if (!(start < stop) || stop - start > 32 * 86400000) throw Error("Invalid window");
  if (now >= stop && row.closed === 0) {
    db.exec(
      "INSERT INTO totals SELECT signal,outcome,count(*) FROM tests GROUP BY signal,outcome; DELETE FROM tests; UPDATE trial SET closed=1"
    );
  }
  return {
    start: new Date(start).toISOString(),
    stop: new Date(stop).toISOString(),
    active: now >= start && now < stop && row.closed === 0,
    final: now >= stop || row.closed === 1,
  };
}

export function trackingReport(dir: string, start = false, now = Date.now()) {
  return session(dir, start, (db) => {
    if (start) {
      const stop = new Date(now);
      const day = stop.getDate();
      stop.setMonth(stop.getMonth() + 1, 1);
      const last = new Date(stop.getFullYear(), stop.getMonth() + 1, 0).getDate();
      stop.setDate(Math.min(day, last));
      db.exec(
        "CREATE TABLE trial(start INTEGER,stop INTEGER,closed INTEGER); CREATE TABLE tests(id TEXT PRIMARY KEY,signal TEXT,outcome TEXT DEFAULT 'unrated'); CREATE TABLE totals(signal TEXT,outcome TEXT,n INTEGER)"
      );
      db.prepare("INSERT INTO trial VALUES(?,?,0)").run(now, stop.getTime());
    }
    const window = windowInfo(db, now);
    const counts = db
      .prepare(
        window.final ? "SELECT * FROM totals" : "SELECT signal,outcome,count(*) n FROM tests GROUP BY signal,outcome"
      )
      .all();
    const sum = (field: string, values: string[]) =>
      counts.reduce((n, r) => n + (values.includes(String(r[field])) ? Number(r.n) : 0), 0);
    return {
      ...window,
      searches: counts.reduce((n, r) => n + Number(r.n), 0),
      signals: Object.fromEntries(
        ["empty", "source_error", "no_reply_link", "results"].map((k) => [k, sum("signal", [k])])
      ),
      outcomes: Object.fromEntries([...outcomes, "unrated"].map((k) => [k, sum("outcome", [k])])),
      reported_misses: sum("outcome", ["miss", "wrong_chat", "wrong_author", "missing_reply"]),
    };
  });
}
// Published by the existing local refresh job. Write a new inode under the
// private directory so an interrupted update cannot truncate the last report.
export function publishTracking(dir: string, report: ReturnType<typeof trackingReport>) {
  const format = (t: string) => new Date(t).toLocaleString("ro-RO");
  const { signals: s, outcomes: v } = report;
  const text =
    [
      "# Memoria locală · " + (report.final ? "raport final" : "raport lunar"),
      "",
      format(report.start) + " – " + format(report.stop) + " · ora locală",
      "",
      "- Căutări inițiale · " + report.searches,
      "- Reformulări marcate · " + v.retry,
      "- Fără evaluare · " + v.unrated,
      "",
      "Paginile și cererile de context nu se numără separat.",
      "",
      "## Evaluări",
      "",
      "- Rezolvate direct · " + v.found,
      "- Recuperate după investigație · " + v.recovered,
      "- Parțiale · " + v.partial,
      "- Ambigue sau fără dovezi suficiente · " + v.unclear,
      "- Ratări raportate · " + report.reported_misses,
      "  - Fără rezultatul căutat · " + v.miss,
      "  - Conversație greșită · " + v.wrong_chat,
      "  - Autor greșit · " + v.wrong_author,
      "  - Replică lipsă · " + v.missing_reply,
      "",
      "## Semnale automate la prima pagină",
      "",
      "- Sursă indisponibilă sau eroare · " + s.source_error,
      "- Niciun mesaj găsit · " + s.empty,
      "- Întrebare despre o replică fără legătură automată · " + s.no_reply_link,
      "- Alte căutări cu rezultate · " + s.results,
      "",
      "Semnalele descriu ce a returnat căutarea. Corectitudinea se măsoară separat, doar pentru cazurile evaluate.",
      report.final
        ? "Monitorizarea s-a încheiat. S-au păstrat doar totalurile."
        : "Raportul se actualizează la sincronizarea locală, în mod obișnuit la 15 minute.",
    ].join("\n") + "\n";
  const path = join(dir, "Raport.md");
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077) throw Error("Unsafe report");
    if (stat.size <= 8192 && readFileSync(path, "utf8") === text) return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const tmp = join(dir, "report-" + randomBytes(12).toString("hex"));
  writeFileSync(tmp, text, { flag: "wx", mode: 0o600 });
  try {
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function recordSearch(dir: string, signal: Signal, now = Date.now()) {
  if (!["empty", "source_error", "no_reply_link", "results"].includes(signal)) throw Error("Invalid signal");
  return session(dir, false, (db) => {
    if (!windowInfo(db, now).active) return;
    const id = randomBytes(12).toString("hex");
    db.prepare("INSERT INTO tests(id,signal) VALUES(?,?)").run(id, signal);
    return { id, signal };
  });
}
export function feedback(dir: string, id: string, outcome: string, now = Date.now()) {
  if (!/^[a-f0-9]{24}$/u.test(id) || !outcomes.some((v) => v === outcome)) throw Error("Invalid feedback");
  return session(dir, false, (db) => {
    if (!windowInfo(db, now).active) return false;
    return db.prepare("UPDATE tests SET outcome=? WHERE id=?").run(outcome, id).changes === 1;
  });
}
