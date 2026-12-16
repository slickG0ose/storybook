import { useEffect, useState } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { Sparkles, Wand2, Loader2, Plus, X, Check, Clock, Gift, Image as ImageIcon } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { describeFailure, readErrorMessage } from '../lib/friendlyError'
import { api } from '../lib/apiBase'
import { authFetch } from '../lib/authFetch'
import { useImageFallback } from '../hooks/useImageFallback'
import { PER_IMAGE_COST_USD, fmtUsd } from '../lib/cost'
import { commerceEnabled } from '../lib/commerce'
import { AGE_RANGES } from '../lib/ageRanges'
import { loadCreateDraft, saveCreateDraft, clearCreateDraft } from '../lib/createDraft'
import type { CreateDraft } from '../lib/createDraft'
import type { Character, CharacterRole } from '../types'
import BookReadyMoment, { BOOK_READY_HOLD_MS, prefersReducedMotion } from '../components/BookReadyMoment'
import VoiceInput from '../components/VoiceInput'
import { appendTranscript, voicePadding } from '../lib/speechInput'
import CastStep from '../components/CastStep'
import type { CastBook } from '../lib/useCastIllustration'

interface ThemeOption {
  value: string;
  label: string;
  emoji: string;
}

const THEMES: ThemeOption[] = [
  { value: 'adventure', label: 'Adventure', emoji: '\u{1F3D4}\u{FE0F}' },
  { value: 'fantasy', label: 'Fantasy', emoji: '\u{1FA84}' },
  { value: 'friendship', label: 'Friendship', emoji: '\u{1F49B}' },
  { value: 'humor', label: 'Humor', emoji: '\u{1F602}' },
  { value: 'nature', label: 'Nature', emoji: '\u{1F33F}' },
  { value: 'imagination', label: 'Imagination', emoji: '\u{1F308}' },
  { value: 'animals', label: 'Animals', emoji: '\u{1F43E}' },
  { value: 'space', label: 'Space', emoji: '\u{1F680}' },
]

interface StylePreset {
  value: string;
  label: string;
  emoji: string;
  descriptor: string;
}

const STYLE_PRESETS: StylePreset[] = [
  { value: 'storybook', label: 'Storybook Classic', emoji: '\u{1F4D6}', descriptor: 'Classic storybook illustration, soft ink outlines with watercolor washes, warm and whimsical, gentle textures, suitable for young children' },
  { value: 'watercolor', label: 'Watercolor', emoji: '\u{1F3A8}', descriptor: 'Loose watercolor painting, soft pastel washes, visible paper texture, gentle bleeding edges, dreamy and warm' },
  { value: 'pixar', label: 'Pixar-style 3D', emoji: '\u{1F3AC}', descriptor: 'Pixar-inspired 3D animated style, soft cinematic lighting, expressive characters with large eyes, vibrant colors' },
  { value: 'anime', label: 'Anime', emoji: '\u{1F338}', descriptor: 'Friendly anime/Studio Ghibli inspired style, soft cel-shading, bright skies, expressive eyes, gentle and warm' },
  { value: 'crayon', label: 'Crayon Sketch', emoji: '\u{270F}\u{FE0F}', descriptor: "Children's crayon drawing, hand-drawn waxy textures, vivid primary colors, playful and naive, like a child's artwork" },
  { value: 'photoreal', label: 'Photoreal Soft', emoji: '\u{1F4F8}', descriptor: 'Soft photorealistic style with painterly highlights, gentle golden-hour lighting, warm and inviting, suitable for young children' },
]

const RELATIONSHIPS: string[] = ['best friend', 'sibling', 'parent', 'grandparent', 'pet', 'mentor', 'other']
const MAX_CAST = 6

// PER_IMAGE_COST_USD + fmtUsd now live in ../lib/cost (single source of truth,
// shared with the BookDetail Cast panel). Re-exported here so existing importers
// of the constant from this page keep resolving.
export { PER_IMAGE_COST_USD }

export type PreviewMode = 'quick' | 'cover' | 'full'

// How many pictures a mode paints up front. Both picture modes start by drawing one
// portrait per required character (primary + antagonists), so `castPortraits` counts.
// The tiles show this count instead of a price; the dollar figure only appears in the
// cost line below them (and only when commerce is on — see pictureCostNote).
export const modePictureCount = (mode: PreviewMode, pageCount: number, castPortraits = 0): number => {
  if (mode === 'quick') return 0
  if (mode === 'cover') return castPortraits + 1 // portraits + cover
  return castPortraits + pageCount + 1 // portraits + cover + every page
}

export const picturesLabel = (n: number): string =>
  n === 0 ? 'No pictures' : `${n} picture${n === 1 ? '' : 's'}`

// Rough wall-clock estimate shown on each tile.
export const modeTimeLabel = (mode: PreviewMode, pictureCount: number): string => {
  if (mode === 'quick') return 'About 15 seconds'
  if (mode === 'cover') return 'About a minute'
  return `About ${Math.max(2, Math.ceil(pictureCount * 20 / 60))} minutes`
}

// Dollar estimate for the chosen mode, derived from PER_IMAGE_COST_USD.
export const modeCostEstimate = (pictureCount: number): string =>
  `about ${fmtUsd(pictureCount * PER_IMAGE_COST_USD)}`

export const laterClickCostNote = (): string =>
  `In all modes you can still generate or regenerate individual illustrations later from the book page. Each later click is ~${fmtUsd(PER_IMAGE_COST_USD)}.`

// The one line under the tiles that talks about money. In the tester build (commerce off)
// it says pictures cost a little and that testers don't pay; otherwise it gives the
// estimate for the chosen mode.
export const pictureCostNote = (commerce: boolean, pictureCount: number): string => {
  if (!commerce) {
    return "Each picture costs a few cents to paint. While you're testing, that's on us."
  }
  if (pictureCount === 0) return `This choice paints no pictures, so it adds no picture cost. ${laterClickCostNote()}`
  return `This choice paints ${picturesLabel(pictureCount).toLowerCase()}, ${modeCostEstimate(pictureCount)}. ${laterClickCostNote()}`
}

type DraftCharacter = Character & { _id: number }

let nextId = 1
const newDraft = (role: CharacterRole, relationship?: string): DraftCharacter => ({
  _id: nextId++,
  role,
  name: '',
  descriptor: '',
  relationship,
})

// A restored cast must hold exactly one primary; otherwise the draft is ignored.
const loadUsableDraft = (): CreateDraft | null => {
  const d = loadCreateDraft()
  if (!d) return null
  return d.cast.filter(c => c.role === 'primary').length === 1 ? d : null
}

export default function CreateBook() {
  const navigate = useNavigate()
  const { user } = useAuth()
  const [draft] = useState<CreateDraft | null>(loadUsableDraft)
  const [step, setStep] = useState(() => draft?.step ?? 1)
  const [theme, setTheme] = useState(() => draft?.theme ?? '')
  const [customTheme, setCustomTheme] = useState(() => draft?.customTheme ?? '')
  const [stylePreset, setStylePreset] = useState<string>(() => draft?.stylePreset ?? 'storybook')
  const [cast, setCast] = useState<DraftCharacter[]>(() =>
    draft ? draft.cast.map(c => ({ ...c, _id: nextId++ })) : [newDraft('primary')],
  )
  const [ageRange, setAgeRange] = useState(() => draft?.ageRange ?? '')
  const [additionalDetails, setAdditionalDetails] = useState(() => draft?.additionalDetails ?? '')
  const [previewMode, setPreviewMode] = useState<PreviewMode>(() => draft?.previewMode ?? 'quick')
  const [pageCount, setPageCount] = useState<number>(() => draft?.pageCount ?? 5)
  const [styleReferenceUrl, setStyleReferenceUrl] = useState<string>(() => draft?.styleReferenceUrl ?? '')
  // A draft restored after its signed link expired would paint a broken image; the hook
  // swaps it for text. There is nothing to refetch (the draft holds no fresh link), and
  // submitting still works because /api/generate canonicalises the value.
  const stylePreview = useImageFallback(styleReferenceUrl ? api(styleReferenceUrl) : null)
  const [customStyleDescriptor, setCustomStyleDescriptor] = useState<string>(() => draft?.customStyleDescriptor ?? '')
  const [styleUploading, setStyleUploading] = useState(false)
  const [styleUploadError, setStyleUploadError] = useState('')
  const [styleDragOver, setStyleDragOver] = useState(false)
  const [generating, setGenerating] = useState(false)
  // Set when generation succeeds: the "ready" moment shows, then the book opens.
  const [readyBookId, setReadyBookId] = useState<string | null>(null)
  useEffect(() => {
    if (!readyBookId) return
    const timer = setTimeout(() => navigate(`/book/${readyBookId}`), BOOK_READY_HOLD_MS)
    return () => clearTimeout(timer)
  }, [readyBookId, navigate])
  const [error, setError] = useState('')
  // Step 4 (picture modes only): the story is written and the cast is drawn before any
  // cover or page, so the first illustrations already use the portraits.
  const [bookId, setBookId] = useState<string | undefined>(() => draft?.bookId)
  const [storyBook, setStoryBook] = useState<CastBook | null>(null)
  const wantsPictures = previewMode !== 'quick'
  const totalSteps = wantsPictures ? 4 : 3

  // Persist the wizard so a sign-in bounce (expired session) does not lose it.
  useEffect(() => {
    saveCreateDraft({
      v: 1,
      step,
      theme,
      customTheme,
      stylePreset,
      cast: cast.map(({ role, name, descriptor, relationship }) => ({ role, name, descriptor, relationship })),
      ageRange,
      additionalDetails,
      previewMode,
      pageCount,
      styleReferenceUrl,
      customStyleDescriptor,
      bookId,
    })
  }, [step, theme, customTheme, stylePreset, cast, ageRange, additionalDetails, previewMode, pageCount, styleReferenceUrl, customStyleDescriptor, bookId])

  const isCustomTheme = theme === '__custom__'
  const effectiveTheme = isCustomTheme ? customTheme.trim() : theme
  const presetDescriptor = STYLE_PRESETS.find(s => s.value === stylePreset)?.descriptor
  const effectiveStyleDescriptor = customStyleDescriptor.trim() || presetDescriptor

  const handleStyleUpload = async (file: File): Promise<void> => {
    if (!file.type.startsWith('image/')) {
      setStyleUploadError('Please upload a JPG or PNG image.')
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      setStyleUploadError('Image must be under 5MB.')
      return
    }
    setStyleUploading(true)
    setStyleUploadError('')
    try {
      const fd = new FormData()
      fd.append('image', file)
      // The route is requireAuth + spendGate as of #96 — it makes a real vision
      // call, so it is metered like every other paid path. No Content-Type header:
      // fetch sets the multipart boundary itself, and setting it by hand breaks
      // the upload.
      const res = await authFetch(user?.token, api('/api/uploads/style-reference'), {
        method: 'POST',
        body: fd,
      })
      if (!res.ok) {
        throw new Error(await readErrorMessage(res, 'Upload failed'))
      }
      const data = await res.json() as { url: string; descriptor: string | null }
      setStyleReferenceUrl(data.url)
      if (data.descriptor) setCustomStyleDescriptor(data.descriptor)
    } catch (err) {
      setStyleUploadError(describeFailure(err, 'Upload failed'))
    } finally {
      setStyleUploading(false)
    }
  }

  const clearStyleReference = (): void => {
    setStyleReferenceUrl('')
    setCustomStyleDescriptor('')
    setStyleUploadError('')
  }

  const primary = cast.find(c => c.role === 'primary')
  const antagonists = cast.filter(c => c.role === 'antagonist')
  const supporting = cast.filter(c => c.role === 'supporting')
  const canAddMore = cast.length < MAX_CAST
  // One portrait per required character (primary + antagonists), drawn on step 4.
  const castPortraitCount = 1 + antagonists.length
  const commerce = commerceEnabled()

  const updateCharacter = (id: number, patch: Partial<DraftCharacter>): void => {
    setCast(prev => prev.map(c => c._id === id ? { ...c, ...patch } : c))
  }

  const addCharacter = (role: CharacterRole, relationship?: string): void => {
    if (!canAddMore) return
    setCast(prev => [...prev, newDraft(role, relationship)])
  }

  const removeCharacter = (id: number): void => {
    setCast(prev => prev.filter(c => c._id !== id))
  }

  const canProceed = (): boolean => {
    if (step === 1) return effectiveTheme !== ''
    if (step === 2) {
      const primaryValid = !!primary && primary.name.trim() !== ''
      const supportingValid = cast.every(c => c.name.trim() !== '')
      return primaryValid && supportingValid && ageRange !== ''
    }
    return true
  }

  const handleGenerate = async (): Promise<void> => {
    setGenerating(true)
    setError('')
    try {
      const characters: Character[] = cast.map(({ role, name, descriptor, relationship }) => ({
        role,
        name: name.trim(),
        descriptor: descriptor?.trim() || undefined,
        relationship: relationship?.trim() || undefined,
      }))
      const res = await authFetch(user?.token, api('/api/generate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          theme: effectiveTheme,
          characters,
          ageRange,
          additionalDetails,
          styleDescriptor: effectiveStyleDescriptor,
          styleReferenceUrl: styleReferenceUrl || undefined,
          // Always text-first. In the picture modes the cover and pages are drawn on
          // step 4, after the cast portraits, so they use them from the first image.
          previewMode: 'quick',
          pageCount,
        }),
      })
      if (!res.ok) {
        throw new Error(await readErrorMessage(res, 'Generation failed'))
      }
      const book = await res.json() as CastBook
      if (wantsPictures) {
        setStoryBook({ id: book.id, characters: book.characters ?? [], cover_url: book.cover_url ?? null })
        setBookId(book.id)
        setStep(4)
        setGenerating(false)
        return
      }
      clearCreateDraft()
      // A beat to mark that the wait is over, unless motion is unwanted.
      if (prefersReducedMotion()) navigate(`/book/${book.id}`)
      else setReadyBookId(book.id)
    } catch (err) {
      setError(describeFailure(err, 'Generation failed'))
      setGenerating(false)
    }
  }

  const openBook = (id: string): void => {
    clearCreateDraft()
    if (prefersReducedMotion()) navigate(`/book/${id}`)
    else setReadyBookId(id)
  }

  if (readyBookId) return <BookReadyMoment name={primary?.name} />

  if (generating) {
    return (
      <div className="max-w-2xl mx-auto px-4 py-12 sm:py-20 text-center">
        <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-8 sm:p-12 transition-colors">
          <Loader2 size={48} className="animate-spin text-purple-500 mx-auto mb-6" />
          <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">Creating your story...</h2>
          <p className="text-gray-500 dark:text-gray-400">
            {previewMode === 'quick' && <>Our AI author is crafting a magical tale about {primary?.name || 'your character'}. This takes about 15 seconds.</>}
            {wantsPictures && <>Writing the story first. Next you'll meet your cast before any pictures are painted. This takes about 15 seconds.</>}
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="max-w-2xl mx-auto px-4 py-8 sm:py-12">
      <div className="text-center mb-8">
        <h1 className="text-3xl sm:text-4xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">
          <Sparkles className="inline text-purple-500 mr-2" size={32} />
          Create Your Book
        </h1>
        <p className="text-gray-500 dark:text-gray-400">Design a one-of-a-kind story in {totalSteps === 4 ? 'four' : 'three'} easy steps</p>
      </div>

      {/* Progress */}
      <div className="flex items-center justify-center gap-2 mb-8">
        {Array.from({ length: totalSteps }, (_, i) => i + 1).map(s => (
          <div key={s} className="flex items-center gap-2">
            <div className={`w-10 h-10 rounded-full flex items-center justify-center font-bold text-sm ${
              s <= step ? 'bg-purple-500 text-white' : 'bg-gray-200 dark:bg-gray-700 text-gray-400'
            }`}>
              {s}
            </div>
            {s < totalSteps && <div className={`w-8 sm:w-12 h-1 rounded ${s < step ? 'bg-purple-500' : 'bg-gray-200 dark:bg-gray-700'}`} />}
          </div>
        ))}
      </div>

      {step === 4 && bookId ? (
        <CastStep
          token={user?.token}
          bookId={bookId}
          initialBook={storyBook}
          mode={previewMode === 'full' ? 'full' : 'cover'}
          pageCount={pageCount}
          onIllustrated={() => openBook(bookId)}
          onOpenBook={() => openBook(bookId)}
        />
      ) : (
      <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-5 sm:p-8 transition-colors">
        {/* Step 1: Theme + Style */}
        {step === 1 && (
          <div>
            <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100 font-display mb-4">Choose a Theme</h2>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 sm:gap-3">
              {THEMES.map(t => (
                <button
                  key={t.value}
                  onClick={() => setTheme(t.value)}
                  className={`p-3 sm:p-4 rounded-2xl text-center transition-all cursor-pointer border-2 ${
                    theme === t.value
                      ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/30 shadow-md'
                      : 'border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/50 hover:border-purple-200 dark:hover:border-purple-700'
                  }`}
                >
                  <div className="text-3xl mb-1">{t.emoji}</div>
                  <div className="font-semibold text-sm text-gray-700 dark:text-gray-300">{t.label}</div>
                </button>
              ))}
              <button
                onClick={() => setTheme('__custom__')}
                className={`p-3 sm:p-4 rounded-2xl text-center transition-all cursor-pointer border-2 border-dashed ${
                  isCustomTheme
                    ? 'border-purple-500 bg-purple-50 dark:bg-purple-900/30 shadow-md'
                    : 'border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700/50 hover:border-purple-300 dark:hover:border-purple-700'
                }`}
              >
                <div className="text-3xl mb-1">{'\u{270F}\u{FE0F}'}</div>
                <div className="font-semibold text-sm text-gray-700 dark:text-gray-300">Custom...</div>
              </button>
            </div>
            {isCustomTheme && (
              <VoiceInput
                kind="input"
                label="Custom theme"
                className="mt-3"
                onTranscript={(text) => setCustomTheme(prev => appendTranscript(prev, text, 60))}
              >
                <input
                  type="text"
                  aria-label="Custom theme"
                  value={customTheme}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCustomTheme(e.target.value)}
                  placeholder="e.g., pirate bakery, underwater school, mountain rescue..."
                  maxLength={60}
                  className={`w-full px-4 py-3 rounded-xl border-2 border-purple-300 dark:border-purple-700 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 focus:border-purple-500 focus:outline-none placeholder-gray-400 dark:placeholder-gray-500 ${voicePadding()}`}
                />
              </VoiceInput>
            )}

            <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100 font-display mt-8 mb-2">Pick an Art Style</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">Applied to every illustration in your book for a consistent look.</p>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 sm:gap-3">
              {STYLE_PRESETS.map(s => (
                <button
                  key={s.value}
                  onClick={() => setStylePreset(s.value)}
                  className={`p-3 rounded-2xl text-center transition-all cursor-pointer border-2 ${
                    stylePreset === s.value
                      ? 'border-pink-500 bg-pink-50 dark:bg-pink-900/30 shadow-md'
                      : 'border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/50 hover:border-pink-200 dark:hover:border-pink-700'
                  }`}
                >
                  <div className="text-2xl mb-1">{s.emoji}</div>
                  <div className="font-semibold text-xs text-gray-700 dark:text-gray-300">{s.label}</div>
                </button>
              ))}
            </div>

            <h3 className="text-sm font-semibold text-gray-600 dark:text-gray-400 mt-6 mb-2">Or upload a reference image (optional)</h3>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">We'll read the style from your image and use it for every illustration. Overrides the preset above.</p>

            {styleReferenceUrl ? (
              <div className="flex gap-3 items-start p-3 rounded-2xl border-2 border-pink-200 dark:border-pink-800 bg-pink-50/40 dark:bg-pink-900/10">
                {stylePreview.src ? (
                  <img
                    src={stylePreview.src}
                    alt="Style reference"
                    onError={stylePreview.onError}
                    className="w-20 h-20 object-cover rounded-lg shadow-sm shrink-0"
                  />
                ) : (
                  <div className="w-20 h-20 shrink-0 flex items-center justify-center text-center p-1 rounded-lg bg-white/60 dark:bg-gray-800/60">
                    <span className="text-sm leading-tight text-gray-600 dark:text-gray-300">Style picture attached</span>
                  </div>
                )}
                <div className="flex-1 min-w-0">
                  <label htmlFor="create-detected-style" className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1">
                    Detected style (editable)
                  </label>
                  <textarea
                    id="create-detected-style"
                    value={customStyleDescriptor}
                    onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setCustomStyleDescriptor(e.target.value)}
                    placeholder="Describe the art style you want..."
                    rows={3}
                    className="w-full px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-xs focus:border-pink-400 focus:outline-none resize-none placeholder-gray-400 dark:placeholder-gray-500"
                  />
                  <button
                    onClick={clearStyleReference}
                    className="mt-1 flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400 hover:text-red-500 cursor-pointer bg-transparent border-none p-0"
                  >
                    <X size={12} /> Remove
                  </button>
                </div>
              </div>
            ) : (
              <label
                onDragOver={(e: React.DragEvent<HTMLLabelElement>) => { e.preventDefault(); setStyleDragOver(true) }}
                onDragLeave={() => setStyleDragOver(false)}
                onDrop={(e: React.DragEvent<HTMLLabelElement>) => {
                  e.preventDefault()
                  setStyleDragOver(false)
                  const file = e.dataTransfer.files[0]
                  if (file) void handleStyleUpload(file)
                }}
                className={`flex flex-col items-center justify-center p-6 rounded-2xl border-2 border-dashed cursor-pointer transition-colors ${
                  styleDragOver
                    ? 'border-pink-500 bg-pink-50 dark:bg-pink-900/30'
                    : 'border-gray-300 dark:border-gray-600 bg-gray-50 dark:bg-gray-700/50 hover:border-pink-300 dark:hover:border-pink-700'
                } ${styleUploading ? 'opacity-50 cursor-default' : ''}`}
              >
                <input
                  type="file"
                  accept="image/jpeg,image/png"
                  disabled={styleUploading}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                    const file = e.target.files?.[0]
                    if (file) void handleStyleUpload(file)
                  }}
                  className="hidden"
                />
                {styleUploading ? (
                  <>
                    <Loader2 size={24} className="animate-spin text-pink-500 mb-2" />
                    <p className="text-sm text-gray-600 dark:text-gray-300">Reading style from image...</p>
                  </>
                ) : (
                  <>
                    <div className="text-3xl mb-2">{'\u{1F4F8}'}</div>
                    <p className="text-sm font-semibold text-gray-700 dark:text-gray-300">Drag &amp; drop an image, or click to browse</p>
                    <p className="text-xs text-gray-600 dark:text-gray-400 mt-1">JPG or PNG, max 5MB</p>
                  </>
                )}
              </label>
            )}
            {styleUploadError && (
              <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-3 rounded-xl mt-3 text-sm">
                {styleUploadError}
              </div>
            )}
          </div>
        )}

        {/* Step 2: Cast & Age */}
        {step === 2 && (
          <div>
            <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100 font-display mb-4">Build Your Cast</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">Start with your primary character. You can add antagonists and supporting characters (family, friends, pets) to make the story richer.</p>

            <div className="space-y-3 mb-6">
              {primary && (
                <CharacterRow
                  character={primary}
                  label="Primary character"
                  accent="purple"
                  onChange={patch => updateCharacter(primary._id, patch)}
                />
              )}

              {antagonists.map(c => (
                <CharacterRow
                  key={c._id}
                  character={c}
                  label="Antagonist"
                  accent="red"
                  onChange={patch => updateCharacter(c._id, patch)}
                  onRemove={() => removeCharacter(c._id)}
                />
              ))}

              {supporting.map(c => (
                <CharacterRow
                  key={c._id}
                  character={c}
                  label="Supporting character"
                  accent="amber"
                  showRelationship
                  onChange={patch => updateCharacter(c._id, patch)}
                  onRemove={() => removeCharacter(c._id)}
                />
              ))}
            </div>

            {canAddMore && (
              <div className="flex flex-wrap gap-2 mb-6">
                <button
                  onClick={() => addCharacter('antagonist')}
                  className="flex items-center gap-1 px-3 py-1.5 min-h-[44px] sm:min-h-0 rounded-lg text-sm font-semibold bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/50 cursor-pointer border-none"
                >
                  <Plus size={14} /> Add antagonist
                </button>
                <button
                  onClick={() => addCharacter('supporting', 'best friend')}
                  className="flex items-center gap-1 px-3 py-1.5 min-h-[44px] sm:min-h-0 rounded-lg text-sm font-semibold bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/50 cursor-pointer border-none"
                >
                  <Plus size={14} /> Add supporting character
                </button>
                <span className="text-xs text-gray-400 dark:text-gray-500 self-center ml-1">{cast.length} of {MAX_CAST} characters</span>
              </div>
            )}

            <div>
              <p id="create-age-range-label" className="block text-sm font-semibold text-gray-600 dark:text-gray-400 mb-1">Age Range</p>
              <div role="group" aria-labelledby="create-age-range-label" className="flex flex-wrap gap-2">
                {AGE_RANGES.map(ar => (
                  <button
                    key={ar}
                    onClick={() => setAgeRange(ar)}
                    className={`px-4 py-2 min-h-[44px] sm:min-h-0 inline-flex items-center justify-center rounded-xl font-semibold text-sm transition-all cursor-pointer ${
                      ageRange === ar
                        ? 'bg-purple-500 text-white'
                        : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
                    }`}
                  >
                    Ages {ar}
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Step 3: Details & Generate */}
        {step === 3 && (
          <div>
            <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100 font-display mb-4">Any Special Requests?</h2>
            <VoiceInput
              kind="textarea"
              label="Special requests"
              onTranscript={(text) => setAdditionalDetails(prev => appendTranscript(prev, text, 500))}
            >
              <textarea
                aria-label="Special requests"
                value={additionalDetails}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setAdditionalDetails(e.target.value)}
                placeholder="Optional: Add any special details, like the character's personality, a lesson you want in the story, or a specific setting..."
                className={`w-full px-4 py-3 rounded-xl border-2 border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 focus:border-purple-400 focus:outline-none text-base h-32 resize-none placeholder-gray-400 dark:placeholder-gray-500 ${voicePadding()}`}
                maxLength={500}
              />
            </VoiceInput>

            <div className="mt-6">
              <h3 className="font-bold text-gray-800 dark:text-gray-100 font-display mb-2">Page Count</h3>
              <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">How long should the story be? You can also add or remove pages later when revising.</p>
              <div className="flex items-center gap-3">
                <input
                  type="range"
                  min={3}
                  max={15}
                  value={pageCount}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setPageCount(parseInt(e.target.value, 10))}
                  className="flex-1 accent-purple-500"
                  aria-label="Page count"
                />
                <span className="text-lg font-bold text-purple-600 dark:text-purple-300 w-20 text-right">{pageCount} pages</span>
              </div>
              <div className="flex justify-between text-xs text-gray-400 dark:text-gray-500 mt-1 px-1">
                <span>3 (very short)</span>
                <span>5 (default)</span>
                <span>15 (long)</span>
              </div>
            </div>

            <div className="mt-6">
              <h3 className="font-bold text-gray-800 dark:text-gray-100 font-display mb-1">Pictures</h3>
              <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">
                How many pictures should we paint right away? Every page gets a picture idea either
                way, and you can paint more later from your book.
              </p>
              <div role="group" aria-label="Pictures" className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {PICTURE_CHOICES.map(choice => {
                  const count = modePictureCount(choice.mode, pageCount, castPortraitCount)
                  return (
                    <PictureChoiceCard
                      key={choice.mode}
                      mode={choice.mode}
                      selected={previewMode === choice.mode}
                      onSelect={() => setPreviewMode(choice.mode)}
                      title={choice.title}
                      description={choice.description(pageCount)}
                      time={modeTimeLabel(choice.mode, count)}
                      pictures={picturesLabel(count)}
                      pageCount={pageCount}
                    />
                  )
                })}
              </div>
              <p
                data-testid="picture-cost-note"
                className={`mt-3 flex items-start gap-2 text-xs rounded-xl px-3 py-2 ${
                  commerce
                    ? 'text-gray-500 dark:text-gray-400'
                    : 'bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200'
                }`}
              >
                {commerce
                  ? <ImageIcon className="w-4 h-4 shrink-0 mt-px" aria-hidden="true" />
                  : <Gift className="w-4 h-4 shrink-0 mt-px" aria-hidden="true" />}
                <span>{pictureCostNote(commerce, modePictureCount(previewMode, pageCount, castPortraitCount))}</span>
              </p>
            </div>

            <div className="bg-purple-50 dark:bg-purple-900/20 rounded-2xl p-4 mt-4">
              <h3 className="font-bold text-purple-800 dark:text-purple-300 font-display mb-2">Your Book</h3>
              <div className="text-sm text-purple-700 dark:text-purple-300 space-y-1">
                <p><span className="font-semibold">Theme:</span> <span className="capitalize">{effectiveTheme}</span></p>
                <p><span className="font-semibold">Art style:</span> {STYLE_PRESETS.find(s => s.value === stylePreset)?.label}</p>
                <p><span className="font-semibold">Cast:</span> {cast.map(c => c.name).filter(Boolean).join(', ') || '(none yet)'}</p>
                <p><span className="font-semibold">Ages:</span> {ageRange}</p>
                <p><span className="font-semibold">Pages:</span> {pageCount}</p>
                {additionalDetails && <p><span className="font-semibold">Details:</span> {additionalDetails}</p>}
              </div>
            </div>

            {!user && (
              <div className="bg-amber-50 dark:bg-amber-900/30 text-amber-800 dark:text-amber-200 p-4 rounded-xl mt-4">
                <p className="font-semibold">Sign in to generate your story</p>
                <p className="text-sm mt-1">
                  Generating a story uses paid AI, so it's limited to signed-in accounts. Your
                  choices here are kept — <Link to="/login" className="underline font-semibold">sign in</Link> and come right back.
                </p>
              </div>
            )}

            {error && (
              <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-4 rounded-xl mt-4">
                {error}
              </div>
            )}
          </div>
        )}

        {/* Navigation */}
        <div className="flex flex-wrap items-center justify-between gap-3 mt-8">
          {step > 1 ? (
            <button
              onClick={() => setStep(s => s - 1)}
              className="px-6 py-2 min-h-[44px] sm:min-h-0 rounded-xl font-semibold text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors cursor-pointer"
            >
              Back
            </button>
          ) : <div />}

          {step < 3 ? (
            <button
              onClick={() => setStep(s => s + 1)}
              disabled={!canProceed()}
              className="px-6 py-2 min-h-[44px] sm:min-h-0 rounded-xl font-semibold bg-purple-500 text-white hover:bg-purple-600 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
            >
              Next
            </button>
          ) : (
            <button
              onClick={() => void handleGenerate()}
              disabled={!user}
              title={!user ? 'Sign in to generate a story' : undefined}
              className="flex items-center justify-center gap-2 px-6 sm:px-8 py-3 rounded-xl font-bold bg-purple-500 hover:bg-purple-600 text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default disabled:hover:shadow-none"
            >
              <Wand2 size={18} />
              {wantsPictures ? 'Write My Story' : 'Generate My Story'}
            </button>
          )}
        </div>
      </div>
      )}
    </div>
  )
}

interface CharacterRowProps {
  character: DraftCharacter;
  label: string;
  accent: 'purple' | 'red' | 'amber';
  showRelationship?: boolean;
  onChange: (patch: Partial<DraftCharacter>) => void;
  onRemove?: () => void;
}

const ACCENT_CLASSES: Record<CharacterRowProps['accent'], string> = {
  purple: 'border-purple-200 dark:border-purple-800/60 bg-purple-50/40 dark:bg-purple-900/10',
  red: 'border-red-200 dark:border-red-800/60 bg-red-50/40 dark:bg-red-900/10',
  amber: 'border-amber-200 dark:border-amber-800/60 bg-amber-50/40 dark:bg-amber-900/10',
}

function CharacterRow({ character, label, accent, showRelationship, onChange, onRemove }: CharacterRowProps) {
  return (
    <div className={`rounded-2xl border-2 p-4 ${ACCENT_CLASSES[accent]}`}>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</span>
        {onRemove && (
          <button
            onClick={onRemove}
            className="inline-flex items-center justify-center min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 text-gray-400 hover:text-red-500 cursor-pointer bg-transparent border-none p-1"
            aria-label="Remove character"
          >
            <X size={16} />
          </button>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <VoiceInput
          kind="input"
          label={`${label} name`}
          onTranscript={(text) => onChange({ name: appendTranscript(character.name, text, 50) })}
        >
          <input
            type="text"
            aria-label={`${label} name`}
            value={character.name}
            onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange({ name: e.target.value })}
            placeholder="Name (e.g., Luna)"
            maxLength={50}
            className={`w-full min-h-11 px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-sm focus:border-purple-400 focus:outline-none placeholder-gray-400 dark:placeholder-gray-500 ${voicePadding()}`}
          />
        </VoiceInput>
        {showRelationship ? (
          <select
            value={character.relationship || 'best friend'}
            onChange={(e: React.ChangeEvent<HTMLSelectElement>) => onChange({ relationship: e.target.value })}
            className="px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-sm focus:border-purple-400 focus:outline-none"
          >
            {RELATIONSHIPS.map(r => <option key={r} value={r}>{r}</option>)}
          </select>
        ) : (
          <span className="text-xs text-gray-400 dark:text-gray-500 self-center">More detail = more consistent illustrations.</span>
        )}
      </div>
      <VoiceInput
        kind="textarea"
        label={`${label} description`}
        className="mt-2"
        onTranscript={(text) => onChange({ descriptor: appendTranscript(character.descriptor || '', text, 400) })}
      >
      <textarea
        aria-label={`${label} description`}
        value={character.descriptor || ''}
        onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => onChange({ descriptor: e.target.value })}
        placeholder="Visual descriptor (optional but recommended). Include age, hair color/style, skin tone, distinctive clothing, accessories. Detail helps the same character look the same across pages. e.g., '8-year-old with curly dark hair in two braids, freckles, yellow raincoat, green rain boots'"
        maxLength={400}
        rows={2}
        className={`w-full px-3 py-2 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-sm focus:border-purple-400 focus:outline-none placeholder-gray-400 dark:placeholder-gray-500 resize-none leading-snug ${voicePadding()}`}
      />
      </VoiceInput>
    </div>
  )
}

// The three picture choices on step 3, cheapest first. Titles say what gets painted;
// the page strip on each card shows it.
const PICTURE_CHOICES: { mode: PreviewMode; title: string; description: (pageCount: number) => string }[] = [
  {
    mode: 'quick',
    title: 'Just the words',
    description: () => 'Your story, with a picture idea for each page. Paint any of them later.',
  },
  {
    mode: 'cover',
    title: 'Cover picture',
    description: () => 'We draw your characters for you to approve, then paint the cover.',
  },
  {
    mode: 'full',
    title: 'Every page',
    description: (pageCount) =>
      `We draw your characters for you to approve, then paint the cover and all ${pageCount} pages.`,
  },
]

// Pages drawn in the strip; longer books show the first few and a "+N".
const STRIP_MAX_PAGES = 5

/** A tiny row of book pages: the cover, then the inner pages. Painted ones are filled in. */
function PageStrip({ mode, pageCount }: { mode: PreviewMode; pageCount: number }) {
  const shown = Math.min(pageCount, STRIP_MAX_PAGES)
  const painted = 'bg-gradient-to-br from-pink-300 to-purple-400 dark:from-pink-500 dark:to-purple-600 border-transparent'
  const blank = 'bg-white dark:bg-gray-800 border-dashed border-gray-300 dark:border-gray-500'
  const lines = (
    <span className="flex flex-col gap-0.5 w-full px-0.5">
      <span className="h-px bg-gray-300 dark:bg-gray-500" />
      <span className="h-px w-2/3 bg-gray-300 dark:bg-gray-500" />
    </span>
  )
  return (
    <span aria-hidden="true" className="flex items-end gap-1">
      <span className={`flex items-center w-6 h-8 rounded-sm border ${mode === 'quick' ? blank : painted}`}>
        {mode === 'quick' && lines}
      </span>
      {Array.from({ length: shown }, (_, i) => (
        <span key={i} className={`flex items-center w-4 h-6 rounded-sm border ${mode === 'full' ? painted : blank}`}>
          {mode !== 'full' && lines}
        </span>
      ))}
      {pageCount > shown && (
        <span className="text-[10px] leading-none text-gray-400 dark:text-gray-500 pb-0.5">+{pageCount - shown}</span>
      )}
    </span>
  )
}

interface PictureChoiceCardProps {
  mode: PreviewMode;
  selected: boolean;
  onSelect: () => void;
  title: string;
  description: string;
  time: string;
  pictures: string;
  pageCount: number;
}

function PictureChoiceCard({ mode, selected, onSelect, title, description, time, pictures, pageCount }: PictureChoiceCardProps) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`relative flex flex-col gap-2 text-left p-3 rounded-2xl transition-all cursor-pointer border-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 dark:focus-visible:ring-purple-300 ${
        selected
          ? 'border-pink-500 bg-pink-50 dark:bg-pink-900/30 shadow-md'
          : 'border-gray-100 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/50 hover:border-pink-200 dark:hover:border-pink-700'
      }`}
    >
      <span
        aria-hidden="true"
        className={`absolute top-3 right-3 flex items-center justify-center w-5 h-5 rounded-full border-2 ${
          selected
            ? 'bg-pink-500 border-pink-500 text-white'
            : 'border-gray-300 dark:border-gray-500 text-transparent'
        }`}
      >
        <Check className="w-3 h-3" strokeWidth={3} />
      </span>
      <PageStrip mode={mode} pageCount={pageCount} />
      <span className="font-bold text-gray-800 dark:text-gray-100 pr-6">{title}</span>
      <span className="text-xs text-gray-600 dark:text-gray-400 leading-snug">{description}</span>
      <span className="mt-auto flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-500 dark:text-gray-400">
        <span className="inline-flex items-center gap-1">
          <Clock className="w-3.5 h-3.5" aria-hidden="true" />
          {time}
        </span>
        <span className="inline-flex items-center gap-1">
          <ImageIcon className="w-3.5 h-3.5" aria-hidden="true" />
          {pictures}
        </span>
      </span>
    </button>
  )
}
