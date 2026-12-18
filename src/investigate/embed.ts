/** Mezzenger command embedder. Only the original question may leave this process. */
import { createHash } from "node:crypto";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { z } from "zod";

export const embedScript = fileURLToPath(import.meta.url);
export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export function endpoint(url: string, model: string) {
  const match = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/v1\/embeddings$/.exec(url);
  if (!match || Number(match[1]) > 65535 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model))
    throw new Error("Invalid local embedder");
  return { port: Number(match[1]), model, key: `http:${model}@127.0.0.1:${match[1]}` };
}

const reply = z.object({
  data: z.tuple([z.object({ index: z.literal(0).optional(), embedding: z.array(z.number()).min(1).max(16384) })]),
});

export function queryVector(text: string, target: ReturnType<typeof endpoint>, expected: string, post = request) {
  if (text.length > 500 || digest(text) !== expected) throw new Error("Unexpected text");
  return new Promise<number[]>((resolve, reject) => {
    // Native HTTP with a numeric address, no shared agent/proxy, no redirects.
    const req = post(
      {
        hostname: "127.0.0.1",
        port: target.port,
        path: "/v1/embeddings",
        method: "POST",
        agent: false,
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(6000),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          reject(new Error("Local embedding unavailable"));
          return;
        }
        let data = "";
        res.setEncoding("utf8");
        res.on("error", reject);
        res.on("data", (chunk) => {
          data += chunk;
          if (data.length > 512000) res.destroy(new Error("Response too large"));
        });
        res.on("end", () => {
          try {
            resolve(reply.parse(JSON.parse(data)).data[0].embedding);
          } catch {
            reject(new Error("Invalid vector"));
          }
        });
      }
    );
    req.on("error", reject);
    req.end(JSON.stringify({ model: target.model, input: [text] }));
  });
}

async function run() {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 8192) throw new Error("Invalid input");
  }
  const { texts } = z.object({ texts: z.tuple([z.string()]) }).parse(JSON.parse(input));
  const target = endpoint(process.env.QUERY_URL ?? "", process.env.QUERY_MODEL ?? "");
  const vector = await queryVector(texts[0], target, process.env.QUERY_DIGEST ?? "");
  process.stdout.write(JSON.stringify({ vectors: [vector] }) + "\n");
}

if (process.argv[1] === embedScript)
  run().catch(() => {
    process.exitCode = 1;
  });
