import { test, expect } from '@playwright/test';
import { registerOwner, seedAuth, deleteUsers } from '../_editPublished';
import { forEachTheme, expectNoHorizontalOverflow, expectTapTargets } from './_helpers';

/**
 * Create a Book, picture modes: the cast is drawn on its own step BEFORE the cover or
 * any page, so the first illustrations already use the portraits.
 *
 * Done-criterion #2 (ADR-009): this spec claims the CORRECTNESS half only (no horizontal
 * overflow, 44px tap targets on the new step's controls, both themes, both mobile
 * viewports). The AESTHETIC half of the "Meet your cast" step needs a human look.
 *
 * Spend: every paid route this flow touches is stubbed before the first navigation, so
 * the spec never reaches Claude or the image provider. The ordering itself (portraits
 * before cover and pages) is pinned in client/src/pages/__tests__/CreateBookCast.test.tsx.
 */

// 1x1 transparent PNG, so the stubbed portraits render as images rather than broken icons.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const BOOK_ID = 'e2e-cast-book';

test.describe('Create a Book: cast before pictures', () => {
  test.setTimeout(120_000);
  const createdEmails: string[] = [];

  test.afterAll(async ({ request }) => {
    await deleteUsers(request, createdEmails);
  });

  test('picture modes show the cast step before any image is drawn', async ({ page, request }) => {
    const characters: { role: string; name: string; portrait_url?: string }[] = [
      { role: 'primary', name: 'Luna' },
      { role: 'antagonist', name: 'Fog' },
      { role: 'supporting', name: 'Pip' },
    ];
    const book = () => ({ id: BOOK_ID, characters, cover_url: null, pages: [] });
    const paintCalls: string[] = [];

    await page.route('**/api/generate', (route) => route.fulfill({ json: book() }));
    await page.route(`**/api/books/${BOOK_ID}/characters/*/portrait`, (route) => {
      const index = Number(route.request().url().match(/characters\/(\d+)\/portrait/)![1]);
      characters[index] = { ...characters[index]!, portrait_url: `/illustrations/${BOOK_ID}/portrait-${index}.png` };
      return route.fulfill({ json: book() });
    });
    await page.route(`**/api/books/${BOOK_ID}/{cover,illustrate}`, (route) => {
      paintCalls.push(route.request().url());
      return route.fulfill({ json: book() });
    });
    await page.route(`**/illustrations/${BOOK_ID}/**`, (route) =>
      route.fulfill({ body: PNG, contentType: 'image/png' }),
    );

    await page.goto('/');
    await forEachTheme(page, async () => {
      const user = await registerOwner(request, 'create-cast');
      createdEmails.push(user.email);
      await seedAuth(page, user);
      characters.forEach((c) => delete c.portrait_url);
      await page.evaluate(() => sessionStorage.clear());
      await page.goto('/create');

      await page.getByRole('button', { name: /Adventure/ }).click();
      await page.getByRole('button', { name: 'Next' }).click();
      await page.getByRole('button', { name: /Add antagonist/ }).click();
      await page.getByRole('button', { name: /Add supporting character/ }).click();
      await page.getByPlaceholder(/^Name/).nth(0).fill('Luna');
      await page.getByPlaceholder(/^Name/).nth(1).fill('Fog');
      await page.getByPlaceholder(/^Name/).nth(2).fill('Pip');
      await page.getByRole('button', { name: 'Ages 4-7' }).click();
      await page.getByRole('button', { name: 'Next' }).click();

      // Step 3 picture choice: fits the phone, each tile is a full-size tap target,
      // and no tile carries a price.
      await expect(page.getByRole('group', { name: 'Pictures' })).not.toContainText('$');
      await expectNoHorizontalOverflow(page);
      await expectTapTargets(page, 'main [aria-label="Pictures"] button');

      await page.getByRole('button', { name: /Cover picture/ }).click();
      await page.getByRole('button', { name: /Write My Story/ }).click();

      await expect(page.getByRole('heading', { name: 'Meet your cast' })).toBeVisible();
      await expect(page.getByRole('img', { name: 'Portrait of Luna' })).toBeVisible();
      await expect(page.getByRole('img', { name: 'Portrait of Fog' })).toBeVisible();
      // Supporting characters get a portrait too, so they look the same on every page.
      await expect(page.getByRole('img', { name: 'Portrait of Pip' })).toBeVisible();
      await expect(page.getByRole('button', { name: /Illustrate my book/ })).toBeEnabled();
      expect(paintCalls).toEqual([]);

      await expectNoHorizontalOverflow(page);
      await expectTapTargets(
        page,
        'main li button, main button:has-text("Illustrate my book"), main button:has-text("Open my book")',
      );
    });
  });
});
