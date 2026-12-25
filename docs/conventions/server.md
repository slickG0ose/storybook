# Server conventions

Stack and patterns under `server/`. The developer agent (HR5) reads this when editing the server zone.

**Stack:** Express 4, TypeScript, Prisma 5 (SQLite), Anthropic SDK, Zod via `@storybook/shared`.

## Layout

```
server/
  prisma/
    schema.prisma          # source of truth for the DB schema
    migrations/            # generated migrations (deploy with db:migrate)
    seed.ts                # Prisma-based canonical seed
    demo-seed.ts           # extra demo content
  src/
    db/
      prisma.ts            # singleton PrismaClient export
      snapshot.ts          # auto-backup dev.db on dev-server boot
      init.ts              # ⚠ legacy JSON-store shim — see "Legacy shim" below
    middleware/
      validate.ts          # Zod request/response validation middleware
    routes/
      admin.ts             # admin CRUD + soft-delete restore + orphan cleanup
      auth.ts              # /register, /login, /logout, /me + getAuthUser helper
      books.ts             # catalog + per-user creation/revision flow
      cart.ts              # session-scoped cart
      generate.ts          # Claude story generation
      hero.ts              # GET /api/hero/pool — public hero-rotation frames (no auth, on purpose)
      orders.ts            # checkout flow
      uploads.ts           # style-reference upload; bytes go through getUploadStorage() (signed on the way out)
      test.ts              # E2E helpers, mounted only when NODE_ENV !== 'production'
    services/
      illustrations.ts     # illustration generation + versioning
    types.ts               # thin re-exports from @storybook/shared + server-only DB shapes
    index.ts               # Express bootstrap
    loadEnv.ts             # MUST be imported first — populates DATABASE_URL
```

## Database — Prisma over SQLite

- **All persistence goes through Prisma.** Import the singleton from `server/src/db/prisma.ts`:
  ```ts
  import prisma from '../db/prisma';
  const books = await prisma.book.findMany({ where: { deleted_at: null } });
  ```
- The schema lives in `server/prisma/schema.prisma`. SQLite file is `server/prisma/dev.db` (gitignored).
- **Soft-delete pattern.** `User` and `Book` have a `deleted_at: DateTime?` column. Default queries always filter `deleted_at: null`. Admin restore flows set it back to `null`.
- **Migrations.** Add a column / model in `schema.prisma`, then `cd server && npm run db:migrate -- --name <kebab-case-description>`. Prisma generates a timestamped folder under `migrations/`.
- **Never edit a committed migration.** Add a new one to fix forward — committed migrations have already run on other machines.

### Legacy shim — `server/src/db/init.ts`

The file exports `getStore` / `resetStore` / `save` / `initDb`. These were the original JSON-store API and **are no longer used by routes** (every handler in `routes/*.ts` uses Prisma). The functions remain for any in-tree consumers that haven't migrated yet. Treat them as deprecated:

- **Do not** add new code that calls them.
- The canonical seed is `server/prisma/seed.ts` (Prisma), not the seed inside `init.ts`.
- A future cleanup will remove `init.ts` entirely.

## Wire shapes — Zod schemas in `@storybook/shared` (OPS.3, ADR-003)

Per-route request and response shapes are Zod schemas in the source-only workspace package `shared/src/{books,cart,orders,admin,hero,test}.ts`. Both client and server import inferred TypeScript types from the same schemas via `@storybook/shared`. **Never declare a wire shape in `server/src/types.ts`** — re-export from shared and add only server-internal DB-row / auth shapes there.

A literal field in a response schema can be a **deliberate discriminator, not decoration**: `HeroFrameSchema` in `shared/src/hero.ts` carries `source: z.literal('pool')` so that a future personalised frame (`source: 'personal'`, a different schema) cannot be emitted from the pool route without `validate()` failing loudly in dev. Do not "simplify" a single-valued literal away — check what it is guarding first.

### `validate()` middleware (`server/src/middleware/validate.ts`)

Wraps a route with Zod-backed request + response validation:

```ts
import { validate } from '../middleware/validate';
import { OrderCreateRequestSchema, OrderCreateResponseSchema } from '@storybook/shared';

router.post(
  '/',
  validate({ request: OrderCreateRequestSchema, response: OrderCreateResponseSchema }),
  async (req, res) => { /* req.body is now typed + validated */ },
);
```

- Request fails validation → **400** with `{ error: 'Invalid request body: ...' }`.
- Response fails validation:
  - **dev** (`NODE_ENV !== 'production'`): loud — `console.error` + return a 500 envelope so the test fails.
  - **prod**: soft — `console.warn` + serve the body anyway, so a wire-shape drift on deploy doesn't 500 every user.
- Response validation runs only on 2xx; error envelopes (4xx/5xx) have their own shape and pass through.

### Middleware order rule (load-bearing)

For any protected route:

```
requireAuth | adminGate  →  validate()  →  handler
```

Auth runs **first** so 401/403 wins over 400. If `validate()` ran first, an unauthenticated request with a bad body would return 400 (leaking validation details) instead of 401. Adding a new protected route? Mount the auth check before `validate()`.

### Published books are immutable (#20, "withdraw to edit")

A `Book` may be mutated only while `status === 'draft'`. Every content-mutating book route uses
the shared gate in `server/src/lib/availability.ts` instead of writing its own check:

```ts
if (book.created_by !== user.id) return res.status(404).json({ error: 'Book not found.' });
if (!isEditable(book)) return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
```

- **Ownership first, then status — always.** A non-owner gets **404**, never 403; a 403 would
  confirm to a stranger that someone else's book exists and is published. The order of those two
  lines is an information-leak decision, not a style choice.
- `isEditable` **fails closed** — anything that is not exactly `'draft'` is immutable, so a
  future status value cannot silently reopen editing.
- It is a **handler-body check, not middleware**, so the order rule above is unchanged. On a paid
  route it must be the first statement in the body, before any provider call and before
  `recordUsage`, so a 403 costs nothing.
- The shopper-facing sibling is `AVAILABLE_BOOK_WHERE` (`{ deleted_at: null, status: 'published' }`),
  a Prisma `where` fragment shared by cart display, the add-item lookup, and checkout so all
  three agree on what is purchasable. New availability conditions go there, not inline in one
  route.

Editing a published book means withdrawing it (`PUT /api/books/:id/unpublish`) and republishing.
Reasoning, rejected alternatives, and accepted costs:
`.code-captain/specs/edit-published-books/spec.md`.

## Auth — Bearer tokens (not "no auth")

- **`Authorization: Bearer <uuid>`** header on every authed request.
- Token is regenerated on every login (server-side rotation). Logout clears it.
- **Absolute 30-day expiry**, not sliding: `User.token_expires_at` is set at login/register and never extended. Helpers live in `server/src/lib/authToken.ts` (`issueToken`, `hashToken`, `resolveTokenTtlDays`).
- **`TOKEN_TTL_DAYS`** sets the lifetime, read at call time. Integer 1 to 90 only; anything else falls back to 30 with one warning per process (the variable name, not the value).

  | `TOKEN_TTL_DAYS` | Effective days |
  |---|---|
  | unset or blank | 30, silent |
  | integer 1 to 90 | that value |
  | `0`, `91+`, negative, decimal, non-numeric | 30, one warning |

- **Hashed at rest:** `User.token` holds `sha256(token)` (hex); the raw UUID is returned to the client once and never stored. `getAuthUser` hashes the presented bearer before lookup.
- **One 401 for every dead token:** expired, rotated, logged out, tombstoned and never-valid all return `getAuthUser` `null`, so the same `401`. No separate "expired" response.
- **Admin restore** (`PUT /api/admin/users/:id/restore`) clears `token` and `token_expires_at`, so restoring never resurrects an old session.
- Reasoning: `.code-captain/specs/auth-token-expiry/spec.md`.
- Passwords stored as `salt:sha256(salt+password)` in `User.password_hash`.
- `getAuthUser(req)` (exported from `routes/auth.ts`) returns the user row or `null`.
- `requireAdmin(req)` returns the user row only if `user.role === 'admin'`, else `null`.
- **Soft-deleted users** (`deleted_at` non-null) cannot log in and their tokens stop authenticating. Rows persist so admins can restore later.

### Routes

The auth routes, plus any route elsewhere whose auth requirement is itself load-bearing:

| Method | Path | Auth | Purpose |
|---|---|---|---|
| POST | `/api/auth/register` | none | Create account |
| POST | `/api/auth/login` | none | Returns token |
| POST | `/api/auth/logout` | bearer | Clears server-side token |
| GET | `/api/auth/me` | bearer | Echoes the authed user |
| GET | `/api/hero/pool` | **none — and must stay none** | Hero-rotation pool frames. Public, read-only, `Cache-Control: public, max-age=300`. Never reads the authenticated user. |
| GET | `/api/narration/voices` | none | Generated-voice catalog plus `available` (`isNarrationConfigured()`). Public, no user data. |
| GET | `/api/books/:id/narration` | none (`getAuthUser` for draft visibility only, same as `GET /api/books/:id`) | Cached narration clip or `{ status: 'missing' }`. **Never calls fal and never touches spend** — asserted in `routes/__tests__/narration.test.ts`. |
| POST | `/api/books/:id/narration` | `requireAuth → spendGate('narration') → validate` | Generates one slot's narration, billed (char-priced) to the requester. Body is `.strict()` `{ voiceId, slot }` — no text field; the server derives it. 404 not visible / nothing to read, 501 not configured, 502 upstream failed (nothing charged). |
| PUT | `/api/admin/books/:id/hero-eligible` | `adminGate` | Toggles the editorial `Book.is_hero_eligible` flag. Returns `hero_frames_available`. |
| POST | `/api/feedback` | bearer (`requireAuth`), then `rateLimit` 10 / 10 min per user | Tester feedback report. `user_id` comes from the token only, never the body. |
| GET | `/api/admin/feedback` | `adminGate` | Feedback triage list, newest first, capped at 200. Optional `?status=` / `?user_id=` filters, parsed in the handler (bad value → 400). |
| PATCH | `/api/admin/feedback/:id` | `adminGate` | Moves a report between `new` / `triaged` / `done`. Returns the full `AdminFeedbackItem`. |

`GET /api/hero/pool` has **no auth middleware on purpose**, and adding an optional auth
read is the one change that must not be made casually: the pool is a published list, so
the response is byte-identical signed-out, as a normal user, and as an admin. That is
asserted directly in `server/src/routes/__tests__/hero.test.ts`, and it is the tripwire on
the moment "what the catalog promotes" and "what this person's account contains" become
one code path. `PUT /api/admin/books/:id/hero-eligible` is the matching seam on the write
side: it sets editorial eligibility only and deliberately never writes `hero_consent_at`,
because an admin flagging a book is not the book's owner consenting to promotional
display. No API writes that column at all. See
`.code-captain/specs/hero-rotation/spec.md` §"The consent seam".

## Claude API integration

- Model: `claude-sonnet-4-6` (set per call in `routes/generate.ts` and `services/illustrations.ts`).
- Use the official SDK (`@anthropic-ai/sdk`). Initialize a client per route module — no global singleton.
- Structured output: request JSON via the schema-shaped system prompt, parse with `JSON.parse`, validate the parsed object before persisting.
- **Always confirm with the user** before swapping the Claude model or upgrading the SDK major version (CLAUDE.md guardrail).

## Image generation — `IMAGE_PROVIDER` is only the default for books with no art

`IMAGE_PROVIDER` (`'openai' | 'fal'`, default `'fal'`) selects the image provider — but **only
for a book that has never been illustrated**. Once a book has art, the provider and base model
that produced it are pinned on the row (`Book.image_provider` / `Book.image_model`) and that pin
wins forever. This is a partial supersession of ADR-006 decision 2.

Why: re-rolling a page used to silently adopt today's default, so a book drawn on `gpt-image-1`
in May came back as glossy Flux Pro digital painting in August — same prompt, same
`style_descriptor`, different model. Flipping `IMAGE_PROVIDER` today will **not** change how an
existing book re-rolls, and that is the point.

- **The single choke point is `server/src/services/imagePin.ts`.** Routes call
  `resolveAndPinImagePin(book)` and thread the result: `{ pin }` into the generate functions,
  and `pin` itself into **both** `checkQuota` and `recordUsage`. Passing it to one and not the
  other lets the price difference escape the ceilings.
- **The pin is written lazily**, on the first successful image write (`generate.ts`), never at
  row-create time — it records art that exists, not an intention.
- **An unpinned legacy book is inferred, then backfilled**: earliest page-slot
  `IllustrationVersion.created_at` → oldest `page-*.png` mtime → current env default, against
  `PROVIDER_CUTOVER_AT = 2026-06-05` (the merge date of #60, which made Fal the default).
- **A pinned-but-unconfigured provider returns 409, never a silent fallback.** Keep the two
  failure modes distinct: **501** = no image provider is configured at all; **409** = this book
  needs a provider this server has no key for, while another one is configured. Falling back to
  the default re-creates the original bug, on exactly the books most vulnerable to it.
- **New books are drawn with Nano Banana 3** (`google/nano-banana-3/edit` on Fal), which takes up
  to 10 reference images. Calls with no references (a character's first portrait) use Flux Pro
  1.1. Books pinned to Flux keep using Kontext, capped at 3 references. `DEFAULT_MODEL` is for
  books with no art; `LEGACY_MODEL` is what an old book without a recorded model was drawn with.
  To roll new books back, set `FAL_IMAGE_MODEL=fal-ai/flux-pro/v1.1`.
- **Cost follows the pin.** `costCentsFor(kind, pin)` charges an openai-pinned image
  25¢ (`OPENAI_IMAGE_COST_CENTS`), a Nano Banana 3 book 6¢ (`NANO_BANANA_3_COST_CENTS`) and a
  Flux book 4¢. `spendGate(kind)` still reserves at the default rate — it runs before the book is
  loaded — so the handler's per-call `checkQuota(..., pin)` is the real gate.

## Cross-cutting server setup (`server/src/index.ts`)

- **`loadEnv.ts` MUST be imported before anything else.** It populates `process.env.DATABASE_URL` before the Prisma client instantiates. Re-ordering imports breaks this — keep `import './loadEnv'` as the first line.
- **`process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'`** is set unconditionally — required for the corporate proxy's self-signed cert. The test global setup mirrors this.
- **CORS:** allowlisted via `CORS_ORIGIN`, parsed by `server/src/lib/cors.ts` (`corsPolicy`). Comma-separated, lowercased, trailing slashes stripped. Unset in non-prod allows any origin (Vite on :5173, Playwright, curl); unset in production warns loudly but **stays permissive on purpose** — a drifted env var must not take a live service offline. Bearer-token auth means this was never the classic cross-site-request hole; what it closes is any page on the web scripting the API from a victim's browser and reading the response.
- **Body limit:** 10 MB (`app.use(express.json({ limit: '10mb' }))`). AI-generated content + illustrations can be large.
- **Media (`/illustrations/*`, `/uploads/*`) is signed, not static.** Both roots are mounted by `mountMedia()` in `middleware/media.ts` (rate limit, signature gate, disk, presign redirect), and the bytes live behind the storage seam ([data.md §Illustration storage](data.md#illustration-storage)). Every JSON response under `/api` passes through `signMediaResponses`, the single outbound choke point, which signs `illustration_url`, `cover_url`, `portrait_url`, `style_reference_url` and `url` values on a copy of the body. **Do not sign in a route.** A new route that returns a media URL under one of those keys is covered for free; under any other key it is **not**, so use one of the five or add the key to `SIGNED_KEYS` with a test. **Inbound rule:** any new write path that accepts a media URL from the client must store `mediaPath(url)` (from `@storybook/shared`), never the raw value, because the client holds signed URLs. Today that is `PUT /api/books/:id/illustrations/:n/revert` and `POST /api/generate` (`styleReferenceUrl`). Media keys are immutable: write a new key, never overwrite one. Rollout is incomplete: production runs `enforce` (Task 9) but the bucket is still public-read until the owner disallows `r2.dev` (Task 11, spec `signed-media-urls` stage 5), so already-leaked `r2.dev` URLs keep working until then.
- **Hero frames:** `/hero/*` is plain `express.static` from `server/public/hero/`: hand-derived, byte-budgeted hero-rotation frames, committed and public on purpose, never signed. See `server/public/hero/README.md`.
- **`/api/_test`** is mounted **only** when `NODE_ENV !== 'production'`. Handlers themselves also re-check the env to belt-and-suspender.
- **Auto-snapshot on boot:** `snapshotDb()` copies `dev.db` to `.backups/dev-{timestamp}.db` on every `npm run dev`. 7-day retention. No-op on first run before any DB exists.

## Spend gates

AI calls cost real money, so every paid operation is metered and capped. Code lives in [server/src/services/spend.ts](../../server/src/services/spend.ts); the Express middleware is [server/src/middleware/spendGate.ts](../../server/src/middleware/spendGate.ts) (`spendGate(kind)`, mounted per route).

- **Per-call cost** is a fixed table, not a measured value: `COST_CENTS = { story: 6, illustration: 4, cover: 4, style_reference: 2, narration: 1 }`. Update it when model pricing moves — a stale figure makes the caps silently wrong. `narration` is char-priced: `costCentsFor('narration', undefined, chars)` charges `ceil(chars × NARRATION_CENTS_PER_1K_CHARS / 1000)` per slot (cover, each page, end) (2¢ per 1K chars) with `COST_CENTS.narration` as the 1¢ floor that `spendGate('narration')` reserves.
- **Two windows, both UTC:** a per-user daily cap and a global monthly ceiling.
- `checkQuota()` decides; `recordUsage()` writes the `UsageLog` row. A route must call both — gating without recording lets spend run away.
- **Every paid route also carries `rateLimit(PAID_RATE_LIMITS.<kind>)`** ([server/src/middleware/rateLimit.ts](../../server/src/middleware/rateLimit.ts)), mounted after `requireAuth` and before `spendGate`. The quota is read on arrival and written after the model call returns, so without a request-rate ceiling a burst of parallel requests all passes the gate together. A new paid route needs both.

| Env var | Default | Meaning |
|---------|---------|---------|
| `QUOTA_DAILY_PER_USER_CENTS` | `50` | Per-user, per-UTC-day ceiling |
| `QUOTA_MONTHLY_GLOBAL_CENTS` | `2000` | Global, per-UTC-month ceiling |
| `QUOTA_ADMIN_BYPASS` | `true` | Admins may exceed the **daily** cap. Never applies to the monthly ceiling — nobody bypasses that. |

A malformed limit falls back to the default rather than to `Infinity`, so a typo can't disable the gate.

## Registration allowlist and admin bootstrap

Two independent env vars, both read at server start, and it is worth keeping them straight: `ALLOWLIST_BOOTSTRAP_EMAILS` decides **who may create an account**, `ADMIN_BOOTSTRAP_EMAILS` decides **which existing accounts hold `role: 'admin'`**. Being promotable does not imply being allowed to register — a listed admin still needs an allowlist entry to sign up in the first place.

### Registration allowlist

Registration is **closed by default**. An address must be on the `AllowedEmail` table before `POST /api/auth/register` will accept it. Code: [server/src/services/allowlist.ts](../../server/src/services/allowlist.ts).

- Admin endpoints in [server/src/routes/admin.ts](../../server/src/routes/admin.ts): `GET /api/admin/allowlist`, `POST /api/admin/allowlist`, `DELETE /api/admin/allowlist/:email`.
- `bootstrapAllowlist()` runs once at server start and seeds from `ALLOWLIST_BOOTSTRAP_EMAILS` (comma-separated) **only while the table is empty**, so a fresh deploy isn't locked out of its own signup. It no-ops afterwards, and a failure is logged rather than fatal. Practical consequence: seed **every** address you want in that first window — once one row exists the var is inert forever, and later additions go through the admin UI.
- `AllowedEmail.email` is normalised (trim + lowercase) on both write and check, so casing can't create an allowlist bypass.

### Admin bootstrap

`ADMIN_BOOTSTRAP_EMAILS` (comma-separated) is the source of truth for who is an admin. Code: [server/src/services/adminBootstrap.ts](../../server/src/services/adminBootstrap.ts).

- **Reconciled on every boot, not seeded once.** `bootstrapAllowlist()`'s empty-table guard is unavailable here — the `User` table is never empty once anyone registers. So removing an address **demotes** that admin on the next restart, and an admin promoted by hand (psql, or a local `demo-seed.ts` run) is demoted too. That is the point: revoking admin is an env edit, never a code deploy.
- **Three guards against a fat-fingered edit:** unset or blank is a total no-op; set-but-unparseable (`,,`) is a total no-op plus a warning; demotion writes `role: 'user'` and nothing else — account, books, orders, and token survive.
- Because those guards make "clear the var" inert, reaching **zero admins** takes the literal value `ADMIN_BOOTSTRAP_EMAILS=none`. That is the lever for going live with no standing admin access.
- It **never creates a user** and never holds a password. Order of operations: allowlist the address → they register normally → restart promotes them.
- Leave it **unset** in local `.env`, so the `demo@storybook.local` admin from `db:seed-demo` survives.

### `User.email` normalisation

Normalised (trim + lowercase) on write in `/register` and on lookup in `/register` and `/login`. `backfillUserEmails()` ([server/src/services/emailBackfill.ts](../../server/src/services/emailBackfill.ts)) lowercases legacy rows at boot, electing one row per collision group — live beats tombstone, older `created_at` breaks a tie — and reports the rest rather than merging or deleting.

In Postgres (prod), `User.email` is `citext`, injected by [server/prisma/gen-postgres-schema.mjs](../../server/prisma/gen-postgres-schema.mjs), so the `@unique` index compares case-insensitively and a differently-cased duplicate fails with P2002. SQLite (dev/test) has no citext and stays case-sensitive, relying on `normalizeEmail` alone. That divergence fails safe: a write path that forgets to normalise breaks in tests, not in prod. `normalizeEmail` stays on every write and lookup, because citext preserves stored case. See ADR-029 in [.code-captain/product/decisions.md](../../.code-captain/product/decisions.md).

**Tests must opt an address in explicitly** via the `allowEmail()` helper in `server/src/__tests__/setup.ts`. That is deliberately not a bypass flag — a test that forgets it fails exactly the way a real un-allowlisted signup does.

## When adding a new route

1. **Define the Zod schemas** in `shared/src/<domain>.ts` (request + response).
2. **Add the route handler** in `server/src/routes/<domain>.ts`. Import the schemas; mount `validate({ request, response })` after any auth middleware.
3. **Use Prisma** for persistence — `prisma.<model>.findMany / create / update`. Add `deleted_at: null` to default queries for soft-deletable models.
4. **Mount the router** in `server/src/index.ts`: `app.use('/api/<domain>', <domain>Router)`.
5. **Write a Supertest integration test** in `server/src/routes/__tests__/<domain>.test.ts`. Use `createTestApp()` + `resetDatabase()` from `server/src/__tests__/setup.ts` (see `docs/conventions/testing.md`).
6. **Wire-shape-assert** every new response in the test — pin every field name the client depends on. See `testing.md` for the pattern.
7. **Mutating a book?** Call `isEditable(book)` from `server/src/lib/availability.ts` and return
   403 with `PUBLISHED_IMMUTABLE_ERROR` — **after** the owner check, never before (see
   "Published books are immutable" above).
8. **Paid route?** It needs **both** a `spendGate(kind)` mount and a `recordUsage(...)` call on
   success. Gating without recording defeats the global monthly ceiling, which sums the
   `UsageLog` rows only `recordUsage` writes — the character-portrait route ran paid and
   unmetered for exactly this reason.

## Things to NEVER do without user confirmation (CLAUDE.md guardrails)

- Drop or replace `dev.db` (use `db:reset` flow, never `rm dev.db` — the guard hook blocks it).
- Change seed shape in a way that invalidates existing carts/orders.
- Swap the Claude model or upgrade the Anthropic SDK major version.
- Add a new paid external API (image generation, payments).
- Modify the session/auth model (Bearer-token + UUID-session is load-bearing).
- Delete tests instead of fixing them.
