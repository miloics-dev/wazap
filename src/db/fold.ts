/**
 * The trigram index's fold, in JavaScript: what FTS5's trigram tokenizer with
 * remove_diacritics 1 does to each code point — case folding in every script
 * it knows, diacritics removed only where SQLite removes them — and nothing
 * else. The short-query scan and the hybrid query words match through this,
 * so a message a two-letter query finds is one the index would find too.
 * The table is generated from SQLite (scripts/gen-fold-table.mjs).
 */
import { FOLD_RUNS } from "./fold-table.js";

// Bitmasks for SQLite's removable combining marks in U+0300..U+0331.
// Low 32 bits cover 0x0300..0x031f; high 18 bits cover 0x0320..0x0331.
const DIAC_LO =
  (1 << 0x00) | (1 << 0x01) | (1 << 0x02) | (1 << 0x03) | (1 << 0x04) | (1 << 0x06) | (1 << 0x07) |
  (1 << 0x08) | (1 << 0x09) | (1 << 0x0a) | (1 << 0x0b) | (1 << 0x0c) | (1 << 0x0f) | (1 << 0x11) |
  (1 << 0x1b);
const DIAC_HI =
  (1 << 0x03) | (1 << 0x04) | (1 << 0x05) | (1 << 0x06) | (1 << 0x07) | (1 << 0x08) | (1 << 0x0d) |
  (1 << 0x0e) | (1 << 0x10) | (1 << 0x11);

function removedDiacritic(cp: number): boolean {
  if (cp < 0x0300 || cp > 0x0331) return false;
  const off = cp - 0x0300;
  return off < 32 ? ((DIAC_LO >>> off) & 1) !== 0 : ((DIAC_HI >>> (off - 32)) & 1) !== 0;
}

const BMP = new Uint16Array(0x10000);
const ASTRAL = new Map<number, number>();
for (let cp = 0; cp < BMP.length; cp++) BMP[cp] = cp;
for (const [first, count, delta, step] of FOLD_RUNS) {
  for (let k = 0; k < count; k++) {
    const cp = first + k * step;
    if (cp < 0x10000) BMP[cp] = cp + delta;
    else ASTRAL.set(cp, cp + delta);
  }
}

/** Lazy reverse map from folded code point to extra source code points that fold into it. */
let reverseFold: Map<number, number[]> | null = null;
function reverseMap(): Map<number, number[]> {
  if (reverseFold !== null) return reverseFold;
  const map = new Map<number, number[]>();
  for (const [first, count, delta, step] of FOLD_RUNS) {
    if (delta === 0) continue;
    for (let k = 0; k < count; k++) {
      const cp = first + k * step;
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const target = cp + delta;
      let list = map.get(target);
      if (list === undefined) map.set(target, (list = []));
      list.push(cp);
    }
  }
  reverseFold = map;
  return map;
}

/** Every code point that folds to `target`, itself included when it folds to itself. */
function sourcesOf(target: number): number[] {
  const out: number[] = [];
  if (target < 0x10000) {
    if (BMP[target] === target && !(target >= 0xd800 && target <= 0xdfff)) out.push(target);
  } else if (!ASTRAL.has(target)) {
    out.push(target);
  }
  const extra = reverseMap().get(target);
  if (extra !== undefined) {
    for (let i = 0; i < extra.length; i++) out.push(extra[i]!);
  }
  return out;
}

/**
 * Source characters of the rarest code point in `foldedNeedle` when at most
 * `maxSources` code points fold to it; null otherwise. Used as a sound SQL
 * `instr()` prefilter for short-query scans.
 */
export function rarestSourcesOf(foldedNeedle: string, maxSources = 8): string[] | null {
  let best: number[] | null = null;
  for (let i = 0; i < foldedNeedle.length; i++) {
    let cp = foldedNeedle.charCodeAt(i);
    if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < foldedNeedle.length) {
      const low = foldedNeedle.charCodeAt(i + 1);
      if (low >= 0xdc00 && low < 0xe000) {
        cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (removedDiacritic(cp)) continue;
    const sources = sourcesOf(cp);
    if (best === null || sources.length < best.length) {
      best = sources;
      if (best.length <= 1) break;
    }
  }
  if (best === null || best.length === 0 || best.length > maxSources) return null;
  return best.map((source) => String.fromCodePoint(source));
}

export function foldCodePoint(cp: number): number {
  return cp < 0x10000 ? BMP[cp]! : (ASTRAL.get(cp) ?? cp);
}

function fold(text: string, stripMarks: boolean): string {
  const len = text.length;
  let hasUpper = false;
  let nonAscii = false;
  for (let i = 0; i < len; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0x80) {
      nonAscii = true;
      break;
    }
    if (unit >= 0x41 && unit <= 0x5a) hasUpper = true;
  }
  if (!nonAscii) return hasUpper ? text.toLowerCase() : text;
  let out = "";
  let spanStart = 0;
  for (let i = 0; i < len; i++) {
    let cp = text.charCodeAt(i);
    let step = 1;
    if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < len) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low < 0xe000) {
        cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        step = 2;
      }
    }
    if (stripMarks && removedDiacritic(cp)) {
      if (i > spanStart) out += text.slice(spanStart, i);
      spanStart = i + step;
      if (step === 2) i++;
      continue;
    }
    const folded = cp < 0x10000 ? BMP[cp]! : (ASTRAL.get(cp) ?? cp);
    if (folded !== cp) {
      if (i > spanStart) out += text.slice(spanStart, i);
      out += String.fromCodePoint(folded);
      spanStart = i + step;
    }
    if (step === 2) i++;
  }
  if (spanStart === 0) return text;
  if (spanStart < len) out += text.slice(spanStart);
  return out;
}

export function foldText(text: string): string {
  return fold(text, false);
}

/** Search-token folding also discards SQLite's removable combining marks. */
export function foldSearchText(text: string): string {
  return fold(text, true);
}

function hasAnyHint(text: string, hints: readonly string[]): boolean {
  for (let i = 0; i < hints.length; i++) {
    if (text.includes(hints[i]!)) return true;
  }
  return false;
}

/**
 * A test for whether a text, folded, contains `foldedNeedle`, without
 * building the folded text: code points are folded as they are read and
 * matched against the needle's. What the short-query scan runs on every row.
 */
export function foldedMatcher(foldedNeedle: string): (text: string) => boolean {
  const needle: number[] = [];
  for (let i = 0; i < foldedNeedle.length; i++) {
    let cp = foldedNeedle.charCodeAt(i);
    if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < foldedNeedle.length) {
      const low = foldedNeedle.charCodeAt(i + 1);
      if (low >= 0xdc00 && low < 0xe000) {
        cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        i++;
      }
    }
    if (!removedDiacritic(cp)) needle.push(cp);
  }
  const m = needle.length;
  if (m === 0) return () => true;
  // A text can only match if it holds one of the characters that fold to the
  // needle's rarest one; a native indexOf rules most texts out without a fold.
  let bestSources: number[] | null = null;
  const seen = new Set<number>();
  for (let i = 0; i < m; i++) {
    const cp = needle[i]!;
    if (seen.has(cp)) continue;
    seen.add(cp);
    const sources = sourcesOf(cp);
    if (bestSources === null || sources.length < bestSources.length) {
      bestSources = sources;
      if (bestSources.length <= 1) break;
    }
  }
  const hints = bestSources !== null && bestSources.length <= 8 ? bestSources.map((s) => String.fromCodePoint(s)) : null;

  if (m === 1) {
    const target = needle[0]!;
    if (hints !== null) {
      if (hints.length === 1) {
        const h0 = hints[0]!;
        return (text: string): boolean => text.includes(h0);
      }
      if (hints.length === 2) {
        const h0 = hints[0]!;
        const h1 = hints[1]!;
        return (text: string): boolean => text.includes(h0) || text.includes(h1);
      }
      return (text: string): boolean => hasAnyHint(text, hints);
    }
    return (text: string): boolean => {
      for (let i = 0; i < text.length; i++) {
        let cp = text.charCodeAt(i);
        if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < text.length) {
          const low = text.charCodeAt(i + 1);
          if (low >= 0xdc00 && low < 0xe000) {
            cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
            i++;
          }
        }
        if (removedDiacritic(cp)) continue;
        if ((cp < 0x10000 ? BMP[cp]! : (ASTRAL.get(cp) ?? cp)) === target) return true;
      }
      return false;
    };
  }

  const prefilterPass =
    hints === null
      ? null
      : hints.length === 1
        ? (() => {
            const h0 = hints[0]!;
            return (text: string): boolean => text.includes(h0);
          })()
        : hints.length === 2
          ? (() => {
              const h0 = hints[0]!;
              const h1 = hints[1]!;
              return (text: string): boolean => text.includes(h0) || text.includes(h1);
            })()
          : (text: string): boolean => hasAnyHint(text, hints);

  if (m === 2) {
    const n0 = needle[0]!;
    const n1 = needle[1]!;
    return (text: string): boolean => {
      if (prefilterPass !== null && !prefilterPass(text)) return false;
      let prev = -1;
      for (let i = 0; i < text.length; i++) {
        let cp = text.charCodeAt(i);
        if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < text.length) {
          const low = text.charCodeAt(i + 1);
          if (low >= 0xdc00 && low < 0xe000) {
            cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
            i++;
          }
        }
        if (removedDiacritic(cp)) continue;
        const folded = cp < 0x10000 ? BMP[cp]! : (ASTRAL.get(cp) ?? cp);
        if (prev === n0 && folded === n1) return true;
        prev = folded;
      }
      return false;
    };
  }

  const last = needle[m - 1]!;
  const window = new Int32Array(m);
  return (text: string): boolean => {
    if (prefilterPass !== null && !prefilterPass(text)) return false;
    let filled = 0;
    let pos = 0;
    for (let i = 0; i < text.length; i++) {
      let cp = text.charCodeAt(i);
      if (cp >= 0xd800 && cp < 0xdc00 && i + 1 < text.length) {
        const low = text.charCodeAt(i + 1);
        if (low >= 0xdc00 && low < 0xe000) {
          cp = (cp - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
          i++;
        }
      }
      if (removedDiacritic(cp)) continue;
      const folded = cp < 0x10000 ? BMP[cp]! : (ASTRAL.get(cp) ?? cp);
      window[pos] = folded;
      pos = pos + 1 === m ? 0 : pos + 1;
      if (filled < m) filled++;
      if (filled === m && folded === last) {
        let match = true;
        for (let k = 0; k < m; k++) {
          if (window[(pos + k) % m] !== needle[k]) {
            match = false;
            break;
          }
        }
        if (match) return true;
      }
    }
    return false;
  };
}

export function foldedIncludes(text: string, foldedNeedle: string): boolean {
  return foldedMatcher(foldedNeedle)(text);
}
