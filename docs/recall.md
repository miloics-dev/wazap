# Semantic recall

With recall on, `search` matches what was meant and the words at once: a
paraphrase still hits through its meaning, a short question through its words,
and the two rankings are fused. With the default model a question in another
language than the chat seldom finds it; `WAZAP_EMBED_MODEL=bge-m3` does (see
below). A match counts on its similarity alone; age only orders.
It reaches every message the account keeps. For an exact string — an id, a
phone number, a URL — pass `match: "words"`. When meaning search cannot run —
recall off, the embedding server failing or refusing the query, or the sidecar
still starting after 1.5 s — `search` matches the words only and says so
(`mode: "keyword_fallback"`, with `recall_unavailable` naming the cause and, for
recall off, the command that turns it on).

Cached connectors use the same search, including meaning. `match` defaults to `auto`: natural
questions use hybrid retrieval, while codes, URLs, email addresses and fully
quoted literals use exact matching without starting the embedding model.
`match: "hybrid"` and `match: "words"` remain explicit. A lexical cursor with
`auto` continues by words; an explicit hybrid cursor is refused.

Natural questions can use ranked lexical search when the model is unavailable.
The original wording still controls visibility and literal matching. A small
offline vocabulary adds multilingual alternatives to multi-word topic searches.
The ranker looks for the expected kind of answer, such as a time or amount,
alongside a matching topic. It reserves space for literal terms when a common
synonym fills a search window. A single translated term in a longer question
needs more evidence in the visible messages or a strong semantic match.
Explicit requests for a voice message or group conversation can move a
matching source higher among visible results. A lowercase name may suggest
several direct chats. It grants no access to private messages and does not
select a recipient.

By default the best five hits carry chronological `contexts` with up to three
neighbors on each side within 15 minutes, plus visible quoted sources. A
contiguous album can extend the window by up to 12 items per side from the same
author within two minutes. If a question is the strongest result in a direct
chat, its immediate answer can follow it with `matched: "context"`. This
requires a question mark in both the query and the matching message. When
asking for an update, the immediate correction can also follow if it shares a
subject with the original. Both paths are limited to five minutes and disabled
for sender and tag filters. A neighboring message is a clue. Check
its text before drawing conclusions.

Each window can include up to two `later` updates with shared subject words.
Ordinary updates use the newest 200 messages after the hit. For photos and
captions, explicit reminders within 31 days can also match OCR or an exact
uppercase reference in the same author's caption. The reader can check up to
200 messages after the photo and 12 matches per reference for two references.
In the reverse direction it can recover the earlier caption and up to eight
photos or one matching OCR source. Explicit date and privacy bounds still
apply. Each source keeps its own ID and timestamp. Use `include_context: false`
to skip windows. The tool reads the existing local index and requests no
additional history from the phone.

Long context messages use a contiguous, query-relevant excerpt; `text_offset`
locates it in the source and `text_truncated` says it is incomplete. Search
rechecks sources after identity/metadata work, and all accounts again before a
merged response. Sources deleted, changed or newly private while that work
awaited are omitted (`changed_during_read`); an account replacement or owner
change refuses the read. Automatic literal matching excludes a longer code
that merely shares the query's prefix; explicit `match: "words"` retains
substring matching and lexical cursor semantics.
Post-filtering stops after 2,000 candidates and reports capped coverage, so a
large run of rejected prefixes or private hits cannot trigger an exhaustive
history scan. Narrow the chat/date or refine the query when that happens.

`assessment` distinguishes candidates, underspecified questions matching
several chats, and no matches in the searched history. It is not a calibrated
confidence score: the assistant must check corrections in context and cite
the actual supporting source, or ask one short clarification when necessary.
The existing meaning-only similarity floors still apply before contextual
reranking. A result does not establish absence from unsynced history.

Repeated and simultaneous identical questions reuse their account's bounded
query-vector cache; a query that finishes after the time budget warms a later
attempt. Search results and message text are never cached by that mechanism.

## Evaluation

`npm run bench:search` runs the fictional cases in `eval/search-questions.json`
against a deterministic embedding stub. Use `-- --model real` for the already
installed local model, `--runs 10 --json report.json` for timings and
`--require-pass` to require all cases. A stub checks the retrieval contract,
not real model quality. Reports distinguish a source hit from supporting
evidence in its context; these measure retrieval, not the assistant's final
answer. Timings are server-side, with uncached questions and repeated warm
queries reported separately; they are not connector or answer-generation latency.

`node scripts/bench-search.mjs --root /path/to/baseline --model real` compares
an older build. `--private-cases /path/to/cases.json --model real` uses a backup
of the default account, never its live database or WhatsApp connection. That
report contains case numbers and aggregate metrics, not queries or messages.
Freeze the input database for a before/after comparison; `--compare before.json`
fails when a formerly passing case regresses. An unavailable meaning search is
reported and cannot silently count as a successful negative.

`--compact-query` and `--context-model-experiment` are offline ablations, not
runtime search settings. The latter evaluates query-time contextual embeddings
on the immutable copy; it does not add a production index or model request.

Off by default, and fully local: a `llama-server` sidecar bound to loopback
does the embedding, so nothing leaves the machine. It needs llama.cpp, the
pinned model and persisted history (`WAZAP_PERSIST_HISTORY`, on by default):

```bash
brew install llama.cpp      # macOS; elsewhere build llama.cpp and put llama-server on PATH
wazap embed download        # fetch the embedding model, ~318 MB sha256-verified
wazap config recall local   # then restart the service
```

`wazap embed download` offers the `brew install` itself when `llama-server`
is missing. `wazap status` runs the three checks — `recall`, `llama-server`,
`embed model` — and `get_status` reports the index as `off`, `indexing`,
`ready` or `degraded`.

`chat_id`, `since`, `until` and `from` narrow a search by meaning exactly as
they narrow one by words. Hits rank by a fused score (reciprocal rank fusion of the
word and meaning rankings), and a hit found only by meaning must clear the
similarity floor, so a question with no answer comes back empty. With bge-m3 a
hit that carries no word of the query needs 0.62 rather than the 0.55 floor;
setting `WAZAP_RECALL_MIN_SIMILARITY` sets both. A match found
by meaning weighs a little less with age — 85% a month on, never under 70%, for
its rank and for the floor — so the fresher of two close matches comes first
while a clearly closer old one still does, and a word hit whose meaning falls
under the floor ranks by its words alone. One chat takes at most three leading
places before other chats' hits, and a near-duplicate trails the list. The vectors
live in the account database next to their messages, are made in the
background for every message that has none, and leave with their message when
it is deleted, revoked or expires; an edit makes its vector again. A message
wazap holds only as text — carried over from the recall index an older wazap
built — is marked `from_index`: `get_message` returns its text, but
`get_media` has nothing to open and it cannot be replied to or forwarded.

Embedding requests refuse redirects, cap replies at 4 MiB and validate vector
shape and finite values. Provider bodies and decoder stderr are not copied into
errors.

`wazap config recall local|off` sets `WAZAP_RECALL`, and every kept message is
indexed. The model is embeddinggemma-300m (~318 MB). For a history written in
more than one language, set `WAZAP_EMBED_MODEL=bge-m3` in the data dir's `.env`
and run `wazap embed download --model bge-m3` (~635 MB): it finds an answer
asked in another language (an English question for a Romanian message) where
gemma does not, at twice the size and embed time. Changing the model indexes
everything again in the background; until it is done, meaning reaches only the
messages indexed so far.

## Search workers

Off by default: with `WAZAP_RECALL_CACHE_MAX_MB` unset or `0`, meaning searches
scan SQLite on the calling thread, with no cache and no workers. Setting a limit
in MiB (for example `2048`) turns both on for large archives.

The embedding feed warms a shared int8 cache in bounded primary-key batches.
Unfiltered meaning searches use up to four workers (one fewer than available CPU
cores, minimum one). Workers preserve the existing similarity function and heap.
Each worker returns at most 4,096 heap admissions per query; an overflow abandons
the worker result and uses the existing SQLite scan. This also preserves the exact
legacy choice among equal scores without scanning all vectors a second time.

The `WAZAP_RECALL_CACHE_MAX_MB` limit covers vector bytes, shared message IDs, and three reusable sorted-slot
indexes (56 bytes of shared bookkeeping per reserved slot). The warm allocation
includes 10% headroom, or 1,024 slots when larger, clamped to the limit. Shared
buffers grow without another vector copy. The limit applies per account, not per
process: with N accounts the caches can take up to N times the limit, and the
pools up to 4N workers. JavaScript Maps, worker heaps, SQLite page cache and
runtime overhead are additional: the setting is not a process RSS limit. A size or
allocation failure releases the cache and remains latched until restart; its
change tracking is dropped so message writes no longer pay for it, and requests
keep using SQLite.

Dirty embeddings reconcile in background batches; a query encountering a large
backlog uses SQLite immediately. Queries and reconciliation share one queue so
workers read immutable buffers. A candidate edited or deleted after dispatch sends
that search to SQLite; the change enters the next scan. A connection's `PRAGMA data_version`
invalidates the cache when another connection commits, including during a scan.
The next warm uses current data. No persistent schema migration is needed.

Cache failures are logged without message content, release shared storage, and
allow at most three consecutive background recovery attempts (1, 2 and 4 second
delays). The attempts come back once a search is served from the recovered cache,
so a failure that recurs after every warm still ends in failed. A write from
another connection during a warm uses no attempt; such warms retry with a growing
delay (up to 64 times the base) until a warm finishes or a search is served, and ten
in a row end in failed. Any error inside the cache
fails the cache the same way; it never reaches the search or the server.
The count pass of a warm has a 60-second deadline plus the bytes it reads at
4 MiB per second, and it stops at the first page that shows the vectors of the
current model cannot fit the cache. After it, the load loop and the checks before
and after sync get 60 seconds plus every byte the count pass scanned, other models
included, at 4 MiB per second (a 526,000-vector, 1.6 GB
archive gets about 8 minutes for each pass, so about 15 minutes in total), so a
large archive can warm on a slow disk and the warm still ends. Worker responses have a 15-second
deadline. Recall status includes advisory `cache` state, reason, shared bytes,
the attempts spent in the current recovery and `capFallbacks`; a cache failure
does not disable SQLite recall. Any filter, pending clear purges and cold caches
also retain that path.

For provider-free desktop acceptance, build and commit first, then run:

```sh
node scripts/bench-vector-workers.mjs <owned-scratch-dir> random
node scripts/bench-vector-workers.mjs <another-owned-scratch-dir> identical
```

Each creates 500,000 valid synthetic messages and 3,072-dimensional embeddings,
then calls the real WhatsApp service and `hybridAsync`. Only WhatsApp transport
and query embedding are stubbed; no provider calls are made. Output includes the
commit SHA, three exact service-level comparisons against SQLite, ten warm-query
measurements, cap hits, RSS, cache build time, and event-loop delay during both
warm and query phases. Synthetic results do not establish production retrieval
quality or server latency.
