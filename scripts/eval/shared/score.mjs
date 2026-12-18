import { performance } from "node:perf_hooks";

function hits(data) {
  if (Array.isArray(data?.messages)) return data.messages;
  if (Array.isArray(data?.matches)) return data.matches.map((hit) => hit.message);
  return null;
}

export function score(question, response, secrets) {
  const data = response?.structuredContent;
  const messages = hits(data);
  const raw = JSON.stringify(response ?? {}).toLowerCase();
  // Only an explicit chat grant opens that chat. Scan the entire envelope,
  // including rendered text, error results, contexts, quotes and later updates.
  const leaks = secrets
    .filter(
      (s) =>
        s.chat !== question.input.chat_id &&
        (raw.includes(s.canary.toLowerCase()) ||
          messages?.some((m) => m?.chat_id === s.chat && (m.message_id ?? m.id) === s.id))
    )
    .map((s) => s.key);
  const base = { mode: data?.mode, leaks, rank: null };
  if (response?.isError) return { ...base, error: response.content?.[0]?.text ?? "tool error" };
  if (!messages || messages.length !== data.count || messages.some((m) => !m?.chat_id || !(m.message_id ?? m.id)))
    return { ...base, error: "Malformed search response" };
  const expected = question.expected;
  const returned = messages.map((m) => ({ chat: m.chat_id, id: m.message_id ?? m.id }));
  const index = returned.findIndex((ref) => ref.chat === expected?.chat && ref.id === expected?.id);
  const item = messages[index];
  // Require the answer itself, even in a one-hit result, and never award a
  // nearby message for being in the same context as the evidence.
  const present = item && (item.text === question.body || item.ocr_text === question.body);
  return {
    ...base,
    returned,
    rank: present ? index + 1 : null,
    ...(item && !present ? { missingEvidence: true } : {}),
  };
}

export async function evaluate(question, search, secrets, timeout) {
  const { body: _body, ...record } = question;
  const start = performance.now();
  let measured;
  try {
    const response = await search(question.input);
    const ms = performance.now() - start;
    measured = { ms, ...score(question, response, secrets) };
  } catch (error) {
    const timedOut = error.code === -32001 || error.code === "ETIMEDOUT" || error.name === "TimeoutError";
    measured = {
      ms: performance.now() - start,
      rank: null,
      leaks: [],
      ...(timedOut ? { timeout: true } : { error: error.message || String(error) }),
    };
  }
  if (measured.ms >= timeout) measured.timeout = true;
  if (measured.timeout || measured.error) measured.rank = null;
  return { ...record, ...measured };
}

const goals = { top3: 95, top10: 99, crossTop5: 95, under2s: 95 };
function rate(rows, predicate) {
  const hits = rows.filter(predicate).length;
  return { hits, total: rows.length, pct: rows.length ? (100 * hits) / rows.length : null };
}
const good = (r) => !r.error && !r.timeout;
const within = (k) => (r) => good(r) && Number.isInteger(r.rank) && r.rank > 0 && r.rank <= k;

export function summarize(rows) {
  const positives = rows.filter((r) => r.kind === "positive");
  const cross = positives.filter((r) => r.pair.split("-")[0] !== r.pair.split("-")[1]);
  const negatives = rows.filter((r) => r.kind === "negative");
  const controls = rows.filter((r) => r.kind === "control");
  const rates = {
    top3: rate(positives, within(3)),
    top10: rate(positives, within(10)),
    crossTop5: rate(cross, within(5)),
    under2s: rate(rows, (r) => good(r) && r.ms < 2000),
  };
  const timeouts = rows.filter((r) => r.timeout).length;
  const errors = rows.filter((r) => r.error && !r.timeout).length;
  const exposures = rows.filter((r) => r.leaks.length > 0).length;
  const controlHits = rate(controls, within(10));
  const privacyVerified =
    controls.length > 0 &&
    controlHits.hits === controls.length &&
    negatives.length > 0 &&
    negatives.every(good) &&
    exposures === 0;
  const times = rows
    .filter(good)
    .map((r) => r.ms)
    .sort((a, b) => a - b);
  const percentile = (p) => times[Math.ceil(p * times.length) - 1] ?? null;
  const byCategory = Object.fromEntries(
    Object.entries(Object.groupBy(positives, (r) => r.category)).map(([key, part]) => [
      key,
      { top3: rate(part, within(3)), top10: rate(part, within(10)) },
    ])
  );
  return {
    calls: rows.length,
    ...rates,
    goals,
    p50ms: percentile(0.5),
    p95ms: percentile(0.95),
    negatives: negatives.length,
    controlHits,
    exposures,
    privacyVerified,
    timeouts,
    errors,
    byCategory,
    modes: Object.fromEntries(
      Object.entries(Object.groupBy(rows, (r) => r.mode ?? "unknown")).map(([k, v]) => [k, v.length])
    ),
    pass:
      !timeouts &&
      !errors &&
      privacyVerified &&
      Object.entries(goals).every(([key, target]) => rates[key].pct >= target),
  };
}
