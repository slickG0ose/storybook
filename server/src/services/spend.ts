import prisma from '../db/prisma';
import { NANO_BANANA_3, type ImagePin, type ImageProvider } from './imagePin';

/**
 * Spend gates (F4b / #6).
 *
 * Two independent ceilings, because they protect against different failure
 * modes:
 *
 *  - **Per-user daily** — one account going wild, whether by enthusiasm or by
 *    a compromised token. Recoverable: it resets tomorrow, and an admin can be
 *    allowed past it.
 *  - **Global monthly** — the project's total bill. This is the one that
 *    actually protects the credit card, so it is NOT admin-bypassable. An
 *    admin burning through the monthly ceiling spends exactly the same money
 *    as anyone else.
 *
 * Usage is recorded AFTER a paid call succeeds (see `recordUsage`), so a
 * failed request doesn't consume quota. The trade-off is that a call which
 * succeeds upstream but fails before we log it goes uncounted — undercounting
 * on error is preferable to charging users for work they didn't get.
 */

export type UsageKind = 'story' | 'illustration' | 'cover' | 'style_reference' | 'narration';

/**
 * Cost per call in whole cents.
 *
 * Deliberately coarse. These are budget-guard estimates, not billing: the
 * point is to stop runaway spend, and a gate that is roughly right and always
 * enforced beats an exact one that drifts against provider pricing. Image
 * costs assume Fal Flux at ~$0.04/image (ADR-006/007); pinned models that cost
 * more are priced in `costCentsFor`. Revisit if the provider
 * or model changes.
 */
export const COST_CENTS: Record<UsageKind, number> = {
  // A 15-page story runs ~4K output tokens; at Sonnet's $15/M output that is
  // ~6c, not the 3c originally estimated. The old figure made the daily cap
  // roughly twice as permissive for story calls as intended.
  story: 6,
  illustration: 4,
  cover: 4,
  // One Sonnet 4.6 vision call describing an uploaded style reference (#96).
  // Priced at $3/M input, $15/M output. An image costs roughly (w x h)/750
  // tokens after the API's 1568px long-edge resize, so the worst case is
  // ~3.3K image tokens (~1.0c) plus the 200-token cap on output (~0.3c) —
  // about 1.3c. Rounded UP to 2, like every other entry here: a spend guard
  // that under-estimates is not a guard.
  style_reference: 2,
  // Generated narration (Kokoro on fal, #156). NOT the price of a call: narration
  // is char-priced through `narrationCostCents`. This is only the floor, which
  // is also what `spendGate('narration')` reserves before the book (and so the
  // text length) is known. No page costs less than this, so the reservation
  // never over-promises.
  narration: 1,
};

/**
 * Narration price per 1,000 characters of synthesized text, in cents.
 *
 * Kokoro on fal is billed per 1K characters (~$0.02/1K, checked 2026-11-08).
 * Multiplied by the char count and rounded UP to whole cents per page with a
 * 1c floor, because `UsageLog.cost_cents` is an integer and a spend guard that
 * under-estimates is not a guard. A 220-char page (0.44c actual) records 1c.
 */
export const NARRATION_CENTS_PER_1K_CHARS = 2;

/**
 * Price one narration generation (one page/slot, every sentence clip in it).
 *
 * UNVERIFIED ASSUMPTION — fal per-request rounding (spec Risks row, #156): this
 * assumes fal bills characters with no per-request rounding or minimum. If the
 * fal dashboard shows each request rounded up to a full 1K-char unit, then
 * per-sentence clips cost ~6-8x more than this returns and the caps under-count
 * real spend. The fix is confined to THIS function: price per request instead,
 * i.e. `segments * NARRATION_CENTS_PER_1K_CHARS`, with the caller passing the
 * segment count where it now passes `chars`. Every gate and record already
 * routes through `costCentsFor`, so nothing else changes.
 */
function narrationCostCents(chars: number | undefined): number {
  return Math.max(
    COST_CENTS.narration,
    Math.ceil(((chars ?? 0) * NARRATION_CENTS_PER_1K_CHARS) / 1000),
  );
}

/**
 * Cost of one image generated on OpenAI, in whole cents.
 *
 * `gpt-image-1` runs ~$0.17–0.45/image (ADR-006) against Fal's flat ~$0.04.
 * Pinning legacy books to their original provider makes those calls reachable
 * again, and charging them at `COST_CENTS.illustration` would undercount by
 * 4–11x — a spend guard that under-estimates is not a guard. 25c is the mid of
 * that range, ruled by the repo owner on 2026-08-23 (ADR-013). Deliberately
 * coarse, like `COST_CENTS` itself: this is a budget guard, not billing.
 */
export const OPENAI_IMAGE_COST_CENTS = 25;

/**
 * Cost of one image on a book pinned to Nano Banana 3, in whole cents.
 *
 * Fal bills it by token: its sample call (1,120 output image tokens) is ~4.1c,
 * and each reference image adds input tokens on top. Rounded UP to 6 (checked
 * 2026-12-25). A first portrait on such a book is really drawn on Flux at 4c;
 * charging 6 there over-counts, which is the safe direction for a guard.
 */
export const NANO_BANANA_3_COST_CENTS = 6;

/**
 * Price one call. `image` is the book's pin (or just its provider, which prices
 * at that provider's base rate). It only matters for image kinds: text generation
 * runs on Claude regardless of which image model a book is pinned to.
 *
 * Every caller that meters a call MUST price it through here, so `checkQuota`
 * and `recordUsage` can never disagree about what a call cost: a check at 25c
 * followed by a record at 4c would leak 21c per image past the monthly ceiling.
 *
 * `chars` only matters for `'narration'`, which is char-priced (see
 * `narrationCostCents`). Omitted, narration prices at its 1c floor — which is
 * exactly the reservation `spendGate('narration')` makes.
 */
export function costCentsFor(kind: UsageKind, image?: ImageProvider | ImagePin, chars?: number): number {
  if (kind === 'narration') {
    return narrationCostCents(chars);
  }
  if (kind === 'illustration' || kind === 'cover') {
    const provider = typeof image === 'string' ? image : image?.provider;
    if (provider === 'openai') return OPENAI_IMAGE_COST_CENTS;
    if (typeof image === 'object' && image.model === NANO_BANANA_3) return NANO_BANANA_3_COST_CENTS;
  }
  return COST_CENTS[kind];
}

const DEFAULT_DAILY_PER_USER_CENTS = 50;
const DEFAULT_MONTHLY_GLOBAL_CENTS = 2000;

function readIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  // A malformed limit must not silently disable the gate, so fall back to the
  // default rather than to Infinity or NaN.
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function dailyPerUserLimitCents(): number {
  return readIntEnv('QUOTA_DAILY_PER_USER_CENTS', DEFAULT_DAILY_PER_USER_CENTS);
}

export function monthlyGlobalLimitCents(): number {
  return readIntEnv('QUOTA_MONTHLY_GLOBAL_CENTS', DEFAULT_MONTHLY_GLOBAL_CENTS);
}

/** Admins may exceed the per-user daily cap. Defaults to true; never applies to the monthly ceiling. */
export function adminBypassEnabled(): boolean {
  return (process.env.QUOTA_ADMIN_BYPASS ?? 'true').toLowerCase() !== 'false';
}

/**
 * Window boundaries in UTC.
 *
 * UTC rather than server-local so the reset point doesn't move with the host's
 * timezone or DST — a quota that silently shifts by an hour twice a year is a
 * support ticket nobody can reproduce.
 */
export function startOfUtcDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function startOfUtcMonth(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

async function sumCents(where: Record<string, unknown>): Promise<number> {
  const result = await prisma.usageLog.aggregate({
    _sum: { cost_cents: true },
    where,
  });
  return result._sum.cost_cents ?? 0;
}

export async function userSpendTodayCents(userId: string, now: Date = new Date()): Promise<number> {
  return sumCents({ user_id: userId, created_at: { gte: startOfUtcDay(now) } });
}

export async function globalSpendThisMonthCents(now: Date = new Date()): Promise<number> {
  return sumCents({ created_at: { gte: startOfUtcMonth(now) } });
}

export interface QuotaDecision {
  allowed: boolean;
  /** Which ceiling stopped it. Maps to 429 (daily) vs 503 (monthly). */
  reason?: 'daily' | 'monthly';
  costCents: number;
  userSpentCents: number;
  globalSpentCents: number;
  dailyLimitCents: number;
  monthlyLimitCents: number;
}

/**
 * Decide whether one more call of `kind` fits under both ceilings.
 *
 * Checks the monthly ceiling FIRST so an admin bypassing their daily cap still
 * gets stopped by the global one — the bypass must never be able to reorder
 * itself past the ceiling that protects the bill.
 *
 * `image` is optional and additive: omitting it prices at the default table,
 * which is what `spendGate` does (it runs before the book — and therefore the
 * pin — is known, so it can only reserve at the default rate). The handler's
 * per-iteration `checkQuota` with the resolved pin is the real gate, and
 * it runs before any provider call. Pass the same pin to `recordUsage`.
 *
 * `chars` is the same idea for narration: the gate reserves the 1c floor, and
 * the handler re-checks with the page's real character count. Pass the same
 * `chars` to `recordUsage`.
 */
export async function checkQuota(
  userId: string,
  kind: UsageKind,
  isAdmin: boolean,
  now: Date = new Date(),
  image?: ImageProvider | ImagePin,
  chars?: number,
): Promise<QuotaDecision> {
  const costCents = costCentsFor(kind, image, chars);
  const dailyLimitCents = dailyPerUserLimitCents();
  const monthlyLimitCents = monthlyGlobalLimitCents();

  const [userSpentCents, globalSpentCents] = await Promise.all([
    userSpendTodayCents(userId, now),
    globalSpendThisMonthCents(now),
  ]);

  const base = {
    costCents,
    userSpentCents,
    globalSpentCents,
    dailyLimitCents,
    monthlyLimitCents,
  };

  if (globalSpentCents + costCents > monthlyLimitCents) {
    return { allowed: false, reason: 'monthly', ...base };
  }

  const bypassesDaily = isAdmin && adminBypassEnabled();
  if (!bypassesDaily && userSpentCents + costCents > dailyLimitCents) {
    return { allowed: false, reason: 'daily', ...base };
  }

  return { allowed: true, ...base };
}

/**
 * Record a completed paid call. Call only after the provider call succeeds.
 *
 * Pass the SAME `image` that was passed to the `checkQuota` which authorised
 * the call. Checking at one price and recording at another lets the difference
 * escape both ceilings, one call at a time. The same goes for `chars`.
 */
export async function recordUsage(
  userId: string,
  kind: UsageKind,
  image?: ImageProvider | ImagePin,
  chars?: number,
): Promise<void> {
  await prisma.usageLog.create({
    data: { user_id: userId, kind, cost_cents: costCentsFor(kind, image, chars) },
  });
}
