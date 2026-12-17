/**
 * catch_up (F2-2): what the user missed, in one call, within a token budget.
 *
 * Each account scans its own window (catchup-scan.ts); this merges the
 * accounts, lays the entries out in section order, spends the budget and
 * renders one line per entry, as text and as structured content built from
 * the same entries.
 *
 * The budget, in the order it is spent, on what the session receives: the
 * text in a text session, the structured JSON (the longer copy, which a client
 * like Claude Code hands its model in place of the text) in a full one; a
 * token is CHARS_PER_TOKEN of its characters:
 * 1. the skeleton — every entry's line without a quote, in section order —
 *    until the page is full; what does not fit goes to `more`, with a cursor;
 * 2. quotes, by priority: the ask of someone waiting (240 characters), a
 *    mention or reply (200), a person's newest message (160), a group's hot
 *    message (120); one per chat, at most 60 per page;
 * 3. when they do not all fit, the lowest-priority quotes shrink to 80
 *    characters, and then the lowest-priority ones go.
 *
 * Paging: the first page computes the whole digest, every account's entries,
 * and when they do not fit it is held in memory (a snapshot) under a random
 * cursor: later pages serve from it and never scan again, so what the phone
 * reads, a chat that folds or an account that fails meanwhile changes none of
 * them. A snapshot is bound to the client that made it, lives 15 minutes past
 * its last page, and at most MAX_SNAPSHOTS are held; a cursor it no longer
 * knows is CURSOR_EXPIRED, with no mark moved. A client's mark moves to an
 * account's window top only once every entry of the digest was given — a
 * digest with no `more`, or its last page — for an account whose scan
 * answered, and only by compare-and-set, so two catch-ups of one client racing
 * each other move it once.
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AccountSource } from "./account-hub.js";
import {
  CATCHUP_SECTIONS,
  WINDOW_FLOOR_MS,
  type CatchupQuote,
  type CatchupScan,
  type CatchupSection,
  type CatchupTagJids,
  type CatchupWindow,
  type CatchupWindowSpec,
  type WindowBasis,
} from "./catchup-scan.js";
import { asWazapError, WazapError } from "./errors.js";
import { logError } from "./logger.js";
import { durationLabel, isoWithOffset } from "./format.js";
import { signalsOf, type Signal } from "./signals.js";
import type { AnswerFormat } from "./client-name.js";
import type { ToolResult } from "./tool-runtime.js";
import type { PrivateRule, WhatsAppApi } from "./wa-types.js";

/**
 * Characters of an answer per Claude token, as measured on the fixture world:
 * 1.8-2.1 for Romanian text full of ids and times, 2.4 for prose. 2.2 lets
 * budget_tokens mean about that many real tokens, where the 4 it replaces
 * delivered about twice as many.
 */
export const CHARS_PER_TOKEN = 2.2;
export const DEFAULT_BUDGET_TOKENS = 2_500;
export const MIN_BUDGET_TOKENS = 500;
export const MAX_BUDGET_TOKENS = 8_000;
/** Quotes read back in full per page. */
const MAX_QUOTES = 60;
/** What a quote shrinks to before it is dropped. */
const SHORT_QUOTE = 80;
/** A quote's length by the section it belongs to; the order is the priority. */
const QUOTE_CAPS: Partial<Record<CatchupSection, number>> = { waiting: 240, addressed: 200, direct: 160, groups: 120 };
/** A poll's question or an event's line, in the skeleton. */
const TITLE_CHARS = 80;
/** How long a digest's later pages stay servable after the last page given. */
export const SNAPSHOT_TTL_MS = 15 * 60_000;
/** Digests held for their later pages at once, every client together; the least recently paged goes first. */
export const MAX_SNAPSHOTS = 16;

const HOUR = 3_600_000;

/** Said when every entry is an ask from before an explicit window. */
const QUIET_NOTE = "Nothing arrived in this window: every waiting entry was asked before it and is still open.";
/** Said on a page that is not the last; the text's line goes on with the cursor itself. */
const MORE_NOTE = "More entries are left: call catch_up with more.cursor for them.";

// ---------------------------------------------------------------- input and output

export const CATCHUP_INPUT = {
  since: z
    .string()
    .min(1)
    .optional()
    .describe('"last" (default); "previous" repeats that catch-up; or an ISO date or time from the last 14 days'),
  hours: z
    .number()
    .min(1)
    .max(336)
    .optional()
    .describe("The last N hours instead; never moves the mark"),
  budget_tokens: z
    .number()
    .int()
    .min(MIN_BUDGET_TOKENS)
    .max(MAX_BUDGET_TOKENS)
    .default(DEFAULT_BUDGET_TOKENS)
    .describe("Answer length in tokens"),
  include: z
    .array(z.enum(CATCHUP_SECTIONS))
    .min(1)
    .optional()
    .describe("Only these sections; the mark then stays"),
  cursor: z.string().min(1).optional().describe("more.cursor"),
  ids: z.boolean().optional().describe("Message ids, to act on entries"),
  waiting_days: z.number().int().min(1).max(14).default(7).describe("Waiting age limit in days"),
};

const windowShape = z.object({
  since: z.string(),
  until: z.string(),
  hours: z.number(),
  basis: z.string(),
});

// Every key an entry may carry, and no other: a client validates the answer against this schema.
const acct = z.string().optional().describe("The account the entry is from, when the catch-up covers several");
const at = z.string().describe("When, as a clock time (with the day when not today)");
const q = z.string().optional().describe("Quote: the message's own words, cut to fit the budget");
const sig = z.string().optional().describe("Signals in the quote, comma-separated: amount, date, time, address, link, question");
const media = z.record(z.string(), z.number()).optional().describe("Media by kind: image, video, voice, audio, document, sticker, location, contact");
const privateFlag = z.literal(true).optional().describe("Someone the user tagged #private: counted, never quoted");
const messageIdOut = z.string().optional().describe("ids: the message_id of what the entry quotes or names");
const mediaIdsOut = z.array(z.string()).optional().describe("ids: the newest photos, videos, documents, stickers and audio, by message_id, for get_media");

const waitingEntry = z.object({
  acct,
  chat: z.string(),
  name: z.string(),
  note: z.string().optional(),
  tags: z.array(z.string()).optional(),
  group: z.literal(true).optional(),
  from: z.string().optional().describe("In a group: who asks"),
  business: z.literal(true).optional(),
  unknown: z.literal(true).optional().describe("A number the user never saved"),
  at,
  n: z.number().optional().describe("Their messages since the user's last one"),
  new: z.literal(true).optional().describe("Asked since this client's last catch-up"),
  before_window: z.literal(true).optional().describe("Asked before an explicit window: still open, not new"),
  private: privateFlag,
  type: z.string().optional(),
  voice: z.string().optional().describe("A voice note's length"),
  transcribed: z.boolean().optional(),
  sig,
  call_after: z
    .object({ at: z.string(), outgoing: z.literal(true).optional(), seconds: z.number().optional() })
    .optional()
    .describe("An answered call after the ask: it may have been dealt with by phone"),
  q,
  then: z.string().optional().describe("What they sent after the ask, quoted with it"),
  id: messageIdOut,
  then_id: z.string().optional().describe("ids: the message_id of then"),
});

const addressedEntry = z.object({
  acct,
  chat: z.string(),
  name: z.string(),
  kind: z.enum(["mention", "reply", "poll", "event"]),
  from: z.string(),
  at,
  more: z.number().optional().describe("Other mentions and replies in the chat"),
  title: z.string().optional().describe("A poll's question or an event's name"),
  private: privateFlag,
  q,
  sig,
  id: messageIdOut,
});

const callsEntry = z.object({
  acct,
  chat: z.string(),
  name: z.string(),
  n: z.number().describe("Missed calls from them"),
  video: z.literal(true).optional(),
  last: z.string().describe("When the last one rang"),
  group: z.string().optional().describe("The group the call rang in"),
});

const directEntry = z.object({
  acct,
  chat: z.string(),
  name: z.string(),
  note: z.string().optional(),
  tags: z.array(z.string()).optional(),
  n: z.number().describe("New messages"),
  at,
  media,
  polls: z.number().optional(),
  business: z.literal(true).optional(),
  unknown: z.literal(true).optional().describe("A number the user never saved"),
  muted: z.literal(true).optional(),
  private: privateFlag,
  q,
  sig,
  more_in_chat: z.number().optional().describe("New messages besides the one quoted"),
  id: messageIdOut,
  media_ids: mediaIdsOut,
});

const groupEntry = z.object({
  acct,
  chat: z.string(),
  name: z.string(),
  n: z.number().describe("New messages"),
  senders: z.number(),
  top: z.array(z.string()).describe("Who wrote most, at most three"),
  at,
  media,
  polls: z.number().optional(),
  addressed: z.literal(true).optional().describe("Someone mentioned, replied to or asked the user here"),
  hot: z.string().optional().describe("Quote: the most reacted message, or the newest worth quoting"),
  sig,
  id: messageIdOut,
  media_ids: mediaIdsOut,
});

const mutedGroupsEntry = z.object({
  acct,
  muted_or_archived: z.literal(true),
  groups: z.number(),
  n: z.number().describe("New messages across them"),
  names: z.array(z.string()).describe("The busiest, at most three"),
});

const storiesEntry = z.object({
  acct,
  n: z.number().describe("Stories"),
  authors: z.array(z.string()).describe("The most recent authors, at most five"),
  more: z.number().optional().describe("Other authors"),
});

const skipCount = z.object({ chats: z.number(), messages: z.number() });
const footerShape = {
  voice_untranscribed: z.array(z.string()).optional().describe("Voice notes nobody transcribed, by message id, for get_media"),
  voice_untranscribed_more: z.number().optional().describe("Voice notes nobody transcribed that are not named"),
  skipped: z
    .object({ no_catchup: skipCount.optional(), left_groups: skipCount.optional(), newsletters: skipCount.optional(), broadcasts: skipCount.optional() })
    .optional()
    .describe("What was left out, counted"),
  history_sync: z.string().optional(),
  mentions_indexing: z.literal(true).optional(),
};

/** The structured content catch_up answers with; every entry keeps its own short keys. */
export const CATCHUP_OUTPUT = {
  window: windowShape,
  accounts: z.array(
    z.object({
      account_id: z.string(),
      name: z.string(),
      status: z.string(),
      status_since: z.string().optional(),
      sync: z.string().optional(),
      window: windowShape.optional(),
      mark: z.object({ moved: z.boolean(), why: z.string().optional(), next_since: z.string().optional() }).optional(),
      error: z.object({ code: z.string(), message: z.string() }).optional(),
    })
  ),
  waiting: z.array(waitingEntry),
  addressed: z.array(addressedEntry),
  missed_calls: z.array(callsEntry),
  direct: z.array(directEntry),
  groups: z.array(z.union([groupEntry, mutedGroupsEntry])),
  stories: z.array(storiesEntry),
  footer: z
    .union([z.object(footerShape), z.object({ accounts: z.array(z.object({ acct: z.string(), ...footerShape })) })])
    .nullable()
    .describe("On the last page: what the entries leave out"),
  more: z
    .object({ cursor: z.string(), remaining: z.record(z.string(), z.number()), approx_tokens: z.number() })
    .nullable()
    .describe("Set when entries are left: call catch_up again with more.cursor"),
  approx_tokens: z.number(),
  notes: z.array(z.string()).optional().describe("Caveats to act on or tell the user"),
  account_id: z.string().nullable(),
};

export interface CatchupArgs {
  since?: string;
  hours?: number;
  waiting_days?: number;
  budget_tokens?: number;
  include?: CatchupSection[];
  cursor?: string;
  account_id?: string;
  ids?: boolean;
}

/** What catch_up needs from the tool runtime. */
export interface CatchupContext {
  hub: AccountSource;
  /** The account the call resolved to. */
  accountId: string;
  wa: WhatsAppApi;
  /** Who is catching up: an OAuth client id, a token's label, or `local`. */
  client: string;
  /** What the session receives (tool-runtime.ts): the budget is spent on the text, or on the structured JSON. `full` when absent. */
  format?: AnswerFormat;
  /** The clock a first page starts at and cursors expire by; Date.now when omitted (the bench fixes it). */
  now?: () => number;
}

// ---------------------------------------------------------------- formatting

const WEEKDAY_FMT = new Intl.DateTimeFormat("en-GB", { weekday: "short" });
const MONTH_FMT = new Intl.DateTimeFormat("en-GB", { month: "short" });
const WS_RE = /\s+/g;

function twoDigit(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

function clock(ms: number, now: number): string {
  const at = new Date(ms);
  const time = `${twoDigit(at.getHours())}:${twoDigit(at.getMinutes())}`;
  const today = new Date(now);
  if (at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate()) {
    return time;
  }
  const days = (now - ms) / 86_400_000;
  if (days < 6 && days > -1) return `${WEEKDAY_FMT.format(at)} ${time}`;
  return `${at.getDate()} ${MONTH_FMT.format(at)} ${time}`;
}

/** "Wed 12:29 – Thu 12:29": an end on another day than the start says its day too, even today. */
function span(from: number, to: number, now: number): string {
  const start = clock(from, now);
  const a = new Date(from);
  const end = new Date(to);
  if (a.getFullYear() === end.getFullYear() && a.getMonth() === end.getMonth() && a.getDate() === end.getDate()) {
    return `${start} – ${clock(to, now)}`;
  }
  const time = `${twoDigit(end.getHours())}:${twoDigit(end.getMinutes())}`;
  const day = (now - to) / 86_400_000;
  const label = day < 6 && day > -1 ? WEEKDAY_FMT.format(end) : `${end.getDate()} ${MONTH_FMT.format(end)}`;
  return `${start} – ${label} ${time}`;
}

function age(ms: number, now: number): string {
  const elapsed = Math.max(0, now - ms);
  if (elapsed >= 86_400_000) return `${Math.floor(elapsed / 86_400_000)}d`;
  if (elapsed >= HOUR) return `${Math.floor(elapsed / HOUR)}h`;
  if (elapsed >= 60_000) return `${Math.floor(elapsed / 60_000)}m`;
  return "now";
}

/** Whitespace, line breaks included, as single spaces: what someone else wrote stays on its line. */
function flat(text: string): string {
  return text.replace(WS_RE, " ").trim();
}

/** The tags the user filed someone under, after their name: " #client #autopeloc", or "". Stored tags hold no whitespace. */
function tagsLabel(tags: readonly string[] | undefined): string {
  return tags?.length ? ` ${tags.map((tag) => `#${tag}`).join(" ")}` : "";
}

function codePointLen(s: string): number {
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) >= 0xd800) return [...s].length;
  return s.length;
}

function cut(text: string, max: number): string {
  const line = flat(text);
  if (line.length <= max) return line;
  const chars = [...line];
  return chars.length <= max ? line : `${chars.slice(0, max - 1).join("")}…`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

const MEDIA_WORDS: Record<string, [string, string]> = {
  image: ["photo", "photos"],
  video: ["video", "videos"],
  voice: ["voice note", "voice notes"],
  audio: ["audio", "audios"],
  document: ["document", "documents"],
  sticker: ["sticker", "stickers"],
  location: ["location", "locations"],
  contact: ["contact card", "contact cards"],
};

function mediaLabel(media: Partial<Record<string, number>>, polls: number): string {
  const parts = Object.entries(media).flatMap(([type, n]) => {
    const words = MEDIA_WORDS[type];
    return n === undefined || n === 0 || words === undefined ? [] : [`${n} ${n === 1 ? words[0] : words[1]}`];
  });
  if (polls > 0) parts.push(plural(polls, "poll"));
  return parts.join(", ");
}

function windowOf(window: CatchupWindow): { since: string; until: string; hours: number; basis: WindowBasis } {
  const since = window.sinceAt;
  const until = window.untilAt;
  return {
    since: isoWithOffset(since),
    until: isoWithOffset(until),
    hours: Math.round(((until - since) / HOUR) * 10) / 10,
    basis: window.basis,
  };
}

function windowPhrase(window: CatchupWindow, now: number): string {
  const since = window.sinceAt;
  switch (window.basis) {
    case "last":
      return `since your last catch-up (${clock(since, now)})`;
    case "first_run":
      return "the last 24 h (first catch-up here)";
    case "mark_expired":
      return "the last 24 h (the last catch-up was over 7 days ago)";
    case "previous":
      return `the previous catch-up again (${span(since, window.untilAt, now)})`;
    case "hours":
      return `the last ${Math.round((now - since) / HOUR)} h`;
    case "since":
      return `since ${clock(since, now)}`;
  }
}

// ---------------------------------------------------------------- entries as items

/** A quote as placed: the message's words cut to their level, and for someone waiting, what they sent after the ask. */
type Quoted = { text: string; signals: Signal[]; then?: string; id?: string; thenId?: string } | null;

interface Item {
  section: CatchupSection;
  account: string;
  /** One quote per chat: the account and the chat. */
  chatKey: string;
  quoteId: number | null;
  /** Someone waiting: their newest message after the ask, sharing the ask's quote. */
  thenId: number | null;
  line(quote: Quoted): string;
  data(quote: Quoted): Record<string, unknown>;
  /** Someone waiting since before an explicit window (hours, or an ISO since): still open, not new. */
  beforeWindow?: true;
}

interface AccountView {
  id: string;
  name: string;
  source: WhatsAppApi;
  scan: CatchupScan | null;
  error: WazapError | null;
}

const SECTION_TITLES: Record<CatchupSection, string> = {
  waiting: "Waiting on you",
  addressed: "Mentions, replies and polls",
  calls: "Missed calls",
  direct: "People",
  groups: "Groups",
  stories: "Stories",
};

const STRUCTURED_KEYS: Record<CatchupSection, string> = {
  waiting: "waiting",
  addressed: "addressed",
  calls: "missed_calls",
  direct: "direct",
  groups: "groups",
  stories: "stories",
};

function sigOf(quote: NonNullable<Quoted>): { sig?: string } {
  return quote.signals.length === 0 ? {} : { sig: quote.signals.join(",") };
}

function quoteSuffix(quote: Quoted, withSignals: boolean): string {
  if (quote === null) return "";
  const markers = withSignals && quote.signals.length > 0 ? ` [${quote.signals.join(",")}]` : "";
  // Quoted as JSON strings: a quotation mark inside cannot end the quote and forge what follows.
  const then = quote.then === undefined ? "" : ` · then ${JSON.stringify(quote.then)}`;
  return `${quote.text === "" ? "" : ` — ${JSON.stringify(quote.text)}`}${markers}${then}`;
}

/** Shortest a "then" quote is worth showing. */
const THEN_MIN = 20;

/**
 * An ask and what followed it inside one quote of `level` characters: the
 * ask keeps at least two thirds when both are long, the rest goes to the
 * newer message, which is left out when too little room remains.
 */
function composeQuote(ask: string, then: string | null, level: number): { text: string; then?: string } {
  if (then === null) return { text: cut(ask, level) };
  if (ask === "") return { text: "", then: cut(then, level) };
  const thenChars = codePointLen(then);
  const askText = cut(ask, level - Math.min(thenChars, Math.floor(level / 3)));
  const room = level - codePointLen(askText);
  return room < THEN_MIN ? { text: askText } : { text: askText, then: cut(then, room) };
}

/** With ids: the message an entry names, after its chat in the line. */
function idSuffix(id: string | undefined, label = "id"): string {
  return id === undefined ? "" : ` · ${label} ${id}`;
}

/** With ids: an entry's newest media, after everything else on its line. */
function mediaSuffix(ids: readonly string[] | undefined): string {
  return ids === undefined || ids.length === 0 ? "" : ` · media ${ids.join(" ")}`;
}

function itemsBySectionOf(view: AccountView, multi: boolean, now: number, ids = false): Record<CatchupSection, Item[]> {
  const scan = view.scan!;
  const account = view.id;
  const tag = multi ? { acct: account } : {};
  const key = (chat: string): string => `${account}|${chat}`;
  const buckets: Record<CatchupSection, Item[]> = {
    waiting: [],
    addressed: [],
    calls: [],
    direct: [],
    groups: [],
    stories: [],
  };
  // An explicit window still lists every open ask of the 14 days; the ones asked before it say so.
  const explicit = scan.window.basis === "hours" || scan.window.basis === "since";

  for (const entry of scan.waiting) {
    const before = explicit && !entry.newSinceLast;
    const name = flat(entry.name);
    const note = entry.note === undefined ? undefined : flat(entry.note);
    const from = entry.from === undefined ? undefined : flat(entry.from);
    const atLabel = clock(entry.ask.ts, now);
    const callAfterAt = entry.callAfter ? clock(entry.callAfter.ts, now) : undefined;
    const who = `${name}${tagsLabel(entry.tags)}${note ? ` (${note})` : ""}${entry.group ? " [group]" : ""}${entry.business ? " [business]" : entry.unknown ? " [not saved]" : ""}`;
    const parts = [
      `- ${who}`,
      ...(from ? [`${from} asks`] : []),
      `since ${atLabel} (${age(entry.ask.ts, now)})`,
      ...(entry.sinceYou > 1 ? [`${entry.sinceYou} msgs since you`] : []),
      ...(entry.newSinceLast ? ["new"] : []),
      ...(before ? ["from before this window"] : []),
      ...(entry.private ? ["private"] : []),
      ...(entry.ask.type === "voice" || entry.ask.type === "audio"
        ? [`voice${entry.ask.voice ? ` ${entry.ask.voice}` : ""}${entry.ask.transcribed ? "" : ", not transcribed"}`]
        : []),
      ...(entry.signals.length > 0 ? [entry.signals.join(",")] : []),
      ...(entry.callAfter
        ? [
            `then ${entry.callAfter.outgoing ? "you called" : "they called"} ${callAfterAt}${entry.callAfter.seconds ? ` (${durationLabel(entry.callAfter.seconds)})` : ""}`,
          ]
        : []),
    ];
    const linePrefix = parts.join(" · ");
    const askId = ids && !entry.private ? entry.ask.sid : undefined;
    const lineTail = ` · ${entry.chat}${idSuffix(askId)}`;
    const baseData: Record<string, unknown> = {
      ...tag,
      chat: entry.chat,
      name,
      ...(note ? { note } : {}),
      ...(entry.tags ? { tags: entry.tags } : {}),
      ...(entry.group ? { group: true, from } : {}),
      ...(entry.business ? { business: true } : {}),
      ...(entry.unknown ? { unknown: true } : {}),
      at: atLabel,
      ...(entry.sinceYou > 1 ? { n: entry.sinceYou } : {}),
      ...(entry.newSinceLast ? { new: true } : {}),
      ...(before ? { before_window: true } : {}),
      ...(entry.private ? { private: true } : {}),
      ...(entry.ask.type === "text" ? {} : { type: entry.ask.type }),
      ...(entry.ask.voice ? { voice: entry.ask.voice } : {}),
      ...(entry.ask.type === "voice" || entry.ask.type === "audio" ? { transcribed: entry.ask.transcribed } : {}),
      ...(entry.signals.length > 0 ? { sig: entry.signals.join(",") } : {}),
      ...(entry.callAfter
        ? {
            call_after: {
              at: callAfterAt,
              ...(entry.callAfter.outgoing ? { outgoing: true } : {}),
              ...(entry.callAfter.seconds ? { seconds: entry.callAfter.seconds } : {}),
            },
          }
        : {}),
      ...(ids && !entry.private ? { id: entry.ask.sid } : {}),
    };
    buckets.waiting.push({
      section: "waiting",
      account,
      ...(before ? { beforeWindow: true as const } : {}),
      chatKey: key(entry.chat),
      quoteId: entry.private || (entry.ask.type === "voice" && !entry.ask.transcribed) ? null : entry.ask.id,
      thenId: entry.thenId ?? null,
      line: (quote) => `${linePrefix}${quoteSuffix(quote, false)}${lineTail}${idSuffix(ids ? quote?.thenId : undefined, "then id")}`,
      data: (quote) =>
        quote === null
          ? baseData
          : {
              ...baseData,
              ...(quote.text !== "" ? { q: quote.text } : {}),
              ...(quote.then === undefined ? {} : { then: quote.then }),
              ...(ids && quote.thenId !== undefined ? { then_id: quote.thenId } : {}),
            },
    });
  }

  for (const entry of scan.addressed) {
    const name = flat(entry.name);
    const from = flat(entry.from);
    const title = entry.title === undefined ? undefined : cut(entry.title, TITLE_CHARS);
    const atLabel = clock(entry.ts, now);
    const verb =
      entry.kind === "mention" ? "mentioned you" : entry.kind === "reply" ? "replied to you" : entry.kind === "poll" ? "asks for your vote" : "invites you";
    const linePrefix = `- ${name} · ${from} ${verb} · ${atLabel}${entry.more > 0 ? ` (+${entry.more} more)` : ""}${
      title ? `: ${JSON.stringify(title)}` : ""
    }${entry.private ? " · private" : ""}`;
    const lineTail = ` · ${entry.chat}${idSuffix(ids && !entry.private ? entry.sid : undefined)}`;
    const baseData: Record<string, unknown> = {
      ...tag,
      chat: entry.chat,
      name,
      kind: entry.kind,
      from,
      at: atLabel,
      ...(entry.more > 0 ? { more: entry.more } : {}),
      ...(title ? { title } : {}),
      ...(entry.private ? { private: true } : {}),
      ...(ids && !entry.private ? { id: entry.sid } : {}),
    };
    buckets.addressed.push({
      section: "addressed",
      account,
      chatKey: key(entry.chat),
      quoteId: !entry.private && (entry.kind === "mention" || entry.kind === "reply") ? entry.id : null,
      thenId: null,
      line: (quote) => `${linePrefix}${quoteSuffix(quote, true)}${lineTail}`,
      data: (quote) => (quote === null ? baseData : { ...baseData, q: quote.text, ...sigOf(quote) }),
    });
  }

  for (const entry of scan.calls) {
    const name = flat(entry.name);
    const group = entry.group === undefined ? undefined : flat(entry.group);
    const lastLabel = clock(entry.lastTs, now);
    const lineText = `- ${name}${group ? ` (in ${group})` : ""} · ${entry.count} missed ${entry.video ? "video" : "voice"} call${entry.count === 1 ? "" : "s"} · last ${lastLabel}${
      entry.calledBack ? " · you called back" : ""
    }${entry.wroteAfter ? " · you wrote after" : ""} · ${entry.chat}`;
    const dataObj: Record<string, unknown> = {
      ...tag,
      chat: entry.chat,
      name,
      n: entry.count,
      ...(entry.video ? { video: true } : {}),
      last: lastLabel,
      ...(group ? { group } : {}),
    };
    buckets.calls.push({
      section: "calls",
      account,
      chatKey: key(entry.chat),
      quoteId: null,
      thenId: null,
      line: () => lineText,
      data: () => dataObj,
    });
  }

  for (const entry of scan.direct) {
    const name = flat(entry.name);
    const note = entry.note === undefined ? undefined : flat(entry.note);
    const atLabel = clock(entry.newestTs, now);
    const media = mediaLabel(entry.media, entry.polls);
    const who = `${name}${tagsLabel(entry.tags)}${note ? ` (${note})` : ""}${entry.business ? " [business]" : entry.unknown ? " [not saved]" : ""}${entry.muted ? " [muted]" : ""}`;
    const linePrefix = `- ${who} · ${entry.count} new · ${atLabel}${media ? ` · ${media}` : ""}${entry.private ? " · private" : ""}`;
    const mediaSuf = mediaSuffix(ids ? entry.mediaIds : undefined);
    const hasMedia = Object.keys(entry.media).length > 0;
    const baseData: Record<string, unknown> = {
      ...tag,
      chat: entry.chat,
      name,
      ...(note ? { note } : {}),
      ...(entry.tags ? { tags: entry.tags } : {}),
      n: entry.count,
      at: atLabel,
      ...(hasMedia ? { media: entry.media } : {}),
      ...(entry.polls > 0 ? { polls: entry.polls } : {}),
      ...(entry.business ? { business: true } : {}),
      ...(entry.unknown ? { unknown: true } : {}),
      ...(entry.muted ? { muted: true } : {}),
      ...(entry.private ? { private: true } : {}),
      ...(ids && entry.mediaIds !== undefined && entry.mediaIds.length > 0 ? { media_ids: entry.mediaIds } : {}),
    };
    buckets.direct.push({
      section: "direct",
      account,
      chatKey: key(entry.chat),
      quoteId: entry.quoteId,
      thenId: null,
      line: (quote) => {
        const more = quote !== null && entry.count > 1 ? ` (+${entry.count - 1} more)` : "";
        return `${linePrefix}${quoteSuffix(quote, true)}${more} · ${entry.chat}${idSuffix(ids ? quote?.id : undefined)}${mediaSuf}`;
      },
      data: (quote) =>
        quote === null
          ? baseData
          : {
              ...baseData,
              q: quote.text,
              ...sigOf(quote),
              ...(entry.count > 1 ? { more_in_chat: entry.count - 1 } : {}),
              ...(ids && quote.id !== undefined ? { id: quote.id } : {}),
            },
    });
  }

  for (const entry of scan.groups) {
    const name = flat(entry.name);
    const top = entry.top.map(flat);
    const atLabel = clock(entry.newestTs, now);
    const media = mediaLabel(entry.media, entry.polls);
    const linePrefix = `- ${name} · ${entry.count} new from ${entry.senders}${top.length > 0 ? ` (${top.join(", ")})` : ""}${media ? ` · ${media}` : ""}${
      entry.addressed ? " · addresses you" : ""
    }`;
    const mediaSuf = mediaSuffix(ids ? entry.mediaIds : undefined);
    const hasMedia = Object.keys(entry.media).length > 0;
    const baseData: Record<string, unknown> = {
      ...tag,
      chat: entry.chat,
      name,
      n: entry.count,
      senders: entry.senders,
      top,
      at: atLabel,
      ...(hasMedia ? { media: entry.media } : {}),
      ...(entry.polls > 0 ? { polls: entry.polls } : {}),
      ...(entry.addressed ? { addressed: true } : {}),
      ...(ids && entry.mediaIds !== undefined && entry.mediaIds.length > 0 ? { media_ids: entry.mediaIds } : {}),
    };
    buckets.groups.push({
      section: "groups",
      account,
      chatKey: key(entry.chat),
      quoteId: entry.hotId,
      thenId: null,
      line: (quote) => `${linePrefix}${quoteSuffix(quote, true)} · ${entry.chat}${idSuffix(ids ? quote?.id : undefined)}${mediaSuf}`,
      data: (quote) =>
        quote === null
          ? baseData
          : {
              ...baseData,
              hot: quote.text,
              ...sigOf(quote),
              ...(ids && quote.id !== undefined ? { id: quote.id } : {}),
            },
    });
  }

  const muted = scan.mutedGroups;
  if (muted !== null) {
    const names = muted.names.map(flat);
    const lineText = `- Muted or archived: ${plural(muted.groups, "group")}, ${muted.count} new (${names.join(", ")}${muted.groups > names.length ? ", …" : ""})`;
    const dataObj: Record<string, unknown> = { ...tag, muted_or_archived: true, groups: muted.groups, n: muted.count, names };
    buckets.groups.push({
      section: "groups",
      account,
      chatKey: key("#muted"),
      quoteId: null,
      thenId: null,
      line: () => lineText,
      data: () => dataObj,
    });
  }

  const stories = scan.stories;
  if (stories !== null) {
    const authors = stories.authors.map(flat);
    const lineText = `- ${plural(stories.count, "story", "stories")} from ${authors.join(", ")}${stories.more > 0 ? ` +${stories.more}` : ""}`;
    const dataObj: Record<string, unknown> = { ...tag, n: stories.count, authors, ...(stories.more > 0 ? { more: stories.more } : {}) };
    buckets.stories.push({
      section: "stories",
      account,
      chatKey: key("#stories"),
      quoteId: null,
      thenId: null,
      line: () => lineText,
      data: () => dataObj,
    });
  }
  return buckets;
}

// ---------------------------------------------------------------- snapshots

type Mark = { moved: boolean; why?: string; next_since?: string };

/**
 * A digest being given page by page: every account's entries as its first
 * page computed them, and the cursors handed out so far. Pages served from it
 * read no window again; only their quotes are read back by id.
 */
interface Snapshot {
  client: string;
  include: CatchupSection[];
  /** Asked with ids: every page names messages by id, as the first did. */
  ids: boolean;
  now: number;
  multi: boolean;
  views: AccountView[];
  answered: AccountView[];
  /** Every entry, in section order; within a section, account by account. */
  items: Item[];
  cursors: Set<string>;
  /** Set by the last page: asked for again, it answers the same marks. */
  marks: Map<string, Mark> | null;
  usedAt: number;
}

/** Held snapshots, the least recently paged first. */
const held: Snapshot[] = [];
const byCursor = new Map<string, { snapshot: Snapshot; start: number }>();

function release(snapshot: Snapshot): void {
  const at = held.indexOf(snapshot);
  if (at !== -1) held.splice(at, 1);
  for (const cursor of snapshot.cursors) byCursor.delete(cursor);
}

function hold(snapshot: Snapshot, asked: number): void {
  const at = held.indexOf(snapshot);
  if (at !== -1) held.splice(at, 1);
  held.push(snapshot);
  snapshot.usedAt = asked;
  while (held.length > MAX_SNAPSHOTS) release(held[0]!);
}

/** Random bytes in a cursor; base64url spells them in CURSOR_CHARS characters. */
const CURSOR_BYTES = 18;
const CURSOR_CHARS = Math.ceil((CURSOR_BYTES * 4) / 3);

function cursorFor(snapshot: Snapshot, start: number): string {
  const cursor = randomBytes(CURSOR_BYTES).toString("base64url");
  snapshot.cursors.add(cursor);
  byCursor.set(cursor, { snapshot, start });
  return cursor;
}

function cursorExpired(): WazapError {
  return new WazapError(
    "CURSOR_EXPIRED",
    "That catch_up cursor is unknown or expired: its digest is no longer held (15 minutes after its last page, or a restart).",
    "Call catch_up again without cursor; the mark has not moved"
  );
}

/** The page a cursor names, for the client that made it; anything else is CURSOR_EXPIRED. */
function pageAt(cursor: string, client: string, asked: number): { snapshot: Snapshot; start: number } {
  for (const snapshot of [...held]) if (asked - snapshot.usedAt > SNAPSHOT_TTL_MS) release(snapshot);
  const found = byCursor.get(cursor);
  if (found === undefined || found.snapshot.client !== client) throw cursorExpired();
  hold(found.snapshot, asked);
  return found;
}

// ---------------------------------------------------------------- the run

/** YYYY-MM-DD, or with THH:MM[:SS[.sss]] and an optional Z or ±HH:MM. */
const ISO_SINCE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * An ISO `since`, strictly: a real calendar date or time (none of the
 * formats Date.parse guesses at, "Sep 16" read as 2001), no later than now
 * and no earlier than the 14 days any window reaches. A date alone is local
 * midnight, and so is a time without an offset local.
 */
function sinceOf(since: string, now: number): number {
  const refuse = (why: string): WazapError =>
    new WazapError("INVALID_ID", `since ${why}: "${since}".`, 'Pass "last", "previous", or an ISO date or time from the last 14 days, like "2026-09-16" or "2026-09-16T18:00:00+03:00"');
  const match = ISO_SINCE.exec(since);
  if (match === null) throw refuse('is not "last", "previous" or an ISO date or time');
  const [, year, month, day, hour = "00", minute = "00", second = "00"] = match;
  const fields = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)));
  const real =
    fields.getUTCFullYear() === Number(year) &&
    fields.getUTCMonth() === Number(month) - 1 &&
    fields.getUTCDate() === Number(day) &&
    fields.getUTCHours() === Number(hour) &&
    fields.getUTCMinutes() === Number(minute) &&
    fields.getUTCSeconds() === Number(second);
  const ms = Date.parse(match[4] === undefined ? `${since}T00:00:00` : since);
  if (!real || Number.isNaN(ms)) throw refuse("is not a real date or time");
  if (ms > now) throw refuse("is in the future");
  if (ms < now - WINDOW_FLOOR_MS) throw refuse("is more than 14 days ago, further than a catch-up reads");
  return ms;
}

function specOf(args: CatchupArgs, now: number): CatchupWindowSpec {
  if (args.hours !== undefined) {
    if (args.since !== undefined && args.since.trim() !== "last") {
      throw new WazapError("INVALID_ID", "Pass either hours or since, not both.", 'Use hours: 24 for the last day, or since: "2026-09-16T18:00"');
    }
    return { kind: "hours", hours: args.hours };
  }
  const since = args.since?.trim() ?? "last";
  if (since === "last") return { kind: "last" };
  if (since === "previous") return { kind: "previous" };
  return { kind: "since", ms: sinceOf(since, now) };
}

/** Everyone tagged #private or #no-catchup on any of the live accounts, by jid; reports whether every account answered. The broad reads take its #private half. */
export async function taggedAcross(targets: ReadonlyArray<{ wa: WhatsAppApi }>): Promise<CatchupTagJids & { complete: boolean }> {
  let complete = true;
  const privateJids = new Set<string>();
  const noCatchup = new Set<string>();
  const results = await Promise.all(
    targets.map(async (target) => {
      try {
        return await target.wa.catchUpTags?.();
      } catch {
        // Its scan reports what is wrong with it.
        return undefined;
      }
    })
  );
  for (const tagged of results) {
    if (tagged === undefined) {
      complete = false;
      continue;
    }
    for (const jid of tagged.private) privateJids.add(jid);
    for (const jid of tagged.noCatchup) noCatchup.add(jid);
  }
  return { private: [...privateJids], noCatchup: [...noCatchup], complete };
}

/**
 * A read on one account under the #private rule (src/private-contacts.ts): the
 * account reads its own tags, and every other live account names the people it
 * tagged, by number and lid. With one account nobody else is asked.
 */
export async function privateRule(hub: AccountSource, accountId: string): Promise<PrivateRule> {
  const others = hub.bindings().filter((binding) => binding.id !== accountId);
  const tags = await taggedAcross(others);
  return { others: tags.private, complete: tags.complete };
}

/**
 * Gives each account's change numbers (new_since) the #private tags of the other
 * accounts: the messages of anyone another live account tagged or untagged since
 * the last time get new numbers. It is a write, so it runs where the tags move,
 * never on a read: when `remember` files or removes #private, when the accounts
 * start (a tag changed while the server was off) and when the roster changes.
 * An account that cannot say what it tagged leaves every other account as it was.
 */
export async function reconcilePrivate(hub: AccountSource): Promise<void> {
  const bindings = hub.bindings();
  const tagged = new Map<string, readonly string[] | null>();
  for (const binding of bindings) {
    try {
      tagged.set(binding.id, (await binding.wa.catchUpTags?.())?.private ?? null);
    } catch {
      tagged.set(binding.id, null);
    }
  }
  for (const binding of bindings) {
    if (typeof binding.wa.reconcilePrivate !== "function") continue;
    const others = bindings.filter((other) => other.id !== binding.id).map((other) => tagged.get(other.id) ?? null);
    if (others.includes(null)) continue;
    try {
      await binding.wa.reconcilePrivate(others.flat() as readonly string[]);
    } catch (err) {
      logError(`private tags for ${binding.id}`, err);
    }
  }
}

/** Both #private and #no-catchup cross-account rules for a broad search, in one pass. */
export async function searchRules(hub: AccountSource, accountId: string): Promise<{ private: PrivateRule; noCatchup: PrivateRule }> {
  const others = hub.bindings().filter((binding) => binding.id !== accountId);
  if (others.length === 0) return { private: { others: [] }, noCatchup: { others: [] } };
  const tags = await taggedAcross(others);
  return { private: { others: tags.private }, noCatchup: { others: tags.noCatchup } };
}

function missingSupport(id: string): WazapError {
  return new WazapError("SERVICE_ERROR", `Account "${id}" cannot give a catch-up.`, "Restart the wazap server so every account runs this version");
}

/** Which accounts a call covers: the one it names, or every live account when it names none and there are several. */
function targetsOf(args: CatchupArgs, ctx: CatchupContext): Array<{ id: string; wa: WhatsAppApi }> {
  const live = ctx.hub.bindings();
  if (args.account_id !== undefined || live.length <= 1) return [{ id: ctx.accountId, wa: ctx.wa }];
  return live;
}

/** Moves the mark once the whole digest was given, and says why not otherwise. */
async function settleMark(view: AccountView, client: string, complete: boolean): Promise<Mark> {
  const scan = view.scan!;
  const window = scan.window;
  if (!window.advance) return { moved: false, why: window.basis === "hours" || window.basis === "since" ? "explicit_window" : "previous" };
  if (!complete) return { moved: false, why: "partial_include" };
  if (scan.connection.status !== "connected") return { moved: false, why: "not_connected" };
  if (scan.connection.sync !== "done") return { moved: false, why: "sync_in_progress" };
  if (window.expected !== null && window.untilSeq <= window.expected) return { moved: false, why: "nothing_new" };
  if (typeof view.source.catchUpAdvance !== "function") return { moved: false, why: "unsupported" };
  try {
    const result = await view.source.catchUpAdvance(client, window);
    return result.advanced ? { moved: true, next_since: isoWithOffset(window.at) } : { moved: false, why: "moved_by_another_call" };
  } catch (err) {
    return { moved: false, why: `failed: ${asWazapError(err).code}` };
  }
}

export async function runCatchUp(args: CatchupArgs, ctx: CatchupContext): Promise<ToolResult> {
  const budget = Math.min(MAX_BUDGET_TOKENS, Math.max(MIN_BUDGET_TOKENS, Math.floor(args.budget_tokens ?? DEFAULT_BUDGET_TOKENS)));
  const asked = (ctx.now ?? Date.now)();
  if (args.cursor !== undefined) {
    const { snapshot, start } = pageAt(args.cursor, ctx.client, asked);
    if (args.account_id !== undefined && (snapshot.views.length !== 1 || snapshot.views[0]!.id !== args.account_id)) {
      throw new WazapError(
        "INVALID_ID",
        `That cursor continues a catch-up of ${snapshot.views.map((view) => view.id).join(", ")}.`,
        "Pass more.cursor without account_id"
      );
    }
    return givePage(snapshot, start, budget * CHARS_PER_TOKEN, ctx, asked);
  }
  const include: CatchupSection[] =
    args.include === undefined ? [...CATCHUP_SECTIONS] : CATCHUP_SECTIONS.filter((section) => args.include!.includes(section));
  const spec = specOf(args, asked);
  const targets = targetsOf(args, ctx);
  const multi = targets.length > 1;
  const now = asked;
  const ids = args.ids === true;

  // A person tagged on any live account is tagged on every one read, with account_id or without.
  const everyone = ctx.hub.bindings();
  const tags = everyone.length > 1 ? await taggedAcross(everyone) : undefined;
  // Each account's scan; one that fails is reported, the others still answer.
  const views: AccountView[] = await Promise.all(
    targets.map(async (target): Promise<AccountView> => {
      const name = flat(ctx.hub.record(target.id)?.name ?? target.id);
      const view: AccountView = { id: target.id, name, source: target.wa, scan: null, error: null };
      try {
        if (typeof target.wa.catchUpScan !== "function") throw missingSupport(target.id);
        view.scan = await target.wa.catchUpScan({ client: ctx.client, include, at: now, window: spec, waitingDays: args.waiting_days ?? 7, ...(tags === undefined ? {} : { tags }), ...(ids ? { mediaIds: true } : {}) });
      } catch (err) {
        view.error = asWazapError(err);
      }
      return view;
    })
  );
  const answered = views.filter((view) => view.scan !== null);
  if (answered.length === 0) throw views[0]!.error ?? missingSupport(targets[0]!.id);

  // Every entry in section order; within a section, account by account.
  const byAccount = answered.map((view) => itemsBySectionOf(view, multi, now, ids));
  const items: Item[] = [];
  for (const section of CATCHUP_SECTIONS) {
    for (const buckets of byAccount) {
      for (const item of buckets[section]) items.push(item);
    }
  }
  const snapshot: Snapshot = { client: ctx.client, include, ids, now, multi, views, answered, items, cursors: new Set(), marks: null, usedAt: asked };
  return givePage(snapshot, 0, budget * CHARS_PER_TOKEN, ctx, asked);
}

/** One page of a digest from entry `start`: the whole rest when it fits, otherwise as much as fits and a cursor to the next. */
async function givePage(snapshot: Snapshot, start: number, budgetChars: number, ctx: CatchupContext, asked: number): Promise<ToolResult> {
  const { now, multi, views, answered, items: all } = snapshot;
  const complete = snapshot.include.length === CATCHUP_SECTIONS.length;
  const rest = all.slice(start);

  // Every section read, and all there is are asks from before the window: nothing arrived in it.
  const quiet = complete && all.length > 0 && all.every((item) => item.beforeWindow === true);
  // What the assistant must act on or tell the user, the same strings in the text (under the title) and in `notes`.
  const statusNotes = answered.flatMap((view) => {
    const connection = view.scan!.connection;
    return [
      connection.status === "connected"
        ? null
        : `${view.id} is ${connection.status}${connection.since === null ? "" : ` since ${clock(Date.parse(connection.since), now)}`}: what arrived after that is not here yet.`,
      connection.sync === "done" ? null : `${view.id}: history sync is still running; some messages may not be here yet.`,
    ].filter((note): note is string => note !== null);
  });
  const header = [...headerLines(views, multi, now, start > 0), ...statusNotes, ...(quiet ? [QUIET_NOTE] : [])];
  const footer = footerLines(answered, multi);
  // What the budget is spent on: the structured JSON in a full session, the text in a text one.
  const json = ctx.format !== "text";
  const cost = (item: Item, quote: Quoted): number => (json ? JSON.stringify(item.data(quote)).length : item.line(quote).length) + 1;
  const linesChars = (lines: readonly string[]): number => lines.reduce((n, line) => n + line.length + 1, 0);
  // The accounts as the answer gives them (window, status_since, sync, error and all), each with the longest mark there is.
  const longestMark: Mark = { moved: false, why: "moved_by_another_call", next_since: isoWithOffset(now) };
  const headerChars = json
    ? JSON.stringify({
        window: unionWindow(answered),
        accounts: accountEntries(views, multi, () => longestMark),
        waiting: [], addressed: [], missed_calls: [], direct: [], groups: [], stories: [],
        footer: null, more: null, approx_tokens: 10_000, notes: [...statusNotes, ...(quiet ? [QUIET_NOTE] : [])], account_id: answered[0]!.id,
      }).length
    : linesChars(header);
  const footerChars = json ? JSON.stringify(footerData(answered, multi)).length : footer.length === 0 ? 0 : linesChars(footer) + 1;
  const skeletonChars = new Map(rest.map((item) => [item, cost(item, null)]));
  const longestName = Math.max(...answered.map((view) => view.name.length));
  // The structured answer has no headings: its sections are keys, already in headerChars.
  const headingChars = (item: Item): number => (json ? 0 : `## ${SECTION_TITLES[item.section]}${multi ? ` · ${"x".repeat(longestName)}` : ""} (99)`.length + 1);
  const headingKey = (item: Item): string => (multi ? `${item.section}|${item.account}` : item.section);
  const moreChars = json
    ? JSON.stringify({ cursor: "x".repeat(CURSOR_CHARS), remaining: { waiting: 99, addressed: 99, missed_calls: 99, direct: 99, groups: 99, stories: 99 }, approx_tokens: 10_000 }).length + MORE_NOTE.length + 4
    : 140 + MORE_NOTE.length + CURSOR_CHARS;

  // 1. The skeleton: all of it with the footer, or as much as fits before a `more` line (at least one entry).
  const skeletonOf = (items: readonly Item[]): number => {
    let chars = items.length > 0 ? 1 : 0;
    let key = "";
    for (const item of items) {
      if (headingKey(item) !== key) {
        key = headingKey(item);
        chars += headingChars(item);
      }
      chars += skeletonChars.get(item)!;
    }
    return chars;
  };
  let page: Item[] = rest;
  let final = headerChars + skeletonOf(rest) + footerChars <= budgetChars;
  if (!final) {
    let chars = 1;
    let key = "";
    let taken = 0;
    for (const item of rest) {
      const heading = headingKey(item) === key ? 0 : headingChars(item);
      if (taken > 0 && headerChars + chars + heading + skeletonChars.get(item)! + moreChars > budgetChars) break;
      chars += heading + skeletonChars.get(item)!;
      key = headingKey(item);
      taken++;
    }
    page = rest.slice(0, taken);
    final = taken === rest.length;
  }
  const spare = budgetChars - headerChars - skeletonOf(page) - (final ? footerChars : moreChars);

  // 2. Quotes by priority, one per chat, read back in full for at most 60 messages.
  const quotedChats = new Set<string>();
  const candidates: Item[] = [];
  let reads = 0;
  for (const section of CATCHUP_SECTIONS) {
    if (QUOTE_CAPS[section] === undefined) continue;
    for (const item of page) {
      if (item.section !== section || (item.quoteId === null && item.thenId === null) || quotedChats.has(item.chatKey)) continue;
      if (reads + (item.quoteId === null ? 0 : 1) + (item.thenId === null ? 0 : 1) > MAX_QUOTES) break;
      reads += (item.quoteId === null ? 0 : 1) + (item.thenId === null ? 0 : 1);
      quotedChats.add(item.chatKey);
      candidates.push(item);
    }
  }
  const texts = await readQuotes(candidates, answered);
  type Placed = {
    item: Item;
    full: string;
    then: string | null;
    signals: Signal[];
    level: number;
    id?: string;
    thenId?: string;
    quoted: Quoted;
    extraCost: number;
  };
  const quoteAt = (entry: Omit<Placed, "quoted" | "extraCost">, level: number): Quoted => {
    if (level === 0) return null;
    const composed = composeQuote(entry.full, entry.then, level);
    // An id rides with the words it names: the quote's message, and what followed only while it is quoted too.
    return {
      ...composed,
      signals: entry.signals,
      ...(entry.id === undefined || composed.text === "" ? {} : { id: entry.id }),
      ...(entry.thenId === undefined || composed.then === undefined ? {} : { thenId: entry.thenId }),
    };
  };
  const placed: Placed[] = [];
  let spent = 0;
  for (const item of candidates) {
    const full = item.quoteId === null ? "" : (texts.get(`${item.account}|${item.quoteId}`)?.text ?? "");
    const then = item.thenId === null ? "" : (texts.get(`${item.account}|${item.thenId}`)?.text ?? "");
    if (full === "" && then === "") continue;
    const id = item.quoteId === null || full === "" ? undefined : texts.get(`${item.account}|${item.quoteId}`)?.sid;
    const thenId = item.thenId === null || then === "" ? undefined : texts.get(`${item.account}|${item.thenId}`)?.sid;
    const level = QUOTE_CAPS[item.section]!;
    const base = {
      item,
      full,
      then: then === "" ? null : then,
      signals: item.section === "waiting" ? [] : [...signalsOf(full)],
      level,
      ...(id === undefined ? {} : { id }),
      ...(thenId === undefined ? {} : { thenId }),
    };
    const quoted = quoteAt(base, level);
    const extraCost = cost(item, quoted) - skeletonChars.get(item)!;
    spent += extraCost;
    placed.push({ ...base, quoted, extraCost });
  }
  // 3. Too long: the lowest-priority quotes shrink to 80 characters, then go.
  for (let i = placed.length - 1; i >= 0 && spent > spare; i--) {
    const entry = placed[i]!;
    if (entry.level <= SHORT_QUOTE) continue;
    const shrunk = quoteAt(entry, SHORT_QUOTE);
    const nextExtra = cost(entry.item, shrunk) - skeletonChars.get(entry.item)!;
    spent -= entry.extraCost - nextExtra;
    entry.level = SHORT_QUOTE;
    entry.quoted = shrunk;
    entry.extraCost = nextExtra;
  }
  for (let i = placed.length - 1; i >= 0 && spent > spare; i--) {
    const entry = placed[i]!;
    spent -= entry.extraCost;
    entry.level = 0;
    entry.quoted = null;
    entry.extraCost = 0;
  }
  const quotes = new Map<Item, Quoted>();
  for (const entry of placed) {
    if (entry.level > 0) quotes.set(entry.item, entry.quoted);
  }

  // The marks, once every entry was given: settled by the last page, and the same when it is asked for again.
  const marks = new Map<string, Mark>();
  if (!final) for (const view of answered) marks.set(view.id, { moved: false, why: "more_pages" });
  else if (snapshot.marks !== null) for (const [id, mark] of snapshot.marks) marks.set(id, mark);
  else {
    const settled = await Promise.all(answered.map((view) => settleMark(view, ctx.client, complete)));
    for (let i = 0; i < answered.length; i++) marks.set(answered[i]!.id, settled[i]!);
    snapshot.marks = marks;
  }

  // Render.
  const lines = [...header];
  let key = "";
  for (const item of page) {
    if (headingKey(item) !== key) {
      key = headingKey(item);
      lines.push(headingOf(item, page, answered, multi));
    }
    lines.push(item.line(quotes.get(item) ?? null));
  }
  if (all.length === 0) lines.push(nothingLine(answered, now));
  let more: { cursor: string; remaining: Record<string, number>; approx_tokens: number } | null = null;
  const remainingItems = all.slice(start + page.length);
  if (!final) {
    hold(snapshot, asked);
    const remaining: Record<string, number> = {};
    for (const item of remainingItems) remaining[STRUCTURED_KEYS[item.section]] = (remaining[STRUCTURED_KEYS[item.section]] ?? 0) + 1;
    const quotesLeft = remainingItems.filter((item) => item.quoteId !== null || item.thenId !== null).length;
    // About 120 characters for each quote the rest would read back.
    const approx = Math.ceil((skeletonOf(remainingItems) + footerChars + quotesLeft * 120) / CHARS_PER_TOKEN);
    more = { cursor: cursorFor(snapshot, start + page.length), remaining, approx_tokens: approx };
    const counts = Object.entries(remaining)
      .map(([section, n]) => `${section} ${n}`)
      .join(", ");
    lines.push("", `${MORE_NOTE} ${plural(remainingItems.length, "entry", "entries")} left (${counts}; ~${approx} tokens); more.cursor: "${more.cursor}"`);
  } else {
    if (footer.length > 0) lines.push("", ...footer);
    for (const view of answered) {
      const mark = marks.get(view.id)!;
      const label = multi ? `${view.name}: ` : "";
      if (mark.moved) lines.push(`${label}The next catch-up starts after ${clock(Date.parse(mark.next_since!), now)}; since: "previous" gives this one again.`);
      else if (mark.why === "moved_by_another_call") lines.push(`${label}Another catch-up of this client finished first; the next one starts where that one ended.`);
    }
  }
  const text = lines.join("\n");

  const structured: Record<string, unknown> = {
    window: unionWindow(answered),
    accounts: accountEntries(views, multi, (view) => marks.get(view.id)),
    waiting: [],
    addressed: [],
    missed_calls: [],
    direct: [],
    groups: [],
    stories: [],
    footer: final ? footerData(answered, multi) : null,
    more,
    approx_tokens: Math.ceil(text.length / CHARS_PER_TOKEN),
    account_id: multi ? null : answered[0]!.id,
  };
  for (const item of page) (structured[STRUCTURED_KEYS[item.section]] as unknown[]).push(item.data(quotes.get(item) ?? null));
  // What the text says the assistant must act on, word for word.
  const notes = [...statusNotes, quiet ? QUIET_NOTE : null, more === null ? null : MORE_NOTE].filter((note): note is string => note !== null);
  if (notes.length > 0) structured.notes = notes;
  // What this answer costs, counted on what the session receives.
  if (ctx.format !== "text") structured.approx_tokens = Math.ceil(JSON.stringify(structured).length / CHARS_PER_TOKEN);
  return { content: [{ type: "text", text }], structuredContent: structured };
}

/** The structured answer's `accounts`: each account's state, its own window when there are several, and its mark. */
function accountEntries(views: readonly AccountView[], multi: boolean, markOf: (view: AccountView) => Mark | undefined): Array<Record<string, unknown>> {
  return views.map((view) =>
    view.scan === null
      ? { account_id: view.id, name: view.name, status: "error", error: { code: view.error!.code, message: view.error!.message } }
      : {
          account_id: view.id,
          name: view.name,
          status: view.scan.connection.status,
          ...(view.scan.connection.status !== "connected" && view.scan.connection.since !== null ? { status_since: view.scan.connection.since } : {}),
          ...(view.scan.connection.sync === "done" ? {} : { sync: view.scan.connection.sync }),
          ...(multi ? { window: windowOf(view.scan.window) } : {}),
          mark: markOf(view),
        }
  );
}

async function readQuotes(candidates: readonly Item[], views: readonly AccountView[]): Promise<Map<string, CatchupQuote>> {
  const out = new Map<string, CatchupQuote>();
  const byAccount = new Map<string, number[]>();
  for (const item of candidates) {
    if (item.quoteId === null && item.thenId === null) continue;
    let ids = byAccount.get(item.account);
    if (ids === undefined) {
      ids = [];
      byAccount.set(item.account, ids);
    }
    if (item.quoteId !== null) ids.push(item.quoteId);
    if (item.thenId !== null) ids.push(item.thenId);
  }
  await Promise.all(
    views.map(async (view) => {
      const ids = byAccount.get(view.id);
      if (ids === undefined || ids.length === 0 || typeof view.source.catchUpQuotes !== "function") return;
      for (const quote of await view.source.catchUpQuotes(ids)) out.set(`${view.id}|${quote.id}`, quote);
    })
  );
  return out;
}

function headingOf(item: Item, page: readonly Item[], views: readonly AccountView[], multi: boolean): string {
  const same = page.filter((other) => other.section === item.section && (!multi || other.account === item.account));
  const count = item.section === "stories" ? "" : ` (${same.filter((other) => !other.chatKey.endsWith("|#muted")).length})`;
  const account = multi ? ` · ${views.find((view) => view.id === item.account)!.name}` : "";
  return `## ${SECTION_TITLES[item.section]}${account}${count}`;
}

function headerLines(views: readonly AccountView[], multi: boolean, now: number, continued: boolean): string[] {
  const title = continued ? "# WhatsApp catch-up, continued" : "# WhatsApp catch-up";
  if (!multi) {
    const view = views[0]!;
    return [`${title} · ${windowPhrase(view.scan!.window, now)}`];
  }
  return [
    `${title} · ${views.length} accounts`,
    ...views.map((view) =>
      view.scan === null
        ? `- ${view.name} (${view.id}): unavailable — ${view.error!.code}: ${flat(view.error!.message)}`
        : `- ${view.name} (${view.id}): ${windowPhrase(view.scan.window, now)}`
    ),
  ];
}

function nothingLine(views: readonly AccountView[], now: number): string {
  const disconnected = views.some((view) => view.scan!.connection.status !== "connected");
  return disconnected ? "Nothing new is stored for this window." : `Nothing new, checked up to ${clock(now, now)}.`;
}

function skippedParts(scan: CatchupScan): string[] {
  const { noCatchup, leftGroups, newsletters, broadcasts } = scan.skipped;
  const parts: string[] = [];
  if (noCatchup.chats > 0) parts.push(`${plural(noCatchup.chats, "chat")} tagged #no-catchup (${noCatchup.messages} msgs)`);
  if (leftGroups.chats > 0) parts.push(`${plural(leftGroups.chats, "group")} you left (${leftGroups.messages} msgs)`);
  if (newsletters.chats > 0) parts.push(`${plural(newsletters.chats, "channel")} (${newsletters.messages} msgs)`);
  if (broadcasts.chats > 0) parts.push(`${plural(broadcasts.chats, "broadcast list")} (${broadcasts.messages} msgs)`);
  return parts;
}

function footerLines(views: readonly AccountView[], multi: boolean): string[] {
  const lines: string[] = [];
  for (const view of views) {
    const scan = view.scan!;
    const label = multi ? `${view.name}: ` : "";
    if (scan.voiceUntranscribedCount > 0) {
      // Only the notes of people not kept #private are named; theirs are only counted.
      const more = scan.voiceUntranscribedCount - scan.voiceUntranscribed.length;
      lines.push(
        scan.voiceUntranscribed.length === 0
          ? `${label}Voice notes not transcribed (${scan.voiceUntranscribedCount}).`
          : `${label}Voice notes not transcribed (${scan.voiceUntranscribedCount}): ${scan.voiceUntranscribed.join(", ")}${more > 0 ? `, +${more}` : ""} — get_media reads one.`
      );
    }
    const skipped = skippedParts(scan);
    if (skipped.length > 0) lines.push(`${label}Left out: ${skipped.join(" · ")}.`);
    if (scan.connection.mentionsIndexing) lines.push(`${label}Mentions in older messages are still being indexed.`);
  }
  return lines;
}

function footerData(views: readonly AccountView[], multi: boolean): Record<string, unknown> {
  const per = views.map((view) => {
    const scan = view.scan!;
    const { noCatchup, leftGroups, newsletters, broadcasts } = scan.skipped;
    const skipped: Record<string, { chats: number; messages: number }> = {};
    if (noCatchup.chats > 0) skipped.no_catchup = noCatchup;
    if (leftGroups.chats > 0) skipped.left_groups = leftGroups;
    if (newsletters.chats > 0) skipped.newsletters = newsletters;
    if (broadcasts.chats > 0) skipped.broadcasts = broadcasts;
    const more = scan.voiceUntranscribedCount - scan.voiceUntranscribed.length;
    return {
      ...(multi ? { acct: view.id } : {}),
      ...(scan.voiceUntranscribed.length > 0 ? { voice_untranscribed: scan.voiceUntranscribed } : {}),
      ...(more > 0 ? { voice_untranscribed_more: more } : {}),
      ...(Object.keys(skipped).length > 0 ? { skipped } : {}),
      ...(scan.connection.sync !== "done" ? { history_sync: scan.connection.sync } : {}),
      ...(scan.connection.mentionsIndexing ? { mentions_indexing: true } : {}),
    };
  });
  return multi ? { accounts: per } : per[0]!;
}

function unionWindow(views: readonly AccountView[]): { since: string; until: string; hours: number; basis: string } {
  const each = views.map((view) => windowOf(view.scan!.window));
  const since = Math.min(...each.map((window) => Date.parse(window.since)));
  const until = Math.max(...each.map((window) => Date.parse(window.until)));
  const bases = new Set(each.map((window) => window.basis));
  return {
    since: isoWithOffset(since),
    until: isoWithOffset(until),
    hours: Math.round(((until - since) / HOUR) * 10) / 10,
    basis: bases.size === 1 ? [...bases][0]! : "mixed",
  };
}
