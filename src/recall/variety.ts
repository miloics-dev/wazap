/**
 * Variety in a ranked recall list, the rules the old recall index applied
 * after ranking, now over the fused hybrid ranking: a greedy walk in rank
 * order where a near-duplicate of a picked hit, or a hit from a chat that
 * already holds CHAT_SLOT_CAP leading slots, trails the list instead of
 * filling it. Demoted hits keep their score and sit behind the picked ones,
 * duplicates last, so a list scoped to a single chat keeps its order. The one
 * hit dropped is a copy of a better-ranked hit's exact words — a forward, a
 * paste — since it would only repeat that answer.
 */

import { splitFoldedWords } from "../db/names.js";

/** One chat holds at most this many leading slots; further hits yield to other chats first. */
export const CHAT_SLOT_CAP = 3;
/** Word overlap at or above this marks a hit a near-duplicate of a picked one. */
export const NEAR_DUP_JACCARD = 0.8;

const WS_RUN_RE = /\s+/g;
const COMBINING_DIACRITICS_RE = /[\u0300-\u036f]/g;

function foldForVariety(text: string): string {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) {
      return text.toLowerCase().normalize("NFD").replace(COMBINING_DIACRITICS_RE, "").normalize("NFC");
    }
  }
  return text.toLowerCase();
}

interface Profile {
  /** Folded, whitespace-collapsed text: two hits equal here differ only in case, accents or spacing. */
  norm: string;
  words: Set<string>;
}

function profile(text: string): Profile {
  const folded = foldForVariety(text);
  const words = new Set<string>(splitFoldedWords(folded));
  return { norm: folded.replace(WS_RUN_RE, " ").trim(), words };
}

/** Word Jaccard: two texts sharing most of their words are one answer. */
function nearDuplicate(a: Set<string>, b: Set<string>): boolean {
  if (a.size === 0 || b.size === 0) return false;
  const small = a.size <= b.size ? a : b;
  const big = a.size <= b.size ? b : a;
  // Upper bound on Jaccard is small.size / big.size; reject immediately if impossible.
  if (small.size < NEAR_DUP_JACCARD * big.size) return false;
  let shared = 0;
  for (const word of small) if (big.has(word)) shared++;
  return shared / (a.size + b.size - shared) >= NEAR_DUP_JACCARD;
}

export function diversify<T>(
  ranked: readonly T[],
  of: (hit: T) => { chat: string; text: string },
  chatCap: (chat: string) => number = () => CHAT_SLOT_CAP,
  limit?: number
): T[] {
  const picked: T[] = [];
  const overflow: T[] = [];
  const duplicates: T[] = [];
  const perChat = new Map<string, number>();
  const chosen: Profile[] = [];
  /** The exact words of every hit walked so far, whitespace aside. */
  const said = new Set<string>();
  for (const hit of ranked) {
    const { chat, text } = of(hit);
    const exact = text.replace(WS_RUN_RE, " ").trim();
    if (exact !== "") {
      if (said.has(exact)) continue;
      said.add(exact);
    }
    const current = profile(text);
    if (current.norm !== "" && chosen.some((p) => p.norm === current.norm || nearDuplicate(p.words, current.words))) {
      duplicates.push(hit);
      continue;
    }
    const held = perChat.get(chat) ?? 0;
    if (held >= chatCap(chat)) {
      overflow.push(hit);
      continue;
    }
    perChat.set(chat, held + 1);
    picked.push(hit);
    if (limit !== undefined && picked.length >= limit) break;
    chosen.push(current);
  }
  return [...picked, ...overflow, ...duplicates];
}
