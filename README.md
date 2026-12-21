# asof-mcp

**English** | [简体中文](README.zh-CN.md)

**As-of-now state snapshots over an append-only Markdown log.**

`asof-mcp` is a local, zero-database [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) memory server for AI agents. It keeps **what happened** (`notes/`, an append-only log) apart from **what is true as of now** (`state/`, one concise snapshot per domain), in plain Markdown files you can read, edit and version with Git.

> **Version 0.2.0.** Source is on GitHub and runs directly through `npx` from this repository. It is **not published to the npm registry** — there is no `npm install asof-mcp` package to maintain; GitHub `main` is the release.

## Quick start — about a minute

You need **Node.js 20+** and **Git**. The first `npx` run fetches this repository and builds it (network needed, may take a little while); later runs use the cache. Nothing runs in the background.

> **Supply-chain note.** The `npx github:` form downloads code from GitHub and runs its dependency installation and build scripts (`prepare` → `tsc`) on your machine, then launches a local MCP server with your user privileges that reads and writes files under the `--root` you pass. Only run a repository revision you trust; pin a commit or tag if you want repeatable code. asof-mcp does not sandbox that process; the server itself makes no network requests at run time.

### 1. Create a memory root

```bash
npx -y github:tivver/asof-mcp init ./my-memory
```

`init` creates the directory and fills it with the bundled **field-notes demo**: a starter `core.md`, 2 snapshots and 12 short notes. It prints the absolute path and ready-to-paste client configs.

- Want a blank memory instead? `npx -y github:tivver/asof-mcp init ./my-memory --empty` creates `notes/`, `state/` and a short starter `core.md`, nothing else.
- `init` refuses a non-empty directory. `--force` lets it add only the starter files that are missing; existing files are never overwritten.
- The default directory when none is given is `./asof-memory`.

### 2. Connect your MCP client as a worker

Use the **absolute path** printed by `init` (JSON needs forward slashes or escaped backslashes on Windows):

```json
{
  "mcpServers": {
    "asof": {
      "command": "npx",
      "args": [
        "-y", "github:tivver/asof-mcp",
        "--root", "/absolute/path/to/my-memory",
        "--mode", "worker"
      ]
    }
  }
}
```

Restart or reload your MCP client. A worker can search and read both layers, list snapshots and notes, and append new notes. With the demo memory it has 2 snapshots and 12 notes to work with immediately. (`core_read` is available too.)

### 3. Give it a curator — the part that keeps truth current

The worker deliberately **cannot** write snapshots. Notes you append are immediately searchable, but turning them into current truth is a separate job for a different model session:

```json
{
  "mcpServers": {
    "asof-curator": {
      "command": "npx",
      "args": [
        "-y", "github:tivver/asof-mcp",
        "--root", "/absolute/path/to/my-memory",
        "--mode", "curator"
      ]
    }
  }
}
```

Run that config in a **separate session** (not the one doing your work) with the prompt template from [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md). Run it after a batch of notes, at the end of a work session, or on a schedule you choose. It reads recent notes and rewrites the affected snapshots. Nothing calls an LLM automatically: asof-mcp is the storage and permission boundary, your host provides the model.

Want to pin a specific revision? Replace the GitHub spec with `github:tivver/asof-mcp#<commit-or-tag>`.

## What you get

- **Two layers, both plain Markdown**
  - `notes/` — **append-only event log**. Decisions, incidents, experiments, corrections. Written once; outdated facts are superseded, not erased.
  - `state/` — one **materialized snapshot per domain**, describing current ground truth *as of* its verification date. Acceptance test: a fresh session can continue from the snapshot without reading history.
- **Role-separated write permissions, enforced by tool handles**
  - `--mode worker`: daily and engineering sessions read everything and append notes, but their server exposes no tool that writes `state/`.
  - `--mode curator`: a dedicated review/compaction session gets `state_write` and `memory_delete`.
  - `--mode full`: adds `core_write` for the trusted operator of `core.md`.
- **Prompt-cache friendly**: the snapshot index is an MCP resource (`asof://state-index`) designed to be read once at session start and frozen in the prompt. Search and list still read live files, so writes are immediately discoverable without mutating the cached prefix.
- **Boring, resilient storage**: no SQLite, no vector database, no embedding API, no daemon. The only runtime dependency is `@modelcontextprotocol/sdk`. Cross-process lock file, atomic replacement (temp file → `fsync` → `rename`), tombstones instead of physical deletes, frontmatter timestamps instead of filesystem `mtime`, explicit errors instead of silent empty results.

## Why this design exists

Two failure modes show up quickly in long-running agent memory:

1. **Stale and current facts collide.** An old decision and the newer one that superseded it get retrieved together, leaving the agent unsure what is true now.
2. **Self-maintained summaries bloat into work logs.** When the same session doing the engineering also maintains its own summary, sunk-cost bias kicks in — every debugging detour feels "worth keeping", and a 10 KB state summary balloons into a 60 KB play-by-play transcript.

`asof-mcp` addresses both structurally rather than by asking a model to be disciplined: current truth lives in snapshots a dedicated curator rewrites; raw history stays in notes workers append. The bundled example is a redacted slice of a real memory that learned these lessons the hard way.

## The `init` command

```text
asof-mcp init [<dir>] [--empty] [--force]
```

| Option | Effect |
|---|---|
| `<dir>` | Target memory root. Missing parents are created. Default `./asof-memory`. |
| *(none)* | Copies the bundled field-notes demo: `core.md`, 2 snapshots under `state/`, 12 notes under `notes/`. No README, code or config is written into your directory. |
| `--empty` | Creates only `notes/`, `state/` and a short starter `core.md`. No sample notes or snapshots. |
| `--force` | Allows a non-empty existing directory. Copies or creates only what is missing; an existing `core.md`, note or snapshot is never overwritten. |

`init` refuses a target that is a file, a symlink, or a non-empty directory without `--force`, and refuses `notes`/`state` entries that exist but are not real directories. Demo files are ordinary memory files: keep them as a playground, edit them, or initialize a fresh root for real use.

## Using from source (development)

Building from a clone is only needed if you want to change the code. The `npx github:` route above already builds on install via the package's `prepare` script.

```bash
git clone https://github.com/tivver/asof-mcp.git
cd asof-mcp
npm install
npm run build
npm test
node dist/cli.js --help
node dist/cli.js init /tmp/try-asof          # or any path; omit --empty for the demo
node dist/cli.js --root /tmp/try-asof --mode worker
```

For local development configs, replace `"command": "npx", "args": ["-y", "github:tivver/asof-mcp", ...]` with `"command": "node", "args": ["/absolute/path/to/asof-mcp/dist/cli.js", ...]`.

The bundled [`examples/field-notes`](examples/field-notes/README.md) is a **redacted, sanitized slice of a real long-running assistant memory**, exported into asof format — not a fictional toy set. It ships two snapshots, twelve notes and a small `core.md`; `init` copies exactly those memory files.

## Memory layout

```text
<MEMORY_ROOT>/
├── core.md                     # Optional cross-domain hard rules (hard character limit)
├── state/                      # Overwritten per domain: current truth
│   ├── backend-api.md
│   └── deployment.md
├── notes/                      # Append-only log: what happened
│   ├── 20261221-101500-switch-to-wal.md
│   └── 20261221-143022-rollback-cache-ttl.md
├── audit.jsonl                 # Append-only write audit trail (created on first write)
└── .asof.lock                  # Transient write lock (exists only while a writer holds it)
```

### Note frontmatter

```yaml
---
id: 20261221-101500-switch-to-wal
title: Switch session store to WAL mode
tags: storage, sqlite, concurrency
created: 2026-12-21T10:15:00.000Z
deleted: false
---
```

- `id` equals the filename without `.md`. Generated ids use local time `YYYYMMDD-HHMMSS` plus a slug; if that id is taken within the same second, `-2`, `-3`, … is appended. The `state-` prefix is reserved for snapshot ids: a hand-written note whose id starts with `state-` is rejected with a warning and skipped, because lookup would route it to `state/`.
- `tags` are bare comma-separated keywords. A leading `#` is stripped, whitespace trimmed and duplicates removed case-insensitively. Commas and newlines inside a tag are rejected.
- `created` is UTC ISO-8601. `deleted: true` is a tombstone; see below.
- After a tombstone the file also carries `deleted_at` and `deleted_reason`.

### Snapshot frontmatter

```yaml
---
layer: state
domain: backend-api
status: active
verified_at: 2026-12-21T18:00:00.000Z
sources: 20261221-101500-switch-to-wal, 20261221-143022-rollback-cache-ttl
---
```

- Filename is `<domain>.md`; the stable id is `state-<domain>`. Domains match `[a-z0-9][a-z0-9-]{0,63}`.
- `layer: state`, `domain`, `status` and `verified_at` are required in hand-written files. `sources` is optional and comma-separated. `state_write` fills canonical frontmatter for you; its `content` argument is the Markdown **body only**.
- Index order is `verified_at` descending, then domain. A snapshot is only as true as that date.

The frontmatter dialect is deliberately flat: one `key: value` per line, scalars only. It is valid YAML for this shape, but nested maps/lists and multi-line block scalars are rejected rather than misread.

## MCP surface

### Tools and modes

| Tool | `worker` | `curator` | `full` | Purpose |
|---|:---:|:---:|:---:|---|
| `memory_search` | ✓ | ✓ | ✓ | BM25 keyword search across both layers with snapshot boost and note recency decay |
| `memory_read` | ✓ | ✓ | ✓ | Read a note or snapshot by exact id; paginate long bodies by Unicode characters |
| `memory_list` | ✓ | ✓ | ✓ | List the snapshot index (default) or recent live notes |
| `memory_append` | ✓ | ✓ | ✓ | Append a new immutable note to `notes/` |
| `state_write` | — | ✓ | ✓ | Atomically create/replace one snapshot under `state/` |
| `memory_delete` | — | ✓ | ✓ | Tombstone a note with a reason; snapshots cannot be tombstoned |
| `core_read` | ✓ | ✓ | ✓ | Read `core.md`; missing file returns `exists: false` |
| `core_write` | — | — | ✓ | Replace `core.md`; over-limit writes fail with `LIMIT_EXCEEDED` |

The tool list itself is filtered per mode when the server starts. A worker calling a curator-only tool by name receives a `TOOL_NOT_AVAILABLE` error even if it bypasses `tools/list`. Modes are an MCP tool-surface boundary, not operating-system permissions: anyone who can edit files directly, or start the server with `--mode full`, is outside this boundary. Use OS file permissions if untrusted local processes share the memory root.

### Resources

| URI | Content |
|---|---|
| `asof://state-index` | JSON `{ snapshots: [...] }` — every valid snapshot summary, newest verification first. Intended to be frozen into the prompt once per session. |
| `asof://core` | Current `core.md` text (empty string when the file does not exist). |

### Tool details

**`memory_search({ query, limit?, layer? })`**
- `query` non-empty string. `limit` integer 1–100, default 10. `layer` one of `all` (default), `state`, `notes`.
- Scoring: tokenize lowercase words and overlapping Han bigrams; documents also index Han unigrams so single-character Chinese queries work. BM25 (`k1 = 1.2`, `b = 0.75`) over a field-weighted term frequency: title ×3, tags ×2, body ×1. A snapshot has no separate title field — its `domain` is its title and is counted once at ×3, not again as a tag. Snapshot scores are multiplied by `--state-weight` (default 2.0). Note scores are multiplied by `0.5 ^ (age_days / half_life_days)` using frontmatter `created`; default half-life 90 days, `0` disables decay. Future-dated notes are not boosted above freshly created ones.
- Returns `{ query, layer, count, results }`; each hit has `id`, `layer`, `title`, `date`, `score`, `snippet`, plus `domain` for snapshots and `tags` for notes. `date` is `verified_at` for snapshots and `created` for notes.
- Tombstoned notes are excluded. Hits are **indexes, not full content**: always follow up with `memory_read` for anything you will act on.
- If malformed or unreadable files were skipped in the scanned layers, `warnings` lists `{ file, message }`.

**`memory_read({ id, offset?, length? })`**
- Exact note id or `state-<domain>` id. Returns body without frontmatter plus metadata (`layer`, `title`/`domain`, tags, dates, `deleted` for notes, etc.).
- `offset` defaults to 0; `length` omitted reads to the end. Units are Unicode code points, not UTF-16 units or bytes. Response includes `total_chars`, `returned_chars`, `next_offset` (`null` on the last page) and `truncated`.
- Tombstoned notes remain readable by exact id and report `deleted: true`, `deleted_at`, `deleted_reason`. Retrieval hides them; the bytes are still there.

**`memory_list({ layer?, limit? })`**
- `layer`: `state` (default), `notes`, or `all`. `limit`: integer 1–1000, default 20, **applies to notes only**.
- `state` returns every valid snapshot summary `{ id, layer, domain, status, verified_at, sources, size_bytes }`.
- `notes` returns up to `limit` live notes `{ id, layer, title, tags, created, size_bytes }`, newest `created` first.
- `all` returns all snapshot summaries followed by up to `limit` recent notes in one `items` array. Response shape is `{ layer, count, items, warnings? }`.

**`memory_append({ title, content, tags?, slug? })`**
- Generates a timestamped id and canonical frontmatter, writes under the lock atomically, appends an audit record. Returns `{ id, layer: "notes", title, tags, created, bytes }`.
- `title` is trimmed and whitespace-collapsed. `content` is required non-empty Markdown. `tags` is an array of strings. Optional `slug` must match `^[a-z0-9][a-z0-9-]{0,47}$`; otherwise a slug is derived from the ASCII characters of the title (`note` when none exist).
- Notes are immutable through this API: there is no tool that edits a note's body or title. Correct a mistaken note by appending a new note that explicitly supersedes it; use `memory_delete` only for genuine errors or redaction.

**`state_write({ domain, content, sources?, status?, verified_at? })`** *(curator, full)*
- Atomically creates or replaces `state/<domain>.md`. `status` defaults to `"active"`; `verified_at` defaults to now; `sources` is an optional array of note ids.
- Returns `{ id, layer: "state", domain, status, verified_at, sources, chars, bytes, warning? }`. Snapshots larger than 16 KiB (16,384 bytes) are written but carry a `warning` telling you to simplify or split the domain. There is no silent truncation.

**`memory_delete({ id, reason })`** *(curator, full)*
- Notes only. Rewrites the note's frontmatter with `deleted: true`, `deleted_at`, `deleted_reason`, leaves the body bytes in place, and records the reason in `audit.jsonl`. Returns `{ id, layer: "notes", deleted: true, already_deleted, deleted_at }`. Repeating the call is idempotent and does not overwrite the first tombstone.
- `state-*` ids are refused with `FORBIDDEN`. If the content itself is sensitive, tombstoning is not enough — remove the bytes from disk yourself after tombstoning.

**`core_read()`** *(all modes)* returns `{ exists, content, chars, limit, within_limit }`. **`core_write({ content })`** *(full only)* replaces `core.md` atomically; limit defaults to 3,000 **Unicode characters** and is settable with `--core-limit`. Exceeding it returns `LIMIT_EXCEEDED` and leaves the previous file byte-for-byte untouched.

Error results use MCP `isError: true` with JSON text `{ "error": { "code", "message" } }`. Stable codes include `INVALID_ARGUMENT`, `NOT_FOUND`, `INVALID_FRONTMATTER`, `FORBIDDEN`, `LOCK_TIMEOUT`, `LIMIT_EXCEEDED`, `TOOL_NOT_AVAILABLE`, `IO_ERROR`, `CONFLICT`.

## CLI options

```text
asof-mcp init [<dir>] [--empty] [--force]   Create a ready-to-use memory root
asof-mcp --root <dir> [options]             Run the MCP server over stdio

--root <dir>                  Memory root (or env ASOF_MEMORY_ROOT; --root wins)
--mode <worker|curator|full>  Tool surface (default: worker)
--state-weight <number>       Snapshot score multiplier > 0 (default: 2.0)
--core-limit <number>         Hard core.md limit in Unicode characters (default: 3000)
--notes-half-life-days <n>    Note recency half-life; 0 disables decay (default: 90)
-h, --help                    Help (exit 0); `asof-mcp init --help` for the initializer
-V, --version                 Version (exit 0)
```

Both `--flag value` and `--flag=value` are accepted. Invalid configuration exits with code 2 and prints usage to stderr. The server uses stdout exclusively for MCP protocol messages; warnings and fatal errors go to stderr.

## Hard rules and failure semantics

- **Only `ENOENT` means empty.** A missing `notes/`, `state/` or `core.md` is an empty state. `ENOTDIR`, permission errors and other I/O failures surface as errors; they are never disguised as "no data".
- **Symlinks are not followed.** Scans ignore symlink entries, and `notes/` / `state/` themselves must be real directories (a symlinked layer is an `IO_ERROR`, never a path out of the root). Addressing a file directly (`memory_read`, `memory_delete`) refuses symlinks, junctions and other non-regular entries as `NOT_FOUND`; `core_read` / `core_write` refuse a non-regular `core.md` with `FORBIDDEN`. Deleting a missing note from a missing root is `NOT_FOUND` and creates nothing. Native filesystem errors while acquiring the write lock are reported as `IO_ERROR`, not as an internal error.
- **Bad files are isolated.** A single malformed note or snapshot is skipped with a warning (in the tool result's `warnings` and on stderr) and the rest of the index is still served. Required field violations include: missing/unparseable `created` or `verified_at`, a note id starting with the reserved `state-` prefix, `id` or `domain` not matching the filename, a snapshot without `layer: state` or `status`, invalid `deleted`.
- **Frontmatter timestamps only.** Ordering, index display and decay read `created` / `verified_at`. Filesystem `mtime` is never used for meaning, so syncing, checking out or touching files cannot rewrite history.
- **Atomic replacement.** Every mutation holds `<root>/.asof.lock`, writes a unique temp file in the destination directory, calls `fsync`, renames over the target, and best-effort fsyncs the directory. On Windows a rename that transiently fails with `EPERM`, `EACCES` or `EBUSY` (antivirus, indexer, concurrent reader) is retried up to four times with 10–40 ms backoff before giving up. Temp files are cleaned up on failure. Readers never observe a half-written note.
- **Locking without stealing live writers.** The lock is created with exclusive open (`wx`) and contains token, PID, hostname, creation time. On the same host, PID liveness is authoritative: a live local holder is waited for up to the lock timeout (10 s) and never evicted for age. A dead local PID is reclaimed immediately. A lock from another host, or an unreadable lock, is reclaimed only after `staleMs` (30 s). Staleness is judged on specific bytes: reclamation first re-checks that the path still holds the exact content judged stale and backs off without moving anything if it does not; after renaming it compares the moved bytes against that same captured snapshot, never against a fresh read of the path. If a new holder replaced the lock in between, the fresh lock is restored instead of deleted. If the timeout expires the tool returns `LOCK_TIMEOUT`; nothing is written.
- **Audit trail.** Successful `memory_append`, `state_write`, `memory_delete` and `core_write` append one JSON line to `audit.jsonl` (timestamp, action, id/domain, mode, size or reason). It is a write log, not a backup.

## Example: worker → curator handoff

1. A worker session encounters a lock-contention problem and calls `memory_append` with a self-contained note. It does not touch snapshots.
2. Later, a curator session (separate process, `--mode curator`) reads the new notes since each domain's `verified_at`, reads the existing snapshot, reconciles conflicts, removes process narrative, and calls `state_write` for the affected domain — here `backend-api` — with `sources` pointing at the notes that support it.
3. The next worker session reads `asof://state-index` or calls `memory_list`, reads `state-backend-api`, and continues from current truth. The old note with the outdated claim is still in the log with its date; it is simply not what the snapshot asserts as of today.

A complete prompt for the curator session is in [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md).

## What it deliberately does not do

- **No npm registry package.** Distribution is `npx github:tivver/asof-mcp` or a clone; the project is maintained on GitHub without a versioned registry release treadmill.
- **No built-in LLM or automatic curation.** The server enforces who may write what; your MCP host runs the worker and curator sessions. Without a curator you get an append-only searchable log, not self-updating snapshots.
- No embeddings, vector store, automatic fact extraction or LLM calls. Ranking is lexical and deterministic.
- No auth, multi-tenant isolation or network transport. It is a local stdio server over a directory you control.
- No physical deletion, undo or backups. Tombstones are marks in Markdown; use Git if you want history of snapshot rewrites.
- No guarantee that a snapshot is correct. It records `verified_at` and `sources` so a careful reader can judge its freshness; only the curator's discipline keeps it true.

## Documentation and development

- [`docs/SPEC.md`](docs/SPEC.md) — full technical specification, on-disk contracts, scoring formula, concurrency, `init` behavior and design rationale.
- [`docs/CURATOR_PROMPT.md`](docs/CURATOR_PROMPT.md) — copy-paste prompt template for the dedicated curator session.
- [`examples/field-notes/README.md`](examples/field-notes/README.md) — provenance and sanitization notes for the bundled example memory.

```bash
npm run build        # tsc → dist/
npm test             # builds, then runs unit + integration tests with node --test
```

The suite covers frontmatter round-trips, tokenization and ranking, decay and weighting, pagination, tombstones, hard limits, lock contention (including separate OS processes), the initializer, and real MCP stdio clients in all three modes. It runs on Node 20.20.2 and Node 24.21.0 on Windows.

## License

[MIT](LICENSE) © 2026 tivver
