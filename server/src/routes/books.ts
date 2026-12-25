import { Router } from 'express';
import Anthropic from '@anthropic-ai/sdk';
import type { Request, Response, NextFunction } from 'express';
import {
  AGE_RANGES,
  BookListResponseSchema,
  BookMineResponseSchema,
  BookFacetResponseSchema,
  BookDetailResponseSchema,
  BookPublishResponseSchema,
  BookDeleteResponseSchema,
  BookUpdatePageRequestSchema,
  BookUpdatePageResponseSchema,
  BookTypographyRequestSchema,
  BookTypographyResponseSchema,
  BookReviseRequestSchema,
  BookReviseResponseSchema,
  BookRestoreVersionResponseSchema,
  BookVersionListResponseSchema,
  BookIllustrateRequestSchema,
  BookIllustrateResponseSchema,
  IllustrationVersionListResponseSchema,
  BookIllustrationRevertRequestSchema,
  BookIllustrationRevertResponseSchema,
  CharacterPortraitGenerateRequestSchema,
  mediaPath,
  CharacterPortraitGenerateResponseSchema,
  CharacterPortraitVersionListResponseSchema,
  BookPdfRequestSchema,
  type BookUpdatePageRequest,
  type BookTypographyRequest,
  type BookReviseRequest,
  type BookIllustrateRequest,
  type BookIllustrationRevertRequest,
  type CharacterPortraitGenerateRequest,
  type Character,
} from '@storybook/shared';
import prisma from '../db/prisma';
import { getAuthUser } from './auth';
import {
  generateIllustration,
  generateCover,
  generateCharacterPortrait,
  listCharacterPortraitVersions,
  listIllustrationVersions,
  selectCastPortraitRefs,
  composeCastReferences,
  maxReferenceImages,
  isImageGenConfigured,
  resolveStyleAnchor,
} from '../services/illustrations';
import { resolveAndPinImagePin, ensureBookPinned, pinnedProviderUnavailableError } from '../services/imagePin';
import { parseAiJson } from '../services/parseAiJson';
import { renderBookPdf } from '../services/pdf';
import { validate } from '../middleware/validate';
import { requireAuth } from '../middleware/requireAuth';
import { STORY_MODEL, STORY_THINKING, STORY_CLIENT_OPTIONS } from '../lib/models';
import { isEditable, PUBLISHED_IMMUTABLE_ERROR } from '../lib/availability';
import { isUsableApiKey } from '../lib/apiKeys';
import { spendGate, sendQuotaDenied } from '../middleware/spendGate';
import { recordUsage, checkQuota } from '../services/spend';
import { rateLimit, PAID_RATE_LIMITS } from '../middleware/rateLimit';

const router = Router();

type BookRow = { characters_json?: string | null } & Record<string, unknown>;

function hydrateBook<T extends BookRow>(book: T): T & { characters: Character[] } {
  let characters: Character[] = [];
  if (book.characters_json) {
    try {
      const parsed = JSON.parse(book.characters_json) as unknown;
      if (Array.isArray(parsed)) characters = parsed as Character[];
    } catch {
      characters = [];
    }
  }
  return { ...book, characters };
}

/**
 * What a reader who is not the author may see of a book row.
 *
 * `style_reference_url` points at the image the author uploaded as a style reference
 * — possibly a family photo — in a publicly served directory. Shipping it on every
 * catalog and detail read handed that URL to anyone who opened a public book. Nulled
 * rather than removed: the wire schema keeps the field (nullable), so this is not a
 * shape change, and the author's own reads are untouched.
 */
function redactForReader<T extends { style_reference_url?: string | null }>(book: T): T {
  return { ...book, style_reference_url: null };
}

// requireAuth moved to ../middleware/requireAuth so generate.ts can share the
// same gate. Re-exported here for any existing importer.
export { requireAuth };

router.get(
  '/',
  validate({
    name: 'GET /api/books',
    response: BookListResponseSchema,
  }),
  async (req: Request, res: Response) => {
    const { theme, age_range, featured, search } = req.query;

    const where: Record<string, unknown> = { status: 'published', deleted_at: null };
    if (theme) where.theme = theme;
    if (age_range) where.age_range = age_range;
    if (featured === 'true') where.is_featured = true;
    if (search && typeof search === 'string' && search.trim()) {
      where.OR = [
        { title: { contains: search.trim() } },
        { description: { contains: search.trim() } },
        { author: { contains: search.trim() } },
      ];
    }

    const books = await prisma.book.findMany({
      where,
      orderBy: { is_featured: 'desc' },
    });

    res.json(books.map(b => redactForReader(hydrateBook(b))));
  },
);

router.get(
  '/mine',
  requireAuth,
  validate({
    name: 'GET /api/books/mine',
    response: BookMineResponseSchema,
  }),
  async (_req: Request, res: Response) => {
    const user = res.locals.user as { id: string };
    const books = await prisma.book.findMany({
      where: { created_by: user.id, deleted_at: null },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });
    res.json(books.map(hydrateBook));
  },
);

router.get(
  '/themes',
  validate({
    name: 'GET /api/books/themes',
    response: BookFacetResponseSchema,
  }),
  async (_req: Request, res: Response) => {
    const books = await prisma.book.findMany({ where: { deleted_at: null }, select: { theme: true } });
    const themes = [...new Set(books.map(b => b.theme))].sort();
    res.json(themes);
  },
);

router.get(
  '/age-ranges',
  validate({
    name: 'GET /api/books/age-ranges',
    response: BookFacetResponseSchema,
  }),
  async (_req: Request, res: Response) => {
    // DISTINCT ∩ canonical, in AGE_RANGES order. Response schema is unchanged
    // (BookFacetResponseSchema = z.array(z.string())); only the contents narrow.
    // Deriving from the table keeps the facet contract honest — every chip has
    // at least one book behind it — while the intersection makes it
    // structurally impossible for an off-vocabulary row to render a chip, which
    // is how the 2-4/6-10 drift became user-visible in the first place.
    // Order now comes from the enum, which retires the old lexicographic
    // .sort() that was only correct because every value starts with a distinct
    // digit. `/themes` is deliberately left alone: theme has no canonical enum.
    const books = await prisma.book.findMany({ where: { deleted_at: null }, select: { age_range: true } });
    const present = new Set(books.map(b => b.age_range));
    res.json(AGE_RANGES.filter(r => present.has(r)));
  },
);

router.get(
  '/:id',
  validate({
    name: 'GET /api/books/:id',
    response: BookDetailResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const book = await prisma.book.findFirst({
      where: { id: req.params.id, deleted_at: null },
      include: {
        pages: { orderBy: { page_number: 'asc' } },
      },
    });

    if (!book) {
      return res.status(404).json({ error: 'Book not found' });
    }

    const user = await getAuthUser(req);
    const isOwner = !!user && user.id === book.created_by;
    if (book.status === 'draft' && !isOwner) {
      return res.status(404).json({ error: 'Book not found' });
    }

    res.json(isOwner ? hydrateBook(book) : redactForReader(hydrateBook(book)));
  },
);

router.put(
  '/:id/publish',
  requireAuth,
  validate({
    name: 'PUT /api/books/:id/publish',
    response: BookPublishResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }

    const updated = await prisma.book.update({
      where: { id: req.params.id },
      data: { status: 'published' },
    });

    res.json(hydrateBook(updated));
  },
);

router.put(
  '/:id/unpublish',
  requireAuth,
  validate({
    name: 'PUT /api/books/:id/unpublish',
    response: BookPublishResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    if (book.status !== 'published') {
      return res.status(403).json({ error: 'Book is not published' });
    }

    const updated = await prisma.book.update({
      where: { id: req.params.id },
      data: { status: 'draft' },
    });

    res.json(hydrateBook(updated));
  },
);

router.delete(
  '/:id',
  requireAuth,
  validate({
    name: 'DELETE /api/books/:id',
    response: BookDeleteResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }

    // Soft-delete so admins can restore later and existing carts/orders still
    // resolve their book references. Hard deletes are reserved for the test-only
    // cleanup endpoint.
    await prisma.book.update({
      where: { id: req.params.id },
      data: { deleted_at: new Date() },
    });
    res.json({ success: true });
  },
);

router.put(
  '/:id/pages/:pageNumber',
  requireAuth,
  validate({
    name: 'PUT /api/books/:id/pages/:pageNumber',
    request: BookUpdatePageRequestSchema,
    response: BookUpdatePageResponseSchema,
  }),
  async (req: Request<{ id: string; pageNumber: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const pageNumber = parseInt(req.params.pageNumber, 10);
    if (!Number.isFinite(pageNumber) || pageNumber < 1) {
      return res.status(400).json({ error: 'invalid page number' });
    }

    const { illustration_description } = req.body as BookUpdatePageRequest;

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }

    try {
      await prisma.page.update({
        where: { book_id_page_number: { book_id: book.id, page_number: pageNumber } },
        data: { illustration_description },
      });
    } catch {
      return res.status(404).json({ error: 'Page not found' });
    }

    const updated = await prisma.book.findUnique({
      where: { id: book.id },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });
    res.json(updated ? hydrateBook(updated) : null);
  },
);

router.put(
  '/:id/typography',
  requireAuth,
  validate({
    name: 'PUT /api/books/:id/typography',
    request: BookTypographyRequestSchema,
    response: BookTypographyResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const { font_family, text_size } = req.body as BookTypographyRequest;

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    // Ownership first, then status. A non-owner gets 404, never 403 — a 403
    // would confirm to a stranger that someone else's book exists.
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    // Presentation-only, but still a mutation on a Book row, so published books
    // stay immutable (ADR-012).
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }

    // DELIBERATE: no `version` bump and no `bookVersion.create` here. This is
    // spec .code-captain/specs/per-page-font-size/spec.md §Ruling 2, not an
    // oversight. Version history exists to make destroyed information
    // recoverable; a typography change destroys nothing — the prior state is
    // one of 4 x 4 tokens and is reconstructible by re-picking it. Do not
    // "fix" this by snapshotting: it would make every chip click a new version.
    const updated = await prisma.book.update({
      where: { id: book.id },
      data: { font_family, text_size },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });

    res.json(hydrateBook(updated));
  },
);

router.post(
  '/:id/revise',
  requireAuth,
  rateLimit(PAID_RATE_LIMITS.revise),
  spendGate('story'),
  validate({
    name: 'POST /api/books/:id/revise',
    request: BookReviseRequestSchema,
    response: BookReviseResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const { feedback, newPageCount: rawNewPageCount } = req.body as BookReviseRequest;

    const book = await prisma.book.findFirst({
      where: { id: req.params.id, deleted_at: null },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });

    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    // Ownership first, then status — a stranger never learns a book exists.
    // Before the Claude call and before recordUsage, so a 403 costs nothing:
    // spendGate reserved headroom, but only recordUsage charges.
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }

    const apiKey = process.env.ANTHROPIC_API_KEY;
    // Placeholder-aware, for the same reason as POST /api/generate: a copied
    // `.env.example` leaves ANTHROPIC_API_KEY *set* and guaranteed to 401, and
    // a bare `!apiKey` let that reach Anthropic and come back as an opaque 500.
    // Status and message match the unset case exactly.
    if (!isUsableApiKey(apiKey)) {
      return res.status(500).json({ error: 'ANTHROPIC_API_KEY not configured' });
    }

    const currentPageCount = book.pages.length;
    let targetPageCount = currentPageCount;
    if (typeof rawNewPageCount === 'number' && Number.isFinite(rawNewPageCount)) {
      const clamped = Math.min(15, Math.max(3, Math.round(rawNewPageCount)));
      targetPageCount = clamped;
    }
    const pageCountChanged = targetPageCount !== currentPageCount;

    try {
      const currentPages = book.pages.map(p => ({
        page_number: p.page_number,
        text: p.text,
        illustrationDescription: p.illustration_description,
      }));

      const client = new Anthropic({ apiKey, ...STORY_CLIENT_OPTIONS });

      const hydrated = hydrateBook(book);
      const castLine = hydrated.characters.length > 0
        ? `Cast (keep these characters consistent): ${hydrated.characters.map(c => `${c.name} (${c.role}${c.relationship ? `, ${c.relationship}` : ''})`).join('; ')}`
        : '';

      const pageCountInstruction = pageCountChanged
        ? `Restructure the story to have exactly ${targetPageCount} pages (was ${currentPageCount}). ${
            targetPageCount > currentPageCount
              ? `Add ${targetPageCount - currentPageCount} new page(s) naturally — expand the middle, slow down a transition, or add a beat. Keep the original arc intact.`
              : `Condense to ${targetPageCount} pages by merging or trimming pages — keep the most important beats and the resolution.`
          }`
        : `Keep the same number of pages (${currentPageCount}).`;

      const prompt = `You are revising a children's story based on reader feedback. Here is the current story:

Title: ${book.title}
Theme: ${book.theme}
Age range: ${book.age_range}
Description: ${book.description}
${castLine}

Current pages:
${currentPages.map(p => `Page ${p.page_number}: ${p.text}\n  Illustration: ${p.illustrationDescription}`).join('\n\n')}

Reader feedback: ${feedback}

Revise the story incorporating the feedback. ${pageCountInstruction} You may also update the description if the story changed significantly.

Respond with ONLY valid JSON in this exact format (no markdown, no code fences):
{
  "description": "Updated 1-2 sentence book description",
  "pages": [
    {
      "text": "The revised story text for this page",
      "illustrationDescription": "A detailed description of the illustration"
    }
  ]
}`;

      const message = await client.messages.create({
        model: STORY_MODEL,
        // Sonnet 5 runs adaptive thinking when this is omitted, and max_tokens
        // caps thinking + response text together — omitting it would truncate
        // stories. See server/src/lib/models.ts.
        thinking: STORY_THINKING,
        max_tokens: Math.max(2000, targetPageCount * 500),
        messages: [{ role: 'user', content: prompt }],
      });

      const firstBlock = message.content[0];
      if (firstBlock.type !== 'text') {
        throw new Error('Unexpected response type from AI');
      }

      const revised = parseAiJson(firstBlock.text) as {
        description: string;
        pages: { text: string; illustrationDescription: string }[];
      };

      // Claude call succeeded — charge it. spendGate reserved the headroom;
      // this is what actually consumes it.
      await recordUsage((res.locals.user as { id: string }).id, 'story');

      const finalPageCount = revised.pages.length;

      // Wrap snapshot + page mutations + book.version bump in a single
      // transaction so a partial failure can't leave a BookVersion row at
      // book.version without bumping book.version forward — which would make
      // the next revise hit a (book_id, version) unique-constraint conflict.
      //
      // snapshotVersion self-heals from books that ended up in that stuck
      // state before this fix: it skips past any existing BookVersion rows
      // for this book rather than colliding with them.
      const updated = await prisma.$transaction(async (tx) => {
        const maxExisting = await tx.bookVersion.aggregate({
          where: { book_id: book.id },
          _max: { version: true },
        });
        const snapshotVersion = Math.max(book.version, (maxExisting._max.version ?? 0) + 1);
        const newVersion = snapshotVersion + 1;

        await tx.bookVersion.create({
          data: {
            book_id: book.id,
            version: snapshotVersion,
            pages_json: JSON.stringify(currentPages),
            description: book.description,
            characters_json: book.characters_json,
          },
        });

        // Update pages that exist in both old and new. If either the text or the
        // illustration description changed for a page, also clear illustration_url:
        // the old image no longer matches the revised content, so showing it would
        // be a text/image mismatch (same reasoning as the version restore handler).
        const overlap = Math.min(finalPageCount, currentPageCount);
        for (let i = 0; i < overlap; i++) {
          const oldPage = book.pages[i];
          const newText = revised.pages[i].text;
          const newDescription = revised.pages[i].illustrationDescription;
          const contentChanged =
            newText !== oldPage.text || newDescription !== oldPage.illustration_description;
          await tx.page.update({
            where: { book_id_page_number: { book_id: book.id, page_number: i + 1 } },
            data: {
              text: newText,
              illustration_description: newDescription,
              ...(contentChanged ? { illustration_url: null } : {}),
            },
          });
        }
        // Add new pages if the story grew
        if (finalPageCount > currentPageCount) {
          for (let i = currentPageCount; i < finalPageCount; i++) {
            await tx.page.create({
              data: {
                book_id: book.id,
                page_number: i + 1,
                text: revised.pages[i].text,
                illustration_description: revised.pages[i].illustrationDescription,
              },
            });
          }
        }
        // Remove pages if the story shrank
        if (finalPageCount < currentPageCount) {
          await tx.page.deleteMany({
            where: { book_id: book.id, page_number: { gt: finalPageCount } },
          });
        }

        return tx.book.update({
          where: { id: book.id },
          data: { version: newVersion, description: revised.description },
          include: { pages: { orderBy: { page_number: 'asc' } } },
        });
      });

      res.json(hydrateBook(updated));
    } catch (err: unknown) {
      console.error('Revision error:', err);
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'Failed to revise story. ' + message });
    }
  },
);

// Which image a restored page should point at, or null if none matches its
// content. BookVersion.pages_json is text-only (no illustration_url), so the
// link between a snapshot and its art has to be derived:
//
//   1. A page whose content isn't changing keeps its current image. That is the
//      only exact answer, and it honours a per-page revert to older art.
//   2. Otherwise, use the newest IllustrationVersion drawn for this content. A
//      snapshot is taken at the moment its content gets replaced, so the first
//      snapshot at or after a row's created_at holds what the page said when the
//      row was generated; with no such snapshot, that content is still live.
//
// Matching on content rather than "newest row older than the snapshot" is what
// keeps restore from showing art drawn for a different story: a page whose text
// changed and was never redrawn has older rows, and none of them match it.
//
// Known limit of (2): it can't see a revert the author made before leaving that
// content, so it picks the newest matching image. The older ones stay reachable
// through the page's history panel.
function illustrationForRestoredPage(
  restored: { page_number: number; text: string; illustrationDescription: string },
  currentPages: { page_number: number; text: string; illustration_description: string; illustration_url: string | null }[],
  history: { page_number: number; version: number; url: string; created_at: Date }[],
  snapshots: { pages_json: string; created_at: Date }[],
): string | null {
  const current = currentPages.find(p => p.page_number === restored.page_number);
  const isRestoredContent = (page?: { text: string; illustrationDescription: string }) =>
    page?.text === restored.text && page.illustrationDescription === restored.illustrationDescription;
  const currentContent = current && {
    text: current.text,
    illustrationDescription: current.illustration_description,
  };

  if (current?.illustration_url && isRestoredContent(currentContent)) {
    return current.illustration_url;
  }

  const newestFirst = history
    .filter(row => row.page_number === restored.page_number)
    .sort((a, b) => b.version - a.version);

  for (const row of newestFirst) {
    const nextSnapshot = snapshots.find(s => s.created_at >= row.created_at);
    // Same legacy normalization as the restore handler: positions are implicit
    // in snapshots written before page_number was persisted.
    const contentAtGeneration = nextSnapshot
      ? (JSON.parse(nextSnapshot.pages_json) as {
          page_number?: number;
          text: string;
          illustrationDescription: string;
        }[]).find((p, i) => (p.page_number ?? i + 1) === row.page_number)
      : currentContent;
    if (isRestoredContent(contentAtGeneration)) return row.url;
  }

  return null;
}

router.put(
  '/:id/versions/:version/restore',
  requireAuth,
  validate({
    name: 'PUT /api/books/:id/versions/:version/restore',
    response: BookRestoreVersionResponseSchema,
  }),
  async (req: Request<{ id: string; version: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const targetVersion = parseInt(req.params.version, 10);
    if (!Number.isFinite(targetVersion) || targetVersion < 1) {
      return res.status(400).json({ error: 'invalid version' });
    }

    const book = await prisma.book.findFirst({
      where: { id: req.params.id, deleted_at: null },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });

    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }

    const snapshot = await prisma.bookVersion.findUnique({
      where: { book_id_version: { book_id: book.id, version: targetVersion } },
    });
    if (!snapshot) {
      return res.status(404).json({ error: 'Version not found' });
    }

    try {
      // Snapshot current state before mutating, so restore is itself reversible.
      const currentPages = book.pages.map(p => ({
        page_number: p.page_number,
        text: p.text,
        illustrationDescription: p.illustration_description,
      }));
      // Normalize the same way GET /:id/versions does (line ~614): legacy
      // BookVersion rows were written without page_number on each page, so
      // synthesize 1-based positions for them. Without this, restoring a
      // legacy snapshot would call tx.page.create with page_number: undefined.
      const restoredPages = (
        JSON.parse(snapshot.pages_json) as {
          page_number?: number;
          text: string;
          illustrationDescription: string;
        }[]
      ).map((p, i) => ({ ...p, page_number: p.page_number ?? i + 1 }));

      // Same transactional + self-healing pattern as the revise flow: a
      // partial failure here used to leave a BookVersion row at book.version
      // without bumping book.version, breaking subsequent restores/revises
      // with a unique-constraint error.
      const updated = await prisma.$transaction(async (tx) => {
        const maxExisting = await tx.bookVersion.aggregate({
          where: { book_id: book.id },
          _max: { version: true },
        });
        const snapshotVersion = Math.max(book.version, (maxExisting._max.version ?? 0) + 1);
        const newVersion = snapshotVersion + 1;

        await tx.bookVersion.create({
          data: {
            book_id: book.id,
            version: snapshotVersion,
            pages_json: JSON.stringify(currentPages),
            description: book.description,
            characters_json: book.characters_json,
          },
        });

        // Read before the pages are replaced. Portrait rows share this table
        // (page_number >= 1000) and are excluded by the page_number filter.
        const history = await tx.illustrationVersion.findMany({
          where: { book_id: book.id, page_number: { in: restoredPages.map(p => p.page_number) } },
          select: { page_number: true, version: true, url: true, created_at: true },
        });
        const snapshots = await tx.bookVersion.findMany({
          where: { book_id: book.id },
          select: { pages_json: true, created_at: true },
          orderBy: { version: 'asc' },
        });

        // Replace pages with the snapshot, re-pointing each at the art that
        // belongs to its restored content (#95). Pointers only: no blob is
        // copied or deleted, so this behaves the same under every storage
        // backend, and no image is generated, so nothing is charged.
        await tx.page.deleteMany({ where: { book_id: book.id } });
        for (const p of restoredPages) {
          await tx.page.create({
            data: {
              book_id: book.id,
              page_number: p.page_number,
              text: p.text,
              illustration_description: p.illustrationDescription,
              illustration_url: illustrationForRestoredPage(p, book.pages, history, snapshots),
            },
          });
        }

        return tx.book.update({
          where: { id: book.id },
          data: {
            version: newVersion,
            // Only restore description/characters when the snapshot has them —
            // versions created before the snapshot was expanded will be null.
            ...(snapshot.description !== null ? { description: snapshot.description } : {}),
            ...(snapshot.characters_json !== null ? { characters_json: snapshot.characters_json } : {}),
          },
          include: { pages: { orderBy: { page_number: 'asc' } } },
        });
      });

      res.json(hydrateBook(updated));
    } catch (err: unknown) {
      console.error('Restore error:', err);
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'Failed to restore version. ' + message });
    }
  },
);

router.get(
  '/:id/versions',
  requireAuth,
  validate({
    name: 'GET /api/books/:id/versions',
    response: BookVersionListResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }

    const versions = await prisma.bookVersion.findMany({
      where: { book_id: req.params.id },
      orderBy: { version: 'desc' },
    });

    // Synthesize page_number from array index for legacy snapshots — early
    // BookVersion rows (written before generate.ts persisted page_number)
    // contain only { text, illustrationDescription }. Page number is
    // deterministically array-index + 1, so the data isn't lost, just
    // implicit. `?? i + 1` lets newer snapshots that include an explicit
    // page_number keep their value.
    res.json(versions.map(v => {
      const pages = JSON.parse(v.pages_json) as Array<{
        text: string;
        illustrationDescription: string;
        page_number?: number;
      }>;
      return {
        ...v,
        pages: pages.map((p, i) => ({ ...p, page_number: p.page_number ?? i + 1 })),
      };
    }));
  },
);

router.post(
  '/:id/illustrate',
  requireAuth,
  rateLimit(PAID_RATE_LIMITS.illustrate),
  spendGate('illustration'),
  validate({
    name: 'POST /api/books/:id/illustrate',
    request: BookIllustrateRequestSchema,
    response: BookIllustrateResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    // Ownership and mutability are resolved before capability: a stranger gets
    // 404 and a published owner gets 403 whether or not image gen is wired up,
    // and both land before any provider call or recordUsage, so they cost
    // nothing.
    const book = await prisma.book.findFirst({
      where: { id: req.params.id, deleted_at: null },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });

    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }

    // Which provider + base model actually produced THIS book's art. Resolved
    // here, before any provider call, so a re-roll runs on the model the rest of
    // the book was drawn on. IMAGE_PROVIDER no longer governs a book that
    // already has art — partial supersession of ADR-006 dec 2. The back-fill
    // inside only fires when the resolution came from real art; a book with no
    // art resolves to the env default and is pinned below, on the first image
    // that actually succeeds. See services/imagePin.ts.
    const pin = await resolveAndPinImagePin(book);

    if (!isImageGenConfigured(pin.provider)) {
      // Two different failures, deliberately kept distinct:
      //   501 — nothing is configured on this server at all (unchanged).
      //   409 — this book needs a provider this server has no key for, while
      //         some other provider IS configured.
      // The 409 never falls back to the default provider: that silent fallback
      // is precisely the style-drift bug this pin exists to fix, and with
      // OPENAI_API_KEY unset in most environments it would be the common path,
      // not an edge case.
      return isImageGenConfigured()
        ? res.status(409).json({ error: pinnedProviderUnavailableError(pin.provider) })
        : res.status(501).json({ error: 'Image generation not configured' });
    }

    const { pageNumber, feedback } = req.body as BookIllustrateRequest;

    const pagesToIllustrate = pageNumber
      ? book.pages.filter(p => p.page_number === pageNumber)
      : book.pages.filter(p => !p.illustration_url);

    if (pagesToIllustrate.length === 0) {
      return res.status(400).json({ error: 'No pages to illustrate' });
    }

    const hydratedBook = hydrateBook(book);

    // Portrait references are chosen per page inside the loop: the main
    // character and antagonist ride every page, a supporting character only the
    // pages that name them (selectCastPortraitRefs). When nothing is selected and
    // there is no anchor, the composed list is empty and the call passes
    // `undefined`, keeping generateIllustration on the byte-identical
    // prompt-only path (no 403, no regression vs. IV1/today).
    //
    // A page drawn for the first time is anchored on the book's COVER, when it
    // has one, so its style and character designs follow the cover instead of
    // drifting page to page (character consistency audit, Dec 2026). Resolved
    // once: the cover is the same for every page in this loop.
    const coverAnchor = await resolveStyleAnchor(book.cover_url);

    // spendGate reserved only the first image. This is a loop over N paid
    // calls, so quota is re-checked per iteration and charged per success.
    // Hitting the ceiling mid-batch returns a PARTIAL result rather than
    // failing the whole request — the user keeps the pages that were paid for.
    const requester = res.locals.user as { id: string; role?: string };
    const isAdmin = requester.role === 'admin';
    let quotaHitAfterPage: number | null = null;

    try {
      for (const page of pagesToIllustrate) {
        // Priced at the PINNED provider's rate: an openai-pinned image costs
        // 4-11x a Fal one, so checking at the default table would let the
        // difference escape both ceilings. spendGate only reserved the first
        // image at the default rate (it runs before the book is loaded), so
        // this is the real gate — and recordUsage below must be given the same
        // provider or the check and the charge disagree.
        const decision = await checkQuota(requester.id, 'illustration', isAdmin, new Date(), pin);
        if (!decision.allowed) {
          quotaHitAfterPage = page.page_number - 1;
          break;
        }

        // Mitigation B (ADR-013): anchor the generation on THIS page's own
        // existing illustration, resolved per page inside the loop so the
        // anchor is always the art the user is looking at rather than some
        // other page's.
        //
        // TARGETED RE-ROLLS ONLY. A bulk illustrate (no pageNumber) selects
        // pages with no illustration_url by definition, so there is no page art
        // to anchor on; gating on pageNumber says that explicitly instead of
        // relying on the filter above to keep being written that way. Those
        // pages anchor on the cover instead (below).
        //
        // resolveStyleAnchor returns null when the URL has no bytes behind it,
        // so a book restored without its images degrades to the prompt-only
        // path rather than 500ing — do not "improve" this by reading
        // page.illustration_url directly.
        const pageAnchor = pageNumber ? await resolveStyleAnchor(page.illustration_url) : null;
        // No art on this page yet (a bulk illustrate, or a targeted first
        // drawing): fall back to the cover as the anchor.
        const styleAnchor = pageAnchor ?? coverAnchor;
        const anchorKind = pageAnchor ? 'page' : 'cover';
        const { referenceImages: refs, portraitNames } = composeCastReferences(
          styleAnchor,
          selectCastPortraitRefs(hydratedBook.characters, `${page.text} ${page.illustration_description}`),
          maxReferenceImages(pin),
        );

        const url = await generateIllustration(
          book.id,
          page.page_number,
          page.illustration_description,
          pageNumber ? feedback : undefined,
          book.style_descriptor,
          hydratedBook.characters,
          // `[]` -> undefined keeps the no-reference call byte-identical to
          // today's prompt-only path (the route tests pin `undefined` here).
          refs.length > 0 ? refs : undefined,
          {
            pin,
            styleAnchor,
            ...(styleAnchor && anchorKind === 'cover' ? { anchorKind } : {}),
            ...(portraitNames.length > 0 ? { portraitNames } : {}),
          },
        );

        if (url) {
          await recordUsage(requester.id, 'illustration', pin);
          // First successful image for a book that had none: NOW the pin is a
          // fact, so record it. Idempotent (updateMany WHERE image_provider IS
          // NULL), so a book that was already pinned — by evidence above, or by
          // generate.ts — no-ops here, as does every later page in this loop.
          await ensureBookPinned(book.id, pin);
          await prisma.page.update({
            where: { id: page.id },
            data: { illustration_url: url },
          });
        }
      }

      const updated = await prisma.book.findUnique({
        where: { id: book.id },
        include: { pages: { orderBy: { page_number: 'asc' } } },
      });

      if (!updated) return res.json(null);
      res.json({
        ...hydrateBook(updated),
        ...(quotaHitAfterPage !== null ? { quotaHitAfterPage } : {}),
      });
    } catch (err: unknown) {
      console.error('Illustration error:', err);
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'Failed to generate illustrations. ' + message });
    }
  },
);

// Draw a cover for an owner's private book that has none. Covers are otherwise only
// drawn at creation (generate.ts, previewMode 'cover' | 'full'), so a book made
// text-first, or whose cover call failed, showed its emoji forever (Spud the Happy
// Potato, 2026-11-16). Same requireAuth -> spendGate -> validate -> handler order and
// the same ownership / mutability / pin / quota gates as the portrait route below.
//
// Deliberately add-only: a book that already has a cover gets 409. Covers have no
// version history, so a re-roll here would have to overwrite `<id>/cover.png` in
// place, silently discarding art the owner may have wanted to keep and breaking the
// "media keys are immutable" rule signed links rely on (data.md, #237).
router.post(
  '/:id/cover',
  requireAuth,
  spendGate('cover'),
  validate({
    name: 'POST /api/books/:id/cover',
    response: BookDetailResponseSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string; role?: string };

    const book = await prisma.book.findFirst({
      where: { id: req.params.id, deleted_at: null },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }
    if (book.cover_url) {
      return res.status(409).json({ error: 'This book already has a cover' });
    }

    // Drawn on the model the pages were drawn on, so the cover matches them.
    const pin = await resolveAndPinImagePin(book);
    if (!isImageGenConfigured(pin.provider)) {
      return isImageGenConfigured()
        ? res.status(409).json({ error: pinnedProviderUnavailableError(pin.provider) })
        : res.status(501).json({ error: 'Image generation not configured' });
    }

    // The real gate, at the pinned provider's price (spendGate only reserved the
    // default rate before the book was loaded). A denial costs nothing.
    const decision = await checkQuota(user.id, 'cover', user.role === 'admin', undefined, pin);
    if (!decision.allowed) {
      sendQuotaDenied(res, decision);
      return;
    }

    const hydrated = hydrateBook(book);
    // Main character and antagonist always; a supporting character when the
    // title or blurb names them. Named in the prompt so the model knows which
    // reference is which character.
    const { referenceImages: coverRefs, portraitNames } = composeCastReferences(
      null,
      selectCastPortraitRefs(hydrated.characters, `${book.title} ${book.description}`),
      maxReferenceImages(pin),
    );

    try {
      const coverUrl = await generateCover(
        book.id,
        book.title,
        book.description,
        book.style_descriptor,
        hydrated.characters,
        coverRefs.length > 0 ? coverRefs : undefined,
        portraitNames.length > 0 ? { pin, portraitNames } : { pin },
      );

      if (coverUrl) {
        await recordUsage(user.id, 'cover', pin);
        await ensureBookPinned(book.id, pin);
        await prisma.book.update({ where: { id: book.id }, data: { cover_url: coverUrl } });
      }

      const updated = await prisma.book.findUnique({
        where: { id: book.id },
        include: { pages: { orderBy: { page_number: 'asc' } } },
      });
      if (!updated) return res.status(404).json({ error: 'Book not found' });
      res.json(hydrateBook(updated));
    } catch (err: unknown) {
      console.error('Cover generation error:', err);
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'Failed to generate the cover. ' + message });
    }
  },
);

// Generate (or regenerate) one character's canonical portrait (IV2 Phase 2).
// Mirrors /illustrate: requireAuth -> spendGate -> validate -> handler, owner-gated,
// 501 when image gen is unconfigured. A portrait is one paid image at the same
// size class as a cover, so it is metered at the existing `cover` rate rather
// than adding a fourth COST_CENTS kind. The character is addressed by :characterIndex (its
// position in the hydrated `characters` array) rather than :role, because names
// and roles aren't guaranteed unique (spec ADR sub-decision). On success the
// handler patches characters_json[index].portrait_url to the new URL and returns
// the full hydrated book so the client re-renders the cast.
router.post(
  '/:id/characters/:characterIndex/portrait',
  requireAuth,
  rateLimit(PAID_RATE_LIMITS.portrait),
  spendGate('cover'),
  validate({
    name: 'POST /api/books/:id/characters/:characterIndex/portrait',
    request: CharacterPortraitGenerateRequestSchema,
    response: CharacterPortraitGenerateResponseSchema,
  }),
  async (req: Request<{ id: string; characterIndex: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    // Same ordering as /illustrate: ownership, then mutability, then
    // capability. The 403 lands before any provider call.
    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }

    // Same pin treatment as /illustrate: a portrait for a book drawn on
    // gpt-image-1 must be drawn on gpt-image-1, or the cast stops matching the
    // pages. 409 vs 501 for the same reasons documented there.
    const pin = await resolveAndPinImagePin(book);

    if (!isImageGenConfigured(pin.provider)) {
      return isImageGenConfigured()
        ? res.status(409).json({ error: pinnedProviderUnavailableError(pin.provider) })
        : res.status(501).json({ error: 'Image generation not configured' });
    }

    const characterIndex = parseInt(req.params.characterIndex, 10);
    if (!Number.isInteger(characterIndex) || characterIndex < 0) {
      return res.status(400).json({ error: 'invalid character index' });
    }

    const hydrated = hydrateBook(book);
    const character = hydrated.characters[characterIndex];
    if (!character) {
      return res.status(404).json({ error: 'Character not found' });
    }

    const { feedback } = req.body as CharacterPortraitGenerateRequest;

    // The real gate. spendGate('cover') runs before the book — and therefore
    // the pin — is loaded, so it can only reserve at the default 4c, while an
    // openai-pinned portrait records 25c: checked at one price, charged at
    // another, and the difference escapes both ceilings one portrait at a time.
    // This mirrors the per-iteration check /illustrate already does. It lands
    // after the pin and before any provider call, so a denial costs nothing.
    const isAdmin = (res.locals.user as { role?: string }).role === 'admin';
    const decision = await checkQuota(user.id, 'cover', isAdmin, undefined, pin);
    if (!decision.allowed) {
      // Same envelope, status and Retry-After the spendGate on this very route
      // produces, so the client has one shape to handle. A portrait is a single
      // image, so there is no partial result to return the way a bulk
      // illustrate has — nothing was drawn and nothing was charged.
      sendQuotaDenied(res, decision);
      return;
    }

    try {
      const url = await generateCharacterPortrait(
        book.id,
        characterIndex,
        character.name,
        character.descriptor,
        feedback,
        book.style_descriptor,
        // A redraw WITH feedback edits the current portrait instead of drawing
        // a new character from text (character consistency audit, Dec 2026).
        // resolveStyleAnchor drops a portrait with no bytes behind it, which
        // falls back to today's prompt-only redraw rather than failing.
        feedback && character.portrait_url
          ? { pin, styleAnchor: await resolveStyleAnchor(character.portrait_url) }
          : { pin },
      );

      if (url) {
        // Provider call succeeded — charge it, at the same provider rate the
        // checkQuota above authorised it at. spendGate reserved the headroom but
        // only recordUsage writes the UsageLog row the global monthly ceiling
        // sums, so a provider miss must not consume quota.
        await recordUsage(user.id, 'cover', pin);

        // A portrait is real art on this book's account. If the book had none
        // until now, the pin is a fact rather than an intention, so record it.
        // Idempotent: a book already pinned (by evidence, by generate.ts, or by
        // an earlier page) no-ops. Note this deliberately differs from
        // *inference*, which ignores portrait slots — a portrait drawn today
        // must not drag a legacy book's pin forward, but for a book with no
        // page art at all the portrait is the only art there is.
        await ensureBookPinned(book.id, pin);

        // Patch only this character's portrait_url; leave every other character
        // and every other book field untouched. Re-read the cast from the same
        // JSON we hydrated so we round-trip the blob faithfully.
        const characters = [...hydrated.characters];
        characters[characterIndex] = { ...characters[characterIndex], portrait_url: url };
        await prisma.book.update({
          where: { id: book.id },
          data: { characters_json: JSON.stringify(characters) },
        });
      }

      const updated = await prisma.book.findUnique({
        where: { id: book.id },
        include: { pages: { orderBy: { page_number: 'asc' } } },
      });

      res.json(updated ? hydrateBook(updated) : null);
    } catch (err: unknown) {
      console.error('Portrait generation error:', err);
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: 'Failed to generate portrait. ' + message });
    }
  },
);

// List one character's portrait version history. Owner-gated; reads the
// IllustrationVersion rows stored under that character's reserved portrait slot.
router.get(
  '/:id/characters/:characterIndex/portraits',
  requireAuth,
  validate({
    name: 'GET /api/books/:id/characters/:characterIndex/portraits',
    response: CharacterPortraitVersionListResponseSchema,
  }),
  async (req: Request<{ id: string; characterIndex: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }

    const characterIndex = parseInt(req.params.characterIndex, 10);
    if (!Number.isInteger(characterIndex) || characterIndex < 0) {
      return res.status(400).json({ error: 'invalid character index' });
    }

    const versions = await listCharacterPortraitVersions(book.id, characterIndex);
    res.json(versions);
  },
);

router.get(
  '/:id/illustrations/:pageNumber',
  requireAuth,
  validate({
    name: 'GET /api/books/:id/illustrations/:pageNumber',
    response: IllustrationVersionListResponseSchema,
  }),
  async (req: Request<{ id: string; pageNumber: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }

    const versions = await listIllustrationVersions(book.id, parseInt(req.params.pageNumber));
    res.json(versions);
  },
);

router.put(
  '/:id/illustrations/:pageNumber/revert',
  requireAuth,
  validate({
    name: 'PUT /api/books/:id/illustrations/:pageNumber/revert',
    request: BookIllustrationRevertRequestSchema,
    response: BookIllustrationRevertResponseSchema,
  }),
  async (req: Request<{ id: string; pageNumber: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    const book = await prisma.book.findFirst({ where: { id: req.params.id, deleted_at: null } });
    if (!book || book.created_by !== user.id) {
      return res.status(404).json({ error: 'Book not found' });
    }
    if (!isEditable(book)) {
      return res.status(403).json({ error: PUBLISHED_IMMUTABLE_ERROR });
    }

    // Canonicalise: the client holds signed URLs (?e=&s=); history and the DB hold bare paths.
    const url = mediaPath((req.body as BookIllustrationRevertRequest).url);

    const pageNum = parseInt(req.params.pageNumber);

    // The URL must be one this server already wrote for THIS page (#100). Zod only
    // enforces `.min(1)`, so without this the body is stored verbatim into
    // `Page.illustration_url` and three things become possible on your own draft:
    // an absolute `http://evil.example/x.png` rendered as your book's art and shipped
    // to every reader if the draft is later published; another book's illustration
    // pointed at from this one, since only the path's book id is checked; and a junk
    // path that yields a broken image rather than an error.
    //
    // Checking membership in the page's own history closes all three at once, because
    // every URL `listIllustrationVersions` returns is one we produced. It also keeps
    // pre-`IllustrationVersion` books working: that helper synthesizes history from
    // the filesystem when the table has no rows for the page.
    //
    // Deliberately not a URL-shape check. A regex allowing `/illustrations/...` would
    // still permit another book's art, and would need revisiting the moment the
    // storage layout moves.
    const history = await listIllustrationVersions(book.id, pageNum);
    if (!history.some(v => mediaPath(v.url) === url)) {
      return res
        .status(400)
        .json({ error: "That illustration is not in this page's history" });
    }

    await prisma.page.update({
      where: { book_id_page_number: { book_id: book.id, page_number: pageNum } },
      data: { illustration_url: url },
    });

    const updated = await prisma.book.findUnique({
      where: { id: book.id },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });

    res.json(updated ? hydrateBook(updated) : null);
  },
);

// Filename-safe slug for the Content-Disposition header. Local on purpose —
// one call site, and a slug library is a dependency we don't need.
function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'storybook'
  );
}

// POST, not GET: this performs real work (image reads + layout + render), and
// PS2 will send a body (`{ format: 'screen' | 'print' }`) that GET can't carry
// without breaking cache semantics. Don't "fix" it to GET.
//
// Wire-shape carve-out (OPS.3 / ADR-003): the 2xx response is a binary stream,
// so `validate()` is mounted request-only — there is no JSON success shape to
// pin. The route test asserts Content-Type + Content-Disposition + the %PDF-
// magic bytes instead, and pins the JSON error envelope on every failure code.
router.post(
  '/:id/pdf',
  requireAuth,
  validate({
    name: 'POST /api/books/:id/pdf',
    request: BookPdfRequestSchema,
  }),
  async (req: Request<{ id: string }>, res: Response) => {
    const user = res.locals.user as { id: string };

    // Authorization mirrors GET /api/books/:id exactly: soft-deleted and
    // other-people's drafts are both 404, never 403 — we don't confirm a book
    // exists to someone who isn't allowed to see it.
    const book = await prisma.book.findFirst({
      where: { id: req.params.id, deleted_at: null },
      include: { pages: { orderBy: { page_number: 'asc' } } },
    });
    if (!book || (book.status === 'draft' && book.created_by !== user.id)) {
      return res.status(404).json({ error: 'Book not found' });
    }

    // Render fully before touching `res`. renderToStream resolves before any
    // byte reaches the socket, so a render failure can still return a JSON
    // envelope — once headers flush, we'd be stuck mid-PDF (spec §Risks).
    let stream: NodeJS.ReadableStream;
    try {
      stream = await renderBookPdf(book);
    } catch (err: unknown) {
      console.error('[pdf] render error:', err);
      return res.status(500).json({ error: 'Failed to render PDF.' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${slugify(book.title)}.pdf"`);

    stream.on('error', (err: unknown) => {
      console.error('[pdf] stream error:', err);
      res.destroy();
    });
    stream.pipe(res);
  },
);

export default router;
