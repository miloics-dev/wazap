import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fingerprint, questions, forbidden } from "./suite.mjs";
import { evaluate, summarize } from "./score.mjs";

async function wazap({ root, env, bge, timeout }) {
  const child = fork(new URL("./wazap.mjs", import.meta.url), [], {
    cwd: root,
    execArgv: [],
    env: {
      ...env,
      WAZAP_NO_UPDATE_CHECK: "1",
      WAZAP_NO_SHARE: "1",
      WAZAP_WEBHOOK: "off",
      WAZAP_TRANSCRIBE: "off",
      ...(bge ? { WAZAP_RECALL: "local", WAZAP_EMBED_MODEL: "bge-m3", WAZAP_EMBED_URL: bge } : { WAZAP_RECALL: "off" }),
    },
  });
  const pending = new Map();
  let serial = 0;
  child.on("message", ({ seq, result, error }) => {
    const task = pending.get(seq);
    if (!task) return;
    if (error) task.reject(new Error(error));
    else task.resolve(result);
  });
  function fail(error) {
    for (const task of pending.values()) task.reject(error);
  }
  child.on("error", fail);
  child.on("exit", () => fail(new Error("Wazap exited early")));
  function wait(seq, ms) {
    let timer;
    return new Promise((resolve, reject) => {
      pending.set(seq, { resolve, reject });
      timer = setTimeout(() => reject(new DOMException("Wazap timeout", "TimeoutError")), ms);
    }).finally(() => {
      clearTimeout(timer);
      pending.delete(seq);
    });
  }
  async function close() {
    if (!child.connected) return;
    const exited = once(child, "exit");
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      child.send({});
      await exited;
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const info = await wait(0, 150000);
    return {
      ...info,
      close,
      search(input) {
        if (!child.connected) throw new Error("Wazap disconnected");
        const seq = ++serial;
        const response = wait(seq, timeout);
        child.send({ seq, input });
        return response;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function run(engine, options) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "shared-search-")));
  const env = { HOME: root, TMPDIR: root, TZ: "UTC", PATH: process.env.PATH };
  let api;
  try {
    const open = engine === "wazap" ? wazap : (await import("./mezzenger.mjs")).mezzenger;
    api = await open({ ...options, root, env });
    const rows = [];
    const secrets = forbidden(api.refs);
    for (const question of questions(api.refs)) {
      rows.push(await evaluate(question, api.search, secrets, options.timeout));
    }
    const summary = summarize(rows);
    const fallbacks = options.bge && rows.some((r) => r.mode === "keyword_fallback");
    if (fallbacks) summary.pass = false;
    const pct = (r) => `${r.hits}/${r.total} (${r.pct.toFixed(2)}%)`;
    console.log(
      `${engine} [${api.model}, ${api.indexed} indexed] ${summary.pass ? "PASS" : "FAIL"}\n` +
        `top3 ${pct(summary.top3)}, top10 ${pct(summary.top10)}, cross-language top5 ${pct(summary.crossTop5)}\n` +
        `<2s ${pct(summary.under2s)}, p95 ${summary.p95ms?.toFixed(1) ?? "-"} ms, timeouts ${summary.timeouts}, errors ${summary.errors}\n` +
        `private exposures ${summary.exposures}, controls ${pct(summary.controlHits)}, privacy verified ${summary.privacyVerified}\n` +
        `modes ${JSON.stringify(summary.modes)}`
    );
    for (const r of rows.filter((r) => r.error || r.timeout || r.leaks.length || (r.kind === "control" && !r.rank))) {
      console.error(
        engine,
        r.key,
        r.timeout ? "timeout" : (r.error ?? (r.leaks.length ? "private exposure" : "missing control"))
      );
    }
    return { engine, model: api.model, indexed: api.indexed, summary, rows };
  } finally {
    try {
      await api?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

const { values: args } = parseArgs({
  options: {
    engine: { type: "string", default: "both" },
    mezzenger: { type: "string" },
    "bge-m3": { type: "string" },
    "timeout-ms": { type: "string", default: "10000" },
    json: { type: "string" },
  },
});
const engines = args.engine === "both" ? ["wazap", "mezzenger"] : [args.engine];
if (!["wazap", "mezzenger", "both"].includes(args.engine) || (engines.includes("mezzenger") && !args.mezzenger))
  throw new Error("Pass --mezzenger /path/to/binary or --engine wazap");
const timeout = Number(args["timeout-ms"]);
if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 120000) throw new Error("Invalid --timeout-ms");
const bge = args["bge-m3"];
if (bge !== undefined && (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(bge) || new URL(bge).port === ""))
  throw new Error("Expected --bge-m3 http://127.0.0.1:PORT");
const results = [];
for (const engine of engines) {
  try {
    const result = await run(engine, { timeout, bge, binary: args.mezzenger && resolve(args.mezzenger) });
    results.push(result);
    if (!result.summary.pass) process.exitCode ||= 1;
  } catch (error) {
    console.error(engine, error);
    results.push({ engine, setupError: error.message });
    process.exitCode = 2;
  }
}
if (args.json)
  writeFileSync(args.json, JSON.stringify({ fingerprint, node: process.version, timeout, results }, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
