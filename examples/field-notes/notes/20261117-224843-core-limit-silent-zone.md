---
id: 20261117-224843-core-limit-silent-zone
title: Core memory had a silent zone between the write warning and the injection limit
tags: limits, core-memory, silent-failure
created: 2026-11-17T14:48:43.000Z
deleted: false
---

## Background

The always-injected core memory file was 2,992 characters, one hair under the injector's hard limit of 3,000, where it would be cut. The write tool only warned at 6,000 — and its message said "KB" while actually counting characters. Between 3,000 and 6,000 was a **silent zone**: the write succeeded, the file stored the whole text, the receipt said success, and the injector quietly cut everything past 3,000 before the model saw it.

## Change

- One constant, `CORE_INJECT_LIMIT = 3000`, now feeds both the injector's cut-off and the writer's check. The unit is explicitly Unicode characters.
- Writing past the limit reports exactly how many characters over the limit the document is and that the excess will not reach the model. The receipt unit was corrected from bytes to characters.
- The core file itself was slimmed from 2,992 to 1,830 characters by moving operational detail into separate referenced documents and leaving rules and pointers behind.

## Rules

- A limit enforced at read time must be enforced, loudly, at write time, with the same number and the same unit. Silent truncation makes the stored file and the visible state disagree.
- Characters are not bytes. CJK text and emoji differ sharply; every limit must state its unit.
- The later open-source server makes the rule stricter: an over-limit core write is rejected outright and the previous file is left untouched.
