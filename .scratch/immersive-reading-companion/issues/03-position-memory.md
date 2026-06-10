# 03 — Position memory per Document

Status: ready-for-agent
Type: AFK

## Parent

`docs/PRD.md`

## What to build

Remember the reader's last Position per Document so reopening resumes where they left off. Stored locally (the app is local-first; no account).

## Acceptance criteria

- [ ] Closing and reopening the same Document returns the reader to their last Position
- [ ] Position is tracked per-Document (different books remember different positions)
- [ ] Storage is local; no login or network required
- [ ] A never-before-opened Document starts at page 1

## Blocked by

- `01-reader-skeleton`
