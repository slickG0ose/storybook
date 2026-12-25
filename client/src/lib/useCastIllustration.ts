import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from './apiBase'
import { authFetch } from './authFetch'
import { describeFailure, readErrorMessage } from './friendlyError'
import type { Character } from '../types'

/**
 * The cast step of Create a Book: the story is written, no picture has been drawn yet.
 * A portrait for every character in the cast is drawn first, and only then the cover (and,
 * in "Every page" mode, every page), so the very first illustrations already carry the
 * cast's portraits as references instead of being drawn from text alone.
 *
 * Every call here goes to a route that already exists and is already spend-gated:
 * `/characters/:i/portrait`, `/cover` and `/illustrate`. Those routes pick which portraits
 * go to the image provider themselves (`selectCastPortraitRefs`): the main character and
 * antagonist on every picture, a supporting character on the pictures that name them.
 */

/** The slice of a book this step needs. The generate and portrait responses both carry it. */
export interface CastBook {
  id: string
  characters: Character[]
  cover_url?: string | null
}

export type IllustrationMode = 'cover' | 'full'

/** The lead roles: their portraits ride every picture, so the loading copy names them. */
export const isRequiredCastRole = (role: string): boolean =>
  role === 'primary' || role === 'antagonist'

/** Indexes (into `characters`) of the lead characters (main character and antagonists). */
export const requiredCastIndexes = (characters: Character[]): number[] =>
  characters.flatMap((c, i) => (isRequiredCastRole(c.role) ? [i] : []))

/**
 * Indexes of every character drawn on the cast step. Supporting characters get a portrait
 * too (character consistency audit, Dec 2026): without one they were redrawn from text on
 * every page and changed look from picture to picture.
 */
export const castIndexes = (characters: Character[]): number[] =>
  characters.map((_, i) => i)

const toCastBook = (raw: unknown): CastBook => {
  const b = raw as { id: string; characters?: Character[]; cover_url?: string | null }
  return { id: b.id, characters: b.characters ?? [], cover_url: b.cover_url ?? null }
}

export interface CastIllustration {
  book: CastBook | null
  loadError: string
  /** Index of the portrait being drawn right now, or null. */
  drawing: number | null
  portraitErrors: Record<number, string>
  /** True once every character in the cast has a portrait. */
  castReady: boolean
  drawPortrait: (index: number, feedback?: string) => Promise<void>
  illustrating: boolean
  illustrateError: string
  /** Draws the cover, then (full mode) every page. Resolves true when it finished. */
  illustrate: () => Promise<boolean>
}

export function useCastIllustration(
  token: string | undefined,
  bookId: string,
  initialBook: CastBook | null,
  mode: IllustrationMode,
  { autoDraw = true }: { autoDraw?: boolean } = {},
): CastIllustration {
  const [book, setBook] = useState<CastBook | null>(initialBook)
  const [loadError, setLoadError] = useState('')
  const [drawing, setDrawing] = useState<number | null>(null)
  const [portraitErrors, setPortraitErrors] = useState<Record<number, string>>({})
  const [illustrating, setIllustrating] = useState(false)
  const [illustrateError, setIllustrateError] = useState('')
  const autoDrawStarted = useRef(false)

  // Resuming after a reload or a sign-in bounce: the draft keeps only the book's id.
  useEffect(() => {
    if (book || !token) return
    let cancelled = false
    void (async () => {
      try {
        const res = await authFetch(token, api(`/api/books/${bookId}`))
        if (!res.ok) throw new Error(await readErrorMessage(res, "Couldn't load your book"))
        const loaded = toCastBook(await res.json())
        if (!cancelled) setBook(loaded)
      } catch (err) {
        if (!cancelled) setLoadError(describeFailure(err, "Couldn't load your book"))
      }
    })()
    return () => { cancelled = true }
  }, [book, token, bookId])

  const requestPortrait = useCallback(async (index: number, feedback?: string): Promise<CastBook | null> => {
    setDrawing(index)
    setPortraitErrors(prev => ({ ...prev, [index]: '' }))
    try {
      const body: { feedback?: string } = {}
      if (feedback?.trim()) body.feedback = feedback.trim()
      const res = await authFetch(token, api(`/api/books/${bookId}/characters/${index}/portrait`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      if (!res.ok) throw new Error(await readErrorMessage(res, "Couldn't draw this character"))
      const updated = toCastBook(await res.json())
      setBook(updated)
      return updated
    } catch (err) {
      setPortraitErrors(prev => ({ ...prev, [index]: describeFailure(err, "Couldn't draw this character") }))
      return null
    } finally {
      setDrawing(null)
    }
  }, [token, bookId])

  const drawPortrait = useCallback(async (index: number, feedback?: string): Promise<void> => {
    await requestPortrait(index, feedback)
  }, [requestPortrait])

  // Draw the missing portraits once, one at a time, as soon as the book is here.
  // The cost was shown on the illustration-mode card before the user chose it. A failure
  // stops the run so one bad call doesn't repeat for every character; the card shows the
  // error and its own Try again.
  useEffect(() => {
    if (!autoDraw || !book || !token || autoDrawStarted.current) return
    autoDrawStarted.current = true
    const missing = castIndexes(book.characters).filter(i => !book.characters[i]?.portrait_url)
    void (async () => {
      for (const i of missing) {
        const ok = await requestPortrait(i)
        if (!ok) break
      }
    })()
  }, [autoDraw, book, token, requestPortrait])

  const castReady = !!book && castIndexes(book.characters).every(i => !!book.characters[i]?.portrait_url)

  const illustrate = useCallback(async (): Promise<boolean> => {
    if (!book) return false
    setIllustrating(true)
    setIllustrateError('')
    try {
      if (!book.cover_url) {
        const res = await authFetch(token, api(`/api/books/${bookId}/cover`), { method: 'POST' })
        // 409 here means a cover already exists (a retry after a dropped response).
        if (!res.ok && res.status !== 409) {
          throw new Error(await readErrorMessage(res, "Couldn't paint the cover"))
        }
        if (res.ok) setBook(toCastBook(await res.json()))
      }
      if (mode === 'full') {
        const res = await authFetch(token, api(`/api/books/${bookId}/illustrate`), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        })
        // 400 "No pages to illustrate" means a retry found every page already drawn.
        if (!res.ok && res.status !== 400) {
          throw new Error(await readErrorMessage(res, "Couldn't illustrate the pages"))
        }
      }
      return true
    } catch (err) {
      setIllustrateError(describeFailure(err, "Couldn't illustrate your book"))
      return false
    } finally {
      setIllustrating(false)
    }
  }, [book, token, bookId, mode])

  return { book, loadError, drawing, portraitErrors, castReady, drawPortrait, illustrating, illustrateError, illustrate }
}
