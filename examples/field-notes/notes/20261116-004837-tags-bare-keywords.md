---
id: 20261116-004837-tags-bare-keywords
title: Stored tags are bare keywords; a leading hash made notes invisible to a filter
tags: incident, frontmatter, tags
created: 2026-11-15T16:48:37.000Z
deleted: false
---

## Observation

Some notes had tags written as `#topic` instead of `topic`. One maintenance consumer split the comma-separated `tags:` line, trimmed whitespace, then tested for membership of `topic`. Since `#topic` is not `topic`, those notes were silently skipped: no error and no log line. 8 of 440 notes were affected, all written by copying the display format, where the index renders tags with a leading `#`, into storage.

## Fix and rule

- **Storage format is bare keywords without `#`.** The leading hash is presentation, not data. Writers strip leading `#`, trim and deduplicate (case-insensitively). The writer tool now normalizes instead of trusting callers.
- The reader was also made tolerant (`TrimStart('#')`) so already-written notes work.
- Old notes were not rewritten merely to clean their tags: modifying a file updates its mtime, and that system used mtime for recency windows. A tolerant reader was the cheaper, safer fix.

## Lesson

Normalize at the write boundary and again at the read boundary when cheap. A filter that silently treats a formatting mismatch as "not a member" is worse than an error. Display format is not a storage contract.
