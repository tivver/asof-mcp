---
id: 20261128-215417-two-layer-architecture
title: Two-layer memory design finalized
tags: memory-architecture, snapshots, append-only-log, design
created: 2026-11-28T13:54:17.000Z
deleted: false
---

Design session outcome: memory moves from one mixed store to an explicit separation between **what happened** and **what is true as of now**. The contract was finalized this evening; implementation follows in the next note.

## Agreed contract

- **Log layer** (`notes/`): append-only. No edits, no moves, no deletion for staleness. The intake question for a new note: "Would a future session regret not having this?"
- **Snapshot layer** (`state/`): one concise file per domain describing what is true now. Acceptance test is single and strict: a fresh session can pick up the work from the snapshot without digging through history.
- **Retrieval boundary**: default to snapshots for current state; go to the log when explicitly tracing a decision or debugging a pitfall.
- **Overwrite key = domain + object + purpose.** Conclusions about the same object for different purposes coexist instead of overwriting each other.
- Cite sources by short note id. Full ids and long provenance clutter a snapshot; the id is enough to find the original.

## 100-note dry run

- About 113,900 characters of log compressed into 7 snapshots totaling about 12,900 characters: roughly 7.4 to 1. 81 notes contributed a current fact; 19 stayed only in the log.
- Writing the snapshots exposed three contradictions that no single note contained. That is a feature: materializing current truth forces reconciliation.
- **Tags are not suitable primary keys.** The 100 notes carried 381 tags, 280 of which appeared only once. Keyword classification put 521 of 608 replays into more than one domain. Domain assignment needs judgement and must be written down with its sources.

## Follow-ups identified

- Every reader that scans `notes/` must honor the existing `deleted: true` tombstone flag.
- Search needs to merge both layers and boost snapshot hits; weighting is an open question to measure, not guess.
- Tombstones, moving old files out, and using file mtime as activity are three different semantics for "gone". Pick one; mtime already proved unreliable.
