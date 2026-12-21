---
id: 20261129-103219-two-layer-rollout
title: Two-layer memory goes live
tags: rollout, memory-architecture, tombstones, retrieval
created: 2026-11-29T02:32:19.000Z
deleted: false
---

The log/snapshot split is now live. The existing live library (663 notes including 9 tombstones) was left untouched during rollout.

## Landed

- **Log layer** `notes/`: append-only, frontmatter fields fixed as `id`, `title`, `tags`, `created`, `updated`, `deleted`.
- **Snapshot layer** `state/`: each file declares its layer, domain, status, verification time and source note ids. The filename is the domain, the stable id is `state-<domain>`.
- **Search** reads both layers in one query. Snapshot hits are marked as state and weighted; the weight is still the conservative starting value 1.15 pending measurement.
- **Read** accepts a snapshot id as well as a note id.
- **Injection** lists snapshot titles and verification dates instead of a rolling list of recent notes.

## Review findings

- `deleted: true` must be filtered by *every* reader of the notes directory. Several maintenance scripts had been written before tombstones existed; they had to be patched during the rollout review or they would count tombstoned notes as live material.
- The injection harness had one check hard-coded to the old section heading; it now accepts both old and new headings.
- One downstream tool allow-list still contained the delete tool by default; it was removed from that role.

## Policy decisions

- `memory_delete` is converging on one meaning: **correct a mistake or redact, never mark something "outdated"**. Old conclusions are evidence of how the current state was reached; they stay in the log and are superseded by newer notes or snapshots.
- The two layers address management difficulty (conflicting old and new facts, summaries bloated by play-by-play). They do **not** solve unbounded log growth. Step-by-step process belongs in disposable work directories; notes keep conclusions and readings.
- "Superseded" sections in a snapshot are optional. Write one only when a stale belief is likely to be picked up again; keep only a pointer, not the full old argument.

## Verification

The rollout was tested on isolated copies of the library: search merging, snapshot read, tombstone filtering and injection ordering all passed, and a byte-level check confirmed the live notes were not modified.
