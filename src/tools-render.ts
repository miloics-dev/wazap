/**
 * Pure text renderers and list/message formatting helpers for MCP tools.
 * Split out of `src/tools.ts` to keep tool definitions and handlers focused.
 */
import { contactLabel, formatPhone } from "./contact-display.js";
import { isoWithOffset, namedMentions } from "./format.js";
import { describeInstant } from "./schedule-time.js";
import { oneLine } from "./media-answer.js";
import { MAX_PREVIEWS, previewsLine } from "./previews.js";
import type { IdentifiedMessage, IdentifiedRecallAnswer } from "./sender-identity.js";
import type { ContentBlock } from "./tool-runtime.js";
import type {
  ChatRead,
  ChatSummary,
  ContactSummary,
  ExpiredMessageView,
  JoinGroupResult,
  JoinRequest,
  MessageView,
  OutgoingTarget,
  Preview,
  RecallAnswer,
  ReminderView,
  ScheduledView,
  SearchContext,
  SentMessage,
  UnconfirmedSend,
  VisualSearchAnswer,
  WaitResult,
  WhatsAppApi,
} from "./wa-types.js";

/** A rendered message, with or without the resolved sender identity fields. */
export type AnyMessage = MessageView | IdentifiedMessage;

/** How much of a message's words a list shows; full_text lifts it, and get_message never applies it. */
export const LIST_TEXT_CHARS = 500;

export const OLDER_NONE_NOTE = "The phone was asked for older messages and sent none: older history may still exist there. Say so; do not say there are none.";
export const WEAK_NOTE = "Weak matches only: the query may have no real answer; treat these as guesses, not facts.";
/** Meaning search off, failing or still starting, so search answered by the words: recall_unavailable (and its line in the text) says why. */
export const UNAVAILABLE_NOTE = "Meaning search is unavailable, so these match the words only: recall_unavailable says why.";

export const JOIN_NEXT = 'Show this to the user; after their yes, call manage_group again with action "join", the same invite or message_id and confirm: true.';
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Formats OCR/document text: compact single-line snippet in list views, full text in get_message / full_text. */
export function compactExtraText(text: string, cap: number | null, listCap = 220): string {
  if (cap === null) return text;
  const single = text.replace(/\s*\r?\n\s*/g, " · ").replace(/[ \t]{2,}/g, " ").trim();
  return truncate(single, Math.min(cap, listCap));
}

/** At most max characters and an ellipsis; a null max keeps every character. */
export function truncate(text: string, max: number | null): string {
  if (max === null || text.length <= max) return text;
  // Keep the UTF-16 budget without leaving half a supplementary character.
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}…`;
}

/** The cap a list puts on each message's words: none when the caller asked for them in full. */
export function listTextCap(fullText: boolean | undefined): number | null {
  return fullText === true ? null : LIST_TEXT_CHARS;
}

/** A note, or notes, as the lines a text answer carries them on: the very strings of `notes`. */
export function noteLines(notes: string | ReadonlyArray<string | null> | null | undefined): string[] {
  if (notes === null || notes === undefined) return [];
  return (typeof notes === "string" ? [notes] : notes).filter((note): note is string => note !== null && note !== "");
}

/** Convert only returned rows, after filtering, ordering, paging and privacy checks. */
export function zonedMessages<T extends { timestamp: string }>(rows: T[], zone?: string): T[] {
  return zone === undefined ? rows : rows.map((row) => ({ ...row, timestamp: describeInstant(Date.parse(row.timestamp), zone).iso }));
}

export function zonedContexts(contexts: SearchContext[] | undefined, zone?: string): SearchContext[] | undefined {
  return zone === undefined ? contexts : contexts?.map((c) => ({
    ...c,
    messages: zonedMessages(c.messages, zone),
    ...(c.later === undefined ? {} : { later: zonedMessages(c.later, zone) }),
  }));
}

/** The calendar day of an instant in the server's zone, as a timestamp's first ten characters give it. */
export function localDay(ms: number): string {
  return isoWithOffset(ms).slice(0, 10);
}

/** "2026-11-10 Tue · today": a day heading, from the date alone, so a clock change cannot shift it. */
export function dayHeading(day: string, today: string): string {
  const noon = Date.parse(`${day}T12:00:00Z`);
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const relative = day === today ? " · today" : day === yesterday ? " · yesterday" : "";
  return `${day} ${WEEKDAYS[new Date(noon).getUTCDay()]}${relative}`;
}

/** A message's kind, unless its text already opens with it ("[image] apus", "[voice message · 0:14]"). */
export function typeTag(m: { type: string; text: string }): string | null {
  return m.type === "text" || m.text.startsWith("[") ? null : m.type;
}

/** "14:05" today, "2026-11-08 18:46" another day: an instant as a line shows it. */
export function shortStamp(iso: string, today: string = localDay(Date.now())): string {
  return iso.slice(0, 10) === today ? iso.slice(11, 16) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

/**
 * One line per chat: who, what the user filed about them, its flags, its
 * chat_id, and its last message with the minute it came; the next page's
 * cursor at the end.
 */
export function renderChats(chats: Array<ChatSummary & { picture_url?: string | null }>, filter: string, tag: string | undefined, nextCursor: string | null): string {
  const scope = tag === undefined ? filter : `${filter}, tagged ${tag}`;
  if (chats.length === 0) return `No chats found (filter: ${scope}).`;
  const lines = [`# WhatsApp chats — ${scope} (${chats.length})`];
  const today = localDay(Date.now());
  for (const c of chats) {
    const flags = [
      c.type === "group" ? "group" : null,
      c.unread_count > 0 ? `${c.unread_count} unread` : null,
      c.pinned ? "pinned" : null,
      c.muted_until ? "muted" : null,
      c.archived ? "archived" : null,
      c.left ? "left" : null,
    ].filter(Boolean);
    const name = c.type === "group" ? c.name : contactLabel(c.name, c.chat_id, c.phone);
    const last = c.last_message
      ? ` · last ${shortStamp(c.last_message.timestamp, today)}: ${c.last_message.from_me ? "me: " : ""}${c.last_message.private ? "(private)" : truncate(c.last_message.text, 160)}`
      : "";
    const picture = c.picture_url ? ` · picture ${c.picture_url}` : "";
    lines.push(`- ${name}${filedLabel(c)}${flags.length ? ` [${flags.join(", ")}]` : ""} · ${c.chat_id}${last}${picture}`);
  }
  if (nextCursor !== null) lines.push(`More: list_chats with cursor "${nextCursor}" and the same filter.`);
  return lines.join("\n");
}

export function newestFirst(messages: MessageView[]): string[] {
  return [...messages].sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp)).map((m) => m.message_id);
}

/** message_id → "preview 3", numbered the way the image blocks are attached. */
export function previewLabels(previews: Preview[]): Map<string, string> {
  return new Map(previews.map((p, i) => [p.message_id, `preview ${i + 1}`]));
}

export function previewBlocks(previews: Preview[]): ContentBlock[] {
  return previews.map((p) => ({ type: "image", data: p.base64, mimeType: p.mime }));
}

/** `previews`, the attached images' message_ids in order, when there are any. */
export function previewIds(previews: Preview[]): { previews?: string[] } {
  return previews.length === 0 ? {} : { previews: previews.map((p) => p.message_id) };
}

/** The line that says what was attached: each preview by its label, in the order of the image blocks. */
export function previewNote(previews: Preview[]): string | null {
  return previewsLine(previews.map((p) => p.message_id));
}

/**
 * What a read must say beside its messages: that the walk past what `types`
 * leave out stopped at its bound, with the id to go on from; for a window,
 * that more are in it, or that it reaches back past the stored history, with
 * the id that asks the phone for what came before: an empty window is then
 * not proof of nothing.
 */
export function windowNoteOf(result: ChatRead, span: string, untilMs: number | undefined, zone?: string): string | null {
  const window = result.window;
  if (result.scanStoppedAt !== undefined) {
    if (window?.forward === true) {
      return `This read looked through as many messages as one read may for these types and stopped before the window's end: newer messages may match. read_messages again with after "${result.scanStoppedAt}" and oldest_first: true to go on from there; do not say there are no more.`;
    }
    return `This read looked through as many messages as one read may for these types and stopped before ${window === undefined ? "the chat's" : "the window's"} start: older messages may match. read_messages again with before "${result.scanStoppedAt}" and everything else the same goes on from there; do not say there are no more.`;
  }
  if (window === undefined) return null;
  if (window.forward === true && window.more) {
    const next = window.nextAfter === undefined ? "after (the newest message_id here)" : `after "${window.nextAfter}"`;
    return `The window holds newer messages than these: read_messages again with ${next} and oldest_first: true, or raise limit.`;
  }
  if (window.more) {
    return "The window holds older messages than these: read_messages again with before (the oldest message_id here) and the same since/until, raise limit, or pass oldest_first: true to start at since.";
  }
  if (window.startsInside !== true) return null;
  if (window.storedFrom === null) {
    return `No message of this chat is stored (${span}), and the phone may hold its history. Say so; do not say there are none.`;
  }
  const at = zone === undefined ? isoWithOffset(window.storedFrom) : describeInstant(window.storedFrom, zone).iso;
  const ask = window.storedFromId === undefined ? "" : ` read_messages again with before "${window.storedFromId}" and everything else the same asks the phone for what came before.`;
  if (result.data.length > 0) return `The stored history of this chat starts at ${at}, inside the window${ask === "" ? "." : `:${ask}`}`;
  const later = untilMs !== undefined && window.storedFrom > untilMs;
  return `No message${later ? " of this chat" : " that matches"} is stored in this window (${span}): the chat's stored history starts ${later ? "after it" : "inside it"}, at ${at}, and the phone may hold older messages. Say so; do not say there are none.${ask}`;
}

/** A send handed to WhatsApp that has not echoed: unknown, which a read that does not show it yet cannot turn into failed. */
export function unconfirmedNote(send: UnconfirmedSend): string {
  return `A message handed to WhatsApp at ${send.handed_at.slice(11, 16)} has not echoed yet: its outcome is unknown, not failed.`;
}

/** The photos an asked-for preview could not be made for, as a note; null when none is missing. */
export function previewGap(messages: MessageView[], previews: Preview[], asked: boolean): string | null {
  if (!asked) return null;
  const missing = messages.filter((m) => m.type === "image").length - previews.length;
  if (missing <= 0) return null;
  return `${missing} photo${missing === 1 ? "" : "s"} without a preview (over ${MAX_PREVIEWS} per call, expired, unreadable, or out of time): call again for more.`;
}

/**
 * A person as text names them for both the user and a later call: their name
 * and formatted number, which every tool takes as a chat_id, or, with no
 * number to show (a LID, a group), their id.
 */
export function personRef(name: string, id: string, phone?: string | null): string {
  const label = contactLabel(name, id, phone);
  const numbered = (phone !== undefined && phone !== null && phone !== "") || /^\d+@s\.whatsapp\.net$/.test(id);
  return numbered && !id.endsWith("@g.us") ? label : `${name} (${id})`;
}

/** What the user filed about a person, after their name: " · #tag #tag · note", or "". */
export function filedLabel(person: { note?: string; tags?: string[] }): string {
  const tags = person.tags?.length ? ` · ${person.tags.map((tag) => `#${tag}`).join(" ")}` : "";
  return `${tags}${person.note ? ` · ${person.note}` : ""}`;
}

/**
 * The sender as a line names them: "me", or their name with, the first time
 * they appear in this rendering, their number or id (when they are not the
 * chat itself: a group's members) and what the user filed about them.
 */
export function senderLabel(
  m: { from_me: boolean; chat_id: string; sender: { id: string; name: string; phone?: string | null; note?: string; tags?: string[] } },
  introduced: Set<string>
): string {
  if (m.from_me) return "me";
  if (introduced.has(m.sender.id)) return m.sender.name;
  introduced.add(m.sender.id);
  // In a one-to-one chat the sender is the chat the title names; in a group, who they are.
  const who = m.sender.id !== m.chat_id && m.sender.id !== "" ? personRef(m.sender.name, m.sender.id, m.sender.phone) : m.sender.name;
  return `${who}${filedLabel(m.sender)}`;
}

/** A manage_group join answer: the preview and the step after it, or where the join landed. */
export function renderJoin(r: JoinGroupResult): string {
  const name = r.name ? `"${r.name}"` : "the group";
  if (r.status === "joined") return `Joined ${name}${r.group_id ? `: ${r.group_id}` : ""}.`;
  if (r.status === "pending_approval") {
    return `Asked to join ${name}. An admin of the group must approve the request before the account is in.`;
  }
  const facts = [
    r.participant_count === null ? null : `${r.participant_count} members`,
    r.join_approval === null ? null : r.join_approval ? "an admin must approve new members" : "no approval needed",
  ].filter(Boolean);
  return [
    `Group invite: ${name}${facts.length ? ` (${facts.join(", ")})` : ""}. Not joined.`,
    r.description ? `Description: ${r.description}` : null,
    r.group_id ? `group_id: ${r.group_id}` : null,
    "",
    JOIN_NEXT,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

/**
 * Messages with their chat's name beside its id, where the account can name
 * it: a search's hits come from several chats, and an id alone says which
 * group only after another call.
 */
export function withChatNames<T extends { chat_id: string }>(wa: WhatsAppApi, messages: readonly T[]): Array<T & { chat_name?: string }> {
  const names = wa.chatNames?.([...new Set(messages.map((m) => m.chat_id))]) ?? {};
  return messages.map((m) => {
    const name = names[m.chat_id];
    return name === undefined || name === "" || name === m.chat_id ? m : { ...m, chat_name: name };
  });
}

/** A chat an id named, as a title says it: "Bloc 12 (…@g.us)", or the id as given when the account has no name for it. */
export function chatTitle(wa: WhatsAppApi, chatId: string): string {
  const name = wa.chatNames?.([chatId])[chatId];
  return name === undefined || name === "" || name === chatId ? chatId : `${name} (${chatId})`;
}

/**
 * The chat as a line or a heading names it: its name and the id every tool
 * takes. The id alone when nothing names the chat, and under a message of the
 * other person in a one-to-one chat, whose name the line already opens with.
 */
export function chatRef(m: { chat_id: string; chat_name?: string; from_me: boolean; sender: { id: string } }): string {
  return m.chat_name === undefined || (!m.from_me && m.sender.id === m.chat_id) ? m.chat_id : `${m.chat_name} (${m.chat_id})`;
}

/** "❤️×2 😍": each emoji once, in the order it first came, counted when more than one person chose it. */
export function reactionTag(reactions: ReadonlyArray<{ emoji: string }>): string {
  const counts = new Map<string, number>();
  for (const { emoji } of reactions) counts.set(emoji, (counts.get(emoji) ?? 0) + 1);
  return [...counts].map(([emoji, n]) => (n > 1 ? `${emoji}×${n}` : emoji)).join(" ");
}

/** Who left which reaction, for the one message get_message renders: "reactions: ❤️ Medeea, 😍 Lory". */
export function reactionLine(m: AnyMessage): string | null {
  if (!m.reactions?.length) return null;
  return `  reactions: ${m.reactions.map((r) => `${r.emoji} ${r.name}`).join(", ")}`;
}

/** "3 votes" on a poll, "2 going · 1 maybe" on an event: how many, and who only in get_message. */
export function voteTag(m: AnyMessage): string | null {
  if (m.poll) return m.poll.voters > 0 ? `${m.poll.voters} vote${m.poll.voters === 1 ? "" : "s"}` : null;
  if (!m.event_responses) return null;
  const { going, maybe, not_going } = m.event_responses;
  const counts: Array<[number, string]> = [
    [going.length, "going"],
    [maybe.length, "maybe"],
    [not_going.length, "not going"],
  ];
  const parts = counts.filter(([n]) => n > 0).map(([n, label]) => `${n} ${label}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Who chose what, for the one message get_message renders: "Da (2): Ana, Dan" per option, "going: Ana · maybe: Dan" for an event. */
export function voteLines(m: AnyMessage): string | null {
  const names = (voters: ReadonlyArray<{ name: string }>): string => voters.map((v) => v.name).join(", ");
  if (m.poll) {
    const lines = m.poll.options.map(
      (option) => `  ${option.name} (${option.votes})${option.voters.length > 0 ? `: ${names(option.voters)}` : ""}`
    );
    return lines.length > 0 ? lines.join("\n") : null;
  }
  if (!m.event_responses) return null;
  const { going, maybe, not_going } = m.event_responses;
  const groups: Array<[string, ReadonlyArray<{ name: string }>]> = [
    ["going", going],
    ["maybe", maybe],
    ["not going", not_going],
  ];
  const parts = groups.filter(([, voters]) => voters.length > 0).map(([label, voters]) => `${label}: ${names(voters)}`);
  return parts.length > 0 ? `  ${parts.join(" · ")}` : null;
}

/** "read", "delivered", "sent" on the user's own messages; "read by 3" in a group once members did. */
export function deliveryTag(m: AnyMessage): string | null {
  if (!m.delivery) return null;
  const readers = m.delivery.read_by?.length ?? 0;
  return readers > 0 ? `read by ${readers}` : m.delivery.status;
}

/** Who has it, for the one message get_message renders: "read by: Ana (14:02), Dan (14:05)". */
export function deliveryLines(m: AnyMessage): string | null {
  const who = (label: string, receivers?: ReadonlyArray<{ name: string; at: string }>): string | null =>
    receivers?.length ? `  ${label}: ${receivers.map((r) => `${r.name} (${r.at.slice(11, 16)})`).join(", ")}` : null;
  const lines = [who("read by", m.delivery?.read_by), who("delivered to", m.delivery?.delivered_to)].filter(Boolean);
  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * Messages as text, everything a reply or a later call needs and nothing
 * twice: a heading per day ("2026-11-10 Tue · today") and the minute on each
 * line, or full ISO instants for a window or an explicit timezone. Each sender's id, note and
 * tags the first time they appear; the message_id on every line, the chat
 * only where it changes (a search's hits come from several); a reply's quote
 * with its own id when that message is not in the list; a voice note's
 * transcript. `notes` are the answer's notes, word for word.
 */
export function renderMessages(
  title: string,
  messages: ReadonlyArray<AnyMessage | ExpiredMessageView>,
  labels: Map<string, string> = new Map(),
  notes: string | ReadonlyArray<string | null> | null = null,
  textCap: number | null = LIST_TEXT_CHARS,
  quoteCap: number | null = 160,
  introduced: Set<string> = new Set(),
  precise = false
): string {
  const noteText = noteLines(notes);
  if (messages.length === 0) return [`${title}: no messages found.`, ...noteText].join("\n");
  const lines = [`# ${title} (${messages.length})`, ...noteText];
  const shown = new Set(messages.flatMap((m) => ("expired" in m ? [] : [m.message_id])));
  const chats = new Set(messages.map((m) => m.chat_id));
  const today = localDay(Date.now());
  let day = "";
  let chat = "";
  for (const m of messages) {
    if ("expired" in m) {
      lines.push(`- [expired] key: \`${m.key}\` · chat: \`${m.chat_id}\``);
      continue;
    }
    if (!precise && m.timestamp.slice(0, 10) !== day) {
      day = m.timestamp.slice(0, 10);
      lines.push(`## ${dayHeading(day, today)}`);
    }
    const text = truncate(namedMentions(m.text, m.mentions), textCap);
    // A mention the words above already show as "@Ana" is not said again.
    const mentioned = (m.mentions ?? []).filter((person) => !text.includes(`@${person.name}`));
    const tags = [
      labels.get(m.message_id) ?? null,
      typeTag(m),
      "matched" in m && m.matched === "context" ? "context" : null,
      m.forwarded ? "forwarded" : null,
      m.edited ? "edited" : null,
      m.deleted ? "deleted" : null,
      m.reactions?.length ? reactionTag(m.reactions) : null,
      mentioned.length ? `mentions ${mentioned.map((person) => person.name).join(", ")}` : null,
      voteTag(m),
      deliveryTag(m),
      m.private ? "private" : null,
    ].filter(Boolean);
    const where = chats.size > 1 && m.chat_id !== chat ? ` · in ${chatRef(m)}` : "";
    chat = m.chat_id;
    lines.push(`- ${precise ? m.timestamp : m.timestamp.slice(11, 16)} ${senderLabel(m, introduced)}${tags.length ? ` [${tags.join(", ")}]` : ""}${where} · ${m.message_id}`);
    if (m.quoted) lines.push(`  > ${truncate(m.quoted.text, quoteCap)}${shown.has(m.quoted.message_id) ? "" : ` (${m.quoted.message_id})`}`);
    lines.push(`  ${text}`);
    if (m.transcript !== undefined && m.transcript !== "") lines.push(`  transcript: ${truncate(m.transcript, textCap)}`);
    if (m.ocr_text !== undefined && m.ocr_text !== "") lines.push(`  ocr: ${compactExtraText(m.ocr_text, textCap, 220)}`);
    if (m.doc_text !== undefined && m.doc_text !== "") lines.push(`  doc: ${compactExtraText(m.doc_text, textCap, 220)}`);
    if (m.map_text) lines.push(`  Maps: ${compactExtraText(m.map_text, textCap)}`);
  }
  return lines.join("\n");
}

/**
 * Under ~0.55 cosine, embeddinggemma matches are usually coincidental — the
 * agent must not present them as found facts. A hit whose words matched is
 * not a guess, whatever its similarity.
 */
export function weakMatches(hits: ReadonlyArray<{ matched?: string; similarity?: number | null }>): boolean {
  if (hits.length === 0) return false;
  const best = Math.max(0, ...hits.map((h) => h.similarity ?? 0));
  return hits.every((h) => h.matched === "meaning") && best < 0.55;
}

/** The meaning index is behind the history: how far, for the note. */
export function indexingNote(index: { indexed: number; pending: number }): string {
  return `The meaning index is still catching up (${index.indexed} indexed, ${index.pending} pending): more matches may appear.`;
}

export function renderVisualSearch(
  mode: string,
  answer: VisualSearchAnswer,
  messages: ReadonlyArray<AnyMessage & { match_kind: "exact" | "similar"; score: number; full_similarity: number; animal_similarity?: number; hamming: number; source_kind?: string }>,
  textCap: number | null,
  notes: ReadonlyArray<string | null>,
  introduced: Set<string>
): string {
  const idx = answer.index;
  const header =
    messages.length === 0
      ? `No image matches (${mode}, ${idx.indexed} indexed${idx.pending > 0 ? `, ${idx.pending} pending` : ""}).`
      : `${messages.length} ${messages.length === 1 ? "match" : "matches"} by image (${mode}${idx.model ? `, model=${idx.model}` : ""}, ${idx.indexed} indexed${idx.pending > 0 ? `, ${idx.pending} pending` : ""}):`;
  const lines = [header];
  for (const m of messages) {
    const scoreBits = [
      m.match_kind,
      `score=${m.score.toFixed(3)}`,
      `full=${m.full_similarity.toFixed(3)}`,
      ...(m.animal_similarity === undefined ? [] : [`animal=${m.animal_similarity.toFixed(3)}`]),
      `ham=${m.hamming}`,
    ].join(" ");
    const body = textCap === null ? m.text : truncate(oneLine(m.text), textCap);
    const ocr = m.ocr_text ? ` [ocr: ${compactExtraText(m.ocr_text, textCap)}]` : "";
    lines.push(
      `- ${m.timestamp} ${senderLabel(m, introduced)} [${scoreBits}] · in ${chatRef(m)}: ${body}${ocr} · ${m.message_id}`
    );
    if (m.map_text) lines.push(`  Maps: ${compactExtraText(m.map_text, textCap)}`);
  }
  for (const note of notes) {
    if (note !== null && note !== "") lines.push(`Note: ${note}`);
  }
  return lines.join("\n");
}

/**
 * The nearby messages of the best hits, oldest first, without the hits
 * themselves: they are on the list above, ids and all.
 */
export function renderSearchContexts(contexts: readonly SearchContext[] | undefined, hits: ReadonlySet<string> = new Set(), introduced: Set<string> = new Set()): string {
  if (contexts === undefined || contexts.length === 0) return "";
  const blocks = contexts
    .map((context) => {
      const line = (message: SearchContext["messages"][number]): string =>
        `- ${message.timestamp} ${senderLabel(message, introduced)}: ${message.text_offset ? "… " : ""}${message.text}${message.text_truncated ? "… [cut; get_message reads it whole]" : ""} · ${message.message_id}`;
      const around = context.messages.filter((message) => !hits.has(message.message_id));
      const later = (context.later ?? []).filter((message) => !hits.has(message.message_id));
      if (around.length === 0 && later.length === 0) return null;
      return [
        ...(around.length === 0 ? [] : [`Around ${context.anchor_id}:`, ...around.map(line)]),
        ...(later.length === 0 ? [] : ["Later in this chat, same subject (may change or settle the above):", ...later.map(line)]),
      ].join("\n");
    })
    .filter((block): block is string => block !== null);
  return blocks.length === 0 ? "" : "\n\n# Nearby context (bounded; chronological, not additional search hits)\n" + blocks.join("\n");
}

/**
 * Ranked hits with a full timestamp on the line and the score that
 * ordered them; the chat where it changes. "index only" warns that wazap holds
 * the message only as text, so get_media has nothing to open.
 */
export function renderRecall(
  title: string,
  answer: RecallAnswer | IdentifiedRecallAnswer,
  textCap: number | null = LIST_TEXT_CHARS,
  notes: ReadonlyArray<string | null> = [],
  introduced: Set<string> = new Set(),
  withOffset = false
): string {
  const { hits } = answer;
  if (hits.length === 0) return [`${title}: no messages found.`, ...noteLines(notes)].join("\n");
  const lines = [`# ${title} (${hits.length})`, ...noteLines(notes)];
  const shown = new Set(hits.map((hit) => hit.message.message_id));
  let chat = "";
  for (const hit of hits) {
    const m = hit.message;
    const tags = [
      `score ${hit.score.toFixed(3)}`,
      hit.matched === "both" ? "words + meaning" : hit.matched,
      hit.from_index ? "index only" : null,
      typeTag(m),
      m.edited ? "edited" : null,
      m.private ? "private" : null,
    ].filter(Boolean);
    const where = m.chat_id !== chat ? ` · in ${chatRef(m)}` : "";
    chat = m.chat_id;
    lines.push(`- ${withOffset ? m.timestamp : shortStamp(m.timestamp, "")} ${senderLabel(m, introduced)} [${tags.join(", ")}]${where} · ${m.message_id}`);
    if (m.quoted) lines.push(`  > ${truncate(m.quoted.text, 160)}${shown.has(m.quoted.message_id) ? "" : ` (${m.quoted.message_id})`}`);
    lines.push(`  ${truncate(namedMentions(m.text, m.mentions), textCap)}`);
    if (m.transcript !== undefined && m.transcript !== "") lines.push(`  transcript: ${truncate(m.transcript, textCap)}`);
    if (m.ocr_text !== undefined && m.ocr_text !== "") lines.push(`  ocr: ${compactExtraText(m.ocr_text, textCap, 220)}`);
    if (m.doc_text !== undefined && m.doc_text !== "") lines.push(`  doc: ${compactExtraText(m.doc_text, textCap, 220)}`);
    if (m.map_text) lines.push(`  Maps: ${compactExtraText(m.map_text, textCap)}`);
  }
  return lines.join("\n");
}

export function renderStories(
  stories: MessageView[],
  hours: number,
  labels: Map<string, string>,
  notes: ReadonlyArray<string | null>,
  textCap: number | null = 300,
  precise = false
): string {
  if (stories.length === 0) return [`No stories in the last ${hours}h.`, ...noteLines(notes)].join("\n");
  const lines = [`# Stories · last ${hours}h (${stories.length})`, ...noteLines(notes)];
  const today = localDay(Date.now());
  let author = "";
  for (const m of stories) {
    if (m.sender.id !== author) {
      author = m.sender.id;
      lines.push(`## ${personRef(m.sender.name, m.sender.id, m.sender.phone)}${filedLabel(m.sender)}`);
    }
    const label = labels.get(m.message_id);
    const kind = typeTag(m);
    lines.push(`- ${precise ? m.timestamp : shortStamp(m.timestamp, today)}${kind === null ? "" : ` [${kind}]`} ${truncate(m.text, textCap)}${label ? ` (${label})` : ""} · ${m.message_id}`);
  }
  return lines.join("\n");
}

export function renderWait(result: WaitResult): string {
  const tail = [
    `cursor: ${result.cursor} (pass it to the next wait_for_messages)`,
    result.cursor_reset ? "The cursor was from another run; this wait started from now." : null,
  ]
    .filter(Boolean)
    .join("\n");
  if (result.messages.length === 0) return `Nothing arrived before the timeout.\n${tail}`;
  const lines = [`# ${result.messages.length} new message${result.messages.length === 1 ? "" : "s"}`];
  const today = localDay(Date.now());
  let chat = "";
  const introduced = new Set<string>();
  for (const m of result.messages) {
    if (m.chat_id !== chat) {
      chat = m.chat_id;
      lines.push(`## ${chatRef(m)}`);
    }
    const kind = typeTag(m);
    lines.push(`- ${shortStamp(m.timestamp, today)} ${senderLabel(m, introduced)}${kind === null ? "" : ` [${kind}]`}: ${truncate(namedMentions(m.text, m.mentions), 500)} · ${m.message_id}`);
    if (m.transcript !== undefined && m.transcript !== "") lines.push(`  transcript: ${truncate(m.transcript, 500)}`);
    if (m.ocr_text !== undefined && m.ocr_text !== "") lines.push(`  ocr: ${compactExtraText(m.ocr_text, 500, 220)}`);
    if (m.doc_text !== undefined && m.doc_text !== "") lines.push(`  doc: ${compactExtraText(m.doc_text, 500, 220)}`);
  }
  lines.push("", tail);
  return lines.join("\n");
}

/** The card a contact mutation answers with: who it is plus the local filing. */
export function renderContactCard(c: ContactSummary): string {
  const lines = [
    `# ${c.name}`,
    `- **chat_id**: ${c.contact_id}`,
    c.number ? `- **number**: ${formatPhone(c.number)}` : null,
    c.note ? `- **note**: ${c.note}` : null,
    c.tags?.length ? `- **tags**: ${c.tags.map((t) => `#${t}`).join(" ")}` : null,
    ...Object.entries(c.fields ?? {}).map(([key, value]) => `- **${key}**: ${value}`),
    `- **saved**: ${c.is_my_contact} · **business**: ${c.is_business}`,
  ].filter((line): line is string => line !== null);
  return lines.join("\n");
}

export function renderParticipants(participants: Array<{ id: string; status: string; reason?: string }>): string[] {
  return participants.map((p) => `- ${p.id}: ${p.status}${p.reason ? ` (${p.reason})` : ""}`);
}

export function renderJoinRequests(requests: JoinRequest[]): string[] {
  return requests.map((r) => {
    const details = [r.requested_at ? `asked ${r.requested_at}` : null, r.method ? `via ${r.method}` : null]
      .filter((part): part is string => part !== null)
      .join(", ");
    return `- ${personRef(r.name, r.id)}${details ? ` (${details})` : ""}`;
  });
}

/** 86400 reads as "24h" and 604800 as "7d", the way manage_group set_disappearing takes them. */
export function disappearingLabel(seconds: number): string {
  if (!seconds) return "off";
  if (seconds % 86_400 !== 0) return `${seconds}s`;
  const days = seconds / 86_400;
  return days === 1 ? "24h" : `${days}d`;
}

export function scheduledText(view: ScheduledView): string {
  const when = `${view.send_at} (${view.time_zone}), to ${targetRef(view.to)}`;
  if (view.already_scheduled === true) return `Already scheduled as ${view.schedule_id} for ${when}; nothing new was scheduled. It is ${view.state}.`;
  return `Scheduled ${view.schedule_id} for ${when}. Nothing was sent yet; it goes then, if the send checks still pass. scheduled_messages lists or cancels it.\n${view.preview}`;
}

export function renderScheduled(rows: ScheduledView[]): string {
  if (rows.length === 0) return "No scheduled messages.";
  const lines = [`# Scheduled messages (${rows.length})`];
  for (const row of rows) {
    const facts = [
      row.state,
      `send_at ${row.send_at} (${row.time_zone})`,
      row.message_id ? `sent as ${row.message_id}` : null,
      row.error_code ? `${row.error_code}: ${row.error ?? ""}` : null,
    ].filter(Boolean);
    lines.push(`- ${row.schedule_id} → ${targetRef(row.to)} [${facts.join(" · ")}]`);
    if (row.preview !== "") lines.push(`  ${truncate(row.preview.replaceAll("\n", " · "), 300)}`);
  }
  return lines.join("\n");
}

export function renderReminders(rows: ReminderView[]): string {
  if (rows.length === 0) return "No reminders.";
  const lines = [`# Reminders (${rows.length})`];
  for (const row of rows) {
    const facts = [row.state, `due ${row.due_at} (${row.time_zone})`, row.condition === "no_reply" ? "unless they reply" : null, row.outcome ?? null].filter(Boolean);
    lines.push(`- ${row.reminder_id} · ${row.chat_name} · ${row.chat_id} [${facts.join(" · ")}]`);
    lines.push(`  ${truncate(row.note, 300)}`);
  }
  return lines.join("\n");
}

/** A recipient as a sent or scheduled line names them: personRef's rule, so a group shows its id. */
export function targetRef(to: OutgoingTarget): string {
  return personRef(to.name, to.chat_id, to.number);
}

export function sentText(sent: SentMessage, to?: OutgoingTarget): string {
  const who = to === undefined ? sent.chat_id : targetRef(to);
  if (sent.already_sent === true) {
    return `Already sent to ${who} at ${sent.timestamp} (message_id: ${sent.message_id}); nothing was sent again:\n> ${sent.text}`;
  }
  return `Sent to ${who} at ${sent.timestamp} (message_id: ${sent.message_id}):\n> ${sent.text}`;
}
