# Draw new books with Nano Banana 3 — task plan

> Spec: [spec.md](spec.md)
> Status: Done
> Last updated: 2026-12-25

## Overview

Four tasks on the PR #262 branch, in order. Tasks 1 and 2 land in one commit so the new model is never metered at the old price.

## Cross-cutting constraints

- **Wire-shape:** no response shape changes.
- **Regression boundary:** requests for Flux-pinned and OpenAI-pinned books stay byte-identical.
- **Spend:** `checkQuota` and `recordUsage` get the same pin.
- **Guardrails touched:** paid-model swap, confirmed by Nick on 2026-12-25. No paid calls in tests.

## Tasks

### Task 1 — Default new books to Nano Banana 3 and route by pin

**Status:** Done (2026-12-25)

**Zone:** server
**Depends on:** none
**Parallel-safe with:** none

**Files to add or change:**
- `server/src/services/imagePin.ts` — new default; Flux kept for inferred and model-less pins
- `server/src/services/providers/fal.ts` — Nano Banana 3 branch
- `server/src/services/illustrations.ts` — reference cap by pin
- `server/src/routes/books.ts` — pass the pin to `composeCastReferences`

**Signatures / shapes:**
```ts
export const NANO_BANANA_3 = 'google/nano-banana-3/edit';
export const LEGACY_MODEL: Record<ImageProvider, string>;  // fal: flux-pro/v1.1
export const DEFAULT_MODEL: Record<ImageProvider, string>; // fal: NANO_BANANA_3
export function maxReferenceImages(pin?: ImagePin): number; // 10 or 3
composeCastReferences(styleAnchor, portraits, max?)
// Nano Banana 3 body:
// { prompt, image_urls, aspect_ratio: '1:1', resolution: '1K', output_format: 'png' }
```

**Tests to write:**
- `imagePin.test.ts` — new book gets Nano Banana 3; old art and a null model get Flux; `FAL_IMAGE_MODEL` still overrides
- `illustrations.test.ts` — Nano Banana 3 pin with 1 and 5 references hits its endpoint; with none hits Flux Pro 1.1; Flux pin still hits Kontext; caps of 10 and 3
- Wire-shape assertion required: no

**Done when:** listed tests pass, server `npm test` green, no new TS errors.

### Task 2 — Meter Nano Banana 3 at 6¢

**Status:** Done (2026-12-25)

**Zone:** multi-zone (server, client)
**Depends on:** Task 1
**Parallel-safe with:** none

**Files to add or change:**
- `server/src/services/spend.ts` — price by pin
- `server/src/routes/books.ts`, `server/src/routes/generate.ts` — pass `pin`, not `pin.provider`
- `client/src/lib/cost.ts` — `PER_IMAGE_COST_USD = 0.06`

**Signatures / shapes:**
```ts
export const NANO_BANANA_3_COST_CENTS = 6;
costCentsFor(kind, image?: ImageProvider | ImagePin, chars?)
```

**Tests to write:**
- `spend.test.ts` — 6¢ for the new pin, 4¢ for Flux, 25¢ for OpenAI
- `books.test.ts` — check and record agree for illustrate, cover and portrait
- Wire-shape assertion required: no

**Done when:** server and client `npm test` green, no new TS errors.

### Task 3 — Docs and one real book

**Status:** Done (2026-12-25)

**Zone:** docs
**Depends on:** Tasks 1 and 2
**Parallel-safe with:** Task 4

**Files to add or change:**
- `docs/conventions/server.md`, `server/.env.example` — new default, 6¢, rollback setting

**Manual verify — USER CONFIRMATION REQUIRED (about 40¢):**
- Create one short book locally with two characters, edit a portrait, redraw a page, then compare the Fal charge with 6¢ per picture.

**Done when:** docs match the code and Nick has seen the book.

### Task 4 — Pre-merge follow-ups

**Status:** Done (2026-12-25)

**Zone:** docs (harness) · **Depends on:** none (run last)

Write the ADR for the item in the spec's ADR-worthy list.

**Done when:** `adr-tracking-check nano-banana-3-swap` reports zero orphaned items.

## Sequencing notes

All on `claude/project-thread-3gy0h3`, so PR #262 ships the consistency fixes and the model together.

## Open questions

None.
