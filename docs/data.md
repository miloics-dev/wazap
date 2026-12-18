# Data directory

Everything lives in `~/.wazap` (override with `--data-dir` or `WAZAP_DATA_DIR`),
created `0700` with credentials written `0600`. A data dir from before several
accounts moves into `accounts/default/` the first time a wazap command runs.

```
~/.wazap/
  accounts.json     which accounts exist, and which is default
  media-links.key   the secret that signs get_media's download links (0600), made
                    the first time a server with WAZAP_PUBLIC_URL starts
  accounts.json.required  empty marker: missing policy must not reset permissions
  accounts/<id>/
    auth/           WhatsApp credentials — treat this like a password
    media/          files get_media saved for a local session (stdio, the daemon's
                    bridge); a remote session never writes here
    wazap.sqlite    the account database: chats, contacts, messages, reactions,
                    receipts, transcripts, notes, recall vectors, deletion
                    barriers, the webhook outbox, scheduled messages and
                    reminders (plus -wal and -shm beside it)
    previews/       one small JPEG per photo or video already previewed
    kept/           media kept as it arrived, so get_media outlives WhatsApp's copy
    outgoing/       media a draft fetched from a URL or was given in the call, kept
                    under its SHA-256 until it is sent, expires or is cancelled
    qr.png          last QR, when login showed one
    legacy/         an earlier wazap's store.json, history/, retention.json,
                    notes.json and recall/, once imported; deleted a week later
    wazap.<time>.previous-owner.sqlite
                    the database a different number's link set aside; deleted a week later
    wazap.<version>.pre-migration.sqlite
                    the database as an upgrade found it, copied before it migrated;
                    deleted a week later
  legacy/           the 0.15 beta archive.sqlite, once imported; deleted a week later
  models/           whisper.cpp and embedding models, when transcription or recall run locally
  server.lock       pid of the running server
  daemon.json       loopback endpoint a second wazap bridges to
  control.json      private loopback line the CLI uses to change the running server
  oauth.json        registered agents and hashed OAuth grants, when OAuth is on
  session.key       signs HTTP session ids, so a session survives a restart
  .env              optional settings, see .env.example
  migration.json    written once when a flat dir moved into accounts/default
```

Credential writes go to a temp file and are renamed into place, so killing the
process mid-write cannot leave you re-linking your phone.

## The account database

Each account keeps what it has seen in one SQLite file, `wazap.sqlite` (`0600`,
in a `0700` folder), written with a full sync on every commit. Nothing of the
history is held in memory: every read, search and restart goes to the file, and
only small bounded caches stay in the process. The write-ahead log beside it is
folded into the file a second after writes go quiet (at least every 15 seconds
under a steady stream), so no commit pauses to do it. The price is a longer log
for each commit to extend: a single message's commit takes 0.2-0.3 ms more at
the median (17-30%), while its 99th percentile falls from about 11 ms to 4
(one message per commit on a 60k-message account). Only a log that reaches
about 40 MB without a quiet second, as a first history sync can, is folded by
the commit that gets there. A stretch like that still pauses for its folds:
outside a commit or inside one, they run on the server's one thread, and each
can take longer than SQLite's own every-4 MB folds did. The log's file can stay
that large on disk until the next write after the fold cuts it back to 8 MB.
A clear, an expiry sweep or a fold first folds whatever the log already holds
(up to those 40 MB), as a step of its own with the event loop's I/O after it,
and then its commits fold every 4 MB
as SQLite does by default. That first fold can pause the server longer than the
operation's other steps: about 35 ms for 33 MB, where 1.6.0's commits would
have folded the same log before the operation began. The server
reads the file through a memory map of up to 256 MB. The mapped pages count in
its resident memory (80-100 MB more after a 60k-message sync) until the system
takes them back under memory pressure. A database file cut short under the
running server, which only something breaking the one-process rule could do,
then ends the process (SIGBUS, nothing logged) at the next read of a lost page,
where without the map that read fails with a storage error. A data disk
unplugged or force-unmounted under the server ends it either way, as it did in
1.6.0: SQLite maps the log's index (`wazap.sqlite-shm`) in any case. The
service manager starts it again, and every committed write is in the file or
its log.

- **Upgrade.** A data dir an earlier wazap wrote has `store.json`, `history/`,
  `retention.json`, `notes.json`, `recall/` and perhaps the beta
  `archive.sqlite`. The first start imports them once, before the account is
  served; meanwhile its tools answer `NOT_CONNECTED` and `get_status` says it is
  preparing its database. A stop in the middle resumes where it left off at the
  next start. The import checks the database against what those files showed;
  a difference it cannot explain is logged by category and count, shown by
  `wazap status`, and the account is served from the database anyway. An
  unreadable `retention.json` stops the import, since history without its
  deletion barriers could bring deleted messages back. Once imported, the legacy
  files move into `legacy/` and are never read again; see
  [Upgrading to 0.22](#upgrading-to-022).
- **Logout** deletes the credentials, and nothing else: the database stays,
  tied to the number, so the same number linking again finds its history.
  **A different number linking** sets the earlier database aside as
  `wazap.<time>.previous-owner.sqlite` and starts an empty one: one person's
  history never shows under another's, and legacy files the earlier number
  never imported stay for it. When the earlier number links again, its
  set-aside database comes back. A set-aside file nobody links is deleted a
  week later; `WAZAP_RETENTION=1` does not shorten that week.
  **`wazap account remove`** stops the account, closes its database and deletes
  the whole folder with it.
- **`WAZAP_PERSIST_HISTORY=0`** removes every stored message at each start and
  stop, whatever `WAZAP_RETENTION` says, and with them every draft (a scheduled
  message's own attempt aside) and the words
  of every send record; chats, contacts, notes, deletion barriers and the send
  records themselves stay, and recall is off. A scheduled message still waiting
  keeps its words, or it could not be sent after a restart; a closed one loses
  them. Reminders stay, like notes.
- **Scheduled messages and reminders** (schema 6) are rows in the account
  database, so they survive a restart and follow the number: a different
  number linking sets them aside with the rest. A sent one keeps no words; a
  closed one, and a fired, skipped or cancelled reminder, goes a week later.
- **The chat list is an index** (schema 7): each chat keeps the time
  WhatsApp's description of it states beside the description, so
  `list_chats` reads one page off an index instead of every chat. A file from
  an earlier release has those times read out of its stored descriptions once,
  at the first start after the upgrade. Schema 8 indexes the stored vectors'
  model, so counting them for `get_status` no longer reads every vector.
- **Every message has a change number** (schema 11, `change_seq`), the order
  messages were stored or changed in, which `new_since` reads. An upgrade
  numbers what the file already held, oldest first, in one step; after that a
  message takes the next number when it is stored and whenever its words, an
  edit, its transcript, the text read from its image (`ocr_text`) or document
  (`doc_text`), its deletion, its quote copy or the chat it sits under
  change. The number only grows, and a message removed for good (a cleared
  chat, expiry) never lets its number repeat. The upgrade rewrites every message
  row inside one transaction: keep free space of roughly the file's size on top
  of the pre-migration copy. It is atomic; a failure leaves the file at the version
  it had. A random `change_epoch` in the file tells a `new_since` consumer which
  numbering its cursor belongs to; a copy of the data directory keeps it.
- **Images can be indexed by how they look** (schema 12, `media_visual`), only
  with `WAZAP_VISUAL_INDEX=local`: a 64-bit perceptual hash and two quantized
  Apple Vision feature prints (the whole picture, and the most prominent
  animal) per kept, previewed or opened image, for `search_by_image`. No image
  is copied into it. A deleted message's row goes with its words. The upgrade
  only adds the empty table.
  Schema 11 also observes expiry and privacy changes. `messages.observed_expires_at`
  stores disappearing deadlines even with retention off; `expires_at` alone
  still controls retention and ordinary read visibility. Changing either takes
  a new change number; setting the same deadline does not. SQL triggers on
  `contact_notes` re-number the tagged person's sender rows and direct-chat
  rows when `private` is added or removed. Other accounts' private JIDs are
  reconciled when a tag is written, when the accounts start and when the roster
  changes, never by a `new_since` call, with the previous set stored in `meta.change_private_others` so restarts keep the comparison.
  These other accounts' private JIDs are persisted in this database and therefore
  also in its later pre-migration copies. While a live account cannot answer,
  `new_since` uses the union of the stored set and successful answers without
  replacing the stored snapshot.
  A content-free `expired_removals` table records physical deletions of messages
  with an expiry using the shared counter; the expiry sweep and the storage boot
  prune records older than 90 days. `meta.expired_removals_pruned_through` keeps the highest
  pruned change number; older nonzero cursors are refused with `CURSOR_EXPIRED`.
  Schema 11 includes these columns, the table and their triggers in one upgrade.
- **Google Maps links** (schema 13, `map_text`) contribute a searchable
  Google Maps label, places and coordinates found in the link, and matching
  preview text already in the message. Opening an older archive rebuilds the
  full-text index and checks visible link candidates locally. This keeps
  existing embedding vectors and change numbers. Deletion removes the labels
  with the message. [Map link lookup](map-links.md) explains how to check a
  single short link explicitly.
- **A schema upgrade copies the file first.** When a start finds a database an
  older wazap wrote, it writes `wazap.<old version>.pre-migration.sqlite` beside
  it — the file as it was, whole — and only then migrates. If the copy cannot be
  taken (no disk space, a folder it cannot write), the upgrade does not start and
  the error says why; `WAZAP_PRE_MIGRATION_BACKUP=0` upgrades without one. The
  copy is deleted a week later at a start, at once with `WAZAP_RETENTION=1`, and
  never while the upgrade it belongs to has not landed. `wazap status` shows it.
  It holds every message the account had at that moment, unencrypted: a message
  deleted afterwards is still in the copy until the copy goes.
- **`wazap backup <path>`** writes one copy of an account database where you ask
  — `0600`, the whole account, `--account <id>` for a particular one, `--force`
  to replace a file already there. It is taken online and read-only, so it works
  with the server running or stopped and never migrates or changes the database;
  it refuses to write over the live file or a link to it. **The copy is not
  encrypted and holds every message the account has.** Restoring one is putting
  it back as `accounts/<id>/wazap.sqlite` with the server stopped.

- **`wazap status`** reads each database read-only, with the server running or
  not: whether it is preparing (and the import phase), ready or imported with
  unexplained differences, its size, messages, chats and embedding queue, the
  legacy files and when they go, set-aside databases, the copy an upgrade left
  and the beta archive. `--json` carries the same as `storage`.

## Kept media

WhatsApp drops old attachments from its servers, and a file it no longer has
cannot be downloaded: `get_media` says `MEDIA_UNAVAILABLE`. So the server
(`wazap serve`) downloads the media of the chats you choose the moment it
arrives, and keeps it in `accounts/<id>/kept/` (`0600` files in a `0700`
folder). `get_media` serves that copy first, with or without a link to
WhatsApp, and says so with `source: "kept"`; a voice note's transcript is made
from it too, even with the link down, and so is a photo's preview while linked. Without a copy it downloads from WhatsApp
as before (`source: "whatsapp"`), and keeps what it downloaded when the
settings want it.

- **Which media.** By default the photos, voice notes, audio and documents of
  every direct or group chat that is not muted (`WAZAP_MEDIA_KEEP=unmuted`);
  `all` takes muted chats too, `chats` only the ones in
  `WAZAP_MEDIA_KEEP_CHATS`, and `WAZAP_MEDIA_KEEP_TYPES` adds video or
  stickers. Channels and broadcast lists are kept only when listed in
  `WAZAP_MEDIA_KEEP_CHATS`, which also keeps a listed chat while it is muted.
  Stories and view-once media are never kept.
- **When.** What arrives live is downloaded at once, one file at a time. When
  the server connects, and whenever the queue of 200 downloads was full, what
  arrived in the last two days that the settings want and nothing kept yet is
  fetched as well. A download cut short (the link dropped) is tried again at
  the next of those, three attempts in all; one WhatsApp no longer has, or that is
  too big, is not.
- **Bounded.** No file over `WAZAP_MEDIA_KEEP_MAX_MB` (16 MB). All kept files
  of an account together stay under `WAZAP_MEDIA_KEEP_QUOTA_MB` (1 GB): the
  oldest are removed first to make room. A file kept longer than
  `WAZAP_MEDIA_KEEP_DAYS` (90) is removed at start and hourly. Nothing is
  written that would leave the disk with less than 1 GB, or 5% of it, free; the
  log says so once.
- **A file goes with its message.** Each kept file is recorded against its
  message in the database, so a delete for everyone, an expiry under
  `WAZAP_RETENTION=1`, a cleared or deleted chat and `WAZAP_PERSIST_HISTORY=0`
  remove it through the same crash-safe queue as previews. Nothing is kept with
  `WAZAP_PERSIST_HISTORY=0`.
- **Across restarts.** The files and their records survive a restart, and a
  move of the data dir: a record is matched by its file's name in the kept
  folder, wherever the data dir is now. A file is written under a temporary
  name and recorded only once it is whole, so a crash leaves at most a file
  nobody recorded, which the next start removes; a record whose file has gone
  is forgotten. That start-up sweep removes only files named the way wazap
  names kept files, so anything else you put in `kept/` stays. A kept file that no longer matches
  the hash the sender stated is not served: WhatsApp is asked instead.
- **Turning it off.** `WAZAP_MEDIA_KEEP=off` keeps nothing new and removes the
  copies kept earlier at the next start. A value that does not parse keeps
  nothing new and removes nothing, with a warning at startup. A short-lived
  command (`wazap status --live`, `contacts resync`) neither downloads nor
  removes.

The quota is shared by every kept chat, so anyone who can send you media in a
kept chat can push older files out by sending a lot of it; the chats that
matter most are safest under `WAZAP_MEDIA_KEEP=chats`.

Kept files are copies of what people sent you, unencrypted on your disk like
the database. `wazap backup` copies the database only. A restored database
forgets the kept files it no longer finds, and the files kept after the backup
was taken are removed at the next start, since no record names them; the same
goes for a different number linking, whose fresh database records none.

## Upgrading to 0.22

0.22 moves each account from its files to the account database, once.

1. **The first start imports.** Each account imports `store.json`, `history/`,
   `retention.json`, `notes.json`, `recall/` and, for the number it is linked
   to, the 0.15 beta `archive.sqlite`. Until that is done the account's tools
   answer `NOT_CONNECTED`, and `get_status` and `wazap status` say it is
   preparing, with the phase it reached. A stop resumes at the next start. An
   account not linked at the upgrade imports the beta archive at the first
   start after its number links.
2. **The files move aside.** Once imported, an account's files move into
   `accounts/<id>/legacy/`, and the beta archive into `<data-dir>/legacy/` once
   every enabled account linked to its number has imported it. They are deleted
   a week after the move (`wazap status` shows the date), or at once with
   `WAZAP_RETENTION=1`. Only what wazap moved is deleted. An import whose check
   found differences it could not explain keeps its files until you delete
   them, and `wazap status` says how. A beta archive nobody linked to its
   number has imported stays where it is.

### Rolling back to 0.21

A rollback trades what happened since the upgrade for the old files, and is
only possible while those files exist.

- **What you lose on 0.21:** every message, edit, reaction and note from the
  time you ran 0.22, and every deletion made then. Messages deleted while you
  ran 0.22 show again on 0.21, because its files predate the deletion.
- **When you cannot:** with `WAZAP_RETENTION=1` (the files were deleted at the
  upgrade), and once the week after the move is over. `wazap status` tells you
  whether `legacy/` still exists.

In this order:

1. Stop the server: `wazap service stop`, or stop the process that runs it.
2. Back up the whole data dir (`cp -a ~/.wazap ~/.wazap-backup`) and keep that
   copy until you are sure.
3. For each account, move everything in `accounts/<id>/legacy/` back into
   `accounts/<id>/`. Leave `wazap.sqlite` where it is: 0.21 ignores it.
4. Install 0.21.0 (`npm i -g wazap-mcp@0.21.0`) and start it.

To upgrade again later: stop the server, move `wazap.sqlite` with its `-wal`
and `-shm` out of `accounts/<id>/` (into your backup; do not delete it, it
holds what arrived while you ran 0.22), put the beta archive back at
`<data-dir>/archive.sqlite` if you want it imported again, and start 0.22. It
imports the files as 0.21 left them. Never remove `wazap.sqlite` while part of
the legacy files is still in `legacy/` or already deleted: the next start would
build the account from what is left.

## Deleted and disappearing messages

An observed delete or revoke tombstones the message in the database in one
transaction: its text, protobuf, transcript, reactions, votes, receipts and
recall vector go, a reply quoting it loses the quoted copy, and reads stop
showing it at once. Its preview file and its [kept copy](#kept-media) are
removed through a queue kept in the database, so a crash between the two
finishes the removal at the next start. Successful delete/clear tools wait for that cleanup; a disk failure is
reported even if WhatsApp already accepted the deletion. Pending
preview/transcription results cannot restore a deleted message. A revoke only
ever removes a message in the chat it arrived in. Chat metadata never keeps an
embedded copy of a message.

The tombstones and each chat's clear time are the barriers: message IDs and
times, no bodies. They keep replay and backfill from resurrecting a deleted
message, and they remain even with `WAZAP_PERSIST_HISTORY=0`. Clearing a chat
hides it at once and purges it in chunks that resume after a crash; backfill
dated at or before the local clear time is refused. WhatsApp timestamps have
second precision, so a message in the same second can be suppressed. A
database that cannot be opened keeps the account from being served rather than
replay deleted messages.

### Strict retention (`WAZAP_RETENTION=1`, off by default)

Without it, wazap keeps what it has seen, as before 0.21: disappearing-message
timers are not enforced locally. With it:

- For messages carrying disappearing-message metadata, wazap keeps the earliest
  observed deadline across edits, aliases, backfill and restarts. Reads refuse
  the message at that instant; one background timer per account tombstones it
  in the database the way a deletion does. Preview/transcription results,
  forwards, quoted replies and queued/retried webhooks recheck retention before
  publication. Already-started operations cannot be recalled.
- The policy is conservative: a marked ephemeral message without a computable
  deadline is refused, and **keep-in-chat hints are not an indefinite exemption**.
  Current chat settings are not retroactively applied to unmarked messages. Keep
  the system clock synchronized.
- A text-only row carried over from an older recall index keeps the deadline
  the legacy files knew for it; one they knew none for stays.

The database overwrites what it deletes (`secure_delete`), but this is not
secure erasure of heap pages, backups or filesystem snapshots. Explicit exports,
independent quotes/forwards and data already returned or sent are not recalled.
While wazap is stopped or suspended, disk cleanup waits until it runs again. Old
unrecorded deletions cannot be reconstructed. See [the audit report](security-audit.md).
