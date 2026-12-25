import prisma from '../db/prisma';
import type { Character } from '../types';
import { FalImageGenerator } from './providers/fal';
import { NANO_BANANA_3, type ImagePin, type ImageProvider } from './imagePin';
import { isUsableApiKey } from '../lib/apiKeys';
import { getStorage } from './storage';

// isUsableApiKey moved to `lib/apiKeys.ts` once story generation and the
// style-reference upload needed the same predicate for ANTHROPIC_API_KEY —
// three non-illustration routes importing it from here was the smell. Re-
// exported so this module's public surface is unchanged.
export { isUsableApiKey };

// Illustration bytes go through the storage seam (ADR-025): keys are the web
// path minus "/illustrations/", e.g. `<bookId>/page-4-v2.png`.

// PORTRAIT SLOT SENTINEL (IV2 Phase 2).
// Per-character portrait version history is stored in the SAME
// `IllustrationVersion` table as page illustrations (no new table — see spec
// "Schema / contract changes"). To keep portrait rows from colliding with real
// page rows we overload `page_number` with a reserved high offset: a portrait's
// slot = PORTRAIT_SLOT_BASE + characterIndex.
//
// Real pages are 1..MAX_PAGES (MAX_PAGES = 15, see routes/generate.ts), so any
// value >= 1000 can NEVER collide with a page number. 1000 also leaves a wide
// gap (16..999) as a safety buffer if MAX_PAGES is ever raised. The existing
// @@unique([book_id, page_number, version]) then gives per-character version
// numbering for free, exactly as it does for pages.
//
// This sentinel-overload (vs. a dedicated CharacterPortrait table) is an
// ADR-worthy sub-decision tracked in tasks.md Task 9.
const PORTRAIT_SLOT_BASE = 1000;

// Encode a character's array index into its reserved portrait page_number slot.
function portraitSlot(characterIndex: number): number {
  return PORTRAIT_SLOT_BASE + characterIndex;
}

// Collect the reference-portrait paths to feed page/cover generation (IV2
// Phase 2). Per the spec's "required character" definition, only PRIMARY and
// ANTAGONIST roles are identity-critical recurring figures — supporting
// characters are intentionally NOT forced as references (cost vs. completeness;
// spec ADR-worthy decision "Required character = primary + antagonist only").
//
// Phase 2 does NOT do per-page character detection: the same required-cast
// portraits are passed to EVERY page/cover. Precise per-page casting is out of
// scope (spec "Out of scope").
//
// Returns the portrait_url web paths ('/illustrations/<id>/portrait-<slot>.png')
// of the required characters that HAVE a portrait. When no required character
// has a portrait yet (the common case before the cast is approved), this returns
// an empty array and the caller passes NO referenceImages — the byte-identical
// prompt-only fallback (regression-safe; a portrait-less book illustrates
// exactly as IV1/today, no 403).
const REQUIRED_PORTRAIT_ROLES = new Set<Character['role']>(['primary', 'antagonist']);

export function collectRequiredPortraitRefs(characters?: Character[]): string[] {
  if (!characters || characters.length === 0) return [];
  return characters
    .filter(c => REQUIRED_PORTRAIT_ROLES.has(c.role) && !!c.portrait_url)
    .map(c => c.portrait_url as string);
}

// Hard ceiling on how many reference images a single generation request may
// carry. Precedence is: the style anchor at index 0, required portraits after
// (ADR-013, extending ADR-007 decisions 4 and 7).
//
// 3 is OUR ceiling, not a published Fal limit: the required cast is at most
// primary + antagonist (collectRequiredPortraitRefs above), so anchor + 2
// portraits is the natural maximum. Truncation therefore only bites when a cast
// declares multiple primaries, and composeReferenceImages warns when it does.
// If fal-ai/flux-pro/kontext/multi turns out to accept fewer, this constant is
// the single place to change.
export const MAX_REFERENCE_IMAGES = 3;

// Nano Banana 3 takes the whole cast. Fal documents no limit; the model test sent
// 5, and the largest cast (6) plus an anchor is 7.
const NANO_BANANA_3_MAX_REFERENCE_IMAGES = 10;

export function maxReferenceImages(pin?: ImagePin): number {
  return pin?.model === NANO_BANANA_3 ? NANO_BANANA_3_MAX_REFERENCE_IMAGES : MAX_REFERENCE_IMAGES;
}

// Resolve a page's existing illustration into a usable STYLE ANCHOR: the web
// path back, iff it is non-empty AND a real file exists behind it on disk.
//
// Why the existence check is load-bearing: a book restored from another machine
// (or a dev.db copied without public/illustrations/) can carry an
// illustration_url with no bytes behind it. Both reference resolvers —
// toDataUri() on the Fal path and resolveReferenceBytes() on the OpenAI path —
// THROW on a missing file, which would turn a re-roll into a 500. Losing the
// anchor degrades the re-roll to today's prompt-only behaviour, which is a
// strictly better outcome than failing the request, so this drops the anchor
// and warns rather than propagating.
//
// It never throws: every failure mode (missing file, unreadable directory, a
// path that is a directory rather than a file, a URL that is not an
// /illustrations/ web path at all) returns null.
export async function resolveStyleAnchor(
  illustrationUrl: string | null | undefined,
): Promise<string | null> {
  if (!illustrationUrl || illustrationUrl.trim() === '') return null;

  // Same web-path -> storage-key mapping the reference resolvers use, so
  // "exists" here means "the resolver will find it" and not merely "some file
  // exists". head() returns null for a missing key AND for a key that names a
  // directory; it throws on an invalid key or a backend error — both of which
  // must also drop the anchor, hence the catch.
  const key = illustrationUrl.replace(/^\/?illustrations\//, '');

  let found: boolean;
  try {
    found = (await getStorage().head(key)) !== null;
  } catch (err) {
    console.warn(
      `Style anchor image not found on disk, dropping it: ${illustrationUrl} (key ${key}: ${(err as Error)?.message ?? err})`,
    );
    return null;
  }
  if (!found) {
    console.warn(
      `Style anchor image not found on disk, dropping it: ${illustrationUrl} (resolved to key ${key})`,
    );
    return null;
  }

  return illustrationUrl;
}

// Reference precedence for a generation request: the style anchor first, then
// the required character portraits, capped at MAX_REFERENCE_IMAGES.
//
// The anchor goes at index 0 because the prompt refers to it by position
// ("Reference image 1 is an existing illustration from this same book") — see
// generateIllustration's anchor-aware prompt assembly. It also means truncation
// can never drop the anchor, which is the reference that carries the style.
//
// REGRESSION BOUNDARY (ADR-006 dec 3 / ADR-007 dec 3): with no anchor this is a
// pass-through of the portrait refs, so an anchor-less call is byte-identical to
// today. With neither it returns an EMPTY ARRAY — and callers must keep mapping
// `[]` to `undefined` before handing it to generateIllustration/generateCover,
// exactly as routes/books.ts and routes/generate.ts already do. Both generators
// treat `undefined` and `[]` identically (prompt-only), so the request bytes are
// the same either way; the distinction is preserved because the route tests
// assert `referenceImages` is `undefined` on the no-reference path, and that
// assertion is the fence around the regression boundary.
export function composeReferenceImages(
  styleAnchor: string | null,
  portraitRefs: string[],
  max: number = MAX_REFERENCE_IMAGES,
): string[] {
  const refs = styleAnchor ? [styleAnchor, ...portraitRefs] : [...portraitRefs];

  if (refs.length > max) {
    console.warn(
      `Reference images (${refs.length}) exceed MAX_REFERENCE_IMAGES ` +
      `(${max}); keeping the style anchor and the first ` +
      `${max - (styleAnchor ? 1 : 0)} portrait(s), dropping ` +
      `${refs.length - max}.`,
    );
    return refs.slice(0, max);
  }

  return refs;
}

// A character portrait to send as a reference, with the name the prompt uses to
// say which reference image is which character.
export interface CastPortraitRef {
  name: string;
  url: string;
}

const ROLE_ORDER: Record<Character['role'], number> = { primary: 0, antagonist: 1, supporting: 2 };

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Whole-word, case-insensitive mention of a character's name in the scene text.
function mentions(sceneText: string, name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed) return false;
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(trimmed)}($|[^\\p{L}\\p{N}])`, 'iu').test(sceneText);
}

// Pick the portraits for one picture (character consistency audit, Dec 2026).
//
// The main character and the antagonist ride every picture, as before. A
// supporting character rides only the pictures whose text or scene description
// names them: sending a sibling's or a pet's portrait to every page makes the
// edit model paint them into scenes they are not in (the reason the seed cast
// leaves the Storm King out). Order is primary, antagonist, supporting, so
// MAX_REFERENCE_IMAGES truncation drops supporting characters first.
//
// Seed-art planning keeps collectRequiredPortraitRefs; this is the app's path.
export function selectCastPortraitRefs(
  characters: Character[] | undefined,
  sceneText?: string,
): CastPortraitRef[] {
  if (!characters || characters.length === 0) return [];
  return characters
    .filter(c => !!c.portrait_url)
    .filter(c => REQUIRED_PORTRAIT_ROLES.has(c.role) || (!!sceneText && mentions(sceneText, c.name)))
    .map((c, i) => ({ c, i }))
    .sort((a, b) => ROLE_ORDER[a.c.role] - ROLE_ORDER[b.c.role] || a.i - b.i)
    .map(({ c }) => ({ name: c.name, url: c.portrait_url as string }));
}

// composeReferenceImages for named portraits: the same precedence and cap, plus
// the names of the portraits that survived the cap, in reference order.
export function composeCastReferences(
  styleAnchor: string | null,
  portraits: CastPortraitRef[],
  max: number = MAX_REFERENCE_IMAGES,
): { referenceImages: string[]; portraitNames: string[] } {
  const referenceImages = composeReferenceImages(styleAnchor, portraits.map(p => p.url), max);
  const kept = referenceImages.length - (styleAnchor ? 1 : 0);
  return { referenceImages, portraitNames: portraits.slice(0, kept).map(p => p.name) };
}

// Tells the model which reference image is which character. `firstIndex` is the
// 1-based position of the first portrait (2 when a style anchor is image 1).
function namedPortraitClause(names: string[], firstIndex: number): string {
  const which = names.map((n, i) => `reference image ${firstIndex + i} is ${n}`).join('; ');
  return ` Character portraits: ${which}. Keep each character's face, body shape, colours and outfit`
       + ` exactly as in their portrait, and include only the characters this scene calls for.`;
}

function formatCastPrefix(characters?: Character[]): string {
  if (!characters || characters.length === 0) return '';
  const cast = characters
    .map(c => `${c.name}${c.descriptor ? ` (${c.descriptor})` : ''}`)
    .join('; ');
  return `Cast (keep these characters visually consistent): ${cast}. `;
}

interface OpenAIImageItem {
  url?: string;
  b64_json?: string;
}

// Optional generation inputs that a provider may use to influence the output
// beyond the prompt text. Phase 2 (IV2) introduces `referenceImages`: a list
// of on-disk illustration paths (e.g. '/illustrations/<bookId>/portrait-<slot>.png')
// that a generator resolves to data-URIs/URLs and feeds as character references.
//
// REGRESSION-SAFE CONTRACT: when `referenceImages` is absent or empty, EVERY
// generator MUST behave exactly as today (byte-identical request). The actual
// reference-bearing model branching (Fal Kontext / OpenAI image-input) lands in
// a later task; the option is threaded here without changing behavior.
export interface ImageGenOptions {
  referenceImages?: string[];
}

// Per-call generation context, threaded from the route into the public service
// functions as a TRAILING options object rather than a 9th positional argument.
// The existing positional arguments are deliberately left alone so the route
// tests' `mock.calls[n][6]` reference-image assertions keep holding; the options
// land at [7] (or [6] for generateCharacterPortrait).
//
//   pin         which provider + base model serves THIS book. Resolved by
//               services/imagePin.ts. Absent = the environment default, which
//               is exactly today's behaviour.
//   styleAnchor the page's own existing illustration (reference slot 0). When
//               set, generateIllustration adds the anchor prompt clauses; when
//               absent the prompt is byte-identical to today's, which is the
//               regression boundary (ADR-006 dec 3 / ADR-007 dec 3).
//   anchorKind  what the style anchor is: the page's own art ('page', default)
//               or the book's cover, which anchors a page's first drawing
//               ('cover'). For generateCharacterPortrait the anchor is the
//               current portrait, and it is only sent with feedback.
//   portraitNames
//               names of the portraits in referenceImages, in order, so the
//               prompt can say which reference is which character.
export interface GenerationPin {
  pin?: ImagePin;
  styleAnchor?: string | null;
  anchorKind?: 'page' | 'cover';
  portraitNames?: string[];
}

// Resolve a reference web path ('/illustrations/<bookId>/<file>.png') to raw
// bytes, read from the same on-disk base illustrations are written to. Used by
// the OpenAI image-input path (the Fal path has its own data-URI resolver).
// Throws clearly when the file is missing so an absent portrait surfaces rather
// than producing a malformed upload.
async function resolveReferenceBytes(referencePath: string): Promise<Buffer> {
  const key = referencePath.replace(/^\/?illustrations\//, '');
  try {
    return await getStorage().get(key);
  } catch {
    throw new Error(`Reference image not found on disk: ${referencePath} (resolved to key ${key})`);
  }
}

// Provider abstraction for image generation. Implementations own only the
// network call: they take a fully-assembled prompt and return raw image
// bytes. Versioning, on-disk writes, and the illustrationVersion Prisma row
// stay in the public service functions (generateIllustration/generateCover),
// so persistence is provider-agnostic. Phase 1 ships OpenAI; Fal is added in
// a later task.
//
// `opts` is optional and, when absent/empty, MUST be ignored so the no-reference
// path stays byte-identical to IV1 (regression boundary; extends ADR-006 dec 3).
export interface ImageGenerator {
  readonly name: 'openai' | 'fal';
  generate(prompt: string, opts?: ImageGenOptions): Promise<Buffer>;
}

// Cap a single image-generation request at 120s. Without this, a hung
// response from OpenAI (or an intermediary like a corporate proxy that
// drops the connection silently) leaves the route handler awaiting forever
// and the client sees nothing actionable. 120s is a generous upper bound —
// gpt-image-1 typically responds in 10-30s.
const OPENAI_IMAGE_TIMEOUT_MS = 120_000;

class OpenAIImageGenerator implements ImageGenerator {
  readonly name = 'openai' as const;

  // The model id is a constructor argument so a pinned book can force the model
  // that actually produced its art (see services/imagePin.ts). It defaults to
  // the same OPENAI_IMAGE_MODEL || 'gpt-image-1' expression the module-level
  // constant used to hold — one source of truth, read per construction rather
  // than once at import.
  constructor(private readonly model: string = process.env.OPENAI_IMAGE_MODEL || 'gpt-image-1') {}

  // Model selection (IV2 Phase 2 — gpt-image-1):
  //   - no references  -> POST /v1/images/generations  (JSON body, UNCHANGED)
  //   - with refs      -> POST /v1/images/edits         (multipart/form-data;
  //                       the reference image(s) ride in the `image[]` slot,
  //                       which gpt-image-1's edit endpoint accepts as visual
  //                       input — the generations endpoint takes no image input).
  // Both endpoints return the same { data: [{ b64_json | url }] } shape, so the
  // response-parsing leg below is shared. Branch on referenceImages?.length;
  // undefined and [] are treated identically (prompt-only, byte-identical IV1).
  async generate(prompt: string, opts?: ImageGenOptions): Promise<Buffer> {
    const apiKey = process.env.OPENAI_API_KEY!;
    const references = opts?.referenceImages ?? [];
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), OPENAI_IMAGE_TIMEOUT_MS);

    let res: Response;
    try {
      if (references.length > 0) {
        // Image-input path: gpt-image-1 edit endpoint, multipart form-data.
        const form = new FormData();
        form.append('model', this.model);
        form.append('prompt', prompt);
        form.append('n', '1');
        form.append('size', '1024x1024');
        for (const ref of references) {
          const bytes = await resolveReferenceBytes(ref);
          form.append('image[]', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), 'reference.png');
        }
        res = await fetch('https://api.openai.com/v1/images/edits', {
          method: 'POST',
          headers: {
            // No Content-Type — fetch sets the multipart boundary from FormData.
            'Authorization': `Bearer ${apiKey}`,
          },
          body: form,
          signal: controller.signal,
        });
      } else {
        res = await fetch('https://api.openai.com/v1/images/generations', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: this.model,
            prompt,
            n: 1,
            size: '1024x1024',
          }),
          signal: controller.signal,
        });
      }
    } catch (err) {
      if ((err as { name?: string }).name === 'AbortError') {
        throw new Error(`OpenAI image request timed out after ${OPENAI_IMAGE_TIMEOUT_MS / 1000}s`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      const err = await res.text();
      console.error(`OpenAI image error (${this.model}):`, err);
      const snippet = err.slice(0, 500);
      throw new Error(`OpenAI image API returned ${res.status} ${res.statusText || ''}: ${snippet}`);
    }

    const data = await res.json() as { data: OpenAIImageItem[] };
    const item = data.data[0];
    if (!item) {
      throw new Error('OpenAI image response had no data entries');
    }

    if (item.b64_json) {
      return Buffer.from(item.b64_json, 'base64');
    }
    if (item.url) {
      const imageRes = await fetch(item.url);
      if (!imageRes.ok) {
        throw new Error(`Failed to download generated image: ${imageRes.status} ${imageRes.statusText || ''}`);
      }
      return Buffer.from(await imageRes.arrayBuffer());
    }

    throw new Error('OpenAI image response had neither b64_json nor url');
  }
}

// Provider selection. With NO pin this is unchanged: the selector env var is
// IMAGE_PROVIDER and defaults to 'fal' (ADR-006 decision 2). 'openai' resolves
// to OpenAIImageGenerator; 'fal' (and the default) resolves to
// FalImageGenerator (raw fetch to Flux Pro 1.1, see providers/fal.ts).
//
// With a pin, the BOOK decides — IMAGE_PROVIDER no longer governs a book that
// already has art (partial supersession of ADR-006 dec 2). The pin's model is
// handed to the generator's constructor so a book drawn on gpt-image-1 in May
// re-rolls on gpt-image-1, not on whatever today's env happens to default to.
export function getImageGenerator(pin?: ImagePin): ImageGenerator {
  const provider = pin?.provider ?? process.env.IMAGE_PROVIDER ?? 'fal';
  switch (provider) {
    case 'openai':
      return new OpenAIImageGenerator(pin?.model);
    case 'fal':
    default:
      return new FalImageGenerator(pin?.model);
  }
}

// Provider-aware replacement for the literal OPENAI_API_KEY route/service
// gates. Returns true iff a provider's key env var is present AND usable:
//   provider 'openai' -> isUsableApiKey(process.env.OPENAI_API_KEY)
//   provider 'fal'    -> isUsableApiKey(process.env.FAL_KEY)
//
// With NO argument this reports on the ENVIRONMENT DEFAULT, exactly as it
// always has — callers that predate the pin are unaffected. With an argument it
// reports on THAT provider, which is what lets a route distinguish "nothing is
// configured" (501) from "this book needs a provider this server doesn't have"
// (409, wired in Task 5).
export function isImageGenConfigured(provider?: ImageProvider): boolean {
  const selected = provider ?? process.env.IMAGE_PROVIDER ?? 'fal';
  if (selected === 'openai') {
    return isUsableApiKey(process.env.OPENAI_API_KEY);
  }
  return isUsableApiKey(process.env.FAL_KEY);
}

export const DEFAULT_STYLE = 'Whimsical, colorful, warm, suitable for young children';

function resolveStyle(styleDescriptor?: string | null): string {
  return styleDescriptor?.trim() || DEFAULT_STYLE;
}

// Pure prompt assembly, exported so the offline seed-art script builds the same
// strings the app does. No I/O, no provider: string in, string out.
export function buildIllustrationPrompt(input: {
  description: string;
  feedback?: string;
  styleDescriptor?: string | null;
  characters?: Character[];
  referenceImages?: string[];
  styleAnchor?: string | null;
  anchorKind?: 'page' | 'cover';
  portraitNames?: string[];
}): string {
  const { description, feedback, characters, referenceImages } = input;
  const style = resolveStyle(input.styleDescriptor);
  const castPrefix = formatCastPrefix(characters);
  let prompt = `${castPrefix}Children's book illustration, ${description}. ${style}. No text or words in the image.`;
  const portraitNames = input.portraitNames ?? [];

  // A page's FIRST drawing anchored on the book's cover (character consistency
  // audit, Dec 2026). Separate from the page-anchor clauses below on purpose:
  // those ask to keep or vary reference image 1's composition, while a cover
  // anchor must lend only its style and character designs to a different scene.
  if (input.styleAnchor && input.anchorKind === 'cover') {
    prompt += ` Reference image 1 is this book's cover: match its art style, colour palette, linework,`
            + ` shading and character designs exactly, but draw the scene described above with its own`
            + ` composition. Do not copy the cover's layout.`;
    if (portraitNames.length > 0) prompt += namedPortraitClause(portraitNames, 2);
    if (feedback) prompt += ` Revision instructions: ${feedback}`;
    return prompt;
  }

  // Portraits with no anchor: say which reference is which character. Gated on
  // portraitNames, so callers that pass none (seed art, older call sites) keep
  // today's prompt.
  if (!input.styleAnchor && portraitNames.length > 0) {
    prompt += namedPortraitClause(portraitNames, 1);
  }

  // Mitigation B (ADR-013): shape the prompt around the page's own existing
  // illustration when the caller passes one as the style anchor. EVERY clause
  // below is gated on `styleAnchor`, so a call without one produces a prompt
  // byte-identical to today's — that is the regression boundary from ADR-006
  // dec 3 / ADR-007 dec 3, not a nicety.
  const styleAnchor = input.styleAnchor ?? null;
  // How many of the references are character portraits, derived from what the
  // caller actually passed rather than by re-deriving cast state here:
  // composeReferenceImages() puts the anchor at slot 0 and the required
  // portraits after it, so everything that is not the anchor is a portrait.
  const portraitCount = styleAnchor
    ? (referenceImages ?? []).filter(ref => ref !== styleAnchor).length
    : 0;

  if (styleAnchor) {
    prompt += ` Reference image 1 is an existing illustration from this same book:`
            + ` match its art style, colour palette, linework, shading, and character designs exactly.`;
    if (portraitNames.length > 0) {
      prompt += namedPortraitClause(portraitNames, 2);
    } else if (portraitCount > 0) {
      prompt += ` The remaining reference images are canonical character portraits.`;
    }
  }
  if (feedback) {
    prompt += ` Revision instructions: ${feedback}`;
  }
  // The two anchor clauses are MUTUALLY EXCLUSIVE. With feedback, Kontext is
  // doing what it is built for: change one thing, hold everything else. Without
  // feedback the opposite is wanted — an edit model handed its own output
  // returns a near-copy, and the user has just paid for the same picture, so a
  // bare re-roll asks explicitly for a fresh composition. A prompt carrying
  // both clauses would tell the model to preserve and vary at the same time.
  if (styleAnchor && feedback) {
    prompt += ` Change only what the revision instructions ask for; keep the art style,`
            + ` palette and overall composition as in reference image 1.`;
  } else if (styleAnchor) {
    prompt += ` Produce a fresh interpretation of this scene — a different composition,`
            + ` pose and camera angle from reference image 1 — while keeping its art style,`
            + ` palette and character designs identical.`;
  }
  return prompt;
}

// The title is deliberately NOT in the prompt. Quoting it ("a story titled
// "...") made the image model letter it onto the cover despite the "no text"
// clause, and misspell it ("Luna and the Star ARDEN"). The title is rendered by
// the UI/PDF from the book record instead. `title` stays in the input so callers
// don't change.
export function buildCoverPrompt(input: {
  title: string;
  description: string;
  styleDescriptor?: string | null;
  characters?: Character[];
  portraitNames?: string[];
}): string {
  const style = resolveStyle(input.styleDescriptor);
  const castPrefix = formatCastPrefix(input.characters);
  let prompt = `${castPrefix}Children's book cover illustration. Scene: ${input.description}. ${style}. Composition suitable for a book cover (centered subject, uncluttered space at the top). No text, letters or words anywhere in the image.`;
  if (input.portraitNames && input.portraitNames.length > 0) {
    prompt += namedPortraitClause(input.portraitNames, 1);
  }
  return prompt;
}

// `editing` is set when the current portrait rides along as reference image 1
// (a redraw WITH feedback). The prompt is then an edit instruction, which is
// what Kontext-style models follow best: name the change, then say what stays.
// Without it a redraw starts from text and comes back as a different character,
// the testers' top complaint (character consistency audit, Dec 2026).
export function buildPortraitPrompt(input: {
  name: string;
  descriptor?: string;
  feedback?: string;
  styleDescriptor?: string | null;
  editing?: boolean;
}): string {
  if (input.editing && input.feedback) {
    const who = input.descriptor?.trim() ? `${input.name}, ${input.descriptor.trim()}` : input.name;
    return `Edit this children's book character portrait of ${who}. Change: ${input.feedback}.`
      + ` Keep everything else exactly the same: the same character, face, proportions, colours,`
      + ` outfit, pose, art style and plain background.`;
  }
  let prompt = formatPortraitPrompt(input.name, input.descriptor, resolveStyle(input.styleDescriptor));
  if (input.feedback) {
    prompt += ` Revision instructions: ${input.feedback}`;
  }
  return prompt;
}

export async function generateIllustration(
  bookId: string,
  pageNumber: number,
  description: string,
  feedback?: string,
  styleDescriptor?: string | null,
  characters?: Character[],
  referenceImages?: string[],
  opts?: GenerationPin,
): Promise<string | null> {
  // Gate on the PINNED provider when there is one: a book pinned to a provider
  // this server has no key for must return null rather than quietly generating
  // on the wrong model — that silent fallback is the reported bug.
  if (!isImageGenConfigured(opts?.pin?.provider)) return null;

  // Mitigation B (ADR-013): the anchor-aware clauses live in buildIllustrationPrompt,
  // every one gated on `styleAnchor`, so a call without one is byte-identical to
  // today's (the regression boundary from ADR-006 dec 3 / ADR-007 dec 3).
  const prompt = buildIllustrationPrompt({
    description,
    feedback,
    styleDescriptor,
    characters,
    referenceImages,
    styleAnchor: opts?.styleAnchor ?? null,
    anchorKind: opts?.anchorKind,
    portraitNames: opts?.portraitNames,
  });

  // Forward referenceImages only when present, so callers that pass nothing
  // get the byte-identical no-reference path (regression-safe). The provider
  // ignores empty/absent references in this task.
  const buffer = await getImageGenerator(opts?.pin).generate(prompt, { referenceImages });

  const version = await getNextVersion(bookId, pageNumber);
  const filename = version === 1
    ? `page-${pageNumber}.png`
    : `page-${pageNumber}-v${version}.png`;
  await getStorage().put(`${bookId}/${filename}`, buffer, 'image/png');

  const url = `/illustrations/${bookId}/${filename}`;

  await prisma.illustrationVersion.create({
    data: {
      book_id: bookId,
      page_number: pageNumber,
      version,
      url,
      feedback: feedback ?? null,
    },
  });

  return url;
}

// File names stored directly under `<bookId>/`. list() is recursive, while the
// readdir() these scans replaced was not — so anything in a subdirectory is
// dropped here rather than relying on each caller's regex to exclude it.
async function listBookFiles(bookId: string): Promise<{ name: string; lastModified: Date }[]> {
  const prefix = `${bookId}/`;
  const objects = await getStorage().list(prefix);
  return objects
    .map(o => ({ name: o.key.slice(prefix.length), lastModified: o.lastModified }))
    .filter(o => o.name !== '' && !o.name.includes('/'));
}

// A missing book prefix lists as [] and so yields 1. Any OTHER listing failure
// propagates: under r2 list() is a network call, and mapping a transient error
// to 1 would make the next put() silently overwrite page-N.png — the exact
// wrong-answer failure ADR-027 chose the SDK to avoid. The `catch -> 1` this
// replaced dates from readdir() right after mkdir(), which could not fail.
async function getNextVersion(bookId: string, pageNumber: number): Promise<number> {
  const files = (await listBookFiles(bookId)).map(f => f.name);
  const pattern = new RegExp(`^page-${pageNumber}(-v(\\d+))?\\.png$`);
  let max = 0;
  for (const f of files) {
    const m = f.match(pattern);
    if (m) max = Math.max(max, m[2] ? parseInt(m[2]) : 1);
  }
  return max + 1;
}

// Portrait analogue of getNextVersion: scans portrait-<slot>(-v<n>).png in the
// book's illustration dir and returns the next version number. Mirrors the page
// versioning scheme so a regenerate bumps to v2, v3, ...
// Same propagate-on-failure rule as getNextVersion, for the same reason.
async function getNextPortraitVersion(bookId: string, slot: number): Promise<number> {
  const files = (await listBookFiles(bookId)).map(f => f.name);
  const pattern = new RegExp(`^portrait-${slot}(-v(\\d+))?\\.png$`);
  let max = 0;
  for (const f of files) {
    const m = f.match(pattern);
    if (m) max = Math.max(max, m[2] ? parseInt(m[2]) : 1);
  }
  return max + 1;
}

export interface IllustrationVersionRecord {
  url: string;
  version: number;
  created_at: string;
  feedback: string | null;
}

export async function listIllustrationVersions(
  bookId: string,
  pageNumber: number,
): Promise<IllustrationVersionRecord[]> {
  const rows = await prisma.illustrationVersion.findMany({
    where: { book_id: bookId, page_number: pageNumber },
    orderBy: { version: 'asc' },
  });

  if (rows.length > 0) {
    return rows.map(r => ({
      url: r.url,
      version: r.version,
      created_at: r.created_at.toISOString(),
      feedback: r.feedback,
    }));
  }

  // Backwards-compatibility fallback: books generated before the
  // IllustrationVersion table existed only have files on disk and no DB rows.
  // We synthesize records from the filesystem so the history viewer still
  // renders them. created_at uses the object's lastModified (the file mtime
  // under the local backend; best-effort) and feedback is null because we
  // never stored it for legacy regens.
  try {
    const files = await listBookFiles(bookId);
    const pattern = new RegExp(`^page-${pageNumber}(?:-v(\\d+))?\\.png$`);
    const synthesized: IllustrationVersionRecord[] = [];
    for (const f of files) {
      const m = f.name.match(pattern);
      if (!m) continue;
      const version = m[1] ? parseInt(m[1], 10) : 1;
      const created_at = Number.isNaN(f.lastModified.getTime())
        ? new Date(0).toISOString() // unreadable timestamp — keep the epoch sentinel
        : f.lastModified.toISOString();
      synthesized.push({
        url: `/illustrations/${bookId}/${f.name}`,
        version,
        created_at,
        feedback: null,
      });
    }
    synthesized.sort((a, b) => a.version - b.version);
    return synthesized;
  } catch {
    return [];
  }
}

// Assemble a single-character portrait prompt. Unlike page/cover prompts there
// is no cast prefix (a portrait is ONE character) and no "no text" /
// cover-composition rules — just a clean character-sheet style portrait so it
// reads as a canonical reference. Style descriptor keeps the portrait in the
// same visual register as the book's pages.
function formatPortraitPrompt(
  name: string,
  descriptor: string | undefined,
  style: string,
): string {
  // Full body, flat light, plain background (character consistency audit, Dec
  // 2026): the portrait is the reference every page copies, so it has to show the
  // whole outfit and carry no baked-in shadows or scenery for a page to inherit.
  // One view only — a multi-view turnaround sheet tempts edit models to paint the
  // character twice into a scene.
  const who = descriptor?.trim() ? `${name}, ${descriptor.trim()}` : name;
  return `Children's book character reference of ${who}. One character only, ` +
    `full body from head to toe, standing and facing the viewer in a relaxed ` +
    `neutral pose with the whole outfit visible, flat even lighting, plain white ` +
    `background, no scenery, props or other characters. ${style}.`;
}

// Generate (or regenerate) one character's canonical portrait.
//
// A first drawing, or a bare Redraw with no feedback, is PROMPT-ONLY: there is
// nothing to reference yet, or the author asked for a new take. It runs on the
// provider's prompt-only path (Flux Pro 1.1 / gpt-image-1 generations).
//
// A Redraw WITH feedback passes the current portrait as opts.styleAnchor and is
// an EDIT of it (Kontext / gpt-image edits, same price): the author asked to
// change one thing, and redrawing from text changed everything else too.
//
// Writes public/illustrations/<bookId>/portrait-<slot>(-v<n>).png, records an
// IllustrationVersion row in the portrait slot (page_number = the sentinel
// slot), and returns the new portrait URL. It does NOT mutate characters_json —
// repointing portrait_url is the route's job (Task 5), mirroring how
// generateIllustration returns a URL the caller persists.
//
// Returns null when image generation is not configured (mirrors
// generateIllustration), so the route can 501 uniformly.
export async function generateCharacterPortrait(
  bookId: string,
  characterIndex: number,
  name: string,
  descriptor?: string,
  feedback?: string,
  styleDescriptor?: string | null,
  opts?: GenerationPin,
): Promise<string | null> {
  // See generateIllustration: the pinned provider gates, not the env default.
  if (!isImageGenConfigured(opts?.pin?.provider)) return null;

  const current = feedback ? (opts?.styleAnchor ?? null) : null;
  const prompt = buildPortraitPrompt({ name, descriptor, feedback, styleDescriptor, editing: !!current });

  // Without an anchor this is the prompt-only call, unchanged (no options arg).
  const buffer = current
    ? await getImageGenerator(opts?.pin).generate(prompt, { referenceImages: [current] })
    : await getImageGenerator(opts?.pin).generate(prompt);

  const slot = portraitSlot(characterIndex);
  const version = await getNextPortraitVersion(bookId, slot);
  const filename = version === 1
    ? `portrait-${slot}.png`
    : `portrait-${slot}-v${version}.png`;
  await getStorage().put(`${bookId}/${filename}`, buffer, 'image/png');

  const url = `/illustrations/${bookId}/${filename}`;

  await prisma.illustrationVersion.create({
    data: {
      book_id: bookId,
      page_number: slot,
      version,
      url,
      feedback: feedback ?? null,
    },
  });

  return url;
}

// List one character's portrait version history, ascending by version. Reads
// the portrait slot in IllustrationVersion and reuses the same row->record
// mapping as listIllustrationVersions. No filesystem-synthesis fallback:
// portraits only ever exist post-IV2, so there are no legacy file-only rows.
export async function listCharacterPortraitVersions(
  bookId: string,
  characterIndex: number,
): Promise<IllustrationVersionRecord[]> {
  const rows = await prisma.illustrationVersion.findMany({
    where: { book_id: bookId, page_number: portraitSlot(characterIndex) },
    orderBy: { version: 'asc' },
  });

  return rows.map(r => ({
    url: r.url,
    version: r.version,
    created_at: r.created_at.toISOString(),
    feedback: r.feedback,
  }));
}

export async function generateCover(
  bookId: string,
  title: string,
  description: string,
  styleDescriptor?: string | null,
  characters?: Character[],
  referenceImages?: string[],
  opts?: GenerationPin,
): Promise<string | null> {
  // See generateIllustration: the pinned provider gates, not the env default.
  if (!isImageGenConfigured(opts?.pin?.provider)) return null;

  const prompt = buildCoverPrompt({
    title, description, styleDescriptor, characters, portraitNames: opts?.portraitNames,
  });

  // See generateIllustration: forward references only when present; absent/empty
  // keeps the no-reference path byte-identical.
  const buffer = await getImageGenerator(opts?.pin).generate(prompt, { referenceImages });

  await getStorage().put(`${bookId}/cover.png`, buffer, 'image/png');

  return `/illustrations/${bookId}/cover.png`;
}
