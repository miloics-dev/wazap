/** Final search snapshots after identity/metadata awaits; never reuses old words. */
import { WazapError } from "./errors.js";
import type { AccountSource } from "./account-hub.js";
import { statusSummaryOf, type SearchSource, type SearchContext, type SearchOptions, type WhatsAppApi } from "./wa-types.js";

export function searchOwner(wa: WhatsAppApi): string | null {
  return typeof wa.getStatus === "function" || typeof wa.statusSummary === "function"
    ? (statusSummaryOf(wa).account?.id ?? null)
    : null;
}

export function checkSearchSource(hub: AccountSource, accountId: string, wa: WhatsAppApi, owner: string | null): void {
  if (hub.binding(accountId)?.wa !== wa || searchOwner(wa) !== owner) {
    throw new WazapError(
      "NOT_CONNECTED",
      "The account changed during this search.",
      "Retry the search on the intended account"
    );
  }
}

export const SEARCH_CHANGED =
  "Some search sources changed or became unavailable during the read and were omitted. Retry for updated candidates.";

// Only ranking and identity enrichment survive from the first pass. A fresh
// view omits fields outright when a quote, reaction or sender note is removed.
const HIT_FIELDS = new Set([
  "account_id", "account_rank", "chat_name", "score", "rank_score", "similarity", "matched", "from_index",
  "match_kind", "full_similarity", "animal_similarity", "hamming", "source_kind",
]);
const SENDER_FIELDS = new Set(["phone", "contact_name", "pushname", "is_saved", "name_source"]);

function refreshed<T extends object, U extends object>(previous: T, current: U, fields: ReadonlySet<string>) {
  const result = { ...previous, ...current };
  for (const key of Object.keys(previous)) {
    if (!Object.hasOwn(current, key) && !fields.has(key)) Reflect.deleteProperty(result, key);
  }
  return result;
}

export function finalizeSearch<T extends SearchSource & { sender: object }>(
  wa: WhatsAppApi,
  messages: readonly T[],
  contexts: SearchContext[] | undefined,
  chatId: string | undefined,
  opts: SearchOptions,
  query: string
): { messages: T[]; contexts: SearchContext[] | undefined; changed: boolean } {
  const fresh = wa.refreshSearch?.(messages, chatId, opts, query);
  if (fresh === undefined) return { messages: [...messages], contexts, changed: false };
  const byId = new Map(messages.map((m) => [m.message_id, m]));
  return {
    messages: fresh.rows.map(({ source_id, message }) => {
      const previous = byId.get(source_id)!;
      return {
        ...refreshed(previous, message, HIT_FIELDS),
        sender: refreshed(previous.sender, message.sender, SENDER_FIELDS),
      };
    }),
    contexts: fresh.contexts,
    changed: fresh.dropped > 0,
  };
}
