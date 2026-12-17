/**
 * Zero-dependency WebAssembly SIMD (`i32x4.dot_i16x8_s`) prefilter for Int8 x Float64 dot products.
 *
 * Quantizes the Float64 unit query vector to signed Int16 with a mathematically proven
 * overflow-free scale `S` (128 * ||q16||_1 <= 2e9 < INT32_MAX) and exact upper-bound error
 * margin `128 * sum(|unit[i] - q16[i] / S|)`.
 *
 * Any stored Int8 vector whose quantized SIMD dot product falls at or below `(cutoff - margin) * S`
 * is provably incapable of reaching `cutoff` under exact IEEE-754 Float64 arithmetic and is skipped
 * without ever evaluating the Float64 dot product. Surviving candidates are scored with the exact
 * Float64 kernel, guaranteeing 100% bit-for-bit parity with scalar `int8Similarity`.
 */

const WASM_PAGES = 16; // 1 MiB scratch memory per instance
const MEM_BYTES = WASM_PAGES * 65_536;
const Q16_OFFSET = 0; // 32 KiB -> up to 16,384 Int16 dims
const OUT_OFFSET = 32_768; // 32 KiB -> up to 8,192 Int32 outputs
const VEC_OFFSET = 65_536; // 960 KiB -> 320 rows @ 3072d or 1280 rows @ 768d
const MAX_SIMD_DIMS = 16_384;
const MAX_OUT_COUNT = 8_192;
const INT32_SAFE_CAP = 2_000_000_000;

function leb(n: number): number[] {
  const out: number[] = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n !== 0) b |= 0x80;
    out.push(b);
  } while (n !== 0);
  return out;
}

function sleb(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const b = n & 0x7f;
    n >>= 7;
    if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

function buildDotModuleBytes(): Uint8Array<ArrayBuffer> {
  const sec = (id: number, body: number[]): number[] => [id, ...leb(body.length), ...body];
  const encStr = (s: string): number[] => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))];
  const typeSec = sec(1, [
    2,
    0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, // dot(vec, q16, dims) -> i32
    0x60, 5, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0, // dotBatch(vecs, q16, dims, count, out) -> void
  ]);
  const importSec = sec(2, [1, ...encStr("env"), ...encStr("mem"), 0x02, 0x00, ...leb(WASM_PAGES)]);
  const funcSec = sec(3, [2, 0, 1]);
  const exportSec = sec(7, [2, ...encStr("dot"), 0x00, 0, ...encStr("dotBatch"), 0x00, 1]);
  const v128Zero = [0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];

  // func 0: dot(vec=0, q16=1, dims=2) -> i32; locals: 3=end(i32), 4=acc(v128), 5=v8(v128), 6=sum(i32)
  const dotBody = [
    3,
    1, 0x7f,
    2, 0x7b,
    1, 0x7f,
    0x20, 0, 0x20, 2, 0x41, ...sleb(-16), 0x71, 0x6a, 0x21, 3,
    ...v128Zero, 0x21, 4,
    0x02, 0x40, 0x03, 0x40,
      0x20, 0, 0x20, 3, 0x4f, 0x0d, 1,
      0x20, 0, 0xfd, 0x00, 0x00, 0x00, 0x21, 5,
      0x20, 4,
      0x20, 5, 0xfd, 0x87, 0x01, // i16x8.extend_low_i8x16_s
      0x20, 1, 0xfd, 0x00, 0x00, 0x00,
      0xfd, 0xba, 0x01, // i32x4.dot_i16x8_s
      0xfd, 0xae, 0x01, // i32x4.add
      0x20, 5, 0xfd, 0x88, 0x01, // i16x8.extend_high_i8x16_s
      0x20, 1, 0xfd, 0x00, 0x00, 16,
      0xfd, 0xba, 0x01,
      0xfd, 0xae, 0x01,
      0x21, 4,
      0x20, 0, 0x41, ...sleb(16), 0x6a, 0x21, 0,
      0x20, 1, 0x41, ...sleb(32), 0x6a, 0x21, 1,
      0x0c, 0,
    0x0b, 0x0b,
    0x20, 4, 0xfd, 0x1b, 0,
    0x20, 4, 0xfd, 0x1b, 1, 0x6a,
    0x20, 4, 0xfd, 0x1b, 2, 0x6a,
    0x20, 4, 0xfd, 0x1b, 3, 0x6a,
    0x21, 6,
    // Scalar tail for dims % 16
    0x20, 3, 0x20, 2, 0x41, 15, 0x71, 0x6a, 0x21, 3,
    0x02, 0x40, 0x03, 0x40,
      0x20, 0, 0x20, 3, 0x4f, 0x0d, 1,
      0x20, 6,
      0x20, 0, 0x2c, 0x00, 0x00, // i32.load8_s
      0x20, 1, 0x2e, 0x00, 0x00, // i32.load16_s
      0x6c, 0x6a, 0x21, 6,
      0x20, 0, 0x41, 1, 0x6a, 0x21, 0,
      0x20, 1, 0x41, 2, 0x6a, 0x21, 1,
      0x0c, 0,
    0x0b, 0x0b,
    0x20, 6, 0x0b,
  ];

  // func 1: dotBatch(vecs=0, q16=1, dims=2, count=3, out=4) -> void; local 5=i
  const batchBody = [
    1, 1, 0x7f,
    0x41, 0, 0x21, 5,
    0x02, 0x40, 0x03, 0x40,
      0x20, 5, 0x20, 3, 0x4f, 0x0d, 1,
      0x20, 4,
      0x20, 0, 0x20, 1, 0x20, 2, 0x10, 0,
      0x36, 0x02, 0x00, // i32.store
      0x20, 0, 0x20, 2, 0x6a, 0x21, 0,
      0x20, 4, 0x41, 4, 0x6a, 0x21, 4,
      0x20, 5, 0x41, 1, 0x6a, 0x21, 5,
      0x0c, 0,
    0x0b, 0x0b, 0x0b,
  ];

  const codeSec = sec(10, [2, ...leb(dotBody.length), ...dotBody, ...leb(batchBody.length), ...batchBody]);
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...importSec, ...funcSec, ...exportSec, ...codeSec]);
}

let compiledModule: WebAssembly.Module | null | undefined;

function getDotModule(): WebAssembly.Module | null {
  if (compiledModule !== undefined) return compiledModule;
  try {
    compiledModule = new WebAssembly.Module(buildDotModuleBytes());
  } catch {
    compiledModule = null;
  }
  return compiledModule;
}

export interface SimdQuery {
  scale: number;
  errMargin: number;
  maxBatch: number;
}

export class SimdDotScratch {
  readonly u8: Uint8Array;
  readonly i8: Int8Array;
  readonly out: Int32Array;
  readonly vecOffset = VEC_OFFSET;
  private readonly q16: Int16Array;
  private readonly dotBatchFn: (vecs: number, q16: number, dims: number, count: number, out: number) => void;

  private constructor(
    mem: WebAssembly.Memory,
    dotBatchFn: (vecs: number, q16: number, dims: number, count: number, out: number) => void
  ) {
    this.u8 = new Uint8Array(mem.buffer);
    this.i8 = new Int8Array(mem.buffer);
    this.q16 = new Int16Array(mem.buffer, Q16_OFFSET, MAX_SIMD_DIMS);
    this.out = new Int32Array(mem.buffer, OUT_OFFSET, MAX_OUT_COUNT);
    this.dotBatchFn = dotBatchFn;
  }

  static create(): SimdDotScratch | null {
    const mod = getDotModule();
    if (mod === null) return null;
    try {
      const mem = new WebAssembly.Memory({ initial: WASM_PAGES, maximum: WASM_PAGES });
      const inst = new WebAssembly.Instance(mod, { env: { mem } });
      const dotBatchFn = inst.exports.dotBatch as (vecs: number, q16: number, dims: number, count: number, out: number) => void;
      return new SimdDotScratch(mem, dotBatchFn);
    } catch {
      return null;
    }
  }

  /**
   * Quantizes `unit` into `q16` scratch with a provable overflow-free scale and exact error bound.
   * Returns null if `unit` is too small/large or invalid (caller falls back to exact JS).
   */
  prepareQuery(unit: Float64Array): SimdQuery | null {
    const dims = unit.length;
    if (dims < 16 || dims > MAX_SIMD_DIMS) return null;
    let maxAbs = 0;
    let unitL1 = 0;
    for (let i = 0; i < dims; i++) {
      const a = Math.abs(unit[i]!);
      if (!Number.isFinite(a)) return null;
      if (a > maxAbs) maxAbs = a;
      unitL1 += a;
    }
    if (maxAbs === 0 || unitL1 === 0) return null;
    let scale = Math.min(32_767 / maxAbs, Math.floor(1_900_000_000 / (128 * unitL1)));
    if (!(scale >= 1)) return null;

    let qL1 = 0;
    let errSum = 0;
    for (let i = 0; i < dims; i++) {
      const qv = Math.round(unit[i]! * scale);
      this.q16[i] = qv;
      qL1 += Math.abs(qv);
      errSum += Math.abs(unit[i]! - qv / scale);
    }
    if (128 * qL1 > INT32_SAFE_CAP) {
      scale = Math.floor(scale / 2);
      if (!(scale >= 1)) return null;
      qL1 = 0;
      errSum = 0;
      for (let i = 0; i < dims; i++) {
        const qv = Math.round(unit[i]! * scale);
        this.q16[i] = qv;
        qL1 += Math.abs(qv);
        errSum += Math.abs(unit[i]! - qv / scale);
      }
      if (128 * qL1 > INT32_SAFE_CAP) return null;
    }

    const maxBatch = Math.min(MAX_OUT_COUNT, Math.floor((MEM_BYTES - VEC_OFFSET) / dims));
    if (maxBatch < 1) return null;
    return { scale, errMargin: 128 * errSum + 1e-6, maxBatch };
  }

  /** Scores `count` packed Int8 vectors starting at `vecOffset` into `this.out[0..count-1]`. */
  scoreBatch(dims: number, count: number): void {
    this.dotBatchFn(VEC_OFFSET, Q16_OFFSET, dims, count, OUT_OFFSET);
  }
}

/** Integer lower cutoff for SIMD prefilter: any `out[k] <= cutoff` provably cannot beat `rawMinDot`. */
export function simdIntCutoff(rawMinDot: number, query: SimdQuery): number {
  const scaled = (rawMinDot - query.errMargin) * query.scale;
  return scaled <= -2_147_483_648 ? -2_147_483_648 : Math.floor(scaled);
}
