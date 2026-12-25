/**
 * Character-consistency model test (character consistency audit, Dec 2026).
 *
 *   cd server && npx tsx scripts/image-bakeoff.ts [--spend] [--cap-cents N]
 *     [--only current|flux3|nb3]... [--out DIR] [--resume DIR]
 *
 * --resume DIR reuses every picture a earlier run in DIR already drew (its
 * shots.json), draws only what is missing or failed, and writes the new
 * pictures and the updated index.html into the same folder. The estimate and
 * the cap then cover only the new pictures.
 *
 * Draws the same two seed books on three image models, side by side, so the
 * pictures can be compared by eye:
 *   current  fal-ai/flux-pro/kontext(/multi): today's model, at most 3 refs
 *   flux3    FLUX 3 Image Edit, up to 10 refs
 *   nb3      Nano Banana 3 edit, up to 10 refs
 *
 * Every model gets the same shared cast portraits (drawn once with Flux Pro
 * 1.1 and the new full-body prompt) and the same prompts, built by the real
 * prompt builders. Per book and model it draws: the cover, pages 1, 3 and 5
 * (each anchored on that model's cover), an edit of the main character's
 * portrait, and page 3 redrawn with the edited portrait. That last pair is the
 * testers' complaint: an edit that should keep the character the same.
 *
 * Without --spend this is a DRY RUN: it prints the plan and the estimated cost
 * and exits, with no network calls. With --spend it calls Fal with FAL_KEY
 * (read from server/.env or the repo-root .env by src/loadEnv.ts, or from the
 * shell) and refuses to start when the estimate is over the cap (default 300
 * cents). Nothing touches the database or the app's storage: everything goes
 * to the output folder (default server/bakeoff-output/<timestamp>/), with an
 * index.html that shows the models in columns.
 *
 * Model ids and prices can drift; override an id with BAKEOFF_FLUX3_MODEL or
 * BAKEOFF_NB3_MODEL. A model that errors is logged and skipped, and the rest
 * of the run carries on.
 */
import '../src/loadEnv';
import { existsSync, readFileSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { join, relative } from 'path';
import { CANONICAL_BOOKS, type CanonicalBook, type SeedBookId } from '../src/seed/canonicalBooks';
import {
  MAX_REFERENCE_IMAGES,
  buildCoverPrompt,
  buildIllustrationPrompt,
  buildPortraitPrompt,
  selectCastPortraitRefs,
  isUsableApiKey,
} from '../src/services/illustrations';
import type { Character } from '../src/types';

const BOOK_IDS: SeedBookId[] = ['captain-bear-submarine', 'robot-learns-to-hug'];
const PAGES = [1, 3, 5];
const PORTRAIT_MODEL = 'fal-ai/flux-pro/v1.1';
const PORTRAIT_CENTS = 4;
const EDIT_FEEDBACK = 'give them a bright red knitted scarf';

type ArmId = 'current' | 'flux3' | 'nb3';
interface Arm {
  id: ArmId;
  label: string;
  /** Most reference images the model takes. */
  maxRefs: number;
  /** Conservative per-image estimate in cents (1K output). */
  cents: number;
  /** Builds the Fal model id and request body for a call with these refs. */
  request: (prompt: string, refs: string[]) => { model: string; body: Record<string, unknown> };
}

const ARMS: Arm[] = [
  {
    id: 'current',
    label: 'Today: FLUX Kontext (max 3 refs)',
    maxRefs: MAX_REFERENCE_IMAGES,
    cents: 4,
    request: (prompt, refs) => refs.length === 1
      ? { model: 'fal-ai/flux-pro/kontext', body: { prompt, image_url: refs[0] } }
      : { model: 'fal-ai/flux-pro/kontext/multi', body: { prompt, image_urls: refs } },
  },
  {
    id: 'flux3',
    label: 'FLUX 3 Image Edit (up to 10 refs)',
    maxRefs: 10,
    cents: 5,
    request: (prompt, refs) => ({
      model: process.env.BAKEOFF_FLUX3_MODEL || 'fal-ai/flux-3-image/edit',
      body: { prompt, image_urls: refs, aspect_ratio: '1:1', resolution: '1k' },
    }),
  },
  {
    id: 'nb3',
    label: 'Nano Banana 3 edit (up to 10 refs)',
    maxRefs: 10,
    // Fal lists this model as "contact for price"; their how-to estimates about
    // 4c at 1K plus input tokens. Budget double that so the cap stays honest.
    cents: 8,
    request: (prompt, refs) => ({
      // Fal's id for Google's model (fal.ai/models/google/nano-banana-3/edit).
      model: process.env.BAKEOFF_NB3_MODEL || 'google/nano-banana-3/edit',
      body: { prompt, image_urls: refs, aspect_ratio: '1:1', resolution: '1K', output_format: 'png' },
    }),
  },
];

/** Images per book per model: cover, the pages, the portrait edit, page 3 after the edit. */

function fail(msg: string): never {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

function parseArgs(argv: string[]) {
  const out = { spend: false, capCents: 300, only: [] as ArmId[], out: '', resume: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? fail(`${a} needs a value`);
    if (a === '--spend') out.spend = true;
    else if (a === '--cap-cents') {
      const n = Number(next());
      if (!Number.isInteger(n) || n <= 0) fail('--cap-cents must be a positive integer');
      out.capCents = n;
    } else if (a === '--only') {
      const id = next();
      if (!ARMS.some(arm => arm.id === id)) fail(`--only: unknown model "${id}" (current, flux3, nb3)`);
      out.only.push(id as ArmId);
    } else if (a === '--out') out.out = next();
    else if (a === '--resume') out.resume = next();
    else fail(`unknown argument "${a}"`);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.resume && args.out) fail('--resume writes into its own folder; leave out --out');
const arms = args.only.length ? ARMS.filter(a => args.only.includes(a.id)) : ARMS;
const books = BOOK_IDS.map(id => CANONICAL_BOOKS.find(b => b.id === id) ?? fail(`seed book ${id} missing`));

// ---------------------------------------------------------------------------
// Plan and cost
// ---------------------------------------------------------------------------
// A picture from an earlier run counts as done when its file is still there.
interface PriorShot { book: string; arm: string; slot: string; file?: string }
const prior = new Map<string, PriorShot>();
if (args.resume) {
  const manifest = join(args.resume, 'shots.json');
  if (!existsSync(manifest)) fail(`--resume: no shots.json in ${args.resume}`);
  for (const s of JSON.parse(readFileSync(manifest, 'utf8')) as PriorShot[]) {
    if (s.file && existsSync(s.file)) prior.set(`${s.book}/${s.arm}/${s.slot}`, s);
  }
}
const isDone = (book: string, arm: string, slot: string) => prior.has(`${book}/${arm}/${slot}`);
const portraitSlot = (name: string) => `portrait-${name.toLowerCase().replace(/\W+/g, '-')}`;
const ARM_SLOTS = ['cover', ...PAGES.map(n => `page-${n}`), 'portrait-edit', 'page-3-after-edit'];

const portraitTodo = books.reduce(
  (n, b) => n + b.characters.filter(c => !isDone(b.id, 'shared', portraitSlot(c.name))).length, 0);
const portraitCents = portraitTodo * PORTRAIT_CENTS;
const armCents = arms.map(a => {
  const todo = books.reduce((n, b) => n + ARM_SLOTS.filter(slot => !isDone(b.id, a.id, slot)).length, 0);
  // A portrait edit the content checker turns down is tried once more with plainer words.
  const retries = books.filter(b => !isDone(b.id, a.id, 'portrait-edit')).length;
  return { arm: a, todo, cents: a.cents * (todo + retries) };
});
const totalCents = portraitCents + armCents.reduce((n, a) => n + a.cents, 0);

console.log('Character-consistency model test');
console.log(`  Books: ${books.map(b => b.title).join(', ')}`);
if (args.resume) console.log(`  Resuming ${args.resume}: reusing ${prior.size} pictures already drawn`);
console.log(`  Shared cast portraits to draw: ${portraitTodo} x ${PORTRAIT_CENTS}c = ${portraitCents}c`);
for (const { arm, todo, cents } of armCents) {
  console.log(`  ${arm.label}: ${todo} images to draw, up to ${cents}c`);
}
console.log(`  Estimated total: up to ${totalCents}c (cap ${args.capCents}c)`);

if (totalCents > args.capCents) fail(`the estimate (${totalCents}c) is over the cap (${args.capCents}c)`);
if (!args.spend) {
  console.log('\nDry run: nothing was drawn. Add --spend to run it.');
  process.exit(0);
}
if (!isUsableApiKey(process.env.FAL_KEY)) fail('FAL_KEY is not set (server/.env, repo-root .env, or the shell)');

// ---------------------------------------------------------------------------
// Fal calls
// ---------------------------------------------------------------------------
const outDir = args.resume || args.out || join(import.meta.dirname, '..', 'bakeoff-output', new Date().toISOString().replace(/[:.]/g, '-'));
let spentCents = 0;

interface Shot {
  book: SeedBookId;
  arm: ArmId | 'shared';
  slot: string;
  file?: string;
  model?: string;
  prompt: string;
  refs: string[];
  seconds?: number;
  error?: string;
}
const shots: Shot[] = [];

async function dataUri(file: string): Promise<string> {
  return `data:image/png;base64,${(await readFile(file)).toString('base64')}`;
}

async function falRun(model: string, body: Record<string, unknown>): Promise<Buffer> {
  const res = await fetch(`https://fal.run/${model}`, {
    method: 'POST',
    headers: { Authorization: `Key ${process.env.FAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(240_000),
  });
  if (!res.ok) throw new Error(`Fal ${model} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json() as { images?: { url?: string }[] };
  const url = data.images?.[0]?.url;
  if (!url) throw new Error(`Fal ${model} returned no image`);
  const img = await fetch(url);
  if (!img.ok) throw new Error(`Image download failed: ${img.status}`);
  return Buffer.from(await img.arrayBuffer());
}

/** One paid call. Returns the saved file, or null when it failed (logged in the shot). */
async function draw(shot: Shot, model: string, body: Record<string, unknown>, cents: number): Promise<string | null> {
  const done = prior.get(`${shot.book}/${shot.arm}/${shot.slot}`);
  if (done?.file) {
    shots.push({ ...(done as Shot), refs: (done as Shot).refs ?? [], prompt: (done as Shot).prompt ?? '' });
    console.log(`  kept ${shot.book} / ${shot.arm} / ${shot.slot}`);
    return done.file;
  }
  if (spentCents + cents > args.capCents) {
    shot.error = 'skipped: would pass the spend cap';
    shots.push(shot);
    return null;
  }
  const started = Date.now();
  shot.model = model;
  try {
    spentCents += cents;
    const bytes = await falRun(model, body);
    const file = join(outDir, shot.book, shot.arm, `${shot.slot}.png`);
    await mkdir(join(outDir, shot.book, shot.arm), { recursive: true });
    await writeFile(file, bytes);
    shot.file = file;
    console.log(`  ok   ${shot.book} / ${shot.arm} / ${shot.slot} (${((Date.now() - started) / 1000).toFixed(0)}s)`);
    return file;
  } catch (err) {
    shot.error = (err as Error).message;
    console.log(`  FAIL ${shot.book} / ${shot.arm} / ${shot.slot}: ${shot.error}`);
    return null;
  } finally {
    shot.seconds = Math.round((Date.now() - started) / 1000);
    shots.push(shot);
  }
}

/** Cast portraits in the order the app sends them, capped to the model's slots. */
function castRefs(
  book: CanonicalBook,
  portraitFiles: Map<string, string>,
  sceneText: string,
  freeSlots: number,
): { files: string[]; names: string[] } {
  const chars: Character[] = book.characters.map(c => ({ ...c, portrait_url: portraitFiles.get(c.name) }));
  const picked = selectCastPortraitRefs(chars, sceneText).slice(0, Math.max(0, freeSlots));
  return { files: picked.map(p => p.url), names: picked.map(p => p.name) };
}

async function runBook(book: CanonicalBook): Promise<void> {
  console.log(`\n${book.title}`);
  const portraits = new Map<string, string>();
  for (const c of book.characters) {
    const prompt = buildPortraitPrompt({ name: c.name, descriptor: c.descriptor, styleDescriptor: book.style_descriptor });
    const file = await draw(
      { book: book.id, arm: 'shared', slot: portraitSlot(c.name), prompt, refs: [] },
      PORTRAIT_MODEL,
      { prompt, image_size: 'square_hd', num_images: 1, output_format: 'png' },
      PORTRAIT_CENTS,
    );
    if (file) portraits.set(c.name, file);
  }
  const primary = book.characters.find(c => c.role === 'primary')!;

  for (const arm of arms) {
    // Cover: portraits only, no anchor.
    const coverCast = castRefs(book, portraits, `${book.title} ${book.description}`, arm.maxRefs);
    const coverPrompt = buildCoverPrompt({
      title: book.title,
      description: book.coverScene ?? book.description,
      styleDescriptor: book.style_descriptor,
      characters: book.characters,
      portraitNames: coverCast.names,
    });
    const cover = await call(arm, book, 'cover', coverPrompt, coverCast.files);
    if (!cover) continue; // every page anchors on the cover

    // Pages, each anchored on this model's cover.
    const pageFiles = new Map<number, string>();
    for (const n of PAGES) {
      const page = book.pages[n - 1]!;
      const cast = castRefs(book, portraits, `${page.text} ${page.illustration_description}`, arm.maxRefs - 1);
      const prompt = buildIllustrationPrompt({
        description: page.illustration_description,
        styleDescriptor: book.style_descriptor,
        characters: book.characters,
        referenceImages: [cover, ...cast.files],
        styleAnchor: cover,
        anchorKind: 'cover',
        portraitNames: cast.names,
      });
      const file = await call(arm, book, `page-${n}`, prompt, [cover, ...cast.files]);
      if (file) pageFiles.set(n, file);
    }

    // Edit the main character's portrait, then redraw page 3 with the edit.
    const current = portraits.get(primary.name);
    if (!current) continue;
    // FLUX 3's content checker turned down the app's edit wording on both books
    // (Dec 25 run), so it gets a plainer "image 1" instruction, and every model
    // gets one retry with a bare instruction if the checker still says no.
    const editPrompt = arm.id === 'flux3'
      ? `Make one change to the character in image 1: ${EDIT_FEEDBACK}. Keep the same character,`
        + ' colours, outfit, pose, art style and plain background as image 1.'
      : buildPortraitPrompt({ name: primary.name, descriptor: primary.descriptor, feedback: EDIT_FEEDBACK, editing: true });
    let edited = await call(arm, book, 'portrait-edit', editPrompt, [current]);
    const refused = shots.at(-1)?.error?.includes('content_policy_violation');
    if (!edited && refused) {
      shots.pop();
      edited = await call(arm, book, 'portrait-edit', `Add ${EDIT_FEEDBACK.replace(/^give them /, '')} to the character in image 1. Change nothing else.`, [current]);
    }
    const page3 = pageFiles.get(3);
    if (!edited || !page3) continue;
    const edits = new Map(portraits);
    edits.set(primary.name, edited);
    const page = book.pages[2]!;
    const cast = castRefs(book, edits, `${page.text} ${page.illustration_description}`, arm.maxRefs - 1);
    const feedback = `${primary.name} now wears the bright red knitted scarf from their portrait; change nothing else.`;
    const prompt = buildIllustrationPrompt({
      description: page.illustration_description,
      feedback,
      styleDescriptor: book.style_descriptor,
      characters: book.characters,
      referenceImages: [page3, ...cast.files],
      styleAnchor: page3,
      portraitNames: cast.names,
    });
    await call(arm, book, 'page-3-after-edit', prompt, [page3, ...cast.files]);
  }
}

async function call(arm: Arm, book: CanonicalBook, slot: string, prompt: string, refFiles: string[]): Promise<string | null> {
  const refs = await Promise.all(refFiles.map(dataUri));
  const { model, body } = arm.request(prompt, refs);
  return draw(
    { book: book.id, arm: arm.id, slot, prompt, refs: refFiles.map(f => relative(outDir, f)) },
    model,
    body,
    arm.cents,
  );
}

// ---------------------------------------------------------------------------
// Side-by-side page
// ---------------------------------------------------------------------------
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

function renderIndex(): string {
  const slots = ARM_SLOTS;
  const cell = (s?: Shot) => !s ? '<td class="none">not drawn</td>'
    : s.file ? `<td><img src="${esc(relative(outDir, s.file))}" title="${esc(s.prompt)}"><div class="meta">${s.seconds}s</div></td>`
    : `<td class="none">${esc(s.error ?? 'failed')}</td>`;
  let html = `<!doctype html><meta charset="utf-8"><title>Character consistency model test</title>
<style>body{font-family:system-ui,sans-serif;margin:24px;background:#fafafa;color:#222}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}
table{border-collapse:collapse}td,th{padding:6px;vertical-align:top;text-align:center}
img{width:260px;height:260px;object-fit:cover;border-radius:8px}.none{width:260px;color:#c33;font-size:12px}
.meta{font-size:11px;opacity:.6}.cast img{width:140px;height:140px}</style>
<h1>Character consistency model test</h1>
<p>Spent about ${spentCents}c${args.resume ? ' in the latest run' : ''}. Hover a picture to see its prompt. Every model gets the same portraits and prompts, except FLUX 3's portrait edit, which uses plainer words.</p>`;
  for (const book of books) {
    html += `<h2>${esc(book.title)}</h2><p class="cast">`;
    for (const s of shots.filter(x => x.book === book.id && x.arm === 'shared')) {
      html += s.file ? `<img src="${esc(relative(outDir, s.file))}" title="${esc(s.slot)}"> ` : `<span class="none">${esc(s.slot)}: ${esc(s.error ?? '')}</span> `;
    }
    html += `</p><table><tr><th></th>${arms.map(a => `<th>${esc(a.label)}</th>`).join('')}</tr>`;
    for (const slot of slots) {
      html += `<tr><th>${slot}</th>${arms.map(a => cell(shots.find(s => s.book === book.id && s.arm === a.id && s.slot === slot))).join('')}</tr>`;
    }
    html += '</table>';
  }
  return html;
}

await mkdir(outDir, { recursive: true });
for (const book of books) await runBook(book);
await writeFile(join(outDir, 'shots.json'), JSON.stringify(shots, null, 2));
await writeFile(join(outDir, 'index.html'), renderIndex());
console.log(`\nDone. Spent about ${spentCents}c. Open ${join(outDir, 'index.html')}`);
