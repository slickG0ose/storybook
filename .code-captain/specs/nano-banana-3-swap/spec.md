# Draw new books with Nano Banana 3

> Status: Done
> Last updated: 2026-12-25
> Backlog: none. Follows the character consistency audit, [PR #262](https://github.com/slickG0ose/storybook/pull/262)

## Problem

Characters change between pictures. In the Dec 25 model test (`server/scripts/image-bakeoff.ts`, two seed books, one try per picture, judged by eye) today's model, FLUX Kontext, put Fox in Mouse's life vest, left Rabbit out of a page, drew Maya instead of Bolt, and pasted floating Maya heads into a page after a portrait edit. Nano Banana 3 kept every character recognisable on every page and carried the scarf edit through cleanly.

## Constraints

- **Paid-model swap (CLAUDE.md guardrail): confirmed.** Nick, 2026-12-25: "yes I agree nano banana-3 is much better. lets switch it up".
- ADR-013: a book keeps the model that drew it. Changing the default must not change existing books.
- ADR-037: seed art stays pinned to Flux and is not redrawn.
- No new vendor, key or dependency. The model runs on Fal with the existing `FAL_KEY`.

## Proposed shape

The default Fal pin for a book with no art becomes `google/nano-banana-3/edit`. The pin's model now also picks the model for calls with reference images. A Nano Banana 3 pin sends those to `google/nano-banana-3/edit`. Any other Fal pin keeps using Kontext, exactly as today.

Calls with **no** reference images (a character's first portrait) stay on `fal-ai/flux-pro/v1.1` under both pins. That is the combination the test measured, and the edit endpoint is built around input images.

`DEFAULT_MODEL.fal` has two jobs today: the default for new books, and the guess for old books with art but no pin. These must split. Old art was drawn with Flux, so the guess stays Flux.

Nano Banana 3 books may send up to 10 references (the test used 5). Kontext books keep the cap of 3.

### Schema / contract changes

None. `Book.image_model` is already a free string.

### Data flow

Create a book → portraits (Flux Pro 1.1, no references) → first portrait pins the book to Nano Banana 3 → cover, pages, and edits with feedback (Nano Banana 3, portraits and cover as references).

### Cost

Fal bills this model by token. Its own sample call costs $0.041 with 1,120 output image tokens; the page does not say what an input image costs. **Meter at 6¢ per image**, rounded up to leave room for references. The first portrait on a Nano Banana 3 book is also metered at 6¢ although Flux costs 4¢: over-counting is the safe direction. **Measured 2026-12-25** on one real book (6 Nano Banana 3 pictures, 1 to 3 references): Fal's billable-units header read 0.047 to 0.065, average 0.053. Read as dollars, 6¢ covers the average, though one picture was 6.5¢. Confirm against the Fal dashboard.

Production caps ($5 a day per tester, $100 a month, `render.yaml`) stay as they are. A large book (6 cast, cover, 15 pages) meters at about $1.32, up from 88¢.

### Files likely touched

- `server/src/services/imagePin.ts`: new default, separate legacy default
- `server/src/services/providers/fal.ts`: Nano Banana 3 branch
- `server/src/services/illustrations.ts`: reference cap per pin
- `server/src/services/spend.ts`: price by pin
- `server/src/routes/books.ts`, `generate.ts`: pass the pin to pricing and the cap
- `client/src/lib/cost.ts`: price shown to users
- `server/.env.example`, `docs/conventions/server.md`

## Alternatives considered

### Move existing Fal books to Nano Banana 3 as well

**Pros / Cons:** testers' current drafts improve; but a redrawn page would no longer match the rest of its book, which is the bug ADR-013 fixed.
**Why rejected:** a new book gets the new model with no mismatch.

### FLUX 3 Image Edit

**Pros / Cons:** closest match to the main character's portrait; but it duplicated Mouse, gave Fox a shirt, took about twice as long (30s against 16s), and its content checker refused the app's own edit wording on both books.
**Why rejected:** less consistent and less reliable.

## Success criteria

- A new book with portraits calls `google/nano-banana-3/edit` for its cover, pages and portrait edits.
- A book pinned to `fal-ai/flux-pro/v1.1` sends byte-identical requests to today.
- The quota check and the usage record charge the same 6¢.
- One real book drawn locally end to end looks right (about 40¢, needs Nick's go-ahead).

## Out of scope

- Redrawing seed art, or offering "redraw this book on the new model".
- The `$0.04` strings in `BookDetail.tsx`: open [PR #261](https://github.com/slickG0ose/storybook/pull/261) removes them.
- First portraits on Nano Banana 3.

## Risks & cross-cutting concerns

| Risk | Mitigation |
|---|---|
| Real price is above 6¢ | Compare with the Fal dashboard; one constant to change |
| Old unpinned books get treated as Nano Banana 3 | Legacy default stays Flux, with a test |
| Slower pictures (16s average, 31s worst, against 8s) | Under the 120s timeout; client already estimates 20s per picture |
| Need to roll back | Set `FAL_IMAGE_MODEL=fal-ai/flux-pro/v1.1`; new books return to Flux and Kontext |
| Fal states no reference limit for this model | Cap at 10; the test proved 5 |

## ADR-worthy decisions

- [x] ADR-041: Nano Banana 3 is the default for new books; the pin now also picks the reference model (amends ADR-007 decision 4 and ADR-013 decision 8)
