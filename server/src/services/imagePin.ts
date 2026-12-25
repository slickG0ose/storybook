import prisma from '../db/prisma';
import { getStorage } from './storage';

// The single choke point for "which image model serves this book".
//
// Re-rolling a page on an old book used to silently adopt today's default
// provider, so a book drawn on gpt-image-1 in May came back as Flux Pro glossy
// digital painting in August. The fix is a per-book pin (Book.image_provider /
// Book.image_model) that wins over IMAGE_PROVIDER for any book that has art.

export type ImageProvider = 'openai' | 'fal';

export interface ImagePin {
  provider: ImageProvider;
  model: string;
}

// PR #60 (1babb2d, merged 2026-06-05) made Fal Flux Pro 1.1 the default image
// provider. Art whose earliest timestamp precedes this was made on gpt-image-1.
// This is a heuristic over the best evidence available (the earliest *art*
// timestamp, never Book.created_at), and it is written back once so the system
// never silently re-decides.
export const PROVIDER_CUTOVER_AT = new Date('2026-06-05T00:00:00.000Z');

// Google's Nano Banana 3 on Fal, in its image-input form. Picked by the Dec 2026
// character consistency model test (specs/nano-banana-3-swap).
export const NANO_BANANA_3 = 'google/nano-banana-3/edit';

// What a book with NO art is drawn with today.
export const DEFAULT_MODEL: Record<ImageProvider, string> = {
  openai: 'gpt-image-1',
  fal: NANO_BANANA_3,
};

// What an existing book was drawn with when its row doesn't name a model. Every
// Fal book from before the Nano Banana 3 swap was drawn on Flux, and new books
// are always pinned with an explicit model, so this must NOT follow
// DEFAULT_MODEL: doing so would re-roll old Flux books on a different model.
export const LEGACY_MODEL: Record<ImageProvider, string> = {
  openai: 'gpt-image-1',
  fal: 'fal-ai/flux-pro/v1.1',
};

// Highest page_number that is a real page slot. Portrait rows are stored in the
// SAME IllustrationVersion table at PORTRAIT_SLOT_BASE + characterIndex
// (PORTRAIT_SLOT_BASE = 1000, see services/illustrations.ts). Inference must
// read page slots only: a portrait generated today on a legacy book must not
// drag that book's pin forward to today's provider.
const PAGE_SLOT_MAX = 999;

// page-<n>.png / page-<n>-v<m>.png — the same filename scheme
// listIllustrationVersions synthesizes history from for pre-table books.
const PAGE_FILE_PATTERN = /^page-\d+(?:-v\d+)?\.png$/;

function isImageProvider(value: string | null | undefined): value is ImageProvider {
  return value === 'openai' || value === 'fal';
}

/**
 * The pin a book with no art would get today: IMAGE_PROVIDER (default 'fal')
 * plus that provider's model override, falling back to DEFAULT_MODEL.
 *
 * An unrecognised IMAGE_PROVIDER value resolves to 'fal', matching
 * getImageGenerator()'s existing default-case behaviour.
 */
export function currentImagePin(): ImagePin {
  const raw = process.env.IMAGE_PROVIDER;
  const provider: ImageProvider = raw === 'openai' ? 'openai' : 'fal';
  const override = provider === 'openai'
    ? process.env.OPENAI_IMAGE_MODEL
    : process.env.FAL_IMAGE_MODEL;
  return { provider, model: override || DEFAULT_MODEL[provider] };
}

/**
 * Earliest evidence of this book's art:
 *   1. the minimum page-slot IllustrationVersion.created_at, else
 *   2. the oldest page-*.png lastModified directly under storage key <bookId>/
 *      (the file mtime on the local backend), else
 *   3. null — the book has no art at all.
 *
 * A missing prefix (or a failed listing) is swallowed as "no evidence"
 * rather than thrown: inference must never be the reason a re-roll fails.
 */
export async function earliestArtAt(bookId: string): Promise<Date | null> {
  const earliestRow = await prisma.illustrationVersion.findFirst({
    where: { book_id: bookId, page_number: { lte: PAGE_SLOT_MAX } },
    orderBy: { created_at: 'asc' },
    select: { created_at: true },
  });
  if (earliestRow) return earliestRow.created_at;

  // Storage synthesis fallback, for books generated before the
  // IllustrationVersion table existed: they have files in storage and no rows.
  // Only objects directly under <bookId>/ count — the old readdir was
  // non-recursive, and list() recurses.
  const prefix = `${bookId}/`;
  let objects: { key: string; lastModified: Date }[];
  try {
    objects = await getStorage().list(prefix);
  } catch {
    return null;
  }

  let oldest: Date | null = null;
  for (const obj of objects) {
    const name = obj.key.slice(prefix.length);
    if (name.includes('/') || !PAGE_FILE_PATTERN.test(name)) continue;
    if (!oldest || obj.lastModified < oldest) oldest = obj.lastModified;
  }
  return oldest;
}

export interface PinResolution {
  pin: ImagePin;
  /**
   * Where the pin came from:
   *   'pin'      — the Book row already carries a valid provider.
   *   'evidence' — inferred from real art (an IllustrationVersion page row, or
   *                a page-*.png on disk). A fact about art that exists.
   *   'default'  — the book has NO art, so this is merely today's environment
   *                default. An intention, not a fact. Never written back.
   */
  source: 'pin' | 'evidence' | 'default';
}

/**
 * The one resolver. Returns the pin *and* what it was based on, in a single
 * pass, so callers that write back can tell a fact from a guess without paying
 * for a second earliestArtAt() walk.
 */
async function resolvePin(
  book: { id: string; image_provider: string | null; image_model: string | null },
): Promise<PinResolution> {
  if (isImageProvider(book.image_provider)) {
    return {
      pin: {
        provider: book.image_provider,
        model: book.image_model || LEGACY_MODEL[book.image_provider],
      },
      source: 'pin',
    };
  }

  const artAt = await earliestArtAt(book.id);
  if (!artAt) return { pin: currentImagePin(), source: 'default' };

  const provider: ImageProvider = artAt < PROVIDER_CUTOVER_AT ? 'openai' : 'fal';
  return { pin: { provider, model: LEGACY_MODEL[provider] }, source: 'evidence' };
}

/**
 * Pure resolution — never writes.
 *
 * An explicit pin wins outright (and short-circuits before any DB or
 * filesystem read, so a pinned book costs nothing to resolve). Otherwise the
 * pin is inferred from the earliest art timestamp against PROVIDER_CUTOVER_AT,
 * and failing that from the current environment default.
 *
 * An unrecognised image_provider value in the DB falls through to inference
 * rather than throwing — a bad row must not brick the re-roll path.
 */
export async function resolveImagePin(
  book: { id: string; image_provider: string | null; image_model: string | null },
): Promise<ImagePin> {
  return (await resolvePin(book)).pin;
}

/**
 * Idempotent write-back. `updateMany` with `image_provider: null` in the WHERE
 * clause rather than `update` by id, so a pin written concurrently (by another
 * request that resolved first) cannot be clobbered — the second write matches
 * zero rows and no-ops.
 */
export async function ensureBookPinned(bookId: string, pin: ImagePin): Promise<void> {
  await prisma.book.updateMany({
    where: { id: bookId, image_provider: null },
    data: { image_provider: pin.provider, image_model: pin.model },
  });
}

/**
 * What routes call: resolve, then back-fill **only when the resolution was
 * based on real art**, so inference runs at most once per book and the system
 * self-heals without a migration script or a filesystem-walking backfill that
 * Prisma's SQL-only migrations cannot express.
 *
 * The `source === 'evidence'` guard is load-bearing. A book with NO art
 * resolves to the environment default, which is an *intention* — and the
 * request that triggered the resolve may still die on a 501, a 409 or a quota
 * denial and never draw anything. Writing that intention to the row is the
 * failure mode the spec rejected under "Pin at book-creation time": flip
 * IMAGE_PROVIDER afterwards, let openai actually draw the art, and every later
 * re-roll routes back to the fal that a denied request wrote. So an art-less
 * book stays null here and is pinned by the first *successful* image write
 * instead (routes/generate.ts, and the success paths in routes/books.ts),
 * which records what actually made the art.
 */
export async function resolveAndPinImagePin(
  book: { id: string; image_provider: string | null; image_model: string | null },
): Promise<ImagePin> {
  const { pin, source } = await resolvePin(book);
  if (source === 'evidence') {
    await ensureBookPinned(book.id, pin);
  }
  return pin;
}

/**
 * The 409 message for a book pinned to a provider this server has no key for.
 * Deliberately not a silent fallback to the configured default: that would
 * re-create the exact style-drift bug this pin exists to fix.
 */
export function pinnedProviderUnavailableError(provider: string): string {
  return `This book's illustrations were generated with ${provider}, which is not configured on this server. Re-rolling with a different provider would not match the book's existing art.`;
}
