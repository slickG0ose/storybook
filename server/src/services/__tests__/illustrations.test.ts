import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { rm, mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import prisma from '../../db/prisma';
import { resetDatabase } from '../../__tests__/setup';
import {
  generateIllustration,
  generateCover,
  isImageGenConfigured,
  isUsableApiKey,
  getImageGenerator,
  generateCharacterPortrait,
  listCharacterPortraitVersions,
  resolveStyleAnchor,
  composeReferenceImages,
  MAX_REFERENCE_IMAGES,
  DEFAULT_STYLE,
  buildIllustrationPrompt,
  buildCoverPrompt,
  buildPortraitPrompt,
  selectCastPortraitRefs,
  composeCastReferences,
  maxReferenceImages,
} from '../illustrations';
import { FalImageGenerator } from '../providers/fal';

// generateIllustration writes a real file to public/illustrations/<bookId>/
// during the test. We clean that directory up afterwards so we don't pollute
// the dev server's filesystem. The DB row is what we actually assert on.
const TEST_BOOK_ID = 'illustration-test-book';

// Test-only book row. Never a seed-book id: seed-book directories hold committed
// art fixtures, and these suites rm -rf the directory they write into.
async function createTestBook(id: string): Promise<void> {
  await prisma.book.create({
    data: {
      id,
      title: 'Illustration Test Book',
      author: 'Test',
      description: 'Fixture for illustration service tests.',
      theme: 'fantasy',
      age_range: '4-7',
      cover_emoji: '\u{1F31F}',
      cover_color: '#7c3aed',
      price: 1,
    },
  });
}
const ILLUSTRATIONS_DIR = join(import.meta.dirname, '../../../public/illustrations', TEST_BOOK_ID);

// A 1x1 transparent PNG, base64-encoded — minimal valid image bytes to
// satisfy the writeFile call without depending on a real OpenAI response.
const FAKE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

describe('generateIllustration service', () => {
  let originalFetch: typeof fetch;
  let originalApiKey: string | undefined;
  let originalProvider: string | undefined;

  beforeEach(async () => {
    await resetDatabase();
    await createTestBook(TEST_BOOK_ID);
    originalFetch = globalThis.fetch;
    originalApiKey = process.env.OPENAI_API_KEY;
    originalProvider = process.env.IMAGE_PROVIDER;
    // Pin the provider to openai so the OpenAI path runs; the service default
    // is now 'fal' (which gates on FAL_KEY).
    process.env.IMAGE_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'sk-test';

    // Mock the OpenAI image generation HTTP call. The service expects a JSON
    // response shaped like { data: [{ b64_json }] }.
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ b64_json: FAKE_PNG_B64 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) {
      delete process.env.OPENAI_API_KEY;
    } else {
      process.env.OPENAI_API_KEY = originalApiKey;
    }
    if (originalProvider === undefined) {
      delete process.env.IMAGE_PROVIDER;
    } else {
      process.env.IMAGE_PROVIDER = originalProvider;
    }
    // Clean up any files the test wrote.
    try {
      await rm(ILLUSTRATIONS_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('writes an IllustrationVersion row when generation succeeds', async () => {
    const url = await generateIllustration(
      TEST_BOOK_ID,
      1,
      'A purple cat under the moon',
      'make the moon bigger',
      null,
      [],
    );

    expect(url).toMatch(/^\/illustrations\/illustration-test-book\/page-1(-v\d+)?\.png$/);

    const rows = await prisma.illustrationVersion.findMany({
      where: { book_id: TEST_BOOK_ID, page_number: 1 },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].version).toBe(1);
    expect(rows[0].url).toBe(url);
    expect(rows[0].feedback).toBe('make the moon bigger');
  });
});

// Provider-parity check: with IMAGE_PROVIDER=fal the public service functions
// must write the SAME illustrationVersion row + return the SAME /illustrations/
// URL contract as the OpenAI path above. The provider difference (Fal's
// two-leg { images: [{ url }] } -> bytes-download flow vs OpenAI's
// { data: [{ b64_json }] }) is invisible to the persistence layer — that is
// the contract this block pins. The OpenAI test above stays the regression
// oracle and is intentionally left untouched.
describe('generateIllustration service (Fal provider)', () => {
  let originalFetch: typeof fetch;
  let originalFalKey: string | undefined;
  let originalProvider: string | undefined;

  beforeEach(async () => {
    await resetDatabase();
    await createTestBook(TEST_BOOK_ID);
    originalFetch = globalThis.fetch;
    originalFalKey = process.env.FAL_KEY;
    originalProvider = process.env.IMAGE_PROVIDER;
    process.env.IMAGE_PROVIDER = 'fal';
    process.env.FAL_KEY = 'fal-test';

    // Mock the two-leg Fal flow: (1) the synchronous run returns a Fal-shaped
    // JSON body { images: [{ url }] }; (2) downloading that url returns the
    // fake PNG bytes. Reuses the same FAKE_PNG_B64 the OpenAI path uses.
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ images: [{ url: 'https://fal.example/img.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(Buffer.from(FAKE_PNG_B64, 'base64'), { status: 200 }),
      ) as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalFalKey === undefined) {
      delete process.env.FAL_KEY;
    } else {
      process.env.FAL_KEY = originalFalKey;
    }
    if (originalProvider === undefined) {
      delete process.env.IMAGE_PROVIDER;
    } else {
      process.env.IMAGE_PROVIDER = originalProvider;
    }
    try {
      await rm(ILLUSTRATIONS_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('writes the same IllustrationVersion row + URL contract as the OpenAI path', async () => {
    const url = await generateIllustration(
      TEST_BOOK_ID,
      1,
      'A purple cat under the moon',
      'make the moon bigger',
      null,
      [],
    );

    expect(url).toMatch(/^\/illustrations\/illustration-test-book\/page-1(-v\d+)?\.png$/);

    const rows = await prisma.illustrationVersion.findMany({
      where: { book_id: TEST_BOOK_ID, page_number: 1 },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].version).toBe(1);
    expect(rows[0].url).toBe(url);
    expect(rows[0].feedback).toBe('make the moon bigger');
  });

  it('generateCover writes the PNG + returns the cover URL but writes NO version row', async () => {
    const url = await generateCover(
      TEST_BOOK_ID,
      'Luna and the Star Garden',
      'A purple cat tending a garden of stars',
      null,
      [],
    );

    expect(url).toBe(`/illustrations/${TEST_BOOK_ID}/cover.png`);

    // Asymmetry preserved: cover generation does NOT write an
    // illustrationVersion row (only generateIllustration does).
    const rows = await prisma.illustrationVersion.findMany({
      where: { book_id: TEST_BOOK_ID },
    });
    expect(rows).toHaveLength(0);
  });
});

describe('isImageGenConfigured', () => {
  let originalProvider: string | undefined;
  let originalOpenAiKey: string | undefined;
  let originalFalKey: string | undefined;

  beforeEach(() => {
    originalProvider = process.env.IMAGE_PROVIDER;
    originalOpenAiKey = process.env.OPENAI_API_KEY;
    originalFalKey = process.env.FAL_KEY;
    delete process.env.IMAGE_PROVIDER;
    delete process.env.OPENAI_API_KEY;
    delete process.env.FAL_KEY;
  });

  afterEach(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore('IMAGE_PROVIDER', originalProvider);
    restore('OPENAI_API_KEY', originalOpenAiKey);
    restore('FAL_KEY', originalFalKey);
  });

  it('gates on FAL_KEY when provider defaults to fal', () => {
    // No IMAGE_PROVIDER set -> default 'fal'.
    expect(isImageGenConfigured()).toBe(false);
    process.env.OPENAI_API_KEY = 'sk-test'; // wrong provider's key — ignored
    expect(isImageGenConfigured()).toBe(false);
    process.env.FAL_KEY = 'fal-test';
    expect(isImageGenConfigured()).toBe(true);
  });

  it('gates on FAL_KEY when provider is explicitly fal', () => {
    process.env.IMAGE_PROVIDER = 'fal';
    expect(isImageGenConfigured()).toBe(false);
    process.env.FAL_KEY = 'fal-test';
    expect(isImageGenConfigured()).toBe(true);
  });

  it('gates on OPENAI_API_KEY when provider is openai', () => {
    process.env.IMAGE_PROVIDER = 'openai';
    expect(isImageGenConfigured()).toBe(false);
    process.env.FAL_KEY = 'fal-test'; // wrong provider's key — ignored
    expect(isImageGenConfigured()).toBe(false);
    process.env.OPENAI_API_KEY = 'sk-test';
    expect(isImageGenConfigured()).toBe(true);
  });

  // Pin-aware overload. The no-argument form above is the regression oracle and
  // is left untouched; these cover the explicit-provider form the 409 gate needs
  // (Task 5) to tell "nothing configured" from "not THIS book's provider".
  it('gates on the NAMED provider key when given an argument, ignoring IMAGE_PROVIDER', () => {
    process.env.IMAGE_PROVIDER = 'fal';
    process.env.FAL_KEY = 'fal-test';

    expect(isImageGenConfigured('fal')).toBe(true);
    expect(isImageGenConfigured('openai')).toBe(false);
    // ...and the env default is unaffected by asking about another provider.
    expect(isImageGenConfigured()).toBe(true);

    process.env.OPENAI_API_KEY = 'sk-test';
    expect(isImageGenConfigured('openai')).toBe(true);

    delete process.env.FAL_KEY;
    expect(isImageGenConfigured('fal')).toBe(false);
    expect(isImageGenConfigured('openai')).toBe(true);
    expect(isImageGenConfigured()).toBe(false); // env default is still fal
  });
});

// Presence is not usability. `.env.example` ships `OPENAI_API_KEY=your-api-key-here`
// and a `.env` copied without editing counts as "configured" under a `!!` check,
// so the 409 that ADR-013 dec 5 promises never fires and the caller gets a 500
// with a raw provider stack trace instead.
describe('isUsableApiKey', () => {
  it('rejects missing, empty, and whitespace-only values', () => {
    expect(isUsableApiKey(undefined)).toBe(false);
    expect(isUsableApiKey(null)).toBe(false);
    expect(isUsableApiKey('')).toBe(false);
    expect(isUsableApiKey('   ')).toBe(false);
    expect(isUsableApiKey('\t\n ')).toBe(false);
  });

  it('rejects the .env.example literal in every casing and separator it appears as', () => {
    expect(isUsableApiKey('your-api-key-here')).toBe(false);
    expect(isUsableApiKey('YOUR-API-KEY-HERE')).toBe(false);
    expect(isUsableApiKey('your_api_key_here')).toBe(false);
    expect(isUsableApiKey('  your-api-key-here  ')).toBe(false);
  });

  it('rejects the common placeholder families', () => {
    // your-*-key
    expect(isUsableApiKey('your-key')).toBe(false);
    expect(isUsableApiKey('your-api-key')).toBe(false);
    expect(isUsableApiKey('your-openai-key')).toBe(false);
    expect(isUsableApiKey('your-fal-key-here')).toBe(false);
    // changeme
    expect(isUsableApiKey('changeme')).toBe(false);
    expect(isUsableApiKey('change-me')).toBe(false);
    expect(isUsableApiKey('CHANGEME')).toBe(false);
    // all-x
    expect(isUsableApiKey('xxx')).toBe(false);
    expect(isUsableApiKey('xxxxxxxxxxxxxxxx')).toBe(false);
    // angle brackets
    expect(isUsableApiKey('<your-api-key>')).toBe(false);
    expect(isUsableApiKey('<paste key here>')).toBe(false);
    // misc template filler
    expect(isUsableApiKey('placeholder')).toBe(false);
    expect(isUsableApiKey('TODO')).toBe(false);
  });

  // The fence that matters most. A false positive here locks a user out of a
  // provider whose key is genuinely fine — strictly worse than the bug this
  // predicate fixes — so it matches whole-value placeholder SHAPES only and
  // deliberately validates no vendor key format (no `sk-` requirement, no
  // length floor, no charset rule).
  it('accepts genuine keys, including ones that merely CONTAIN placeholder words', () => {
    expect(isUsableApiKey('sk-test')).toBe(true);
    expect(isUsableApiKey('fal-test')).toBe(true);
    expect(isUsableApiKey('sk-proj-1a2B3c4D5e6F7g8H9i0J')).toBe(true);
    // Fal's uuid:hex shape.
    expect(isUsableApiKey('9f8e7d6c-1234-4abc-8def-0123456789ab:abcdef0123456789')).toBe(true);
    // Substring matches must NOT trip the guard.
    expect(isUsableApiKey('sk-changeme123')).toBe(true);
    expect(isUsableApiKey('sk-your-api-key-here-but-actually-real')).toBe(true);
    expect(isUsableApiKey('sk-xxxxQ7')).toBe(true);
    expect(isUsableApiKey('placeholder-9f8e7d6c')).toBe(true);
    // No format rule: a key that looks nothing like today's vendor prefixes is
    // still usable, because vendor prefixes change and this must not guess.
    expect(isUsableApiKey('abc')).toBe(true);
    expect(isUsableApiKey('1234567890')).toBe(true);
  });
});

// The gate composed with the predicate above: a placeholder key must read as
// UNCONFIGURED for that provider, which is what turns the observed 500 into the
// 409/501 pair the routes already implement.
describe('isImageGenConfigured with placeholder keys', () => {
  let originalProvider: string | undefined;
  let originalOpenAiKey: string | undefined;
  let originalFalKey: string | undefined;

  beforeEach(() => {
    originalProvider = process.env.IMAGE_PROVIDER;
    originalOpenAiKey = process.env.OPENAI_API_KEY;
    originalFalKey = process.env.FAL_KEY;
    delete process.env.IMAGE_PROVIDER;
    delete process.env.OPENAI_API_KEY;
    delete process.env.FAL_KEY;
  });

  afterEach(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    restore('IMAGE_PROVIDER', originalProvider);
    restore('OPENAI_API_KEY', originalOpenAiKey);
    restore('FAL_KEY', originalFalKey);
  });

  it('treats a placeholder OPENAI_API_KEY as unconfigured', () => {
    process.env.OPENAI_API_KEY = 'your-api-key-here';
    expect(isImageGenConfigured('openai')).toBe(false);
    process.env.OPENAI_API_KEY = 'sk-test';
    expect(isImageGenConfigured('openai')).toBe(true);
  });

  it('treats a placeholder FAL_KEY as unconfigured, including via the env default', () => {
    process.env.FAL_KEY = 'your-api-key-here';
    expect(isImageGenConfigured('fal')).toBe(false);
    expect(isImageGenConfigured()).toBe(false); // default provider is fal
    process.env.FAL_KEY = '   ';
    expect(isImageGenConfigured()).toBe(false);
    process.env.FAL_KEY = 'fal-test';
    expect(isImageGenConfigured()).toBe(true);
  });

  // The 409-vs-501 distinction depends on exactly this: one provider usable,
  // the other only *present*.
  it('reports a placeholder-keyed provider as unconfigured while a real-keyed one stays configured', () => {
    process.env.IMAGE_PROVIDER = 'fal';
    process.env.FAL_KEY = 'fal-test';
    process.env.OPENAI_API_KEY = 'your-api-key-here';

    expect(isImageGenConfigured('openai')).toBe(false);
    expect(isImageGenConfigured('fal')).toBe(true);
    expect(isImageGenConfigured()).toBe(true);
  });
});

// Re-roll style consistency: the BOOK's pin decides which provider serves it,
// not IMAGE_PROVIDER. A book drawn on gpt-image-1 before the 2026-06-05 Fal
// cutover must keep re-rolling on gpt-image-1 even though the environment now
// defaults to Fal — that silent provider swap is the reported bug.
describe('pin-aware provider selection', () => {
  const BOOK_ID = 'illustration-test-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  const ENV_KEYS = [
    'IMAGE_PROVIDER',
    'OPENAI_API_KEY',
    'FAL_KEY',
    'OPENAI_IMAGE_MODEL',
    'FAL_IMAGE_MODEL',
  ] as const;

  let originalFetch: typeof fetch;
  let originalEnv: Record<string, string | undefined>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDatabase();
    await createTestBook(BOOK_ID);
    originalFetch = globalThis.fetch;
    originalEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];

    // The environment default is Fal, with BOTH keys present: so if a pinned
    // book routed to the env default rather than its pin, the call would
    // succeed against the wrong provider instead of failing loudly.
    process.env.IMAGE_PROVIDER = 'fal';
    process.env.FAL_KEY = 'fal-test';
    process.env.OPENAI_API_KEY = 'sk-test';

    // Serve both provider response shapes off one mock, keyed on the URL.
    fetchMock = vi.fn(async (input: unknown) => {
      const u = typeof input === 'string' ? input : String(input);
      if (u.startsWith('https://api.openai.com/')) {
        return new Response(JSON.stringify({ data: [{ b64_json: FAKE_PNG_B64 }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (u.startsWith('https://fal.run/')) {
        return new Response(JSON.stringify({ images: [{ url: 'https://fal.example/out.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(Buffer.from(FAKE_PNG_B64, 'base64'), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    for (const k of ENV_KEYS) {
      const v = originalEnv[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      await rm(BASE_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('getImageGenerator returns the pinned provider, overriding IMAGE_PROVIDER', () => {
    expect(getImageGenerator().name).toBe('fal');
    expect(getImageGenerator({ provider: 'openai', model: 'gpt-image-1' }).name).toBe('openai');
    expect(getImageGenerator({ provider: 'fal', model: 'fal-ai/flux-pro/v1.1' }).name).toBe('fal');
  });

  it('generates a pinned-openai book through the OpenAI endpoint with the pinned model', async () => {
    // The env model override points elsewhere: the pin must beat it, or a legacy
    // book would re-roll on whatever model the server is configured for today.
    process.env.OPENAI_IMAGE_MODEL = 'gpt-image-9';

    const url = await generateIllustration(
      BOOK_ID, 1, 'a scene', undefined, null, [], undefined,
      { pin: { provider: 'openai', model: 'gpt-image-1' } },
    );

    expect(url).toMatch(/^\/illustrations\/illustration-test-book\/page-1(-v\d+)?\.png$/);

    const [requestUrl, init] = fetchMock.mock.calls[0];
    expect(requestUrl).toBe('https://api.openai.com/v1/images/generations');
    const body = JSON.parse((init as { body: string }).body);
    expect(body.model).toBe('gpt-image-1');
    // Nothing was sent to Fal, despite IMAGE_PROVIDER=fal and FAL_KEY being set.
    for (const call of fetchMock.mock.calls) {
      expect(String(call[0])).not.toContain('fal.run');
    }
  });

  it('returns null without calling any provider when the PINNED provider is unconfigured', async () => {
    // Fal is configured and is the env default — the pre-pin code would have
    // happily generated here, on the wrong model. That is the bug.
    delete process.env.OPENAI_API_KEY;

    const url = await generateIllustration(
      BOOK_ID, 1, 'a scene', undefined, null, [], undefined,
      { pin: { provider: 'openai', model: 'gpt-image-1' } },
    );

    expect(url).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('threads the pin through generateCover and generateCharacterPortrait too', async () => {
    const pin = { provider: 'openai' as const, model: 'gpt-image-1' };

    await generateCover(BOOK_ID, 'Luna', 'a cover scene', null, [], undefined, { pin });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.openai.com/v1/images/generations');

    fetchMock.mockClear();
    await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a purple cat', undefined, null, { pin });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://api.openai.com/v1/images/generations');
  });
});

// The pin carries a base model, and on the prompt-only path Fal must use it
// instead of FAL_IMAGE_MODEL. The reference-bearing path is deliberately NOT
// pin-driven: Kontext is the only Fal model that accepts an input image
// (ADR-007 dec 4), so the pin selects the provider family and the reference
// count still selects the model within it.
describe('FalImageGenerator base model from the pin', () => {
  const BOOK_ID = 'fal-pin-fixture-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  const PORTRAIT = `/illustrations/${BOOK_ID}/portrait-1000.png`;
  const PINNED_MODEL = 'fal-ai/flux-pro/v1.1-ultra';

  let originalFetch: typeof fetch;
  let originalFalKey: string | undefined;
  let originalFalModel: string | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    originalFalKey = process.env.FAL_KEY;
    originalFalModel = process.env.FAL_IMAGE_MODEL;
    process.env.FAL_KEY = 'fal-test';
    delete process.env.FAL_IMAGE_MODEL;

    await mkdir(BASE_DIR, { recursive: true });
    await writeFile(join(BASE_DIR, 'portrait-1000.png'), Buffer.from(FAKE_PNG_B64, 'base64'));

    fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ images: [{ url: 'https://fal.example/out.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(Buffer.from(FAKE_PNG_B64, 'base64'), { status: 200 }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalFalKey === undefined) delete process.env.FAL_KEY;
    else process.env.FAL_KEY = originalFalKey;
    if (originalFalModel === undefined) delete process.env.FAL_IMAGE_MODEL;
    else process.env.FAL_IMAGE_MODEL = originalFalModel;
    try {
      await rm(BASE_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('posts to the constructor base model on the prompt-only path', async () => {
    await new FalImageGenerator(PINNED_MODEL).generate('a purple cat under the moon');

    expect(fetchMock.mock.calls[0][0]).toBe(`https://fal.run/${PINNED_MODEL}`);
  });

  it('beats FAL_IMAGE_MODEL when both are set', async () => {
    process.env.FAL_IMAGE_MODEL = 'fal-ai/flux-pro/v1.1';

    await new FalImageGenerator(PINNED_MODEL).generate('a purple cat under the moon');

    expect(fetchMock.mock.calls[0][0]).toBe(`https://fal.run/${PINNED_MODEL}`);
  });

  it('still routes to Kontext with exactly one reference, base model notwithstanding', async () => {
    await new FalImageGenerator(PINNED_MODEL).generate('a hero on a hill', {
      referenceImages: [PORTRAIT],
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://fal.run/fal-ai/flux-pro/kontext');
    const body = JSON.parse((init as { body: string }).body);
    expect(body.image_url).toMatch(/^data:image\/png;base64,/);
  });

  it('falls back to FAL_IMAGE_MODEL then the default when no base model is pinned', async () => {
    // Unpinned construction is exactly today's behaviour — this is the
    // regression guard for callers that pass no pin at all.
    await new FalImageGenerator().generate('a purple cat under the moon');

    expect(fetchMock.mock.calls[0][0]).toBe('https://fal.run/fal-ai/flux-pro/v1.1');
  });
});

// IV2 Phase 2: when referenceImages are present, FalImageGenerator routes to
// FLUX Kontext instead of Flux Pro 1.1 — single ref -> fal-ai/flux-pro/kontext
// with an inlined image_url; 2+ refs -> fal-ai/flux-pro/kontext/multi with an
// image_urls array. References travel inline as base64 data URIs (option b), so
// these tests write a real fixture portrait to the illustrations base on disk.
// The no-reference Flux Pro 1.1 path stays byte-identical (covered by the
// provider-parity block above, intentionally left untouched).
describe('FalImageGenerator Kontext reference path', () => {
  const BOOK_ID = 'kontext-fixture-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  const PORTRAIT_0 = `/illustrations/${BOOK_ID}/portrait-1000.png`;
  const PORTRAIT_1 = `/illustrations/${BOOK_ID}/portrait-1001.png`;

  let originalFetch: typeof fetch;
  let originalFalKey: string | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    originalFetch = globalThis.fetch;
    originalFalKey = process.env.FAL_KEY;
    process.env.FAL_KEY = 'fal-test';

    // Write real fixture portraits so the data-URI resolver can read them.
    await mkdir(BASE_DIR, { recursive: true });
    await writeFile(join(BASE_DIR, 'portrait-1000.png'), Buffer.from(FAKE_PNG_B64, 'base64'));
    await writeFile(join(BASE_DIR, 'portrait-1001.png'), Buffer.from(FAKE_PNG_B64, 'base64'));

    // Two-leg Fal flow: run -> { images: [{ url }] }; download -> PNG bytes.
    fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ images: [{ url: 'https://fal.example/out.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(Buffer.from(FAKE_PNG_B64, 'base64'), { status: 200 }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalFalKey === undefined) delete process.env.FAL_KEY;
    else process.env.FAL_KEY = originalFalKey;
    try {
      await rm(BASE_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('routes a single reference to fal-ai/flux-pro/kontext with an inlined image_url', async () => {
    const buf = await new FalImageGenerator().generate('a hero on a hill', {
      referenceImages: [PORTRAIT_0],
    });

    expect(Buffer.isBuffer(buf)).toBe(true);

    // First fetch leg = the Kontext run call.
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://fal.run/fal-ai/flux-pro/kontext');
    const body = JSON.parse(init.body);
    expect(body.prompt).toBe('a hero on a hill');
    expect(typeof body.image_url).toBe('string');
    expect(body.image_url).toMatch(/^data:image\/png;base64,/);
    expect(body.image_urls).toBeUndefined();
  });

  it('routes 2+ references to fal-ai/flux-pro/kontext/multi with an image_urls array', async () => {
    await new FalImageGenerator().generate('two heroes', {
      referenceImages: [PORTRAIT_0, PORTRAIT_1],
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://fal.run/fal-ai/flux-pro/kontext/multi');
    const body = JSON.parse(init.body);
    expect(body.prompt).toBe('two heroes');
    expect(Array.isArray(body.image_urls)).toBe(true);
    expect(body.image_urls).toHaveLength(2);
    for (const u of body.image_urls) {
      expect(u).toMatch(/^data:image\/png;base64,/);
    }
    expect(body.image_url).toBeUndefined();
  });

  describe('on a book pinned to Nano Banana 3', () => {
    it.each([1, 5])('sends %i reference(s) to its edit endpoint', async n => {
      await new FalImageGenerator('google/nano-banana-3/edit').generate('heroes', {
        referenceImages: Array.from({ length: n }, () => PORTRAIT_0),
      });

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://fal.run/google/nano-banana-3/edit');
      const { image_urls, ...rest } = JSON.parse(init.body);
      expect(image_urls).toHaveLength(n);
      for (const u of image_urls) expect(u).toMatch(/^data:image\/png;base64,/);
      expect(rest).toEqual({ prompt: 'heroes', aspect_ratio: '1:1', resolution: '1K', output_format: 'png' });
    });

    it('draws a picture with no references on Flux Pro 1.1', async () => {
      await new FalImageGenerator('google/nano-banana-3/edit').generate('a first portrait');
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://fal.run/fal-ai/flux-pro/v1.1');
      expect(JSON.parse(init.body)).toEqual({
        prompt: 'a first portrait', image_size: 'square_hd', num_images: 1, output_format: 'png',
      });
    });
  });

  it('keeps a Flux-pinned book on Kontext', async () => {
    await new FalImageGenerator('fal-ai/flux-pro/v1.1').generate('a hero', { referenceImages: [PORTRAIT_0] });
    expect(fetchMock.mock.calls[0][0]).toBe('https://fal.run/fal-ai/flux-pro/kontext');
  });

  it('throws a clear error when a reference file is missing on disk', async () => {
    await expect(
      new FalImageGenerator().generate('prompt', {
        referenceImages: [`/illustrations/${BOOK_ID}/portrait-9999.png`],
      }),
    ).rejects.toThrow(/Reference image not found on disk/);
    // No HTTP call should have been made — resolution fails before the fetch.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// IV2 Phase 2: generateCharacterPortrait generates ONE character's canonical
// portrait, prompt-only on the current provider (Flux Pro 1.1 — NOT Kontext,
// since the portrait IS the reference). It writes portrait-<slot>.png and an
// IllustrationVersion row keyed on the sentinel portrait slot
// (PORTRAIT_SLOT_BASE + characterIndex = 1000 + index), giving free per-
// character version numbering off the existing @@unique constraint. Uses a
// test book so the IllustrationVersion FK is satisfied.
describe('generateCharacterPortrait service', () => {
  const BOOK_ID = 'illustration-test-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  // characterIndex 0 -> slot 1000; characterIndex 1 -> slot 1001.
  const SLOT_0 = 1000;
  const SLOT_1 = 1001;

  let originalFetch: typeof fetch;
  let originalFalKey: string | undefined;
  let originalProvider: string | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDatabase();
    await createTestBook(BOOK_ID);
    originalFetch = globalThis.fetch;
    originalFalKey = process.env.FAL_KEY;
    originalProvider = process.env.IMAGE_PROVIDER;
    process.env.IMAGE_PROVIDER = 'fal';
    process.env.FAL_KEY = 'fal-test';

    // Two-leg Fal flow per call: run -> { images: [{ url }] }; download -> bytes.
    // Default mock returns the run body on odd calls, bytes on even calls.
    fetchMock = vi.fn(async (input: unknown) => {
      const u = typeof input === 'string' ? input : String(input);
      if (u.startsWith('https://fal.run/')) {
        return new Response(JSON.stringify({ images: [{ url: 'https://fal.example/out.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(Buffer.from(FAKE_PNG_B64, 'base64'), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalFalKey === undefined) delete process.env.FAL_KEY;
    else process.env.FAL_KEY = originalFalKey;
    if (originalProvider === undefined) delete process.env.IMAGE_PROVIDER;
    else process.env.IMAGE_PROVIDER = originalProvider;
    try {
      await rm(BASE_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('writes a portrait file + sentinel-slot IllustrationVersion row and returns the URL', async () => {
    const url = await generateCharacterPortrait(
      BOOK_ID,
      0,
      'Luna',
      'a curious purple cat',
      undefined,
      null,
    );

    expect(url).toBe(`/illustrations/${BOOK_ID}/portrait-${SLOT_0}.png`);

    const rows = await prisma.illustrationVersion.findMany({
      where: { book_id: BOOK_ID, page_number: SLOT_0 },
      orderBy: { version: 'asc' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].page_number).toBe(SLOT_0);
    expect(rows[0].version).toBe(1);
    expect(rows[0].url).toBe(url);
    expect(rows[0].feedback).toBeNull();
  });

  it('generates the portrait prompt-only (Flux Pro 1.1), NOT the Kontext reference path', async () => {
    await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a curious purple cat', undefined, null);

    // First fetch leg = the Fal run call. Must be the prompt-only model, and the
    // body must carry NO reference image fields.
    const [runUrl, init] = fetchMock.mock.calls[0];
    expect(runUrl).toBe('https://fal.run/fal-ai/flux-pro/v1.1');
    const body = JSON.parse((init as { body: string }).body);
    expect(body.prompt).toContain('Luna');
    expect(body.image_url).toBeUndefined();
    expect(body.image_urls).toBeUndefined();
  });

  it('regenerate-with-feedback bumps to version 2 in the same slot and persists feedback', async () => {
    const v1 = await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a curious purple cat', undefined, null);
    expect(v1).toBe(`/illustrations/${BOOK_ID}/portrait-${SLOT_0}.png`);

    const v2 = await generateCharacterPortrait(
      BOOK_ID,
      0,
      'Luna',
      'a curious purple cat',
      'make the fur brighter',
      null,
    );
    expect(v2).toBe(`/illustrations/${BOOK_ID}/portrait-${SLOT_0}-v2.png`);

    const rows = await prisma.illustrationVersion.findMany({
      where: { book_id: BOOK_ID, page_number: SLOT_0 },
      orderBy: { version: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.version)).toEqual([1, 2]);
    expect(rows[1].url).toBe(v2);
    expect(rows[1].feedback).toBe('make the fur brighter');
  });

  it('a redraw WITH feedback and the current portrait edits it on Kontext instead of redrawing from text', async () => {
    const v1 = await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a curious purple cat', undefined, null);
    await generateCharacterPortrait(
      BOOK_ID, 0, 'Luna', 'a curious purple cat', 'give her a red scarf', null, { styleAnchor: v1 },
    );

    // Call 0 = v1 run, 1 = v1 download, 2 = the edit run.
    const [runUrl, init] = fetchMock.mock.calls[2];
    expect(runUrl).toBe('https://fal.run/fal-ai/flux-pro/kontext');
    const body = JSON.parse((init as { body: string }).body);
    expect(body.image_url).toMatch(/^data:image\/png;base64,/);
    expect(body.prompt).toBe(
      "Edit this children's book character portrait of Luna, a curious purple cat. Change: give her a red scarf." +
        ' Keep everything else exactly the same: the same character, face, proportions, colours,' +
        ' outfit, pose, art style and plain background.',
    );
  });

  it('ignores the current portrait on a bare redraw with no feedback (a new take is wanted)', async () => {
    const v1 = await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a curious purple cat', undefined, null);
    await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a curious purple cat', undefined, null, { styleAnchor: v1 });

    const [runUrl, init] = fetchMock.mock.calls[2];
    expect(runUrl).toBe('https://fal.run/fal-ai/flux-pro/v1.1');
    const body = JSON.parse((init as { body: string }).body);
    expect(body.image_url).toBeUndefined();
  });

  it('listCharacterPortraitVersions returns the slot history ascending and is isolated from real pages + other slots', async () => {
    // A real page illustration row (page 1) for the same book — must NOT leak
    // into the portrait history.
    await generateIllustration(BOOK_ID, 1, 'a page scene', undefined, null, []);
    // A second character's portrait (slot 1001) — must NOT leak into slot 1000.
    await generateCharacterPortrait(BOOK_ID, 1, 'Comet', 'a star dog', undefined, null);

    // Two versions for character 0 (slot 1000).
    await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a curious purple cat', undefined, null);
    await generateCharacterPortrait(BOOK_ID, 0, 'Luna', 'a curious purple cat', 'brighter', null);

    const history = await listCharacterPortraitVersions(BOOK_ID, 0);
    expect(history.map(h => h.version)).toEqual([1, 2]);
    expect(history[0]).toMatchObject({
      url: `/illustrations/${BOOK_ID}/portrait-${SLOT_0}.png`,
      version: 1,
      feedback: null,
    });
    expect(history[1]).toMatchObject({
      url: `/illustrations/${BOOK_ID}/portrait-${SLOT_0}-v2.png`,
      version: 2,
      feedback: 'brighter',
    });
    expect(typeof history[0].created_at).toBe('string');

    // Slot isolation: every returned url is for slot 1000, never page-1 or slot 1001.
    for (const h of history) {
      expect(h.url).toContain(`portrait-${SLOT_0}`);
      expect(h.url).not.toContain(`portrait-${SLOT_1}`);
      expect(h.url).not.toContain('page-1');
    }
  });
});

// IV2 Phase 2: with references present, OpenAIImageGenerator uses the
// gpt-image-1 edit endpoint (multipart) rather than the generations endpoint.
// Exercised through generateIllustration with IMAGE_PROVIDER=openai so the
// provider switch + reference plumbing are covered together.
describe('OpenAIImageGenerator image-input reference path', () => {
  // Create a test book so the IllustrationVersion FK is satisfied — this
  // test asserts the request shape (edit endpoint + multipart), and the DB
  // write rides along through generateIllustration.
  const BOOK_ID = 'illustration-test-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  const PORTRAIT = `/illustrations/${BOOK_ID}/portrait-1000.png`;

  let originalFetch: typeof fetch;
  let originalApiKey: string | undefined;
  let originalProvider: string | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await resetDatabase();
    await createTestBook(BOOK_ID);
    originalFetch = globalThis.fetch;
    originalApiKey = process.env.OPENAI_API_KEY;
    originalProvider = process.env.IMAGE_PROVIDER;
    process.env.IMAGE_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'sk-test';

    await mkdir(BASE_DIR, { recursive: true });
    await writeFile(join(BASE_DIR, 'portrait-1000.png'), Buffer.from(FAKE_PNG_B64, 'base64'));

    fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ b64_json: FAKE_PNG_B64 }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalApiKey;
    if (originalProvider === undefined) delete process.env.IMAGE_PROVIDER;
    else process.env.IMAGE_PROVIDER = originalProvider;
    try {
      await rm(BASE_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('hits the gpt-image-1 edit endpoint with multipart form-data when references are present', async () => {
    await generateIllustration(BOOK_ID, 1, 'a scene', undefined, null, [], [PORTRAIT]);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/images/edits');
    expect(init.body).toBeInstanceOf(FormData);
    // The image-input path must NOT set Content-Type (FormData sets the
    // multipart boundary itself).
    expect(init.headers['Content-Type']).toBeUndefined();
  });
});

// Mitigation B (ADR-013): a targeted re-roll is anchored on the page's OWN
// existing illustration, and that anchor takes reference slot 0.
//
// These tests use the REAL filesystem on purpose. The whole point of
// resolveStyleAnchor is what happens when a URL has no bytes behind it — a
// mocked `fs` would assert the mock, not the behaviour that stops a re-roll
// from 500ing on a book restored from another machine.
describe('resolveStyleAnchor', () => {
  const BOOK_ID = 'style-anchor-fixture-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  const EXISTING = `/illustrations/${BOOK_ID}/page-4.png`;
  const MISSING = `/illustrations/${BOOK_ID}/page-9.png`;

  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    await mkdir(BASE_DIR, { recursive: true });
    await writeFile(join(BASE_DIR, 'page-4.png'), Buffer.from(FAKE_PNG_B64, 'base64'));
    // A directory sitting where an image is expected — readFile would throw
    // EISDIR, so this must be dropped like a missing file.
    await mkdir(join(BASE_DIR, 'page-7.png'), { recursive: true });
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    warnSpy.mockRestore();
    try {
      await rm(BASE_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('returns null for a null or empty url without touching the disk', async () => {
    await expect(resolveStyleAnchor(null)).resolves.toBeNull();
    await expect(resolveStyleAnchor(undefined)).resolves.toBeNull();
    await expect(resolveStyleAnchor('')).resolves.toBeNull();
    await expect(resolveStyleAnchor('   ')).resolves.toBeNull();
    // Nothing was dropped, so nothing was warned about.
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns the same web path back when the file really exists on disk', async () => {
    await expect(resolveStyleAnchor(EXISTING)).resolves.toBe(EXISTING);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns null and warns — never throws — when the file is not on disk', async () => {
    // A book restored from another machine: the URL is in the DB, the bytes
    // are not on this filesystem. toDataUri() would throw and 500 the re-roll.
    await expect(resolveStyleAnchor(MISSING)).resolves.toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toMatch(/not found on disk/);
  });

  it('returns null when the path resolves to a directory rather than a file', async () => {
    await expect(
      resolveStyleAnchor(`/illustrations/${BOOK_ID}/page-7.png`),
    ).resolves.toBeNull();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

describe('composeReferenceImages', () => {
  const ANCHOR = '/illustrations/b/page-4.png';
  const PRIMARY = '/illustrations/b/portrait-1000.png';
  const ANTAGONIST = '/illustrations/b/portrait-1001.png';

  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  it('returns just the anchor when there are no portraits', () => {
    expect(composeReferenceImages(ANCHOR, [])).toEqual([ANCHOR]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('puts the anchor first and the required portraits after it', () => {
    expect(composeReferenceImages(ANCHOR, [PRIMARY, ANTAGONIST])).toEqual([
      ANCHOR,
      PRIMARY,
      ANTAGONIST,
    ]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('passes portraits through unchanged when there is no anchor', () => {
    expect(composeReferenceImages(null, [PRIMARY])).toEqual([PRIMARY]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  // REGRESSION BOUNDARY (ADR-006 dec 3 / ADR-007 dec 3): no anchor and no
  // portraits must stay exactly today's prompt-only path. The empty array is
  // what routes map back to `undefined` before calling the generators.
  it('returns an empty array when there is neither an anchor nor a portrait', () => {
    expect(composeReferenceImages(null, [])).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('caps at MAX_REFERENCE_IMAGES, keeps the anchor first, and warns', () => {
    const refs = composeReferenceImages(ANCHOR, ['a.png', 'b.png', 'c.png', 'd.png']);
    expect(refs).toHaveLength(MAX_REFERENCE_IMAGES);
    expect(refs[0]).toBe(ANCHOR);
    expect(refs).toEqual([ANCHOR, 'a.png', 'b.png']);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0][0])).toMatch(/MAX_REFERENCE_IMAGES/);
  });
});

// Mitigation B (ADR-013), prompt half: generateIllustration shapes the prompt
// around the style anchor. Three properties are load-bearing here.
//
//  1. REGRESSION BOUNDARY (ADR-006 dec 3 / ADR-007 dec 3). With no anchor the
//     prompt is byte-identical to today's — asserted with toBe against a
//     literal, so any drift in the base wording fails here first.
//  2. The two anchor clauses are MUTUALLY EXCLUSIVE, asserted in both
//     directions. A prompt carrying both would tell the model to preserve and
//     vary the composition at the same time.
//  3. The portrait mention only appears when portraits actually travel with
//     the anchor.
//
// Whether the bare re-roll's fresh-interpretation clause actually stops an edit
// model returning a near-copy is perceptual and cannot be asserted here — that
// is the manual step in Task 8.
describe('generateIllustration anchor-aware prompt shaping', () => {
  const BOOK_ID = 'illustration-test-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  const ANCHOR = `/illustrations/${BOOK_ID}/page-4.png`;
  const PORTRAIT_0 = `/illustrations/${BOOK_ID}/portrait-1000.png`;
  const PORTRAIT_1 = `/illustrations/${BOOK_ID}/portrait-1001.png`;

  // Today's prompt for (description, no style descriptor, no cast, no feedback).
  // Do NOT edit this string to make a change pass — it IS the regression oracle.
  const DESCRIPTION = 'A purple cat under the moon';
  const BASE_PROMPT =
    "Children's book illustration, A purple cat under the moon. " +
    'Whimsical, colorful, warm, suitable for young children. No text or words in the image.';

  const ANCHOR_CLAUSE =
    'Reference image 1 is an existing illustration from this same book:' +
    ' match its art style, colour palette, linework, shading, and character designs exactly.';
  const PORTRAIT_CLAUSE = 'The remaining reference images are canonical character portraits.';
  const CHANGE_ONLY_CLAUSE =
    'Change only what the revision instructions ask for; keep the art style,' +
    ' palette and overall composition as in reference image 1.';
  const FRESH_CLAUSE =
    'Produce a fresh interpretation of this scene — a different composition,' +
    ' pose and camera angle from reference image 1 — while keeping its art style,' +
    ' palette and character designs identical.';

  let originalFetch: typeof fetch;
  let originalFalKey: string | undefined;
  let originalProvider: string | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  // Runs the service and returns [requestUrl, prompt] from the Fal run leg.
  async function runPrompt(
    feedback: string | undefined,
    referenceImages: string[] | undefined,
    styleAnchor: string | null,
  ): Promise<{ url: string; prompt: string }> {
    await generateIllustration(
      BOOK_ID,
      4,
      DESCRIPTION,
      feedback,
      null,
      [],
      referenceImages,
      { styleAnchor },
    );
    const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    return { url, prompt: JSON.parse(init.body).prompt };
  }

  beforeEach(async () => {
    await resetDatabase();
    await createTestBook(BOOK_ID);
    originalFetch = globalThis.fetch;
    originalFalKey = process.env.FAL_KEY;
    originalProvider = process.env.IMAGE_PROVIDER;
    process.env.IMAGE_PROVIDER = 'fal';
    process.env.FAL_KEY = 'fal-test';

    // Real bytes behind every reference — the Fal path inlines them as data URIs.
    await mkdir(BASE_DIR, { recursive: true });
    for (const f of ['page-4.png', 'portrait-1000.png', 'portrait-1001.png']) {
      await writeFile(join(BASE_DIR, f), Buffer.from(FAKE_PNG_B64, 'base64'));
    }

    // Two-leg Fal flow, keyed on the URL so it survives more than one call.
    fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).startsWith('https://fal.run/')) {
        return new Response(JSON.stringify({ images: [{ url: 'https://fal.example/out.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(Buffer.from(FAKE_PNG_B64, 'base64'), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalFalKey === undefined) delete process.env.FAL_KEY;
    else process.env.FAL_KEY = originalFalKey;
    if (originalProvider === undefined) delete process.env.IMAGE_PROVIDER;
    else process.env.IMAGE_PROVIDER = originalProvider;
    try {
      await rm(BASE_DIR, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('sends the byte-identical prompt-only request when there is no anchor', async () => {
    const { url, prompt } = await runPrompt(undefined, undefined, null);

    expect(url).toBe('https://fal.run/fal-ai/flux-pro/v1.1');
    expect(prompt).toBe(BASE_PROMPT);
  });

  it('keeps the no-anchor feedback prompt byte-identical too', async () => {
    const { prompt } = await runPrompt('make the moon bigger', undefined, null);

    expect(prompt).toBe(`${BASE_PROMPT} Revision instructions: make the moon bigger`);
    expect(prompt).not.toContain(ANCHOR_CLAUSE);
    expect(prompt).not.toContain(CHANGE_ONLY_CLAUSE);
    expect(prompt).not.toContain(FRESH_CLAUSE);
  });

  it('asks for a fresh interpretation — never change-only — on a bare re-roll with an anchor', async () => {
    const { prompt } = await runPrompt(undefined, [ANCHOR], ANCHOR);

    expect(prompt).toContain(ANCHOR_CLAUSE);
    expect(prompt).toContain(FRESH_CLAUSE);
    // Mutually exclusive: the change-only clause would pin the composition the
    // user is asking to vary, and they have just paid for a new picture.
    expect(prompt).not.toContain(CHANGE_ONLY_CLAUSE);
    expect(prompt).not.toContain('Revision instructions:');
    // Anchor alone: no portraits travelled, so nothing to point at.
    expect(prompt).not.toContain(PORTRAIT_CLAUSE);
  });

  it('asks for a change-only edit — never a fresh interpretation — when feedback is present', async () => {
    const { prompt } = await runPrompt('brighten the sky', [ANCHOR], ANCHOR);

    expect(prompt).toContain(ANCHOR_CLAUSE);
    // Feedback wording is unchanged from today.
    expect(prompt).toContain('Revision instructions: brighten the sky');
    expect(prompt).toContain(CHANGE_ONLY_CLAUSE);
    // Mutually exclusive in the other direction.
    expect(prompt).not.toContain(FRESH_CLAUSE);
  });

  it('mentions the remaining reference images when portraits travel with the anchor', async () => {
    const { prompt } = await runPrompt(undefined, [ANCHOR, PORTRAIT_0, PORTRAIT_1], ANCHOR);

    expect(prompt).toContain(ANCHOR_CLAUSE);
    expect(prompt).toContain(PORTRAIT_CLAUSE);
    expect(prompt).toContain(FRESH_CLAUSE);
    // The portrait mention sits between the anchor clause and the variation
    // directive, so the model reads "here is what the refs are" before "now
    // vary the composition".
    expect(prompt.indexOf(PORTRAIT_CLAUSE)).toBeGreaterThan(prompt.indexOf(ANCHOR_CLAUSE));
    expect(prompt.indexOf(FRESH_CLAUSE)).toBeGreaterThan(prompt.indexOf(PORTRAIT_CLAUSE));
  });
});

// Characterisation fence for the prompt builders (seed-book-illustrations
// Task 3). These pin the EXACT string each public generator hands to the Fal
// generator, with every expected value written out literally rather than built
// from the code under test. They passed on the pre-extraction code and must
// keep passing unedited: the offline seed-art script reuses the builders, and a
// drifted prompt would silently change what users' books are drawn from.
describe('prompt assembly characterisation (exact strings)', () => {
  const BOOK_ID = 'illustration-test-book';
  const BASE_DIR = join(import.meta.dirname, '../../../public/illustrations', BOOK_ID);
  const ANCHOR = `/illustrations/${BOOK_ID}/page-4.png`;
  const PORTRAIT_0 = `/illustrations/${BOOK_ID}/portrait-1000.png`;
  const DEFAULT_STYLE_TEXT = 'Whimsical, colorful, warm, suitable for young children';
  const STYLE = 'Soft watercolour, muted pastels';
  const CAST: Parameters<typeof generateIllustration>[5] = [
    { name: 'Luna', descriptor: 'a girl with a yellow ribbon', role: 'primary' },
    { name: 'Moth', role: 'supporting' },
  ];
  const CAST_PREFIX =
    'Cast (keep these characters visually consistent): Luna (a girl with a yellow ribbon); Moth. ';
  const ANCHOR_CLAUSE =
    ' Reference image 1 is an existing illustration from this same book:' +
    ' match its art style, colour palette, linework, shading, and character designs exactly.';
  const PORTRAIT_CLAUSE = ' The remaining reference images are canonical character portraits.';
  const CHANGE_ONLY =
    ' Change only what the revision instructions ask for; keep the art style,' +
    ' palette and overall composition as in reference image 1.';
  const FRESH =
    ' Produce a fresh interpretation of this scene — a different composition,' +
    ' pose and camera angle from reference image 1 — while keeping its art style,' +
    ' palette and character designs identical.';

  let originalFetch: typeof fetch;
  let originalFalKey: string | undefined;
  let originalProvider: string | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  const sentPrompt = (): string => {
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    return JSON.parse(init.body).prompt;
  };

  beforeEach(async () => {
    await resetDatabase();
    await createTestBook(BOOK_ID);
    originalFetch = globalThis.fetch;
    originalFalKey = process.env.FAL_KEY;
    originalProvider = process.env.IMAGE_PROVIDER;
    process.env.IMAGE_PROVIDER = 'fal';
    process.env.FAL_KEY = 'fal-test';

    await mkdir(BASE_DIR, { recursive: true });
    for (const f of ['page-4.png', 'portrait-1000.png']) {
      await writeFile(join(BASE_DIR, f), Buffer.from(FAKE_PNG_B64, 'base64'));
    }

    fetchMock = vi.fn(async (url: string | URL) => {
      if (String(url).startsWith('https://fal.run/')) {
        return new Response(JSON.stringify({ images: [{ url: 'https://fal.example/out.png' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(Buffer.from(FAKE_PNG_B64, 'base64'), { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (originalFalKey === undefined) delete process.env.FAL_KEY;
    else process.env.FAL_KEY = originalFalKey;
    if (originalProvider === undefined) delete process.env.IMAGE_PROVIDER;
    else process.env.IMAGE_PROVIDER = originalProvider;
    await rm(BASE_DIR, { recursive: true, force: true });
  });

  describe('generateIllustration', () => {
    it('no style: uses the default style', async () => {
      await generateIllustration(BOOK_ID, 1, 'A cat');
      expect(sentPrompt()).toBe(
        `Children's book illustration, A cat. ${DEFAULT_STYLE_TEXT}. No text or words in the image.`,
      );
    });

    it('blank style falls back to the default style', async () => {
      await generateIllustration(BOOK_ID, 1, 'A cat', undefined, '   ');
      expect(sentPrompt()).toBe(
        `Children's book illustration, A cat. ${DEFAULT_STYLE_TEXT}. No text or words in the image.`,
      );
    });

    it('with a style descriptor', async () => {
      await generateIllustration(BOOK_ID, 1, 'A cat', undefined, `  ${STYLE}  `);
      expect(sentPrompt()).toBe(
        `Children's book illustration, A cat. ${STYLE}. No text or words in the image.`,
      );
    });

    it('with cast', async () => {
      await generateIllustration(BOOK_ID, 1, 'A cat', undefined, STYLE, CAST);
      expect(sentPrompt()).toBe(
        `${CAST_PREFIX}Children's book illustration, A cat. ${STYLE}. No text or words in the image.`,
      );
    });

    it('anchor, no feedback', async () => {
      await generateIllustration(BOOK_ID, 1, 'A cat', undefined, STYLE, [], [ANCHOR], { styleAnchor: ANCHOR });
      expect(sentPrompt()).toBe(
        `Children's book illustration, A cat. ${STYLE}. No text or words in the image.` +
          ANCHOR_CLAUSE + FRESH,
      );
    });

    it('anchor and feedback', async () => {
      await generateIllustration(BOOK_ID, 1, 'A cat', 'bigger moon', STYLE, [], [ANCHOR], { styleAnchor: ANCHOR });
      expect(sentPrompt()).toBe(
        `Children's book illustration, A cat. ${STYLE}. No text or words in the image.` +
          ANCHOR_CLAUSE + ' Revision instructions: bigger moon' + CHANGE_ONLY,
      );
    });

    it('anchor and portraits', async () => {
      await generateIllustration(BOOK_ID, 1, 'A cat', undefined, STYLE, CAST, [ANCHOR, PORTRAIT_0], { styleAnchor: ANCHOR });
      expect(sentPrompt()).toBe(
        `${CAST_PREFIX}Children's book illustration, A cat. ${STYLE}. No text or words in the image.` +
          ANCHOR_CLAUSE + PORTRAIT_CLAUSE + FRESH,
      );
    });
  });

  describe('generateCover', () => {
    const COVER_TAIL =
      'Composition suitable for a book cover (centered subject, uncluttered space at the top). No text, letters or words anywhere in the image.';

    it('no style: uses the default style', async () => {
      await generateCover(BOOK_ID, 'The Cat', 'A cat on a hill');
      expect(sentPrompt()).toBe(
        `Children's book cover illustration. Scene: A cat on a hill. ${DEFAULT_STYLE_TEXT}. ${COVER_TAIL}`,
      );
    });

    it('with style and cast', async () => {
      await generateCover(BOOK_ID, 'The Cat', 'A cat on a hill', STYLE, CAST);
      expect(sentPrompt()).toBe(
        `${CAST_PREFIX}Children's book cover illustration. Scene: A cat on a hill. ${STYLE}. ${COVER_TAIL}`,
      );
    });
  });

  describe('generateCharacterPortrait', () => {
    const PORTRAIT_TAIL =
      'One character only, full body from head to toe, standing and facing the viewer in a relaxed ' +
      'neutral pose with the whole outfit visible, flat even lighting, plain white background, no ' +
      'scenery, props or other characters.';

    it('name only, default style', async () => {
      await generateCharacterPortrait(BOOK_ID, 0, 'Luna');
      expect(sentPrompt()).toBe(
        `Children's book character reference of Luna. ${PORTRAIT_TAIL} ${DEFAULT_STYLE_TEXT}.`,
      );
    });

    it('descriptor, style and feedback', async () => {
      await generateCharacterPortrait(BOOK_ID, 0, 'Luna', ' a girl with a yellow ribbon ', 'older', STYLE);
      expect(sentPrompt()).toBe(
        `Children's book character reference of Luna, a girl with a yellow ribbon. ${PORTRAIT_TAIL} ${STYLE}.` +
          ' Revision instructions: older',
      );
    });
  });
});

// Direct calls to the exported pure builders must give the same strings the
// generators send (pinned literally in the characterisation block above).
describe('exported prompt builders', () => {
  const STYLE = 'Soft watercolour, muted pastels';
  const CAST: Parameters<typeof buildIllustrationPrompt>[0]['characters'] = [
    { name: 'Luna', descriptor: 'a girl with a yellow ribbon', role: 'primary' },
    { name: 'Moth', role: 'supporting' },
  ];
  const CAST_PREFIX =
    'Cast (keep these characters visually consistent): Luna (a girl with a yellow ribbon); Moth. ';
  const ANCHOR = '/illustrations/b/page-4.png';

  it('DEFAULT_STYLE is the documented default', () => {
    expect(DEFAULT_STYLE).toBe('Whimsical, colorful, warm, suitable for young children');
  });

  it('buildIllustrationPrompt: default, style, cast', () => {
    expect(buildIllustrationPrompt({ description: 'A cat' })).toBe(
      "Children's book illustration, A cat. Whimsical, colorful, warm, suitable for young children. No text or words in the image.",
    );
    expect(buildIllustrationPrompt({ description: 'A cat', styleDescriptor: STYLE, characters: CAST })).toBe(
      `${CAST_PREFIX}Children's book illustration, A cat. ${STYLE}. No text or words in the image.`,
    );
  });

  it('buildIllustrationPrompt: anchor clauses are mutually exclusive and portraits are counted', () => {
    const base = { description: 'A cat', styleAnchor: ANCHOR };
    const bare = buildIllustrationPrompt({ ...base, referenceImages: [ANCHOR] });
    expect(bare).toContain('Produce a fresh interpretation');
    expect(bare).not.toContain('Change only what');
    expect(bare).not.toContain('canonical character portraits');

    const fb = buildIllustrationPrompt({ ...base, feedback: 'bigger moon', referenceImages: [ANCHOR] });
    expect(fb).toContain(' Revision instructions: bigger moon Change only what');
    expect(fb).not.toContain('Produce a fresh interpretation');

    const withPortraits = buildIllustrationPrompt({ ...base, referenceImages: [ANCHOR, '/illustrations/b/portrait-1000.png'] });
    expect(withPortraits).toContain('The remaining reference images are canonical character portraits.');
  });

  it('buildIllustrationPrompt ignores references when there is no anchor', () => {
    expect(buildIllustrationPrompt({ description: 'A cat', referenceImages: ['/illustrations/b/portrait-1000.png'] })).toBe(
      buildIllustrationPrompt({ description: 'A cat' }),
    );
  });

  it('buildCoverPrompt never puts the title in the prompt (the model letters it, misspelled)', () => {
    const prompt = buildCoverPrompt({ title: 'Luna and the Star Garden', description: 'A girl under the stars' });
    expect(prompt).not.toContain('Luna and the Star Garden');
    expect(prompt).not.toMatch(/titled|room at top for title/i);
  });

  it('buildCoverPrompt', () => {
    expect(buildCoverPrompt({ title: 'The Cat', description: 'A cat on a hill', styleDescriptor: STYLE, characters: CAST })).toBe(
      `${CAST_PREFIX}Children's book cover illustration. Scene: A cat on a hill. ${STYLE}. ` +
        'Composition suitable for a book cover (centered subject, uncluttered space at the top). No text, letters or words anywhere in the image.',
    );
  });

  it('buildPortraitPrompt', () => {
    const tail =
      'One character only, full body from head to toe, standing and facing the viewer in a relaxed ' +
      'neutral pose with the whole outfit visible, flat even lighting, plain white background, no ' +
      'scenery, props or other characters.';
    expect(buildPortraitPrompt({ name: 'Luna' })).toBe(
      `Children's book character reference of Luna. ${tail} ${DEFAULT_STYLE}.`,
    );
    expect(buildPortraitPrompt({ name: 'Luna', descriptor: ' a girl ', feedback: 'older', styleDescriptor: STYLE })).toBe(
      `Children's book character reference of Luna, a girl. ${tail} ${STYLE}. Revision instructions: older`,
    );
  });
  it('buildPortraitPrompt writes an edit instruction when editing the current portrait', () => {
    expect(buildPortraitPrompt({ name: 'Luna', descriptor: 'a girl', feedback: 'shorter hair', editing: true })).toBe(
      "Edit this children's book character portrait of Luna, a girl. Change: shorter hair." +
        ' Keep everything else exactly the same: the same character, face, proportions, colours,' +
        ' outfit, pose, art style and plain background.',
    );
    // editing without feedback is a fresh drawing, not an edit.
    expect(buildPortraitPrompt({ name: 'Luna', editing: true })).toContain('character reference of Luna');
  });

  it('buildIllustrationPrompt names each portrait by its reference position', () => {
    const noAnchor = buildIllustrationPrompt({
      description: 'a picnic',
      referenceImages: ['/illustrations/b/portrait-1000.png', '/illustrations/b/portrait-1002.png'],
      portraitNames: ['Bear', 'Rabbit'],
    });
    expect(noAnchor).toContain(
      ' Character portraits: reference image 1 is Bear; reference image 2 is Rabbit. Keep each character',
    );

    const pageAnchor = buildIllustrationPrompt({
      description: 'a picnic',
      referenceImages: ['/illustrations/b/page-1.png', '/illustrations/b/portrait-1000.png'],
      styleAnchor: '/illustrations/b/page-1.png',
      portraitNames: ['Bear'],
    });
    expect(pageAnchor).toContain('reference image 2 is Bear');
    expect(pageAnchor).not.toContain('The remaining reference images are canonical character portraits.');
    expect(pageAnchor).toContain('Produce a fresh interpretation');
  });

  it('buildIllustrationPrompt anchored on the cover borrows its style, not its layout', () => {
    const prompt = buildIllustrationPrompt({
      description: 'a picnic',
      referenceImages: ['/illustrations/b/cover.png', '/illustrations/b/portrait-1000.png'],
      styleAnchor: '/illustrations/b/cover.png',
      anchorKind: 'cover',
      portraitNames: ['Bear'],
    });
    expect(prompt).toContain("Reference image 1 is this book's cover");
    expect(prompt).toContain("Do not copy the cover's layout.");
    expect(prompt).toContain('reference image 2 is Bear');
    expect(prompt).not.toContain('fresh interpretation');
    expect(prompt).not.toContain('Change only what');
  });

  it('buildCoverPrompt names the portraits when given names', () => {
    expect(buildCoverPrompt({ title: 'T', description: 'd', portraitNames: ['Bear'] }))
      .toContain(' Character portraits: reference image 1 is Bear.');
  });
});

describe('selectCastPortraitRefs', () => {
  const cast = [
    { role: 'supporting' as const, name: 'Fox', portrait_url: '/illustrations/b/portrait-1000.png' },
    { role: 'primary' as const, name: 'Bear', portrait_url: '/illustrations/b/portrait-1001.png' },
    { role: 'supporting' as const, name: 'Rabbit', portrait_url: '/illustrations/b/portrait-1002.png' },
    { role: 'antagonist' as const, name: 'Storm', portrait_url: '/illustrations/b/portrait-1003.png' },
    { role: 'supporting' as const, name: 'Mouse' },
  ];

  it('always sends the main character and antagonist, in role order', () => {
    expect(selectCastPortraitRefs(cast, 'Bear sails away').map(r => r.name)).toEqual(['Bear', 'Storm']);
  });

  it('adds a supporting character only when the scene names them, as a whole word', () => {
    expect(selectCastPortraitRefs(cast, 'bear and RABBIT row past a foxglove').map(r => r.name))
      .toEqual(['Bear', 'Storm', 'Rabbit']);
  });

  it('skips characters with no portrait', () => {
    expect(selectCastPortraitRefs(cast, 'Mouse waves').map(r => r.name)).toEqual(['Bear', 'Storm']);
  });

  it('sends the whole cast on Nano Banana 3 and caps Flux books at 3', () => {
    const cast = Array.from({ length: 6 }, (_, i) => ({ name: `C${i}`, url: `/illustrations/b/portrait-${1000 + i}.png` }));
    const send = (model: string) =>
      composeCastReferences('/illustrations/b/cover.png', cast, maxReferenceImages({ provider: 'fal', model }));
    const nb3 = send('google/nano-banana-3/edit');
    expect(nb3.referenceImages).toHaveLength(7);
    expect(nb3.portraitNames).toEqual(cast.map(c => c.name));
    expect(send('fal-ai/flux-pro/v1.1').referenceImages).toHaveLength(3);
    expect(maxReferenceImages()).toBe(3);
  });

  it('composeCastReferences keeps the names in step with the capped references', () => {
    const refs = selectCastPortraitRefs(cast, 'Fox and Rabbit');
    const { referenceImages, portraitNames } = composeCastReferences('/illustrations/b/cover.png', refs);
    expect(referenceImages).toHaveLength(3);
    expect(portraitNames).toEqual(['Bear', 'Storm']);
  });
});
