import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtemp, lstat, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { readDaemon } from "../daemon.js";
import { searchDirect, verifyOwner } from "./direct.js";
import { archive } from "./archive.js";
import { identifier, isRow, type Source } from "./evidence.js";
import { investigate, linksSchema, SourceError, type Call, type Input } from "./engine.js";

function whatsapp() {
  const data = process.env.WAZAP_DATA_DIR ?? join(homedir(), ".wazap");
  const daemon = readDaemon(join(data, "daemon.json"));
  if (
    !daemon ||
    daemon.port > 65535 ||
    /\s/.test(daemon.token) ||
    process.env.NODE_USE_ENV_PROXY === "1" ||
    process.execArgv.includes("--use-env-proxy") ||
    process.env.NODE_OPTIONS?.includes("--use-env-proxy")
  )
    throw new SourceError("missing_daemon");
  const url = new URL(`http://127.0.0.1:${daemon.port}/mcp`);
  return new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${daemon.token}` } },
    fetch: (target, init) => {
      if (String(target) !== url.href) throw new SourceError("backend_error");
      return fetch(target, {
        ...init,
        redirect: "error",
        ...(init?.method === "DELETE" ? { signal: AbortSignal.timeout(500) } : {}),
      });
    },
  });
}

const configSchema = z.strictObject({ account_id: identifier, mezzenger_db: z.string().min(1), pairs: linksSchema });

export async function local(input: Input, signal?: AbortSignal) {
  const {
    INVESTIGATE_WAZAP_ACCOUNT: account,
    INVESTIGATE_MEZZENGER_BIN: bin,
    INVESTIGATE_MEZZENGER_DB: db,
    INVESTIGATE_LINKS: file,
  } = process.env;
  if (file && (!isAbsolute(file) || !(await stat(file)).isFile())) throw new Error("Invalid link file");
  const config = file ? configSchema.parse(JSON.parse(await readFile(file, "utf8"))) : undefined;
  if (config && (config.account_id !== account || config.mezzenger_db !== db)) throw new Error("Link scope mismatch");
  const readOnly = process.env.INVESTIGATE_MEZZENGER_READ_ONLY === "1";
  let dir: string | undefined;
  let opening: Promise<unknown> | undefined;
  let http: StreamableHTTPClientTransport | undefined;
  const clients = new Map<Source, Client>();
  async function connect(source: Source, abort: AbortSignal) {
    const client = new Client({ name: "local-investigate", version: "1" });
    clients.set(source, client);
    if (source === "whatsapp") {
      http = whatsapp();
      await client.connect(http, { signal: abort });
    } else {
      if (
        !bin ||
        !db ||
        !isAbsolute(bin) ||
        !isAbsolute(db) ||
        !(await stat(bin).catch(() => null))?.isFile() ||
        !(await stat(db).catch(() => null))?.isFile()
      )
        throw new SourceError("missing_archive");
      abort.throwIfAborted();
      if (readOnly) {
        if (
          process.env.INVESTIGATE_MEZZENGER_EMBED_URL ||
          process.env.INVESTIGATE_MEZZENGER_EMBED_MODEL ||
          !(await lstat(bin)).isFile() ||
          !(await lstat(db)).isFile()
        )
          throw new SourceError("backend_error");
        abort.throwIfAborted();
        const reader = new StdioClientTransport({
          command: bin,
          args: ["serve", "-archive-only", "-read-only", "-db", db],
          env: { MEZZENGER_ANSWER_FORMAT: "full", MEZZENGER_ALLOW_SEND: "0", MEZZENGER_EMBED: "off" },
          stderr: "ignore",
        });
        await client.connect(reader, { signal: abort });
        return client;
      }
      const pending = (async () => {
        dir = await mkdtemp(join(tmpdir(), "investigate-"));
        return archive(bin, db, dir, input.query, abort);
      })();
      opening = pending;
      const transport = await pending;
      abort.throwIfAborted();
      await client.connect(transport, { signal: abort });
    }
    return client;
  }
  // One sequential stream per backend per investigation. Never expose a proxy.
  const concepts: Source[] = [];
  const pin = process.env.INVESTIGATE_WAZAP_OWNER_SHA256;
  if (account && pin) concepts.push("whatsapp");
  if (readOnly && process.env.INVESTIGATE_MEZZENGER_CONCEPTS === "1") concepts.push("mezzenger");
  const root = process.env.WAZAP_DATA_DIR ?? join(homedir(), ".wazap");
  const guard = pin ? () => !!account && verifyOwner(root, account, pin) : undefined;
  const call: Call = async (source, name, args, abort, deadline) => {
    if (name !== "search" && name !== "find_contact") throw new SourceError("backend_error");
    const client = clients.get(source) ?? (await connect(source, abort));
    abort.throwIfAborted();
    if (
      name === "search" &&
      args.match === "auto" &&
      (source === "whatsapp"
        ? process.env.INVESTIGATE_WAZAP_LOCAL_RECALL !== "1"
        : !readOnly && !process.env.INVESTIGATE_MEZZENGER_EMBED_URL)
    )
      args.match = "words";
    if (args.concepts && source === "whatsapp") {
      if (!pin || !account || args.account_id !== account) throw new SourceError("backend_error");
      return searchDirect(
        root,
        account,
        pin,
        args.concepts as string[][],
        args.since ? Date.parse(String(args.since)) : 0,
        args.until ? Date.parse(String(args.until)) : Number.MAX_SAFE_INTEGER,
        abort,
        Math.min(deadline, performance.now() + 1500)
      );
    }
    const response = await client.callTool({ name, arguments: args }, undefined, { signal: abort });
    if (response.isError) throw new SourceError("backend_error");
    if (!isRow(response.structuredContent)) throw new SourceError("structured_required");
    return response.structuredContent;
  };
  try {
    return await investigate(input, call, { account, links: config?.pairs, signal, concepts, guard });
  } finally {
    await http?.terminateSession().catch(() => {});
    await Promise.allSettled([...clients.values()].map((client) => client.close()));
    await opening?.catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
