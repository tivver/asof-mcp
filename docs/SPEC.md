# asof-mcp — technical specification (v0.2.0)

> Status: implemented and covered by the test suite. This document is the authority on on-disk contracts, MCP behavior, ranking and failure semantics. The README is the shorter operator guide.

## 1. Purpose and scope

`asof-mcp` is a local, host-agnostic Model Context Protocol server that stores agent memory as plain Markdown in two layers:

- **`notes/`** — append-only event log: what happened, when, and what was learned.
- **`state/`** — one overwritten snapshot per domain: what is true *as of* `verified_at`.

Goals:

1. Keep current truth separate from historical evidence so stale and current claims do not compete for "what do I believe now".
2. Prevent snapshot bloat structurally: the role doing the work cannot write snapshots; only a dedicated curator role can.
3. Keep storage inspectable and portable: UTF-8 files, flat YAML frontmatter, Git-friendly, no database or embedding service.
4. Fail loudly where silence would corrupt trust: hard limits, unreadable files, lock contention, partial deletes.
5. Be cheap for a host to inject: a frozen index resource, on-demand full reads, no per-turn server push.

Distribution in v0.2: source on GitHub (`tivver/asof-mcp`), runnable through `npx -y github:tivver/asof-mcp`; deliberately not published to the npm registry.

Non-goals in v0.2: semantic/vector retrieval, automatic fact extraction, LLM calls inside the server, scheduling or running the curator, multi-user auth, network transports, encryption, physical deletion, backup/restore, Windows ACL management, distributed consensus on network filesystems.

Runtime: TypeScript compiled to ESM for Node.js >= 20. Only runtime dependency: `@modelcontextprotocol/sdk` (v1.x, currently ^1.32.3). Development dependencies: `typescript`, `@types/node`.

## 2. On-disk contract

### 2.1 Root layout

```text
<MEMORY_ROOT>/
├── core.md                 # optional, plain text rules, no frontmatter
├── state/
│   └── <domain>.md
├── notes/
│   └── <id>.md
├── audit.jsonl             # created on first successful mutation
└── .asof.lock              # transient, only while a writer holds it
```

`<MEMORY_ROOT>` comes from `--root <dir>` or `ASOF_MEMORY_ROOT`; `--root` wins. The path is resolved to an absolute path. Reads tolerate a missing root as empty. Writes create the root and target subdirectory recursively.

Only top-level regular files ending in `.md` are indexed in each layer. Subdirectories, non-Markdown files and symbolic links are ignored. IDs and domains are filename stems.

**Symbolic links and junctions are never followed.** Scans skip link entries because `Dirent.isFile()` is false for them. `notes/` and `state/` themselves must be real directories: a linked layer is `IO_ERROR` for scans and writes, not a path out of the memory root. Because Node 20 on Windows reports a directory junction from `lstat` as an ordinary directory, layer containment is decided by resolving both the memory root and the layer with the native `realpath` implementation and requiring `<real-root>/<notes|state>`; Node 20's JavaScript `realpath` is not used because it leaves junctions unresolved. Operations that address one file directly check with `lstat` before reading or rewriting: `memory_read` and `memory_delete` treat a symlink, junction or other non-regular target as `NOT_FOUND` (a linked layer directory is also `NOT_FOUND` for direct reads/deletes); `core_read` and `core_write` reject a non-regular `core.md` with `FORBIDDEN`. Hard links and ordinary files are regular files and are allowed. The memory root path itself may be a symlink or junction chosen by the operator.

### 2.2 Encoding and frontmatter dialect

UTF-8 text. A leading BOM and CRLF line endings are tolerated when reading. Output uses LF and no BOM. Frontmatter is the first line `---`, then flat `key: value` lines, then a closing `---` (or `...`) line, then the body.

Supported scalar forms: plain, double-quoted (JSON string escapes), single-quoted (YAML `''` escape), `true`, `false`, `null`/`~`. Plain numeric text such as `14` is kept as string. Unknown keys are preserved in the parsed map and ignored by the typed models. Nested YAML (indented lines), sequences, block scalars and duplicate semantics are not supported; indented lines raise a parse error.

Serialization writes plain scalars when unambiguous and double-quoted JSON strings when a value is empty, numeric-looking, boolean/null-looking, begins with YAML indicators or whitespace, ends with a colon, or contains `: ` (or any colon followed by whitespace/end), ` #`, a newline/tab or trailing whitespace. A document is `---\n<entries>\n---\n\n<body>\n`. Exactly one trailing newline is canonical; the parser strips one conventional blank line after the closing delimiter and one final newline. Internal body whitespace is preserved. Tool-written bodies are normalized: CRLF/CR → LF and outer whitespace trimmed.

### 2.3 Notes (`notes/<id>.md`)

```yaml
---
id: 20261221-101500-switch-to-wal
title: Switch session store to WAL mode
tags: storage, sqlite, concurrency
created: 2026-12-21T10:15:00.000Z
deleted: false
---
```

| Field | Required | Contract |
|---|---|---|
| `id` | yes | Non-empty string, exactly the filename stem. Generated ids match `<YYYYMMDD-HHMMSS>-<slug>(-N)?`. The `state-` prefix is reserved for snapshots: a notes/ entry whose id starts with it is invalid (warning, skipped), because id routing would send it to `state/`. |
| `title` | yes | Non-empty single line. `memory_append` collapses whitespace and caps at 300 chars. |
| `tags` | no | Comma-separated bare keywords. Parsed by comma, trimmed; leading `#` stripped for tolerance; deduplicated case-insensitively keeping first spelling. |
| `created` | yes | Any `Date.parse`-able timestamp; normalized to UTC ISO-8601 in outputs. Generated notes use the server clock at append time. |
| `deleted` | no | Boolean, default `false`. `true` marks a tombstone. Anything else is invalid. |
| `deleted_at` | after tombstone | UTC ISO-8601 of the delete. |
| `deleted_reason` | after tombstone | Single-line reason, whitespace-collapsed, capped at 500 chars. |

Other keys in hand-written notes (for example `updated`) are ignored, not errors. A file failing validation is skipped with a warning; see §2.8.

**ID generation.** `memory_append` derives the timestamp from the server's local time at append time (`YYYYMMDD-HHMMSS`; note ids conventionally use local time while `created` is UTC). Slug: optional caller `slug` (`^[a-z0-9][a-z0-9-]{0,47}$`) or derived from the title by Unicode NFKD, stripping combining marks, lowercasing, replacing non-`[a-z0-9]` runs with `-`, trimming hyphens, truncating to 48 chars; if nothing ASCII remains, `note`. If `<stamp>-<slug>.md` exists (for example two appends in one second), try `-2` through `-999`. Allocation happens inside the write lock.

**Immutability.** There is no tool that edits a note's title, body, tags or creation time. The single permitted mutation is tombstoning, which rewrites canonical frontmatter while leaving the body unchanged. `memory_append` writes `deleted: false` explicitly.

**Tag and reference input rules (`memory_append`, `state_write`).** Tool inputs take arrays of strings. Each entry is trimmed; tags also have leading `#` removed and whitespace trimmed again. Empty entries are dropped; duplicates removed case-insensitively for tags, exactly for `sources`. A comma or newline inside an entry is rejected with `INVALID_ARGUMENT` because the flat comma-separated frontmatter cannot represent it. A non-array or non-string member is rejected.

### 2.4 Snapshots (`state/<domain>.md`)

```yaml
---
layer: state
domain: backend-api
status: active
verified_at: 2026-12-21T18:00:00.000Z
sources: 20261221-101500-switch-to-wal, 20261221-143022-rollback-cache-ttl
---
```

| Field | Required | Contract |
|---|---|---|
| `layer` | yes | Exactly the string `state`. |
| `domain` | yes | Lowercase slug `^[a-z0-9][a-z0-9-]{0,63}$`, exactly the filename stem. |
| `status` | yes on disk; tool default `active` | Non-empty string after trimming. `state_write` collapses whitespace and caps at 120 chars. No enum is enforced on hand-written files. |
| `verified_at` | yes on disk; tool default now | Timestamp, normalized to UTC ISO. |
| `sources` | no | Comma-separated references, usually note ids. Parsed with the same exact, case-sensitive, `#`-preserving deduplication used on write (unlike tags). Not validated against existing notes (notes may be archived or tombstoned later). |

Stable id: `state-<domain>`. The file is the materialized snapshot; there is no revision history inside `state/` (use Git for that). `state_write` always regenerates frontmatter from its arguments and replaces the whole file atomically. `content` is the body only; it is normalized and must be non-empty. `status` is `singleLine(status)` capped at 120; default `active`. `verified_at` accepts any parseable timestamp including offsets; stored as UTC ISO. `sources` is an array, normalized as above. Snapshot bodies above **16,384 bytes** (the complete file, frontmatter included) still succeed but the result includes `warning`; below that no warning key is present. `chars` counts Unicode code points of the normalized body.

### 2.5 `core.md`

Optional plain-text Markdown, no frontmatter added or required. Missing file: `core_read` returns `{exists:false, content:"", chars:0, limit, within_limit:true}`. Existing content: a leading BOM is not counted or returned. `chars` = Unicode code points. The limit defaults to 3,000 and comes from `--core-limit`. `core_write` counts before writing: if `chars > limit`, it throws `LIMIT_EXCEEDED` and does not touch the file. Equal to the limit is allowed. Content is stored verbatim (line endings not normalized). The limit applies on write; an externally placed over-limit file remains readable with `within_limit:false`.

### 2.6 `audit.jsonl`

One JSON object per line, appended inside the same lock critical section after the main file operation. Every entry has `ts` (injected clock in UTC ISO) and `action`.

| action | additional fields |
|---|---|
| `memory_append` | `id`, `title`, `mode`, `bytes` |
| `state_write` | `id`, `domain`, `status`, `verified_at`, `mode`, `bytes` |
| `memory_delete` | `id`, `mode`, `reason` (only for an actual new tombstone, not an idempotent repeat) |
| `core_write` | `mode`, `chars`, `bytes` |

The audit log is not fsynced separately and is not a backup. If appending it fails, the tool returns `IO_ERROR`; the main write may already have landed. Inspect the target file/audit before retrying a write that errored only at audit.

### 2.7 Tombstones

Tombstone state is `deleted: true` in a note's frontmatter. Effects:

- `memory_search` and `memory_list({layer:"notes"|"all"})` skip it.
- `memory_read({id})` by exact id still returns the body with `deleted:true`, `deleted_at`, `deleted_reason`.
- The file is never removed by asof-mcp. Bytes remain readable on disk and through `memory_read`.
- `memory_delete` refuses `state-*` ids and unknown ids. A second delete of an already tombstoned note returns `already_deleted:true` and the original `deleted_at`; no rewrite and no new audit line.
- Only correction of errors or sensitive-content handling justifies deletion. Outdated facts stay in the log; supersession is expressed by newer notes and snapshots.

### 2.8 Invalid and unreadable files

Directory scan rules:

- `readdir` error `ENOENT` → empty list. Any other error (e.g. `ENOTDIR`, `EACCES`) → `IO_ERROR` for the whole operation; no partial result is returned.
- Per-file read: `ENOENT` (disappeared between listing and read) → warning and skip. Other read errors → `IO_ERROR` for the operation.
- Per-file parse/validation error (missing delimiter, malformed line, missing required field, invalid timestamp/boolean, id/domain mismatch, unsupported nesting) → warning `{file, message}` and skip that file. Other files remain usable. Warnings are also sent to the `warn` sink (stderr in the CLI). The same bad file warns again on each scan because nothing caches or hides it.

Snapshot scan order is internal only; list order is `verified_at` descending then `domain` ascending. Note list order is `created` descending then `id` ascending. Filesystem timestamps never affect meaning.

## 3. MCP interface

Transport: stdio via the SDK's `StdioServerTransport`. Server identity `asof-mcp` version `0.1.0`. Capabilities: `tools` and `resources`, both with `listChanged:false`. stdout carries protocol only. The server also sends initialize `instructions` advising: snapshots are current truth as of `verified_at`, read `asof://state-index` once and freeze it for the session, fetch full items on demand, append notes for durable events.

### 3.1 Modes and tool registration

`--mode` defaults to `worker`. The table is filtered at startup; `tools/list` returns only that mode's tools and `tools/call` looks up only that map.

| Tool | worker | curator | full |
|---|:---:|:---:|:---:|
| `memory_search` | ✓ | ✓ | ✓ |
| `memory_read` | ✓ | ✓ | ✓ |
| `memory_list` | ✓ | ✓ | ✓ |
| `memory_append` | ✓ | ✓ | ✓ |
| `state_write` | — | ✓ | ✓ |
| `memory_delete` | — | ✓ | ✓ |
| `core_read` | ✓ | ✓ | ✓ |
| `core_write` | — | — | ✓ |

Calling an unavailable or unknown tool returns `isError:true` with code `TOOL_NOT_AVAILABLE`. Rationale for `core_read` everywhere: reading rules is safe and necessary for workers; only replacing them is a full-mode operation. Modes restrict the MCP tool handle, not filesystem access; a local process that can start the server with `--mode full` or edit files directly is outside the boundary.

### 3.2 Result envelope and errors

Successful tool calls return one text content item containing pretty-printed JSON of the result, and the same object as `structuredContent`. Tool input schemas are JSON Schema objects with `additionalProperties:false`; the handler validates arguments defensively at runtime as well.

Failures return `isError:true` with text `{"error":{"code":"...","message":"..."}}`. Codes: `INVALID_ARGUMENT`, `NOT_FOUND`, `INVALID_FRONTMATTER`, `FORBIDDEN`, `LOCK_TIMEOUT`, `LIMIT_EXCEEDED`, `TOOL_NOT_AVAILABLE`, `IO_ERROR`, `CONFLICT`, plus `INTERNAL_ERROR` for unexpected exceptions.

Annotations: read tools `readOnlyHint:true`, `destructiveHint:false`, `idempotentHint:true`, `openWorldHint:false`. `memory_append` is non-read-only, non-destructive, non-idempotent. `state_write`, `memory_delete`, `core_write` are non-read-only, destructive (they replace or mark existing truth), idempotent in intent, closed-world. Annotations are hints; behavior is defined by this specification and the tests.

### 3.3 Tools

#### `memory_search({query, limit?, layer?})`

- `query`: string, non-empty after trim; otherwise `INVALID_ARGUMENT`.
- `limit`: integer 1–100, default 10. `layer`: `all` (default) | `state` | `notes`.
- Only layers requested are scanned; warnings come only from those layers.
- Result: `{query, layer, count, results, warnings?}`. `query` is trimmed. Each hit: `{id, layer, title, date, score, snippet}` plus `domain` when state and `tags` when notes. For snapshots `title` equals domain. `date` = `verified_at` for state, normalized `created` for notes. `score` rounded to six decimals. Sort: score descending then id ascending. Tombstoned notes excluded.
- Ranking is specified in §4.

#### `memory_read({id, offset?, length?})`

- `id`: `^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$`; anything else `INVALID_ARGUMENT` (blocks separators/traversal). Ids starting with `state-` address snapshots: suffix must be a valid domain else `NOT_FOUND`.
- `offset`: integer >= 0, default 0. `length`: integer >= 1, optional; missing reads to the end. Units: Unicode code points.
- Missing target `NOT_FOUND`. Target exists but invalid frontmatter `INVALID_FRONTMATTER` (when read by id; list/search would instead skip with a warning).
- Result base: `{id, layer, title, ...metadata, offset, total_chars, returned_chars, next_offset, truncated, content}`.
  - State: `title`/`domain`, `status`, `verified_at`, `sources`.
  - Notes: `title`, `tags`, `created`, `deleted`; if tombstoned also `deleted_at`, `deleted_reason` when present.
- `content` is the body without frontmatter or trailing canonical newline. If `offset >= total_chars`, returns empty content, `returned_chars:0`, `next_offset:null`, echoing the requested offset. Otherwise `next_offset = start + returned` when more remain, else `null`. `truncated` is `next_offset !== null`.

#### `memory_list({layer?, limit?, since?})`

- `layer`: `state` (default) | `notes` | `all`. `limit`: integer 1–1000, default 20; applies to notes only.
- `since`: optional timestamp string parsed like `verified_at` (invalid → `INVALID_ARGUMENT`). Notes are kept only when frontmatter `created` is strictly later; the filter is applied before `limit`. Snapshots are unaffected. When given, the result carries `since` as the normalized ISO string.
- Result `{layer, since?, count, items, warnings?}`.
  - State summary: `{id, layer:"state", domain, status, verified_at, sources, size_bytes}`.
  - Note summary: `{id, layer:"notes", title, tags, created, size_bytes}`.
- State: all valid snapshots, `verified_at` descending then domain ascending. Notes: live notes only, `created` descending then id ascending, first `limit`. `all`: all state summaries followed by up to `limit` note summaries. `size_bytes` is the UTF-8 byte length of the complete source file.

#### `memory_append({title, content, tags?, slug?})`

Validation as §2.3; `title`/`content` strings required; content non-empty after newline normalization/trim; title collapsed. Result `{id, layer:"notes", title, tags, created, bytes}` with `bytes` = full file byte length. Effects under lock: generate unique id, serialize `id,title,tags,created,deleted:false`, atomic write, append audit. Errors leave no partial note or temp file.

#### `state_write({domain, content, sources?, status?, verified_at?})`

Validation as §2.4. Result `{id, layer:"state", domain, status, verified_at, sources, chars, bytes, warning?}`. Effects under lock: serialize `layer,domain,status,verified_at[,sources]`, atomic replacement of `state/<domain>.md`, append audit. No optimistic concurrency/version check: last writer wins; single-curator discipline is assumed.

#### `memory_delete({id, reason})`

`id` validated as note id; `state-*` → `FORBIDDEN`. `reason` non-empty after trim/collapse; capped 500. The target's layer directory and the target itself are checked with `lstat` first, outside the lock and again inside it: a missing root/directory/file or a non-regular target (symlink/junction/directory) is `NOT_FOUND`. Because the probe precedes `withFileLock`, deleting from a nonexistent root reports `NOT_FOUND` and does not create the root or a lock. Under lock: read raw; validate frontmatter. Already `deleted:true` → `{id, layer:"notes", deleted:true, already_deleted:true, deleted_at:<old or "">}` no write. Else rewrite frontmatter in canonical order `id,title,tags,created,deleted:true,deleted_at,deleted_reason`, then any unknown original keys; body preserved; atomic write; audit. Result `already_deleted:false`, new `deleted_at`. The rewritten file is fsynced before return; it is not read back separately (the content is the serialized value this process just supplied and the rename succeeded).

#### `core_read()` / `core_write({content})`

As §2.5. `core_write` result `{chars, limit, bytes}`; audit action `core_write`. No frontmatter.

### 3.4 Resources

- `asof://state-index`, mime `application/json`: text JSON `{snapshots:[StateSummary...], warnings?}` built from the same data as `memory_list({layer:"state"})`. No timestamp of generation is embedded, so identical memory yields identical text. Hosts should read once at session start; a snapshot created later is still found by tools.
- `asof://core`, mime `text/markdown`: `coreRead().content` (empty string if absent).
- Unknown URI → error `NOT_FOUND` message `Unknown resource: <uri>` (delivered by the protocol layer as a JSON-RPC error).

### 3.4.1 Prompts

Capability `prompts` (`listChanged:false`). Prompts are filtered by mode exactly like tools; `prompts/get` for a prompt outside the mode fails with `Prompt "<name>" is not available in <mode> mode`. Each returns one `user` text message.

- `asof_worker` (all modes, no arguments): working-session guide.
- `asof_curate` (curator, full): the fenced block of `docs/CURATOR_PROMPT.md`, embedded verbatim in `src/prompts.ts` (a test fails if they drift). Optional arguments `project` and `since` replace the template's `[Optional context: …]` line with a `Context:` line; with neither, that line is removed rather than shown with placeholders.

### 3.5 CLI

Server invocation: `--root`/`ASOF_MEMORY_ROOT`, `--mode`, `--state-weight` finite >0 default 2.0, `--core-limit` positive integer default 3000, `--notes-half-life-days` finite >=0 default 90 (0 disables decay), `-h/--help`, `-V/--version`. Both `--flag value` and `--flag=value`. Unknown option/positional/missing value/invalid number → stderr message plus usage, exit code 2. Help/version write stdout, exit 0, and do not require a root. A normal run connects stdio and stays alive until the client closes the pipe. Fatal runtime errors: stderr and exit code 1.

When the first argument is `init`, the initializer subcommand is dispatched instead of starting MCP. Version is reported as `0.2.0`.

### 3.6 `init` subcommand

`asof-mcp init [<dir>] [--empty] [--force]` prepares a memory root for immediate use. `<dir>` resolves against the current working directory and defaults to `./asof-memory`. Options may appear in any order around the single optional positional directory. `-h/--help` prints initializer usage to stdout and exits 0. Unknown options or more than one positional directory are configuration errors: stderr plus usage, exit 2. Filesystem conflicts are reported on stderr and exit 2.

Target rules:

- A missing target is created recursively. An existing target must be a real directory (a file or symlink is `CONFLICT`).
- If the target exists and contains any entry, `init` refuses with `CONFLICT` unless `--force` is given. Without `--force` nothing is written on refusal.
- Inside the target, `notes/` and `state/` are created if absent. If either name exists but is a symlink or non-directory, `init` refuses with `CONFLICT` and does not follow it.
- Existing files are never overwritten, with or without `--force`: creation uses exclusive flags (`wx` for files written from text, `COPYFILE_EXCL` for copied files). With `--force`, missing starter files are added and existing paths are reported as skipped. Repeating the same `--force` initialization is idempotent.

Templates:

- **Default (demo):** copies the bundled `examples/field-notes` memory files only — `core.md`, the two `state/*.md` snapshots and the twelve `notes/*.md` notes (15 files). The example README is not copied, and no code, config, frontmatter or script is written outside the target. Source is resolved relative to the installed module (`../examples/field-notes` from `dist/`), so it works from a checkout and from the GitHub package (`files` includes `dist`, `docs`, `examples`). If the bundled source is missing, initialization fails with `IO_ERROR` and suggests `--empty`.
- **`--empty`:** creates `notes/`, `state/` and a short starter `core.md` with three generic rules; no notes or snapshots. The root is immediately usable by a worker (`memory_append` works; `memory_search` returns nothing until something is written).

Result (library `initMemoryRoot`) is `{ root, template: "demo"|"empty", created: string[], skipped: string[] }`; directory entries in `created` end with `/`. CLI success prints a short human summary, the absolute root path, and two ready-to-paste MCP client configurations: worker (`npx -y github:tivver/asof-mcp --root <abs> --mode worker`) and a separate curator (`... --mode curator`) plus the link to `docs/CURATOR_PROMPT.md`. `init` performs no network access and uses no lock: it is a one-time setup step, not concurrent with running writers.

## 4. Retrieval and ranking

### 4.1 Tokenization

Text is lowercased, then split into Han runs (`\p{Script=Han}+`) and everything else.

- Non-Han runs produce word tokens matching `[\p{L}\p{N}_]+` (letters/digits/underscore, so kana, Hangul, accented Latin are whole word tokens).
- Han runs: **queries** produce overlapping bigrams only for runs of length >= 2; a single-character run produces that one character. **Indexed documents** additionally include every Han unigram, so a single-character query can match any document containing that character. Example: doc `文件锁` indexes unigrams `文,件,锁` and bigrams `文件,件锁`; query `文件锁` is `文件,件锁`; query `锁` is `锁`.
- Query tokens are deduplicated, order preserved. No stemming, stop-word removal, synonym expansion or fuzzy matching.

### 4.2 Fields and BM25

Each indexed document produces a weighted term-frequency map `tf(term)` and document length `dl = sum(tf)`:

- title tokens weight 3. A snapshot has no separate title: its `domain` is its title and is counted here, once.
- tags tokens weight 2 (notes only; snapshots have no tags).
- body tokens weight 1.

Average length `avgdl` is over the candidate documents actually searched (after layer filter and excluding tombstones; malformed files are absent). With `N` candidates and `df(t)` documents containing term `t`:

```text
idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5))
bm25(t, d) = idf(t) * tf(t,d) * (k1 + 1) / ( tf(t,d) + k1 * (1 - b + b * dl(d) / avgdl) )
k1 = 1.2, b = 0.75
bm25(d) = sum over distinct query terms t
```

If no query token occurs in a document, it is not a hit. `avgdl` falls back to 1 if zero.

### 4.3 Layer factors and ordering

```text
state document: score = bm25 * stateWeight
note document:  score = bm25 * (notesHalfLifeDays > 0 ? 0.5 ^ (max(0, now - created) / 86400000 / notesHalfLifeDays) : 1)
```

`stateWeight` default 2.0. Note half-life default 90 days, measured from frontmatter `created` against the server clock. Future-dated notes are clamped to age 0. `stateWeight` and half-life apply after BM25; IDF and `avgdl` are computed over the combined candidate set when `layer:"all"`. Values that underflow to zero are dropped. Ordering: score descending, id ascending. Final displayed score is rounded to six decimal places; ordering uses unrounded values.

### 4.4 Snippets

Plain-text window of at most 200 Unicode code points from the body. Candidates are the trimmed lowercased full query and its tokens; the earliest found occurrence in the lowercased body sets the window start to `hit_char_index - floor(200/4)` (hit sits ~25% in). If no candidate occurs, the body start is used. Whitespace is collapsed to single spaces and trimmed. Prefix `…` when the window starts after the body start; suffix `…` when it ends before body end. Markdown syntax is not stripped or rendered.

### 4.5 Rationale and limits

Lexical BM25 is deterministic, free, offline and explainable — a deliberate trade for missing semantic recall. Known gaps: synonyms/paraphrase, morphological variants, OCR/typos, Han word boundaries beyond bigrams, and very short queries. The weighting and decay defaults are heuristics; the real-world notes in `examples/field-notes` record why weights must be re-measured as a library and snapshot count grow. `--state-weight 1 --notes-half-life-days 0` gives pure BM25 over both layers.

## 5. Concurrency and durability

### 5.1 Atomic file replacement

All mutations of an existing target (snapshots, core, tombstones) and creation of new notes use: write to unique sibling temp file `.<basename>.<pid>.<random>.tmp` opened `wx` mode 0600 → `fsync` file → close → `rename` over target → best-effort `fsync` directory. On POSIX this makes the replacement atomic and durable. On Windows the directory fsync is not available and is ignored; rename replaces the target, and a transient `EPERM`, `EACCES` or `EBUSY` from antivirus, an indexer or a concurrent read handle is retried up to four times with 10, 20, 30 and 40 ms backoff before failing. Other errors fail immediately. Any failure removes the temp file and raises `IO_ERROR`. Readers never take the lock and never see partial content because replacement is by rename.

### 5.2 Lock algorithm

Lock file `<root>/.asof.lock`. Format JSON `{token, pid, hostname, created_at}`. Writes (and only writes) run inside `withFileLock`.

Acquire loop:

1. `open(lockPath, "wx")`, write payload, best-effort fsync, close. `EEXIST` → go to inspection. Windows may report a lock file already held open by another process as `EPERM`/`EACCES`/`EBUSY` instead of `EEXIST`. A quick `lstat` that sees a non-regular entry (for example a directory squatting on the lock path) rethrows the original error as `IO_ERROR` immediately. Otherwise the transient errno is treated as contention and remembered — even if `lstat` momentarily misses the file while its holder is releasing it under heavy churn — and the loop backs off and retries. At the timeout, if such an error was seen and `lstat` still cannot find a regular lock file, the original errno is raised (`IO_ERROR`), not `LOCK_TIMEOUT`; a regular lock file held by a live process gives `LOCK_TIMEOUT`. If payload writing fails after creation, the creator removes its own half-made lock before raising.
2. Inspect lock and stat it. A "stale" verdict carries a snapshot of the exact raw bytes that were judged:
   - Parseable payload on **this host** (`hostname` equals ours):
     - PID equals our own: stale iff the token is not one this process has registered for an in-flight `withFileLock` call. Tokens are registered before the exclusive create and removed after release, so concurrent calls in one process never misjudge each other; a foreign token with our PID was left by an earlier process that had the same PID (container restart, reboot).
     - PID not alive (`process.kill(pid,0)`; `EPERM` counts as alive): stale.
     - PID alive: stale only when `now - created_at > maxLocalHoldMs` (default 600,000 ms). A slow live writer is not evicted at `staleMs`, but PID liveness cannot prove the lock's writer is the process now holding that PID, so it is believed only up to this bound.
   - `created_at` is stamped on every acquisition attempt, so it means "held since", not "started waiting since".
   - Parseable payload from **another host**: stale iff `now - created_at > staleMs` (default 30,000 ms). Its PIDs cannot be probed.
   - Unparseable/empty lock (e.g. creator between open and write, or crash): stale iff file mtime older than `staleMs`.
3. If stale, reclaim using that captured bytes snapshot. First re-check the path: if it no longer holds exactly the judged bytes (or is gone), a new holder already replaced or released it — return to the acquire loop without moving anything. If it still matches, rename the path to a unique `.reclaim-<token>` grave and read the moved file back. If its content equals the judged bytes, unlink the grave. If content differs (the lock was replaced in the very short gap between re-check and rename), restore the moved lock at the original path with hard link (fallback `copyFile` with `COPYFILE_EXCL`, which never overwrites), then unlink the grave copy. The re-check is only an abort test; the comparison of record is always against the bytes captured when staleness was decided. A fresh lock is never adopted as the new "observed stale" value.
4. If not stale, sleep bounded exponential backoff with jitter (15 ms → 120 ms cap) and retry until `timeoutMs` default 10,000 ms. On expiry throw `LOCK_TIMEOUT`; nothing was written.
5. After acquiring, run callback; release in `finally` only if the lock still contains our token (so a lock reclaimed by someone else after our death/expiry is not deleted). Removing the lock file retries transient Windows sharing errors (`EPERM`/`EACCES`/`EBUSY`) for up to about 150 ms.

The write operations are bounded small files; 30 s is orders of magnitude above normal hold time. Cross-host shared filesystems are not a primary target: clock skew or a writer stalled longer than `staleMs` there can break mutual exclusion. On the supported single-host setup, a stale verdict means a dead or unparseable abandoned lock, and any replacement by a fresh holder before the re-check makes reclamation back off untouched. The remaining restore branch only covers replacement inside the instruction-scale gap between that re-check and the atomic rename. Its restore itself is exclusive (never overwrites), though the tiny interval in which the fresh lock is moved is not serialized against a third acquirer; it is a best-effort last line of defence, not the primary protection. Live local holders are PID-protected up to `maxLocalHoldMs`; beyond that a live PID is assumed to be recycled.

### 5.3 What is serialized

`memory_append`, `state_write`, `memory_delete`, `core_write`. Audit append happens in the same critical section. Reads (`memory_read`, `memory_search`, `memory_list`, resources, `core_read`) are lock-free and atomic rename guarantees consistent whole files. A read between a temp write and rename sees the old complete file. Last writer wins for snapshots; no merge or conflict detection beyond atomicity.

## 6. Host integration

### 6.1 Prompt-cache-friendly pattern

1. Start a session with `--mode worker`. Read `asof://state-index` once (or call `memory_list` at turn one) and put the resulting compact index into the stable system prefix. Freeze it for the session; do not regenerate it on every turn as files change.
2. Fetch full snapshots on demand with `memory_read({id:"state-<domain>"})`. Snippets from `memory_search` are indexes into content, not content.
3. When a durable event happens, append a self-contained note. A write by a concurrent worker or curator is immediately visible to search/list/read in this session even though the frozen index in the prompt does not list new domains. If discovering newly created domains mid-session matters, call `memory_list` explicitly or begin a new session.

Background from the real system this design comes from: a long-lived session reused across ten days accumulated 32 copies of its system block; 24 of those prompt changes came from a snapshot index whose titles, dates/order and note count shifted whenever memory was written. Freezing the injected index removed those invalidations. Other live-injected blocks (core rules edited mid-session) can still invalidate a prefix; keep volatile data out of cached prefix or accept it.

### 6.2 Curator role

A dedicated session, not the engineering session, started with `--mode curator`. Procedure and prompt are in [CURATOR_PROMPT.md](CURATOR_PROMPT.md). Summary: read the state index and new notes since each domain's `verified_at`; read full candidate notes; reconcile; rewrite only affected snapshots with current state, hard constraints, pitfalls, how to verify; keep pointer-only superseded notes when needed; list open questions; cite source note ids; leave domains without new evidence untouched. Target 4–12 KB per snapshot; above 16 KiB the tool warns — trim process narrative first; if it still cannot fit without losing current truth, leave the old snapshot and report a proposed split for a human. A curator never renames or splits established domains on its own. Creating a new domain is allowed only when live notes clearly establish a genuinely new domain that no existing one covers, never just to evade a size budget. When the state index is empty, the curator must inspect notes first: no live notes means report empty and stop; thin or scattered notes mean report the evidence gap and create nothing; only clear evidence may seed the first snapshots.

### 6.3 Schedule and trust

Curation is triggered by evidence (a batch of new notes, end of a work session, daily run), not by the server. With no new notes the curator should leave snapshots unchanged rather than bump freshness. The curator is trusted to rewrite snapshots; the worker handle is what enforces the execution/curation split against ordinary tool misuse. Do not run the same session with both a worker and a curator server connected: that defeats the boundary.

## 7. Design rationale from practice

- **60 KB vs 10 KB.** When one heavily worked domain's snapshot was maintained by the engineering session itself, it grew to ~60 KB while curated domains stayed near 10 KB and it degenerated into a chronological work log. The sessions doing the work carry sunk cost about steps that may be useful later; a separate curator that did not live through the work only asks whether the next session can continue. The permission split is a structural handle, because prompt discipline was observed to fail. See `examples/field-notes/notes/20261221-183952-snapshot-bloat-60kb.md`.
- **Outdated is not deleted.** Early systems confused aging with deletion. Here the log is evidence: old claims stay, newer claims supersede them, snapshots assert only current truth. Tombstones exist for mistakes and sensitive content.
- **Timestamps from content, not filesystem.** mtime changes on sync, checkout, tag edits and maintenance rewrites; it cannot measure activity or order events. Frontmatter `created` / `verified_at` can.
- **Hard limits at write time.** A real system once warned at 6,000 characters while the injector truncated at 3,000, creating a silent zone where writes succeeded but the model never saw the excess. Here write and read share one limit and over-limit writes fail loudly.
- **Only absence is empty.** Swallowing a `ReferenceError` in a directory reader once made ten existing snapshots appear as zero. Collapsing unreadable into missing later nearly allowed a read failure to overwrite core rules with an empty template. Here only `ENOENT` maps to empty or null; other I/O errors propagate.
- **Durable fact before derived state.** A delete once removed the search-index entry first and swallowed tombstone failure. Here the tombstone is committed atomically and verified before success is reported; indexes are derived.
- **Fixed index for cache stability.** See §6.1.

The sanitized example under `examples/field-notes` contains the original incidents rewritten for public reading.

## 8. Known limitations and verification status

- Tested on Windows with Node 24.21.0 and Node 20.20.2: 65 tests, 64 pass and 1 skipped on both. The skipped case creates a file symlink inside `notes/`, which this Windows account lacks privilege to create; the cross-platform directory-junction cases for `notes/`, `state/` and `core.md` ran and passed on both versions. `engines` declares >=20. No CI matrix has been run yet.
- Stdio only. No HTTP/SSE transport, OAuth or multi-user permissions.
- Flat YAML subset; third-party frontmatter with nested structures or inline flow lists in `tags` is rejected or treated as unparsed text, not interpreted.
- Tombstones do not wipe bytes; `memory_read` still returns them by exact id. Redaction of content requires manual file removal.
- `memory_append` slug derivation only keeps ASCII letters/digits; non-Latin titles need an explicit `slug` if a readable suffix is desired, otherwise `-note` is used. Timestamp in ids is server local time; `created` is UTC.
- Search is lexical BM25 only; no semantic recall, stemming, synonyms or fuzzy spelling. Han indexing is character-bigram/unigram, not linguistic segmentation. Kana/Hangul runs are whole-word tokens. Snippets are plain-text windows and may cut Markdown formatting.
- The 16 KiB snapshot threshold is a warning, not a hard cap. Nothing prevents a determined curator from writing a 60 KB snapshot; the tool only refuses to stay silent about it.
- Locking targets a local filesystem. Cross-host shared filesystem use relies on wall-clock lease expiry and is not recommended for v0.2.
- There is no persistent search index. Every search re-reads and tokenizes the requested layers. In two synthetic local benchmark runs (1,056 notes + 13 snapshots, about 3 MB, Node 24 on Windows) a cold search took roughly 0.27–0.75 s depending on run and machine load; `memory_list` of the 13 snapshots took 3–7 ms, a state read 1–2 ms, and an append or snapshot write 13–28 ms. For a few-megabyte library that is acceptable for interactive tool calls; much larger libraries would need a cache or index, which v0.2 deliberately does not attempt.
- `audit.jsonl` is an append-only trail, not tamper-evident; a writer can edit it directly. Audit failure after a successful main write is reported as an error even though the main write may persist.
- No Windows-specific ACL or antivirus exclusion handling. Defensive runtime input validation is implemented but no third-party security audit has been performed on this v0.2 code.
