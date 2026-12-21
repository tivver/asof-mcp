# field-notes — a sanitized real-world memory

**English** | [简体中文](README.zh-CN.md)

This directory is a ready-to-run asof-mcp memory root. It is **not** a fictional toy dataset and it is **not** the author's live memory either: it is a small slice of a real, long-running assistant memory that was exported into the asof format and then redacted.

## What was here before

The source system was a personal assistant that had kept several hundred Markdown notes over months. It learned the hard way that:

- "the live snapshot is already at 1.15" can cease to be true within six hours (see the two weighting notes);
- an append-only log does not stop growing just because it is split from snapshots;
- an empty template shown after a read failure can cost you the real file;
- a PowerShell script can run, exit "successfully", and do the wrong thing because a rewrite tool silently dropped three bytes.

`state/memory-system.md` and `state/script-encoding.md` are concise snapshots of what those months of incidents settled on. Twelve notes under `notes/` preserve the incidents themselves, written when they happened. Most were translated to English; the newest one is kept in Chinese so the example also exercises Han bigram search. Titles, wording and structure were rewritten during redaction; the technical findings and where possible the measurements were kept.

## Redaction scope and residual risk

This is a redacted, rewritten export — **not an anonymity guarantee**.

**Removed or rewritten**

- Personal names, handles and persona details; machine names, user names and account names; hostnames, absolute directories and file-system paths; session ids; service endpoints and credentials.
- Third-party account names, private project names and topics, health and schedule information, and internal tool or plugin names that only make sense inside the original setup.
- Private domain labels were replaced with neutral technical domains (`memory-system`, `script-encoding`); the experiment's named query topics were reduced to generic status/fact categories. Most text was translated into English and all of it was edited for public reading; the newest note stays in Chinese.

**Deliberately retained**

- **Event dates and times.** The timestamps in ids, `created` and `verified_at` are the original wall-clock dates (to the second where the source had them). They are kept because ordering, recency decay and the "newer note supersedes older one" lesson depend on real chronology. They are not invented or shifted.
- **Concrete engineering numbers.** Sizes, ratios, counts and thresholds (for example the 10 KB vs 60 KB observation, note counts, snapshot counts and limit values) are kept close to the source because they are the evidence. A few units and wording were normalized for readability.
- **Failure symptoms and fix patterns**, with names and locations of the private systems stripped out.

Generic example paths such as `C:\scripts\scheduled-job.ps1` are invented. The demo is frozen at its v0.1.0 content; later edits to this README do not rewrite the notes or snapshots.

**Combination risk**

No direct identifier remains, but removal is not the same as mathematical anonymization. A distinctive *combination* of dates, measurements, incident sequence and technical setup could still be recognized by someone already familiar with the source system, even when every individual field looks harmless. Treat this as a sanitized real-world case study, not as k-anonymous data. When exporting your own memory, review tuples of fields rather than one field at a time, and consider coarsening timestamps or numeric values — or replacing incidents with synthetic equivalents — wherever the exact value is not needed for the lesson.

If you fork asof-mcp for your own memory, do not copy the numbers as configuration. Copy the habit: verify against your own library and write down the date you verified it.

## What is inside

```text
examples/field-notes/
├── core.md                         # short cross-domain rules (about 1.1 KB, under the 3000-character limit)
├── state/
│   ├── memory-system.md            # current architecture and hard-won invariants
│   └── script-encoding.md          # Windows PowerShell encoding rule and repair recipe
└── notes/                          # 12 append-only notes, Nov 16 – Dec 21 2026
```

| Note | What it records |
|---|---|
| `20261128-215417-two-layer-architecture` | Why logs and snapshots were split, plus a 100-note dry run |
| `20261129-103219-two-layer-rollout` | What went live, tombstone policy, what layering does *not* solve |
| `20261129-103222-snapshot-weight-experiment` | Isolated ranking experiment; 1.3 was the knee at four snapshots |
| `20261129-165740-weight-raised` | Re-test at ten snapshots; decision to raise to 1.5; explicitly supersedes the earlier status |
| `20261129-171818-zero-snapshots-swallowed-error` | Ten files on disk, "0 snapshots" in context: a swallowed `ReferenceError` |
| `20261116-004837-tags-bare-keywords` | A leading `#` in stored tags made notes silently invisible to a filter |
| `20261117-224843-core-limit-silent-zone` | Write warning at 6000, injection cut at 3000: the silent zone between them |
| `20261201-211146-ps1-bom-stripped` | A rewrite tool dropped the UTF-8 BOM; PowerShell 5.1 mis-decodes silently |
| `20261216-095036-freeze-index-per-session` | Freezing the injected index per session to protect the prompt prefix |
| `20261218-165323-read-errors-not-swallowed` | Audit P0: a read error could fall back to an empty template and overwrite core rules |
| `20261218-165323-tombstone-before-index` | Audit P0: write and verify the tombstone before touching any derived index |
| `20261221-183952-snapshot-bloat-60kb` | Engineering sessions wrote a 60 KB snapshot while curated domains stayed near 10 KB |

## Try it

From the repository root, after `npm install && npm run build`:

```bash
# Worker view: read-only tools plus memory_append
node dist/cli.js --root examples/field-notes --mode worker

# A quick one-shot search through the API instead of an MCP client
node --input-type=module -e "
import { MemoryStore } from './dist/index.js';
const store = new MemoryStore({ root: 'examples/field-notes' });
console.log(JSON.stringify((await store.memorySearch({ query: '快照膨胀' })).results, null, 2));
"
```

Point your MCP client at the same `--root` with the role you want. Do not run `memory_append` or `state_write` against the example if you intend to send a patch: copy it somewhere writable first, or `git checkout` the directory afterwards.

## A note on dates and weights

The notes are historical and some of their status lines are deliberately outdated: the 1.15 "still unchanged" statement was superseded the same day, and the single global weight was later split per role. The snapshot is what current truth looks like after reading both. That is exactly the split this server exists to preserve.
