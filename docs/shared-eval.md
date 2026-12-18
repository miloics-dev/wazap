# Shared archive search evaluation

Use Node 24, the local Wazap build and a Mezzenger binary built with the sqlite_fts5 tag. Run from the Wazap checkout.

```sh
npm run build
node scripts/eval/shared/run.mjs --mezzenger /absolute/path/to/mezzenger --bge-m3 http://127.0.0.1:8794 --json report.json
```

The optional model endpoint must be a loopback IPv4 HTTP server. Omitting it tests Wazap's offline fallback and Mezzenger's local hash model. To run just one adapter use `--engine wazap` or `--engine mezzenger`. The output file must be new. Exit codes are 0 for a full pass, 1 for a quality failure and 2 for a setup failure.

The runner creates isolated temporary homes with fictional messages from `eval/shared/cases.jsonl`. Wazap uses an offline socket. Mezzenger imports an export and serves its temporary database in archive-only mode. OCR is prefilled to test retrieval separately from recognition. No personal archive is required. Each question is tied to a chat and a native message ID before running either search. A hit requires the expected evidence in the main results. Related messages and context alone earn no credit.

The gates require 95% top three, 99% top ten and 95% top five on cross-language pairs. At least 95% of calls must complete in under two seconds after index warmup. Errors and timeouts fail the run. The default call deadline is 10 seconds, adjustable with `--timeout-ms`. Broad private probes include exact and natural queries. The runner scans both structured and rendered results and checks positive controls with explicit chat scope to rule out an empty index. Zero observed exposures applies only to the tested cases.

Keep the corpus fingerprint, model, platform versions and latency conditions with comparisons. Repeated paraphrases are correlated. Validate on a separate local sample before release. Never commit real chat messages or personal identifiers to this suite.

The four fictional episode cases exercise a lowercase name in a shopping request, a store name visible only in an English screenshot, a French parking confirmation with a station distractor and a reference to a spouse. The checked-in fixtures contain no private source IDs or conversation exports.
