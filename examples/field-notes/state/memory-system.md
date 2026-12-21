---
layer: state
domain: memory-system
status: active
verified_at: 2026-12-21T14:41:00.000Z
sources: 20261116-004837-tags-bare-keywords, 20261117-224843-core-limit-silent-zone, 20261128-215417-two-layer-architecture, 20261129-103219-two-layer-rollout, 20261129-103222-snapshot-weight-experiment, 20261129-165740-weight-raised, 20261129-171818-zero-snapshots-swallowed-error, 20261216-095036-freeze-index-per-session, 20261218-165323-read-errors-not-swallowed, 20261218-165323-tombstone-before-index, 20261221-183952-snapshot-bloat-60kb
---

# Memory system (current truth)

Plain-Markdown, file-backed memory shared by long-running assistant sessions. No database, no embeddings, no background daemon.

## Two layers

- `notes/` is the append-only event log: decisions, incidents, experiments, corrections. A note is written once and never edited; the only later mutation is the tombstone fields on a redacted note.
- `state/` holds one materialized snapshot per domain. It answers "what is true as of now", carries `verified_at`, and is overwritten as a whole. Acceptance test: a fresh session can continue work from the snapshot without reading history.
- `core.md` holds optional cross-domain hard rules.

## Who may write what

- **Worker** (daily and engineering sessions): read, search, list, append notes. Cannot write snapshots.
- **Curator** (a dedicated review/compaction session): everything a worker can do, plus `state_write` and `memory_delete`.
- **Full**: adds `core_write`. `core_read` is available in every mode.
- The boundary is enforced by which tools exist on the server for that mode, not by prompt discipline. Evidence: when engineering sessions were allowed to maintain one heavily-worked snapshot directly, it grew to about 60 KB while curated domains stayed near 10 KB, turning into a work log (see `20261221-183952-snapshot-bloat-60kb`).

## Size and failure rules

- `core.md` has a hard limit of 3000 Unicode characters. An over-limit write is rejected with `LIMIT_EXCEEDED` and leaves the old file untouched. Units are characters, not bytes.
- Every write is atomic (temp file, fsync, rename) and serialized by a cross-process lock file. Live local holders are never stolen for age; a lock is reclaimed only when its owner is dead or a foreign holder has expired.
- Directory reads treat only `ENOENT` as empty. Other I/O errors surface. A single malformed file is skipped with a warning and never breaks the rest of the index.
- Snapshots above a soft threshold of 16 KiB are still written but return a warning to simplify or split the domain.

## Retrieval and prompt cache

- `memory_search` ranks both layers with BM25 over lowercase words and Han bigrams, then multiplies snapshot scores by the state weight. Default state weight is 2.0; notes decay with age from frontmatter `created` using a 90-day half-life. The weight is configurable and was tuned empirically (start at `20261129-103222-snapshot-weight-experiment`).
- All ordering and decay use frontmatter timestamps, never filesystem mtime.
- The injected snapshot index is frozen per session: hosts should read `asof://state-index` once at session start and not rebuild it mid-session. Search and list still read disk live, so a snapshot written mid-session is immediately searchable even though the frozen index does not list it.

## Tombstones

- `deleted: true` is the only tombstone. Search and lists skip tombstoned notes.
- `memory_delete` applies to notes only, requires a reason, and records `deleted_at` / `deleted_reason`. It is for correcting mistakes or redacting content, never for "outdated" facts: those are superseded by newer notes and snapshots.
- Tombstoning hides a note from retrieval but does not wipe its bytes. If the content itself is sensitive, removing the bytes is a separate manual step.
- Delete writes and verifies the tombstone before claiming success; a failed tombstone must never be reported as deleted.

## Known limits

- The two layers fix stale-vs-current collisions and snapshot bloat. They do not stop an append-only log from growing; step-by-step process detail belongs in disposable work artifacts, notes carry conclusions and readings.
- Tags are bare keywords without `#`; leading `#` is stripped on write and deduplicated case-insensitively.
- A snapshot is only as true as its `verified_at`. A domain with no recent verification should be treated as possibly stale.
