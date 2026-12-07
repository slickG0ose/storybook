import { useState } from 'react'
import { Loader2, Paintbrush, RefreshCw, Users } from 'lucide-react'
import { api } from '../lib/apiBase'
import { PER_IMAGE_COST_USD, fmtUsd } from '../lib/cost'
import { illustrateImageCount, requiredCastIndexes, useCastIllustration } from '../lib/useCastIllustration'
import type { CastBook, IllustrationMode } from '../lib/useCastIllustration'
import VoiceInput from './VoiceInput'
import { appendTranscript, voicePadding } from '../lib/speechInput'

interface CastStepProps {
  token: string | undefined
  bookId: string
  /** The book as /api/generate returned it; null when resuming from a saved draft. */
  initialBook: CastBook | null
  mode: IllustrationMode
  pageCount: number
  /** The cover (and pages) are drawn: open the book. */
  onIllustrated: () => void
  /** Leave without drawing anything more; the book keeps its text. */
  onOpenBook: () => void
}

const ROLE_LABEL: Record<string, string> = { primary: 'Main character', antagonist: 'Antagonist' }

/**
 * Step 4 of Create a Book, shown only when the user asked for pictures. The story is
 * written; this is where the cast is drawn and approved *before* any page or cover, so
 * the first illustrations already use the portraits.
 */
export default function CastStep({ token, bookId, initialBook, mode, pageCount, onIllustrated, onOpenBook }: CastStepProps) {
  const cast = useCastIllustration(token, bookId, initialBook, mode)
  const [feedback, setFeedback] = useState<Record<number, string>>({})
  const [skipPortraits, setSkipPortraits] = useState(false)

  const { book } = cast
  const busy = cast.drawing !== null || cast.illustrating
  const imageCount = illustrateImageCount(mode, pageCount)
  const illustrateLabel = `Illustrate my book (~${fmtUsd(imageCount * PER_IMAGE_COST_USD)})`

  const handleIllustrate = async (): Promise<void> => {
    if (await cast.illustrate()) onIllustrated()
  }

  if (cast.illustrating) {
    const names = book ? requiredCastIndexes(book.characters).map(i => book.characters[i]!.name) : []
    return (
      <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-8 sm:p-12 text-center transition-colors">
        <Loader2 size={48} className="animate-spin text-purple-500 mx-auto mb-6" />
        <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">Illustrating your book...</h2>
        <p className="text-gray-500 dark:text-gray-400">
          {mode === 'full'
            ? <>Painting the cover and every page{names.length > 0 && <> with {names.join(' and ')}</>}. Sit tight, this takes a couple of minutes.</>
            : <>Painting the cover{names.length > 0 && <> with {names.join(' and ')}</>}. This takes about 30 seconds.</>}
        </p>
      </div>
    )
  }

  return (
    <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-5 sm:p-8 transition-colors">
      <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2 flex items-center gap-2">
        <Users size={20} className="text-purple-500" /> Meet your cast
      </h2>
      <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
        Your story is written. Before any pages are painted, here is how your characters will look
        in every picture. Redraw anyone who doesn't look right, then illustrate your book.
      </p>

      {cast.loadError && (
        <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-4 rounded-xl mb-4 text-sm">
          {cast.loadError}
        </div>
      )}

      {!book && !cast.loadError && (
        <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400 mb-4">
          <Loader2 size={16} className="animate-spin" /> Loading your cast...
        </div>
      )}

      {book && (
        <ul className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-4" aria-label="Cast portraits">
          {requiredCastIndexes(book.characters).map(index => {
            const character = book.characters[index]!
            const drawing = cast.drawing === index
            const error = cast.portraitErrors[index]
            return (
              <li
                key={index}
                className="rounded-2xl border-2 border-purple-100 dark:border-purple-800/60 bg-purple-50/40 dark:bg-purple-900/10 p-3 flex gap-3"
              >
                <div className="w-24 h-24 shrink-0 rounded-xl overflow-hidden bg-white/70 dark:bg-gray-700/60 flex items-center justify-center">
                  {drawing ? (
                    <Loader2 size={24} className="animate-spin text-purple-500" aria-label={`Drawing ${character.name}`} />
                  ) : character.portrait_url ? (
                    <img src={api(character.portrait_url)} alt={`Portrait of ${character.name}`} className="w-full h-full object-cover" />
                  ) : (
                    <span className="text-xs text-gray-500 dark:text-gray-400 text-center px-1">Not drawn yet</span>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                    {ROLE_LABEL[character.role] ?? character.role}
                  </p>
                  <p className="font-semibold text-gray-800 dark:text-gray-100 truncate">{character.name}</p>
                  {error && <p className="text-xs text-red-600 dark:text-red-300 mt-1">{error}</p>}
                  <VoiceInput
                    kind="input"
                    label={`What to change about ${character.name}`}
                    className="mt-2"
                    disabled={busy}
                    onTranscript={(text) => setFeedback(prev => ({ ...prev, [index]: appendTranscript(prev[index] ?? '', text, 500) }))}
                  >
                    <input
                      type="text"
                      value={feedback[index] ?? ''}
                      onChange={(e: React.ChangeEvent<HTMLInputElement>) => setFeedback(prev => ({ ...prev, [index]: e.target.value }))}
                      placeholder="What to change (optional)"
                      aria-label={`What to change about ${character.name}`}
                      maxLength={500}
                      disabled={busy}
                      className={`w-full min-h-11 px-2 py-1.5 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-xs focus:border-purple-400 focus:outline-none placeholder-gray-400 dark:placeholder-gray-500 ${voicePadding()}`}
                    />
                  </VoiceInput>
                  <button
                    onClick={() => {
                      void cast.drawPortrait(index, feedback[index]).then(() =>
                        setFeedback(prev => ({ ...prev, [index]: '' })))
                    }}
                    disabled={busy}
                    className="mt-1 inline-flex items-center gap-1 min-h-[44px] sm:min-h-0 px-2 py-1 rounded-lg text-xs font-semibold text-purple-700 dark:text-purple-300 hover:bg-purple-100 dark:hover:bg-purple-900/40 cursor-pointer bg-transparent border-none disabled:opacity-40 disabled:cursor-default"
                  >
                    <RefreshCw size={12} />
                    {character.portrait_url ? 'Redraw' : error ? 'Try again' : 'Draw'} ({fmtUsd(PER_IMAGE_COST_USD)})
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {book && book.characters.some(c => c.role === 'supporting') && (
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
          Supporting characters are drawn from their descriptions.
        </p>
      )}

      {cast.illustrateError && (
        <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-4 rounded-xl mb-4 text-sm">
          {cast.illustrateError}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3 mt-6">
        <button
          onClick={onOpenBook}
          disabled={busy}
          className="px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl font-semibold text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
        >
          Open my book without pictures
        </button>
        <div className="flex flex-wrap items-center gap-3">
          {book && !cast.castReady && !busy && !skipPortraits && (
            <button
              onClick={() => setSkipPortraits(true)}
              className="text-sm min-h-[44px] sm:min-h-0 text-gray-500 dark:text-gray-400 underline cursor-pointer bg-transparent border-none"
            >
              Skip portraits
            </button>
          )}
          <button
            onClick={() => void handleIllustrate()}
            disabled={!book || busy || !(cast.castReady || skipPortraits)}
            className="flex items-center justify-center gap-2 px-6 py-3 rounded-xl font-bold bg-purple-500 hover:bg-purple-600 text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
          >
            <Paintbrush size={18} />
            {illustrateLabel}
          </button>
        </div>
      </div>
    </div>
  )
}
