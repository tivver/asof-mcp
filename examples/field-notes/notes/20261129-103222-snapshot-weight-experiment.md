---
id: 20261129-103222-snapshot-weight-experiment
title: Snapshot weighting experiment finds a knee at 1.3
tags: retrieval, weights, experiment
created: 2026-11-29T02:32:22.000Z
deleted: false
---

After two-layer search went live, a reviewer noticed a snapshot answer ranking second behind an older log entry. Before changing production, the snapshot multiplier was measured in isolation.

## Method

A full copy of the real library (663 notes plus 4 snapshots) went into a temporary directory. 13 queries were run at multipliers 1.0, 1.15, 1.3, 1.5 and 2.0. Queries were split into two kinds:

- **status-type**: asking what is true now; a snapshot should win.
- **fact-type**: asking for a specific past event or measurement; the log entry is the right answer and a snapshot mentioning it is at best a summary.

The measured value was the rank of the first snapshot hit.

## Results

- At 1.0–1.15, status-type queries often had no snapshot near the top; some first appeared at rank 6.
- **1.3 was the knee with 4 snapshots.** Status-type queries moved into the top two, while most fact-type queries still had their log entry first.
- **1.5 was the dividing line**: status-type queries reached rank 1 while fact-type queries still kept a log note at rank 1.
- **2.0 had small marginal gain.** It mainly moved a few rank-2 results to rank 1.
- No multiplier pushed log answers out entirely. The failure mode of a high weight is not "logs disappear"; it is snapshot entries taking slots in fact-type queries.
- Four fact-type queries had no snapshot hit at any weight. That is a coverage gap, not a weighting problem.

## Status

Experiment only. Production remains at 1.15 pending a decision; the numbers above are for 4 snapshots and must be re-tested when the snapshot set grows.
