/**
 * Local visual feature extractor bridge (the `vision-embed` helper, Apple
 * Vision) and calibrated scoring math for `search_by_image`
 * (WAZAP_VISUAL_INDEX=local).
 *
 * The helper is compiled once from vision-embed-swift.ts into `<dataDir>/bin/`
 * on macOS with the Xcode Command Line Tools, as ocr.ts does its own. It runs
 * through the shared native helper slots with bounded concurrency, memory and
 * time; nothing ever leaves the machine.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { callCancelled, throwIfCancelled } from "./cancel.js";
import { log } from "./logger.js";
import { helperSlots, NativeMemoryError, residentBytes, runNative } from "./native-run.js";
import { swiftcBin } from "./ocr.js";
import { which } from "./transcribe/local.js";
import { VISION_EMBED_SWIFT } from "./vision-embed-swift.js";

/** Calibrated scoring thresholds shared with mezzenger. */
export const VISUAL_EXACT_MAX_HAMMING = 6;
export const VISUAL_EXACT_MIN_FULL_COS = 0.6;
export const VISUAL_EXACT_FULL_COS = 0.95;
export const VISUAL_EXACT_WIDE_HAMMING = 8;
export const VISUAL_EXACT_WIDE_MIN_FULL_COS = 0.65;
export const VISUAL_AUTO_MIN_SIMILARITY = 0.78;
export const VISUAL_SIMILAR_MIN_SIMILARITY = 0.72;
export const VISUAL_FULL_WEIGHT = 0.4;
export const VISUAL_ANIMAL_WEIGHT = 0.6;
export const VISUAL_MISSING_ANIMAL_PENALTY = 0.95;

const INFO_TIMEOUT_MS = 10_000;
const QUERY_TIMEOUT_MS = 30_000;
const BATCH_TIMEOUT_MS = 180_000;
const BATCH_MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const VISUAL_RSS_BYTES = 768 * 1024 * 1024;
const RSS_POLL_MS = 250;
const COMPILE_TIMEOUT_MS = 120_000;
const COMPILE_RSS_BYTES = 1024 * 1024 * 1024;
const HELPER_HASH = createHash("sha256").update(VISION_EMBED_SWIFT).digest("hex").slice(0, 12);

/** What to tell a user whose machine cannot run the helper. */
export const VISUAL_HELPER_MISSING =
  process.platform === "darwin"
    ? "the visual helper could not be built: install the Xcode Command Line Tools (`xcode-select --install`) and restart wazap"
    : "search_by_image needs macOS (Apple Vision); set WAZAP_VISION_EMBED_BIN to a compatible vision-embed build elsewhere";

export type VisualSearchMode = "auto" | "exact" | "similar";

export interface VisualBackendInfo {
  version: string;
  backend: string;
  model: string;
  dims: number;
  quant: string;
  phash: string;
  animals: boolean;
}

export interface VisualExtract {
  path: string;
  ok: boolean;
  error?: string;
  width?: number;
  height?: number;
  dhash?: string;
  dhashRot?: string[];
  model?: string;
  dims?: number;
  fullVec?: Int8Array;
  animalVec?: Int8Array;
  animalLabel?: string;
  animalConf?: number;
}

export type VisualQueryRunner = (imagePath: string, signal?: AbortSignal) => Promise<VisualExtract>;
export type VisualBatchRunner = (imagePaths: readonly string[], signal?: AbortSignal) => Promise<VisualExtract[]>;
export type VisualInfoRunner = (signal?: AbortSignal) => Promise<VisualBackendInfo>;

const infoCache = new Map<string, Promise<VisualBackendInfo>>();

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where the helper compiled from this build's source lives inside `dataDir`. */
export function visionEmbedBinaryPath(dataDir: string): string {
  return join(dataDir, "bin", `wazap-vision-embed-${HELPER_HASH}`);
}

/** A binary named by WAZAP_VISION_EMBED_BIN (a development knob), when executable. */
function overrideBin(): string | null {
  const raw = process.env.WAZAP_VISION_EMBED_BIN?.trim();
  return raw && isExecutable(raw) ? raw : null;
}

/** A separately installed `vision-embed` (PATH, ~/.local/bin, Homebrew): the fallback when nothing can compile. */
function installedBin(dataDir?: string): string | null {
  const onPath = which("vision-embed");
  if (onPath !== null) return onPath;
  const candidates: string[] = [
    join(homedir(), ".local", "bin", "vision-embed"),
    "/opt/homebrew/bin/vision-embed",
    "/usr/local/bin/vision-embed",
  ];
  if (dataDir !== undefined) candidates.unshift(join(dataDir, "bin", "vision-embed"));
  for (const candidate of candidates) {
    if (existsSync(candidate) && isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * The helper binary already on disk, without spawning: the override, then the
 * one compiled from this build's source, then a separately installed one.
 */
export function findVisionEmbed(dataDir?: string): string | null {
  const override = overrideBin();
  if (override !== null) return override;
  if (dataDir !== undefined && isExecutable(visionEmbedBinaryPath(dataDir))) return visionEmbedBinaryPath(dataDir);
  return installedBin(dataDir);
}

/** True when the helper is on disk or can be compiled here. */
export function visualAvailable(dataDir?: string): boolean {
  return findVisionEmbed(dataDir) !== null || (dataDir !== undefined && swiftcBin() !== null);
}

const compileCache = new Map<string, Promise<string | null>>();

/**
 * Compiles the helper into `<dataDir>/bin/` once, on macOS with swiftc.
 * Null elsewhere, without swiftc, or when the compile fails (logged).
 */
export function compileVisionEmbed(dataDir: string, signal?: AbortSignal): Promise<string | null> {
  const binPath = visionEmbedBinaryPath(dataDir);
  if (isExecutable(binPath)) return Promise.resolve(binPath);
  let pending = compileCache.get(binPath);
  if (pending === undefined) {
    pending = (async () => {
      const compiler = swiftcBin();
      if (compiler === null) return null;
      const binDir = join(dataDir, "bin");
      const suffix = randomBytes(6).toString("hex");
      const srcPath = join(binDir, `wazap-vision-embed-${suffix}.swift`);
      const tmpBin = join(binDir, `wazap-vision-embed-${suffix}.tmp`);
      try {
        await mkdir(binDir, { recursive: true, mode: 0o700 });
        await writeFile(srcPath, VISION_EMBED_SWIFT, { mode: 0o600 });
        await runNative(compiler, ["-O", "-whole-module-optimization", srcPath, "-o", tmpBin], {
          timeoutMs: COMPILE_TIMEOUT_MS,
          maxRssBytes: COMPILE_RSS_BYTES,
          ...(signal === undefined ? {} : { signal }),
        });
        await chmod(tmpBin, 0o700);
        await rename(tmpBin, binPath);
        log(`visual: compiled the vision-embed helper (${binPath})`);
        return binPath;
      } catch (err) {
        if (signal?.aborted !== true) log(`visual: compiling the vision-embed helper failed (${err instanceof Error ? err.message : "error"})`);
        return null;
      } finally {
        await rm(srcPath, { force: true }).catch(() => {});
        await rm(tmpBin, { force: true }).catch(() => {});
      }
    })();
    compileCache.set(binPath, pending);
    // A compile cut short by a shutdown, or one that failed, is tried again next time.
    void pending.then((result) => {
      if (result === null) compileCache.delete(binPath);
    });
  }
  return pending;
}

/** The helper to run: the override, the compiled one (compiling it first if need be), or an installed one. */
export async function ensureVisionEmbed(dataDir?: string, signal?: AbortSignal): Promise<string | null> {
  const override = overrideBin();
  if (override !== null) return override;
  if (dataDir !== undefined) {
    const compiled = await compileVisionEmbed(dataDir, signal);
    if (compiled !== null) return compiled;
  }
  return installedBin(dataDir);
}

/** Queries and caches `vision-embed info` for the active binary. */
export async function visualBackendInfo(dataDir?: string, signal?: AbortSignal): Promise<VisualBackendInfo> {
  const bin = await ensureVisionEmbed(dataDir, signal);
  if (bin === null) throw new Error(VISUAL_HELPER_MISSING);
  let pending = infoCache.get(bin);
  if (pending === undefined) {
    pending = runNative(bin, ["info"], {
      timeoutMs: INFO_TIMEOUT_MS,
      maxRssBytes: VISUAL_RSS_BYTES,
      ...(signal === undefined ? {} : { signal }),
    }).then(({ stdout }) => {
      const parsed = JSON.parse(stdout.trim()) as Partial<VisualBackendInfo>;
      if (typeof parsed.model !== "string" || parsed.model === "" || typeof parsed.dims !== "number" || parsed.dims <= 0) {
        throw new Error("vision-embed info returned an invalid payload");
      }
      return parsed as VisualBackendInfo;
    });
    infoCache.set(bin, pending);
    void pending.catch(() => {
      infoCache.delete(bin);
    });
  }
  return pending;
}

interface RawVisualExtract {
  path?: unknown;
  ok?: unknown;
  error?: unknown;
  width?: unknown;
  height?: unknown;
  dhash?: unknown;
  dhash_rot?: unknown;
  model?: unknown;
  dims?: unknown;
  vec?: unknown;
  animal_vec?: unknown;
  animal_label?: unknown;
  animal_conf?: unknown;
}

export function parseVisualExtractLine(line: string): VisualExtract {
  const raw = JSON.parse(line) as RawVisualExtract;
  const path = typeof raw.path === "string" ? raw.path : "";
  const ok = raw.ok === true;
  const base: VisualExtract = {
    path,
    ok,
    ...(typeof raw.error === "string" && raw.error !== "" ? { error: raw.error } : {}),
    ...(typeof raw.width === "number" ? { width: raw.width } : {}),
    ...(typeof raw.height === "number" ? { height: raw.height } : {}),
  };
  if (!ok) return base;
  if (typeof raw.model !== "string" || raw.model === "" || typeof raw.dims !== "number" || raw.dims <= 0 || typeof raw.vec !== "string") {
    return { path, ok: false, error: "incomplete vision-embed output" };
  }
  const fullBuf = Buffer.from(raw.vec, "base64");
  if (fullBuf.length !== raw.dims) {
    return { path, ok: false, error: `unexpected vector length ${fullBuf.length} (expected ${raw.dims})` };
  }
  const fullVec = new Int8Array(fullBuf.buffer, fullBuf.byteOffset, fullBuf.byteLength);
  let animalVec: Int8Array | undefined;
  if (typeof raw.animal_vec === "string" && raw.animal_vec !== "") {
    const aBuf = Buffer.from(raw.animal_vec, "base64");
    if (aBuf.length === raw.dims) {
      animalVec = new Int8Array(aBuf.buffer, aBuf.byteOffset, aBuf.byteLength);
    }
  }
  const dhashRot = Array.isArray(raw.dhash_rot)
    ? raw.dhash_rot.filter((item): item is string => typeof item === "string" && item.length > 0)
    : undefined;
  return {
    ...base,
    ...(typeof raw.dhash === "string" ? { dhash: raw.dhash } : {}),
    ...(dhashRot !== undefined && dhashRot.length > 0 ? { dhashRot } : {}),
    model: raw.model,
    dims: raw.dims,
    fullVec,
    ...(animalVec === undefined ? {} : { animalVec }),
    ...(typeof raw.animal_label === "string" && raw.animal_label !== "" ? { animalLabel: raw.animal_label } : {}),
    ...(typeof raw.animal_conf === "number" ? { animalConf: raw.animal_conf } : {}),
  };
}

/** Extracts visual features + 8-way dihedral dHashes for a query image. */
export async function extractVisualQuery(
  imagePath: string,
  dataDir?: string,
  signal?: AbortSignal
): Promise<VisualExtract> {
  const bin = await ensureVisionEmbed(dataDir, signal);
  if (bin === null) throw new Error(VISUAL_HELPER_MISSING);
  return helperSlots.run(async () => {
    const { stdout } = await runNative(bin, ["extract", "--rotations", "--", imagePath], {
      timeoutMs: QUERY_TIMEOUT_MS,
      maxRssBytes: VISUAL_RSS_BYTES,
      ...(signal === undefined ? {} : { signal }),
    });
    const line = stdout.trim();
    if (line === "") throw new Error("vision-embed returned empty output");
    return parseVisualExtractLine(line);
  }, signal);
}

/** Extracts visual features for an in-memory image buffer via a private temp file. */
export async function extractVisualBuffer(
  buffer: Buffer,
  mime: string,
  runner: VisualQueryRunner,
  signal?: AbortSignal
): Promise<VisualExtract> {
  const ext = /^image\/png/i.test(mime)
    ? ".png"
    : /^image\/webp/i.test(mime)
      ? ".webp"
      : /^image\/gif/i.test(mime)
        ? ".gif"
        : /^image\/heic|image\/heif/i.test(mime)
          ? ".heic"
          : ".jpg";
  const dir = await mkdtemp(join(tmpdir(), "wazap-visual-"));
  const file = join(dir, `${randomBytes(6).toString("hex")}${ext}`);
  try {
    await writeFile(file, buffer, { mode: 0o600 });
    return await runner(file, signal);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Extracts visual features for a batch of local image paths in one
 * `vision-embed extract --stdin` process under helperSlots, RSS, and timeout limits.
 */
export async function extractVisualBatch(
  paths: readonly string[],
  dataDir?: string,
  signal?: AbortSignal
): Promise<VisualExtract[]> {
  if (paths.length === 0) return [];
  const bin = await ensureVisionEmbed(dataDir, signal);
  if (bin === null) throw new Error(VISUAL_HELPER_MISSING);
  for (const p of paths) {
    if (p.includes("\0")) {
      throw new Error("vision-embed batch: image path contains NUL byte");
    }
  }
  return helperSlots.run(
    () =>
      new Promise<VisualExtract[]>((resolve, reject) => {
        try {
          throwIfCancelled(signal);
        } catch (err) {
          reject(err);
          return;
        }
        let settled = false;
        let overLimit = false;
        let stdoutOverflow = false;
        let timedOut = false;
        let reading = false;
        let stdout = "";
        let stdoutBytes = 0;
        let stderr = "";

        const child = spawn(bin, ["extract", "--stdin0"], {
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        const cleanup = (): void => {
          clearTimeout(timer);
          clearInterval(watch);
          signal?.removeEventListener("abort", onAbort);
        };
        const finish = (err: Error | null): void => {
          if (settled) return;
          settled = true;
          cleanup();
          if (err !== null) {
            reject(err);
            return;
          }
          try {
            const rows = stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .map(parseVisualExtractLine);
            resolve(rows);
          } catch (parseErr) {
            reject(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
          }
        };

        const onAbort = (): void => {
          child.kill("SIGKILL");
          finish(callCancelled());
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        const timer = setTimeout(() => {
          timedOut = true;
          child.kill("SIGKILL");
        }, BATCH_TIMEOUT_MS);
        timer.unref();

        const watch = setInterval(() => {
          if (reading || child.pid === undefined || child.exitCode !== null) return;
          reading = true;
          void residentBytes(child.pid).then((rss) => {
            reading = false;
            if (rss !== null && rss > VISUAL_RSS_BYTES && child.exitCode === null) {
              overLimit = true;
              child.kill("SIGKILL");
            }
          });
        }, RSS_POLL_MS);
        watch.unref();

        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdoutBytes += Buffer.byteLength(chunk, "utf8");
          if (stdoutBytes > BATCH_MAX_STDOUT_BYTES) {
            stdoutOverflow = true;
            child.kill("SIGKILL");
            return;
          }
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          if (stderr.length < 16_384) stderr += chunk;
        });
        child.on("error", (err) => finish(err));
        child.on("close", (code) => {
          if (overLimit) finish(new NativeMemoryError(VISUAL_RSS_BYTES, stderr));
          else if (stdoutOverflow) finish(new Error("vision-embed batch output exceeded limit"));
          else if (timedOut) finish(new Error("vision-embed batch timed out"));
          else if (signal?.aborted === true) finish(callCancelled());
          else if (code !== 0) finish(new Error(stderr.trim() || `vision-embed exited with code ${code ?? -1}`));
          else finish(null);
        });

        child.stdin.on("error", () => {
          /* closed early by child exit */
        });
        child.stdin.end(`${paths.join("\0")}\0`);
      }),
    signal
  );
}

// ---- Scoring helpers (identical calibrated contract to mezzenger) -----------

const HEX64_RE = /^[0-9a-f]+$/i;

export function parseHex64(hex: string): bigint | null {
  const trimmed = hex.trim();
  if (trimmed.length === 0 || trimmed.length > 16 || !HEX64_RE.test(trimmed)) return null;
  return BigInt(`0x${trimmed}`);
}

/** Splits a 64-bit hex hash into [hi32, lo32] unsigned 32-bit integers for zero-allocation SWAR Hamming distance. */
export function parseHex64Pair(hex: string): [number, number] | null {
  const trimmed = hex.trim();
  if (trimmed.length === 0 || trimmed.length > 16 || !HEX64_RE.test(trimmed)) return null;
  if (trimmed.length <= 8) return [0, parseInt(trimmed, 16) >>> 0];
  const split = trimmed.length - 8;
  return [parseInt(trimmed.slice(0, split), 16) >>> 0, parseInt(trimmed.slice(split), 16) >>> 0];
}

function popcnt32(v: number): number {
  let x = v >>> 0;
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

export function hamming64Pair(hi1: number, lo1: number, hi2: number, lo2: number): number {
  return popcnt32(hi1 ^ hi2) + popcnt32(lo1 ^ lo2);
}

export function hamming64(a: bigint, b: bigint): number {
  const lo = Number((a ^ b) & 0xffffffffn);
  const hi = Number(((a ^ b) >> 32n) & 0xffffffffn);
  return popcnt32(hi) + popcnt32(lo);
}

export function int8Norm(vec: Int8Array): number {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

export function int8Cosine(a: Int8Array, na: number, b: Int8Array, nb: number): number {
  if (na === 0 || nb === 0 || a.length !== b.length) return 0;
  let dot = 0;
  const n = a.length;
  let i = 0;
  for (; i + 3 < n; i += 4) {
    dot += a[i]! * b[i]! + a[i + 1]! * b[i + 1]! + a[i + 2]! * b[i + 2]! + a[i + 3]! * b[i + 3]!;
  }
  for (; i < n; i++) dot += a[i]! * b[i]!;
  return dot / (na * nb);
}

export interface VisualScoreResult {
  matchKind: "exact" | "similar";
  score: number;
  rankScore: number;
}

export function scoreVisualCandidate(
  mode: VisualSearchMode,
  minHamming: number,
  fullSim: number,
  animalSim: number | undefined,
  queryHasAnimal: boolean
): VisualScoreResult | null {
  let visualScore =
    animalSim !== undefined
      ? VISUAL_FULL_WEIGHT * fullSim + VISUAL_ANIMAL_WEIGHT * animalSim
      : queryHasAnimal
        ? VISUAL_MISSING_ANIMAL_PENALTY * fullSim
        : fullSim;

  const isExact =
    (minHamming <= VISUAL_EXACT_MAX_HAMMING && fullSim >= VISUAL_EXACT_MIN_FULL_COS) ||
    fullSim >= VISUAL_EXACT_FULL_COS ||
    (minHamming <= VISUAL_EXACT_WIDE_HAMMING && fullSim >= VISUAL_EXACT_WIDE_MIN_FULL_COS);

  if (isExact) {
    const hamScore = Math.max(0, 1 - minHamming / 64);
    const exactScore = 0.35 * hamScore + 0.65 * fullSim;
    if (visualScore < exactScore) visualScore = exactScore;
    return {
      matchKind: "exact",
      score: Math.max(0, Math.min(1, visualScore)),
      rankScore: 1 + exactScore,
    };
  }

  if (mode === "exact") return null;
  const floor = mode === "similar" ? VISUAL_SIMILAR_MIN_SIMILARITY : VISUAL_AUTO_MIN_SIMILARITY;
  if (visualScore < floor) return null;
  return {
    matchKind: "similar",
    score: Math.max(0, Math.min(1, visualScore)),
    rankScore: visualScore,
  };
}
