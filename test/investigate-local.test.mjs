import { display } from "../dist/investigate/display.js";
import { investigate } from "../dist/investigate/engine.js";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { mkdtempSync, symlinkSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sqlite } from "../dist/db/sqlite.js";
import { local } from "../dist/investigate/local.js";
import { digest, endpoint, queryVector } from "../dist/investigate/embed.js";

const entry = resolve("dist/investigate/index.js");
function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "local-investigation-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, vars: { PATH: process.env.PATH, TMPDIR: dir, WAZAP_DATA_DIR: dir } };
}

test("single stdio read tool, no config parameters or secrets, same result as CLI", async (t) => {
  const { vars } = scratch(t);
  const c = new Client({ name: "synthetic", version: "1" });
  t.after(() => c.close());
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: vars }));
  const { tools } = await c.listTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["investigate"]
  );
  assert.ok(tools[0].annotations.readOnlyHint && !tools[0].annotations.openWorldHint);
  const input = { query: "synthetic" };
  const result = await c.callTool({ name: "investigate", arguments: input });
  assert.equal(result.structuredContent.partial, true);
  const cli = spawnSync(process.execPath, [entry, "--json"], {
    input: JSON.stringify(input),
    env: vars,
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), result.structuredContent);
  const bad = spawnSync(process.execPath, [entry, "--json"], {
    input: '{"query":"secret","db":"no"}',
    env: vars,
    encoding: "utf8",
  });
  assert.equal(bad.status, 2);
  assert.doesNotMatch(bad.stderr + bad.stdout, /secret/);
});

test("mock Wazap transport is confined to the daemon endpoint, never parses text or echoes errors", async (t) => {
  const { dir } = scratch(t);
  const env = process.env;
  process.env = { WAZAP_DATA_DIR: dir };
  t.after(() => {
    process.env = env;
  });
  writeFileSync(
    join(dir, "daemon.json"),
    JSON.stringify({ pid: 42, version: "demo", port: 39999, token: "synthetic-token" })
  );
  const requests = [];
  let structured = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({
      target: String(url),
      redirect: init.redirect,
      auth: new Headers(init.headers).get("authorization"),
    });
    if (init.method === "GET") return new Response(null, { status: 405 });
    const body = JSON.parse(init.body);
    if (body.id === undefined) return new Response(null, { status: 202 });
    const result =
      body.method === "initialize"
        ? {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "fake", version: "1" },
          }
        : structured
          ? {
              content: [],
              structuredContent: {
                account_id: "fixture",
                mode: body.params.arguments.match,
                messages: [
                  {
                    chat_id: "123@lid",
                    chat_name: "Fiction",
                    message_id: "demo",
                    timestamp: "2025-01-03T00:00:00Z",
                    text: "test",
                  },
                ],
              },
            }
          : { content: [{ type: "text", text: '{"account_id":"a","messages":[{"text":"secret"}]}' }] };
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  const result = await local({ query: "test", sources: ["whatsapp"] });
  assert.ok(requests.length >= 3);
  assert.ok(
    requests.every(
      (r) => r.target === "http://127.0.0.1:39999/mcp" && r.redirect === "error" && r.auth === "Bearer synthetic-token"
    )
  );
  assert.deepEqual(result.coverage[0].issues, ["structured_required"]);
  assert.doesNotMatch(JSON.stringify(result), /secret|synthetic-token/);
  structured = true;
  const full = await local({ query: "test", sources: ["whatsapp"] });
  assert.equal(full.timeline[0].chat_name, "Fiction");
  assert.deepEqual(full.coverage[0].modes, ["words"]);
  assert.doesNotMatch(JSON.stringify(full), /synthetic-token/);
});

const address = "http://127.0.0.1:39999/v1/embeddings";
test("loopback embeddings accept the question only and reject redirects and malformed destinations", async () => {
  for (const url of [
    "https://127.0.0.1:80/v1/embeddings",
    "http://localhost:3000/v1/embeddings",
    "http://127.0.0.1:55@host/v1/embeddings",
    address + "?q=x",
    address + "#hi",
    address.replace("39999", "65536"),
  ]) {
    assert.throws(() => endpoint(url, "demo"));
  }
  assert.throws(() => endpoint(address, ""));
  const target = endpoint(address, "demo");
  const calls = [];
  function http(status) {
    return (args, done) => {
      const req = new EventEmitter();
      req.end = (text) => {
        calls.push({ args, text });
        const res = Readable.from([JSON.stringify({ data: [{ index: 0, embedding: [0, 1] }] })]);
        res.statusCode = status;
        res.headers = { location: "https://example.invalid" };
        done(res);
      };
      return req;
    };
  }
  assert.throws(() => queryVector("archived text", target, digest("topic"), http(200)));
  await assert.rejects(queryVector("topic", target, digest("topic"), http(307)));
  assert.equal(calls.length, 1);
  assert.deepEqual(await queryVector("topic", target, digest("topic"), http(200)), [0, 1]);
  assert.ok(
    calls.every(
      (c) =>
        c.args.agent === false &&
        c.args.hostname === "127.0.0.1" &&
        c.args.path === "/v1/embeddings" &&
        !c.args.headers.Authorization
    )
  );
  assert.deepEqual(JSON.parse(calls[0].text), { model: "demo", input: ["topic"] });
});

test("Mezzenger uses the disposable copy including WAL, maps only the requested model and passes no live or proxy settings", (t) => {
  const { dir, vars } = scratch(t);
  const db = join(dir, "original.db");
  const bin = join(dir, "synthetic.mjs");
  const { DatabaseSync } = sqlite();
  const writer = new DatabaseSync(db);
  t.after(() => writer.close());
  writer.exec(
    "PRAGMA journal_mode=WAL;CREATE TABLE message_embeddings(model TEXT);INSERT INTO message_embeddings VALUES('http:demo@127.0.0.1:39999'),('other')"
  );
  const before = readFileSync(db);
  const wal = readFileSync(db + "-wal");
  writeFileSync(
    bin,
    `#!/usr/bin/env node
import {DatabaseSync} from 'node:sqlite';
import {createInterface} from 'node:readline';
const env=process.env;
const [serve,mode,arg,path]=process.argv.slice(2);
if(serve!=="serve" || mode!=="-archive-only" || arg!=="-db" || path===${JSON.stringify(db)} || env.MEZZENGER_ANSWER_FORMAT!=="full" || env.MEZZENGER_ALLOW_SEND!=="0" || env.MEZZENGER_EMBED_API_KEY || env.HTTPS_PROXY || env.MEZZENGER_EMBED_URL || env.MEZZENGER_WEBHOOK_URL) process.exit(1);
const copy=new DatabaseSync(path);
const models=copy.prepare('SELECT model FROM message_embeddings').all().map(row=>row.model);
if(!env.MEZZENGER_EMBED_CMD || !models.includes("cmd:"+env.MEZZENGER_EMBED_CMD) || !models.includes("other")) process.exit(2);
copy.exec("DROP TABLE message_embeddings");
copy.close();
console.error('suppressed synthetic detail');
for await(const line of createInterface({input:process.stdin})) {
 const {id,method,params}=JSON.parse(line);
 if(id===undefined) continue;
 const result=method==="initialize" ? {protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"mock",version:"1"}} :
 {content:[],structuredContent:{mode:params.arguments.match==="auto"?"hybrid":"words",matches:[]}};
 console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
}`,
    { mode: 0o700 }
  );
  const env = {
    ...vars,
    INVESTIGATE_MEZZENGER_BIN: bin,
    INVESTIGATE_MEZZENGER_DB: db,
    INVESTIGATE_MEZZENGER_EMBED_URL: address,
    INVESTIGATE_MEZZENGER_EMBED_MODEL: "demo",
    MEZZENGER_WEBHOOK_URL: "invalid",
    MEZZENGER_EMBED_API_KEY: "secret",
    MEZZENGER_EMBED_URL: "invalid",
    HTTPS_PROXY: "invalid",
  };
  const child = spawnSync(process.execPath, [entry, "--json", '{"query":"puzzle","sources":["mezzenger"]}'], {
    env,
    encoding: "utf8",
    timeout: 10000,
  });
  assert.equal(child.status, 0, child.stderr);
  assert.doesNotMatch(child.stdout + child.stderr, /secret|suppressed/);
  assert.deepEqual(JSON.parse(child.stdout).coverage[0].modes, ["hybrid"]);
  assert.deepEqual(readFileSync(db), before);
  assert.deepEqual(readFileSync(db + "-wal"), wal);
  assert.equal(writer.prepare("SELECT count(*) AS n FROM message_embeddings").get().n, 2);
  assert.ok(!readdirSync(dir).some((f) => f.startsWith("investigate-")));
});

test("links are bound to an exact local archive and account before lookup", async (t) => {
  const { dir } = scratch(t);
  const file = join(dir, "links.json");
  const env = process.env;
  t.after(() => {
    process.env = env;
  });
  const db = join(dir, "demo.db");
  writeFileSync(
    file,
    JSON.stringify({ account_id: "demo", mezzenger_db: db, pairs: [{ whatsapp: "99@lid", mezzenger: "fixture" }] })
  );
  process.env = {
    WAZAP_DATA_DIR: dir,
    INVESTIGATE_LINKS: file,
    INVESTIGATE_WAZAP_ACCOUNT: "other",
    INVESTIGATE_MEZZENGER_DB: db,
  };
  await assert.rejects(local({ query: "test" }), /scope mismatch/);
  process.env.INVESTIGATE_WAZAP_ACCOUNT = "demo";
  process.env.INVESTIGATE_MEZZENGER_DB = db + ".other";
  await assert.rejects(local({ query: "test" }), /scope mismatch/);
  process.env.INVESTIGATE_MEZZENGER_DB = db;
  assert.equal((await local({ query: "test" })).partial, true);
});

test("direct archive uses an explicitly read-only child, fails closed on incompatible options or symlinks", (t) => {
  const { dir, vars } = scratch(t);
  const db = join(dir, "live.db");
  const bin = join(dir, "reader.mjs");
  writeFileSync(db, "unchanged");
  writeFileSync(
    bin,
    [
      "#!/usr/bin/env node",
      "import { createInterface } from 'node:readline';",
      "const env=process.env;",
      "if (JSON.stringify(process.argv.slice(2))!==" +
        JSON.stringify(JSON.stringify(["serve", "-archive-only", "-read-only", "-db", db])) +
        " || env.MEZZENGER_EMBED!=='off' || env.MEZZENGER_ALLOW_SEND!=='0' || env.MEZZENGER_EMBED_URL || env.HTTPS_PROXY) process.exit(1);",
      "for await(const line of createInterface({input:process.stdin})) {",
      " const {id,method,params}=JSON.parse(line); if(id===undefined)continue;",
      " const result=method==='initialize'?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'mock',version:'1'}}:{content:[],structuredContent:{mode:'words',matches:[]}};",
      " console.log(JSON.stringify({jsonrpc:'2.0',id,result}));",
      "}",
    ].join("\n"),
    { mode: 0o700 }
  );
  const env = {
    ...vars,
    INVESTIGATE_MEZZENGER_BIN: bin,
    INVESTIGATE_MEZZENGER_DB: db,
    INVESTIGATE_MEZZENGER_READ_ONLY: "1",
    MEZZENGER_EMBED_URL: "invalid",
    HTTPS_PROXY: "invalid",
  };
  const run = (extra = {}) => {
    const child = spawnSync(process.execPath, [entry, "--json"], {
      env: { ...env, ...extra },
      encoding: "utf8",
      input: JSON.stringify({ query: "quartz", sources: ["mezzenger"] }),
      timeout: 5000,
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout).coverage[0];
  };
  assert.deepEqual(run().modes, ["words"]);
  assert.deepEqual(run({ INVESTIGATE_MEZZENGER_EMBED_URL: address }).issues, ["backend_error"]);
  symlinkSync(bin, bin + ".link");
  symlinkSync(db, db + ".link");
  assert.deepEqual(run({ INVESTIGATE_MEZZENGER_BIN: bin + ".link" }).issues, ["backend_error"]);
  assert.deepEqual(run({ INVESTIGATE_MEZZENGER_DB: db + ".link" }).issues, ["backend_error"]);
  assert.equal(readFileSync(db, "utf8"), "unchanged");
  assert.ok(!readdirSync(dir).some((f) => f.startsWith("investigate-")));
});

test("Romanian reader marks missing sources and strips controls from untrusted citations", async (t) => {
  const result = await investigate({ query: "concert", sources: ["whatsapp"] }, async () => ({
    account_id: "a",
    messages: [
      {
        chat_id: "1@lid",
        chat_name: "abc\u202e",
        timestamp: "2025-04-01T10:00:00Z",
        message_id: "x\u001b[0m",
        transcript: "concert\n\u001b]8;;bad\u0007",
      },
    ],
  }));
  const shown = display(result);
  assert.match(shown, /Voce · «concert/);
  for (const char of "\u001b\u202e\u0007") assert.ok(!shown.includes(char));
  const { vars } = scratch(t);
  const child = spawnSync(process.execPath, [entry, "--ask"], { env: vars, encoding: "utf8", input: "secret\n" });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /sursă indisponibilă/);
  assert.doesNotMatch(child.stdout, /secret/);
});

test("the Romanian view identifies weak mentions by one-based citation numbers on each platform", async () => {
  const result = await investigate({ query: "Unde era „Marina”?" }, async (s, n) => {
    if (n === "find_contact") return s === "whatsapp" ? { account_id: "a", status: "not_found" } : { matches: [] };
    const timestamp = "2025-03-30T09:30:00Z";
    return s === "whatsapp"
      ? { account_id: "a", messages: [{ chat_id: "1@lid", message_id: "x", timestamp, text: "Marina programare" }] }
      : {
          matches: [
            {
              chat_id: "a",
              chat_kind: "individual",
              message: { id: "m", chat_id: "a", time: "2025-03-29T10:00:00Z", text: "Marina document" },
            },
          ],
        };
  });
  assert.match(display(result), /«Marina» · WhatsApp \[2\] · Messenger \[1\]/);
  assert.equal(result.assessment, "separate_evidence");
});
