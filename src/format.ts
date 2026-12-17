/**
 * Pure message/time formatting helpers with zero runtime dependency on Baileys,
 * so lightweight CLI commands, tools and server modules never pull in Baileys
 * just to format timestamps, phone numbers or mentions.
 */
import type { WAMessageKey } from "baileys";
import type { Mention } from "./wa-types.js";

/** protobuf 64-bit fields arrive as a number or a Long. */
export type ProtoLong = number | { toNumber?: () => number } | null | undefined;

export function protoNumber(value: ProtoLong): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "number") return value;
  return typeof value.toNumber === "function" ? value.toNumber() : undefined;
}

/** Stable across restarts. Not stable if the chat's own jid is later remapped
 * from a LID to a phone number, which is why wazap does not remap chat jids. */
export function messageIdFor(key: WAMessageKey, chatId: string): string {
  return `${key.fromMe ? "true" : "false"}_${chatId}_${key.id ?? ""}`;
}

const DIGITS_ONLY = /^\d+$/;

export function phoneOf(jid: string): string | undefined {
  const at = jid.indexOf("@");
  if (at <= 0 || jid.slice(at + 1) !== "s.whatsapp.net") return undefined;
  const user = jid.slice(0, at);
  return DIGITS_ONLY.test(user) ? user : undefined;
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 0:06, 3:05, 1:02:03 — a recording reads as a clock, unlike a call's "6 min". */
export function clockLabel(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60) % 60;
  const hours = Math.floor(total / 3600);
  const rest = pad2(total % 60);
  return hours > 0 ? `${hours}:${pad2(minutes)}:${rest}` : `${minutes}:${rest}`;
}

export function durationLabel(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest} min`;
}

/** "just now", "5m ago", "2h ago", "3d ago" — largest whole unit. */
export function formatAge(fromMs: number, nowMs: number = Date.now()): string {
  const elapsed = Math.max(0, nowMs - fromMs);
  const days = Math.floor(elapsed / 86_400_000);
  if (days >= 1) return `${days}d ago`;
  const hours = Math.floor(elapsed / 3_600_000);
  if (hours >= 1) return `${hours}h ago`;
  const minutes = Math.floor(elapsed / 60_000);
  return minutes >= 1 ? `${minutes}m ago` : "just now";
}

/** Local-time ISO 8601 with a numeric offset, e.g. 2026-08-22T21:30:00+03:00. */
export function isoWithOffset(ms: number): string {
  const at = new Date(ms);
  const year = at.getFullYear();
  const absYear = Math.abs(year);
  const yearStr = absYear < 1000 ? String(absYear).padStart(4, "0") : String(absYear);
  const offsetMinutes = -at.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? "-" : "+";
  const absOff = Math.abs(offsetMinutes);
  return (
    `${yearStr}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}` +
    `T${pad2(at.getHours())}:${pad2(at.getMinutes())}:${pad2(at.getSeconds())}` +
    `${sign}${pad2(Math.floor(absOff / 60))}:${pad2(absOff % 60)}`
  );
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `text` as the phone shows it: "@Ana" where it carries a mention's digits.
 * Someone wazap cannot name keeps their digits. Some texts carry the profile
 * name after the digits ("@<digits>~<name>"): the name is then said once.
 */
export function namedMentions(text: string, mentions: readonly Mention[] | undefined): string {
  if (!mentions || mentions.length === 0) return text;
  const names = new Map<string, string>();
  for (const { token, name } of mentions) {
    if (token !== undefined && name !== "" && name !== "unknown" && !name.startsWith("unknown (")) names.set(token, name);
  }
  if (names.size === 0) return text;
  const tokens = [...names.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  let result = text.replace(new RegExp(`@(${tokens.join("|")})(?!\\d)`, "g"), (_whole, token: string) => `@${names.get(token)!}`);
  for (const name of new Set(names.values())) result = result.replaceAll(`@${name}~${name}`, `@${name}`);
  return result;
}
