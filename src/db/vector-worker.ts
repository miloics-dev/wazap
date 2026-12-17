import { parentPort } from "node:worker_threads";
import { TopK } from "./vectors.js";
import { ADMISSION_CAP, type ScanRequest, type ScanResult } from "./vector-cache.js";
import { SimdDotScratch, simdIntCutoff } from "./vector-simd.js";

const dotOut = new Float64Array(4);
const scratchAdmissions = new Float64Array(ADMISSION_CAP * 2);
const simd = SimdDotScratch.create();

/** Exact 4-row batched dot product matching int8Similarity bit-for-bit. */
function dot4RowsExact(
  unit: Float64Array,
  vectors: Int8Array,
  dims: number,
  off0: number,
  off1: number,
  off2: number,
  off3: number,
  out: Float64Array
): void {
  let d0 = 0,
    d1 = 0,
    d2 = 0,
    d3 = 0;
  let i = 0;
  const n4 = dims - 3;
  for (; i < n4; i += 4) {
    const u0 = unit[i]!,
      u1 = unit[i + 1]!,
      u2 = unit[i + 2]!,
      u3 = unit[i + 3]!;
    const p0 = off0 + i;
    d0 += u0 * vectors[p0]! + u1 * vectors[p0 + 1]! + u2 * vectors[p0 + 2]! + u3 * vectors[p0 + 3]!;
    const p1 = off1 + i;
    d1 += u0 * vectors[p1]! + u1 * vectors[p1 + 1]! + u2 * vectors[p1 + 2]! + u3 * vectors[p1 + 3]!;
    const p2 = off2 + i;
    d2 += u0 * vectors[p2]! + u1 * vectors[p2 + 1]! + u2 * vectors[p2 + 2]! + u3 * vectors[p2 + 3]!;
    const p3 = off3 + i;
    d3 += u0 * vectors[p3]! + u1 * vectors[p3 + 1]! + u2 * vectors[p3 + 2]! + u3 * vectors[p3 + 3]!;
  }
  for (; i < dims; i++) {
    const u = unit[i]!;
    d0 += u * vectors[off0 + i]!;
    d1 += u * vectors[off1 + i]!;
    d2 += u * vectors[off2 + i]!;
    d3 += u * vectors[off3 + i]!;
  }
  out[0] = d0;
  out[1] = d1;
  out[2] = d2;
  out[3] = d3;
}

function dot1RowExact(unit: Float64Array, vectors: Int8Array, dims: number, off: number): number {
  let d = 0;
  let i = 0;
  const n4 = dims - 3;
  for (; i < n4; i += 4) {
    const p = off + i;
    d +=
      unit[i]! * vectors[p]! +
      unit[i + 1]! * vectors[p + 1]! +
      unit[i + 2]! * vectors[p + 2]! +
      unit[i + 3]! * vectors[p + 3]!;
  }
  for (; i < dims; i++) d += unit[i]! * vectors[off + i]!;
  return d;
}

parentPort!.on("message", (request: ScanRequest) => {
  const { dimensions, start, end, unit, limit, floor } = request;
  // Fixed-length views on the growable SAB avoid V8's GSAB length-tracking slow path.
  const vectors = new Int8Array(request.vectors, 0, request.vectorsByteLength),
    order = new Float64Array(request.order, 0, request.orderLength);
  const top = new TopK(limit);
  let count = 0;
  const rawFloor = floor * 127 - 1e-9;
  let rawTop = -Infinity;

  const simdQuery = simd !== null && end - start >= 32 ? simd.prepareQuery(unit) : null;
  let intCutoff = simdQuery !== null ? simdIntCutoff(Math.max(0, rawFloor), simdQuery) : -2_147_483_648;

  const admit = (id: number, dot: number): boolean => {
    if (dot <= 0 || dot < rawFloor || dot <= rawTop) return true;
    const score = dot / 127;
    if (score <= 0 || score < floor || score <= top.floor) return true;
    if (count === ADMISSION_CAP) return false;
    top.push(score, id);
    const tf = top.floor;
    rawTop = tf === -Infinity ? -Infinity : tf * 127 - 1e-9;
    if (simdQuery !== null) intCutoff = simdIntCutoff(Math.max(0, rawFloor, rawTop), simdQuery);
    scratchAdmissions[2 * count] = id;
    scratchAdmissions[2 * count + 1] = score;
    count++;
    return true;
  };

  if (simd !== null && simdQuery !== null) {
    const scratchI8 = simd.i8;
    const out = simd.out;
    const vecBase = simd.vecOffset;
    const maxBatch = simdQuery.maxBatch;
    for (let i = start; i < end; ) {
      const batchCount = Math.min(maxBatch, end - i);
      let dst = vecBase;
      for (let k = 0; k < batchCount; k++) {
        const off = order[2 * (i + k) + 1]! * dimensions;
        scratchI8.set(vectors.subarray(off, off + dimensions), dst);
        dst += dimensions;
      }
      simd.scoreBatch(dimensions, batchCount);
      for (let k = 0; k < batchCount; k++) {
        if (out[k]! <= intCutoff) continue;
        const base = 2 * (i + k);
        const id = order[base]!;
        const off = order[base + 1]! * dimensions;
        if (!admit(id, dot1RowExact(unit, vectors, dimensions, off))) {
          parentPort!.postMessage({ admissions: new Float64Array(0), count: 0, capped: true } satisfies ScanResult);
          return;
        }
      }
      i += batchCount;
    }
  } else {
    let i = start;
    const end4 = end - 3;
    for (; i < end4; i += 4) {
      const base = 2 * i;
      const id0 = order[base]!,
        off0 = order[base + 1]! * dimensions;
      const id1 = order[base + 2]!,
        off1 = order[base + 3]! * dimensions;
      const id2 = order[base + 4]!,
        off2 = order[base + 5]! * dimensions;
      const id3 = order[base + 6]!,
        off3 = order[base + 7]! * dimensions;
      dot4RowsExact(unit, vectors, dimensions, off0, off1, off2, off3, dotOut);
      if (
        !admit(id0, dotOut[0]!) ||
        !admit(id1, dotOut[1]!) ||
        !admit(id2, dotOut[2]!) ||
        !admit(id3, dotOut[3]!)
      ) {
        parentPort!.postMessage({ admissions: new Float64Array(0), count: 0, capped: true } satisfies ScanResult);
        return;
      }
    }
    for (; i < end; i++) {
      const base = 2 * i;
      const id = order[base]!,
        off = order[base + 1]! * dimensions;
      if (!admit(id, dot1RowExact(unit, vectors, dimensions, off))) {
        parentPort!.postMessage({ admissions: new Float64Array(0), count: 0, capped: true } satisfies ScanResult);
        return;
      }
    }
  }
  const packed = new Float64Array(count * 2);
  if (count > 0) packed.set(scratchAdmissions.subarray(0, count * 2));
  parentPort!.postMessage({ admissions: packed, count, capped: false } satisfies ScanResult, [packed.buffer]);
});
