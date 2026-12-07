import { useState, useEffect, useCallback, useRef } from 'react'
import { useParams, Link, useSearchParams } from 'react-router-dom'
import { ArrowLeft, ShoppingCart, ChevronLeft, ChevronRight, Loader2, RefreshCw, Paintbrush, Image, BookOpen, FileText, History, RotateCcw, CheckCircle2, X, GitCompare, Users, Download, ImagePlus } from 'lucide-react'
import { useCart } from '../context/CartContext'
import { useAuth } from '../context/AuthContext'
import { useToast } from '../context/ToastContext'
import { withSiteName } from '../lib/pageTitle'
import { BookDetailSkeleton } from '../components/Skeletons'
import { api } from '../lib/apiBase'
import { authFetch } from '../lib/authFetch'
import { downloadBookPdf } from '../lib/bookPdf'
import { commerceEnabled } from '../lib/commerce'
import { resolveReaderTypography } from '../lib/typography'
import { PER_IMAGE_COST_USD, fmtUsd, portraitStepCostNote } from '../lib/cost'
import type { BookWithPages, BookVersion, FontFamily, IllustrationVersion, Page, TextSize } from '../types'
import BookSpread from '../components/BookSpread'
import FallbackImage from '../components/FallbackImage'
import { useImageFallback } from '../hooks/useImageFallback'
import { useMediaRefresh } from '../lib/mediaRefresh'
import { mediaPath } from '@storybook/shared'
import PublishStateBar from '../components/PublishStateBar'
import VoiceInput from '../components/VoiceInput'
import { appendTranscript, voicePadding } from '../lib/speechInput'

// A character "requires" a portrait (for the approve-cast soft gate) when its
// role is primary or antagonist — these are the identity-critical, recurring
// figures (spec "Required character" decision). Supporting characters get an
// optional Generate affordance but never block approval.
const isRequiredRole = (role: string): boolean =>
  role === 'primary' || role === 'antagonist'

function formatRelativeTime(iso: string): string {
  const then = new Date(iso).getTime()
  if (Number.isNaN(then)) return iso
  const diffMs = Date.now() - then
  const sec = Math.round(diffMs / 1000)
  if (sec < 60) return 'just now'
  const min = Math.round(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.round(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.round(hr / 24)
  if (day < 30) return `${day}d ago`
  return new Date(iso).toLocaleDateString()
}

// Defensive JSON parser. The illustration generator (and other long-running
// mutations) occasionally returns a non-2xx response with an empty body — when
// that happens, `await res.json()` throws the browser's raw "Unexpected end of
// JSON input" error string into the UI. Read text first, then attempt parse,
// so callers get either a parsed object, `null` (empty body), or a friendly
// error fallback they can surface to the user.
type ParsedJsonResult<T> = T | { error: string } | null
async function safeReadJson<T>(res: Response): Promise<ParsedJsonResult<T>> {
  const text = await res.text()
  if (!text) return null
  try {
    return JSON.parse(text) as T
  } catch {
    const status = `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
    return { error: `Server returned ${status} with a non-JSON body` }
  }
}

// Build a user-facing error message for a non-2xx fetch response. Prefers the
// server's `error` field, falls back to a status-code message when the body
// is empty or non-JSON.
function errorMessageFromResponse(
  parsed: ParsedJsonResult<unknown>,
  res: Response,
  fallback: string
): string {
  if (parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error: unknown }).error === 'string') {
    return (parsed as { error: string }).error
  }
  if (parsed === null) {
    const status = `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
    return `Server returned ${status} with an empty response. Try again, or check the server logs.`
  }
  return fallback
}

export default function BookDetail() {
  const { id } = useParams<{ id: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const theater = searchParams.get('theater') === '1'
  const toggleTheater = () => {
    const next = new URLSearchParams(searchParams)
    if (theater) next.delete('theater')
    else next.set('theater', '1')
    setSearchParams(next, { replace: false }) // back-button exits theater mode
  }
  const { addToCart } = useCart()
  const { user, loading: authLoading } = useAuth()
  // Illustration failures go to the shared toast host, not to a `<span>` in this header
  // (#114): the Regenerate / Redo controls that raise them sit hundreds of pixels further
  // down the page, so an in-flow message was invisible to anyone who had scrolled to the
  // page they were re-rolling.
  const { showError, dismiss, toasts } = useToast()
  /**
   * The message of the last illustration failure this page raised, so the next attempt can
   * clear it. `handleIllustrate` used to reset its inline error state to '' on every attempt;
   * without this the previous failure would sit on screen through the retry and — because
   * the queue dedupes by exact text — an identical second failure would leave the user
   * unable to tell whether the retry had failed too. A dismiss, never a timer.
   */
  const lastIllustrateError = useRef<string | null>(null)
  const [book, setBook] = useState<BookWithPages | null>(null)
  const [currentPage, setCurrentPage] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [added, setAdded] = useState(false)
  const [addFailed, setAddFailed] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [revising, setRevising] = useState(false)
  const [reviseError, setReviseError] = useState('')
  const [illustrating, setIllustrating] = useState(false)
  const [makingCover, setMakingCover] = useState(false)
  const [illustrationFeedback, setIllustrationFeedback] = useState('')
  const [illustrationVersions, setIllustrationVersions] = useState<IllustrationVersion[]>([])
  const [showVersions, setShowVersions] = useState(false)
  // Surviving illustration history for pages that currently have no image,
  // keyed by page number (#95 item 2). Separate from `illustrationVersions`
  // above — that one is the single open History panel, this one is a per-page
  // map the spread reads without the user having to open anything.
  const [orphanedVersions, setOrphanedVersions] = useState<Record<number, IllustrationVersion[]>>({})
  const [viewMode, setViewMode] = useState<'spread' | 'reader'>('spread')
  const [versions, setVersions] = useState<BookVersion[]>([])
  const [versionsLoading, setVersionsLoading] = useState(false)
  const [versionsError, setVersionsError] = useState('')
  const [restoringVersion, setRestoringVersion] = useState<number | null>(null)
  const [restoreError, setRestoreError] = useState('')
  const [lastRevisedVersion, setLastRevisedVersion] = useState<number | null>(null)
  const [showDiffModal, setShowDiffModal] = useState(false)
  // Cast panel (IV2 Phase 2): per-character portrait feedback text, the index
  // currently generating, and a per-character error. Approve-cast is a local UI
  // flag only — NOT a persisted field (spec: no `cast_approved` column).
  const [portraitFeedback, setPortraitFeedback] = useState<Record<number, string>>({})
  const [generatingPortrait, setGeneratingPortrait] = useState<number | null>(null)
  const [portraitError, setPortraitError] = useState<Record<number, string>>({})
  const [skipPortraits, setSkipPortraits] = useState(false)
  // PS1 PDF export. The route always succeeds for partially-illustrated books
  // (missing pages render a placeholder), so the button is never gated on
  // illustration completeness.
  const [downloadingPdf, setDownloadingPdf] = useState(false)
  const [pdfError, setPdfError] = useState('')
  // Publish-state surface (#20, "withdraw to edit"). One busy flag and one
  // error string cover both transitions — they are mutually exclusive by
  // definition, since a book is either in the catalog or out of it.
  const [publishBusy, setPublishBusy] = useState(false)
  const [publishError, setPublishError] = useState('')

  // #113 font + text-size. Only a busy flag lives here: the chips read their selection
  // straight off `book`, so there is no local copy of the choice that a failed save could
  // leave stranded ahead of the server.
  const [typographySaving, setTypographySaving] = useState(false)

  const fetchBook = () => {
    const headers: Record<string, string> = {}
    if (user?.token) headers['Authorization'] = `Bearer ${user.token}`
    fetch(api(`/api/books/${id}`), { headers })
      // Match the res.ok discipline the mutation fetches use: a non-2xx
      // response (e.g. 404 for a draft requested before auth resolves) must
      // resolve to `null`, never the error body. Otherwise the error object
      // is stored as `book`, slips past the `!book` guard, and crashes the
      // render at `book.price.toFixed` (#59).
      // 404 is "no such book" (or a private one that is not yours). Anything else
      // that is not a 2xx, and any network failure, is "could not load" — which gets
      // a retry instead of telling an author their book does not exist.
      .then(r => {
        if (r.ok) return r.json() as Promise<BookWithPages>
        if (r.status !== 404) throw new Error(`/api/books/${id} responded ${r.status}`)
        return null
      })
      .then(data => { setBook(data); setLoadFailed(false); setLoading(false) })
      .catch((err: unknown) => {
        console.error('Failed to load the book', err)
        // A refetch after a save must not blank the book that is already on screen;
        // a different book left over from the previous URL must not stay.
        setBook(prev => (prev && prev.id === id ? prev : null))
        setLoadFailed(true)
        setLoading(false)
      })
  }

  // Wait for auth to settle before the first fetch. Drafts 404 for anonymous
  // requests, so fetching while the stored session is still resolving would
  // 404 an owned draft. Re-runs when `user` populates so the authed refetch
  // succeeds.
  useEffect(() => {
    if (authLoading) return
    fetchBook()
    // fetchBook is rebuilt every render and reads only `id` and `user`, which are already
    // listed, so adding it would refetch on every render without fetching anything new.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, user, authLoading])

  // The book's own title in the tab, history and bookmarks. App sets a generic
  // "Book" title on navigation; this replaces it once the book has loaded.
  const loadedTitle = book?.title
  useEffect(() => {
    if (loadedTitle) document.title = withSiteName(loadedTitle)
  }, [loadedTitle])

  const fetchVersions = useCallback(async (bookId: string, token: string) => {
    setVersionsLoading(true)
    setVersionsError('')
    try {
      const res = await authFetch(token, api(`/api/books/${bookId}/versions`))
      if (!res.ok) {
        const data = await res.json().catch(() => ({})) as { error?: string }
        throw new Error(data.error || 'Failed to load version history')
      }
      const data = await res.json() as BookVersion[]
      setVersions(data)
    } catch (err) {
      setVersionsError(err instanceof Error ? err.message : 'Failed to load version history')
    } finally {
      setVersionsLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!book || !user?.token) return
    const owner = book.created_by === user.id
    const draft = book.status === 'draft'
    if (owner && draft) {
      void fetchVersions(book.id, user.token)
    }
  }, [book, user, fetchVersions])

  /*
   * Probe the illustration history of every page that has no current image
   * (#95 item 2). `PUT /versions/:v/restore` nulls `illustration_url` on every
   * restored page while the IllustrationVersion rows and the PNGs on disk both
   * survive — so the art is recoverable, for free, via the existing per-page
   * revert. The spread can only offer that if it knows a history exists, and
   * the book payload doesn't carry one (PageSchema has no version count), so
   * we ask per orphaned page. Reads only: no provider call, no spend.
   *
   * Owner + draft only, matching the revert route's own gate — nobody else can
   * act on the result. Pages that come back empty are left out of the map so a
   * never-illustrated page renders exactly as before.
   */
  useEffect(() => {
    if (!book || !user?.token) return
    const owner = book.created_by === user.id
    const draft = book.status === 'draft'
    const orphaned = (book.pages || []).filter(p => !p.illustration_url).map(p => p.page_number)
    if (!owner || !draft || orphaned.length === 0) {
      setOrphanedVersions(prev => (Object.keys(prev).length === 0 ? prev : {}))
      return
    }

    let cancelled = false
    const token = user.token
    const bookId = book.id
    void (async () => {
      const entries = await Promise.all(orphaned.map(async pageNumber => {
        try {
          const res = await authFetch(token, api(`/api/books/${bookId}/illustrations/${pageNumber}`))
          if (!res.ok) return [pageNumber, [] as IllustrationVersion[]] as const
          return [pageNumber, await res.json() as IllustrationVersion[]] as const
        } catch {
          return [pageNumber, [] as IllustrationVersion[]] as const
        }
      }))
      if (cancelled) return
      const next: Record<number, IllustrationVersion[]> = {}
      for (const [pageNumber, found] of entries) {
        if (found.length > 0) next[pageNumber] = found
      }
      // Keep the previous object identity when nothing was found and nothing
      // was there before — the common case for a book that has simply never
      // been illustrated, which would otherwise re-render on every book update.
      setOrphanedVersions(prev =>
        Object.keys(prev).length === 0 && Object.keys(next).length === 0 ? prev : next
      )
    })()

    return () => { cancelled = true }
  }, [book, user])

  // Reader view: a stored illustration URL whose file is gone (404) renders as a page
  // with no illustration. Declared above the early returns because it is a hook.
  const readerIllustration = useImageFallback(book?.pages?.[currentPage]?.illustration_url)

  // Signed media links expire. A long-open tab refetches the book (a free GET) when an image
  // reports an expired link, or on return to a tab whose earliest link has lapsed.
  useMediaRefresh(fetchBook, [book?.cover_url, ...(book?.pages ?? []).map(p => p.illustration_url)])

  if (loading) return <BookDetailSkeleton />
  if (!book && loadFailed) {
    return (
      <div className="max-w-xl mx-auto px-4 py-20 text-center" role="alert">
        <h1 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">
          We couldn't open this book just now
        </h1>
        <p className="text-gray-500 dark:text-gray-400 mb-6">
          The library may be waking up, or your connection dropped. Give it a moment and try again.
        </p>
        <button
          onClick={() => { setLoading(true); fetchBook() }}
          className="min-h-11 px-6 rounded-xl bg-purple-600 hover:bg-purple-700 dark:bg-purple-500 dark:hover:bg-purple-400 text-white font-bold cursor-pointer transition-colors"
        >
          Try again
        </button>
      </div>
    )
  }
  if (!book) {
    return (
      <div className="max-w-xl mx-auto px-4 py-20 text-center">
        <h1 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">Book not found</h1>
        <p className="text-gray-500 dark:text-gray-400 mb-6">
          It may have been removed, or it is private and belongs to someone else. If it is yours, sign in to open it.
        </p>
        <Link
          to="/"
          className="inline-flex items-center min-h-11 px-6 rounded-xl bg-purple-600 hover:bg-purple-700 dark:bg-purple-500 dark:hover:bg-purple-400 text-white font-bold no-underline transition-colors"
        >
          Browse the collection
        </Link>
      </div>
    )
  }

  const pages: Page[] = book.pages || []
  const page = pages[currentPage]
  // Reader view's story text, resolved once (#113 Task 8b). Its own scale — Reader has
  // always run larger than the spread, so `resolveTypography` here would SHRINK every
  // existing book's reader text. See `resolveReaderTypography`.
  const readerTextClass = resolveReaderTypography(book)
  const isOwner = user && book.created_by === user.id
  const isDraft = book.status === 'draft'

  // Approve-cast soft gate (IV2 Phase 2). Required characters (primary +
  // antagonist) must all have a portrait_url before the bulk Illustrate All
  // button is enabled — OR the user explicitly skips. This is encouraging, not
  // blocking: the skip path always re-enables illustration (the server falls
  // back to prompt-only when portraits are absent). An empty required set (e.g.
  // legacy books with no characters) counts as satisfied so illustration is
  // never gated away from books that predate the Cast panel.
  const cast = book.characters ?? []
  const requiredCharacters = cast.filter(c => isRequiredRole(c.role))
  const castApproved = requiredCharacters.every(c => !!c.portrait_url)
  const canBulkIllustrate = castApproved || skipPortraits

  // After a revise, the most-recent BookVersion row is the prior version's
  // snapshot — i.e. the state BEFORE the revise. versions[0] is newest first.
  const priorVersion: BookVersion | null =
    lastRevisedVersion === book.version && versions.length > 0 ? versions[0]! : null
  // Hide the banner if we expected a prior version but the fetch resolved
  // empty (nothing to compare against).
  const showRevisedBanner =
    lastRevisedVersion === book.version && (versionsLoading || versions.length > 0)
  const dismissBanner = () => {
    setLastRevisedVersion(null)
    setShowDiffModal(false)
  }

  // Build a side-by-side row list when the modal is open. Includes every page
  // number from either version so added/removed pages are surfaced.
  type DiffRow = {
    pageNumber: number
    oldText: string | null
    newText: string | null
    status: 'changed' | 'unchanged' | 'added' | 'removed'
  }
  const diffRows: DiffRow[] = (() => {
    if (!priorVersion) return []
    const oldByNum = new Map<number, string>()
    priorVersion.pages.forEach(p => oldByNum.set(p.page_number, p.text))
    const newByNum = new Map<number, string>()
    pages.forEach(p => newByNum.set(p.page_number, p.text))
    const allNums = Array.from(new Set([...oldByNum.keys(), ...newByNum.keys()])).sort((a, b) => a - b)
    return allNums.map(n => {
      const oldText = oldByNum.has(n) ? oldByNum.get(n)! : null
      const newText = newByNum.has(n) ? newByNum.get(n)! : null
      let status: DiffRow['status']
      if (oldText === null) status = 'added'
      else if (newText === null) status = 'removed'
      else if (oldText !== newText) status = 'changed'
      else status = 'unchanged'
      return { pageNumber: n, oldText, newText, status }
    })
  })()

  const handleAdd = async () => {
    // addToCart resolves false when the mutation was refused offline. Reporting
    // "Added!" for a cart that gained nothing is a lie on the money path.
    const ok = await addToCart(book.id)
    if (!ok) {
      setAddFailed(true)
      setTimeout(() => setAddFailed(false), 2000)
      return
    }
    setAdded(true)
    setTimeout(() => setAdded(false), 2000)
  }

  // A 403 from an edit route means *this view is stale*, not that the author
  // did something wrong. Published books are immutable (#20), so the likely
  // cause is a second tab that already withdrew or republished this book.
  // Refetch and let the re-render take the affordance away, rather than
  // surfacing the server's raw message next to a button that should not be
  // there. Deliberately one helper called at each edit site — not a general
  // retry layer.
  const handledStale403 = (res: Response): boolean => {
    if (res.status !== 403) return false
    fetchBook()
    return true
  }

  // PUT /api/books/:id/unpublish — the same call MyBooks makes. Takes the book
  // out of the catalog so every draft-only editing surface below can mount.
  const handleWithdraw = async (): Promise<void> => {
    if (!user) return
    setPublishBusy(true)
    setPublishError('')
    try {
      const res = await authFetch(user.token, api(`/api/books/${book.id}/unpublish`), {
        method: 'PUT',
      })
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Could not make this book private'))
      }
      if (parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Could not make this book private'))
      }
      // The route responds with BookSchema — the book row, with no `pages`.
      // Merge rather than replace, or the reader loses the story it is showing.
      setBook({ ...book, ...parsed })
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Could not make this book private')
    } finally {
      setPublishBusy(false)
    }
  }

  const handleRevise = async (feedbackText?: string, newPageCount?: number) => {
    const text = (feedbackText ?? feedback).trim()
    if (!text || !user) return
    setRevising(true)
    setReviseError('')
    try {
      const body: { feedback: string; newPageCount?: number } = { feedback: text }
      if (typeof newPageCount === 'number') body.newPageCount = newPageCount
      const res = await authFetch(user.token, api(`/api/books/${book.id}/revise`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Revision failed'))
      }
      if (parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Revision failed'))
      }
      const updated = parsed
      setBook(updated)
      setFeedback('')
      setCurrentPage(0)
      setLastRevisedVersion(updated.version)
      setShowDiffModal(false)
      if (user.token) {
        void fetchVersions(updated.id, user.token)
      }
    } catch (err) {
      setReviseError(err instanceof Error ? err.message : 'Revision failed')
    } finally {
      setRevising(false)
    }
  }

  const handleRestore = async (version: number) => {
    if (!user) return
    const proceed = window.confirm(
      `Restore version ${version}? This replaces the current story text and illustration prompts. Illustrations are kept wherever matching art exists. Pages with no matching art will be cleared and need a new illustration.`
    )
    if (!proceed) return
    setRestoringVersion(version)
    setRestoreError('')
    try {
      const res = await authFetch(user.token, api(`/api/books/${book.id}/versions/${version}/restore`), {
        method: 'PUT',
      })
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Failed to restore version'))
      }
      if (parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Failed to restore version'))
      }
      const updated = parsed
      setBook(updated)
      setCurrentPage(0)
      await fetchVersions(book.id, user.token)
    } catch (err) {
      setRestoreError(err instanceof Error ? err.message : 'Failed to restore version')
    } finally {
      setRestoringVersion(null)
    }
  }

  // PUT /api/books/:id/publish. The "some pages have no illustration" confirm
  // lives in PublishStateBar — by the time this runs the author has already
  // answered it.
  const handlePublish = async (): Promise<void> => {
    if (!user) return
    setPublishBusy(true)
    setPublishError('')
    try {
      const res = await authFetch(user.token, api(`/api/books/${book.id}/publish`), {
        method: 'PUT',
      })
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Could not make this book public'))
      }
      if (parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Could not make this book public'))
      }
      // BookSchema again — no `pages` on the response, so merge.
      setBook({ ...book, ...parsed })
    } catch (err) {
      setPublishError(err instanceof Error ? err.message : 'Could not make this book public')
    } finally {
      setPublishBusy(false)
    }
  }

  const handleDownloadPdf = async (): Promise<void> => {
    if (!user) return
    setPdfError('')
    setDownloadingPdf(true)
    try {
      await downloadBookPdf(user.token, book.id, book.title)
    } catch (err: unknown) {
      setPdfError(err instanceof Error ? err.message : 'Download failed')
    } finally {
      setDownloadingPdf(false)
    }
  }

  const handleEditPrompt = async (pageNumber: number, description: string): Promise<void> => {
    if (!user) return
    const res = await authFetch(user.token, api(`/api/books/${book.id}/pages/${pageNumber}`), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ illustration_description: description }),
    })
    if (handledStale403(res)) return
    if (res.ok) {
      const updated = await res.json() as BookWithPages
      setBook(updated)
    }
  }

  /**
   * PUT /api/books/:id/typography — presentation only, and free: no spend gate on the
   * route, so no cost confirm here. The response is the full `BookWithPages`, so the
   * reader re-renders through `resolveTypography` off this one `setBook`; there is no
   * second render path for the preview.
   */
  const handleTypographyChange = async (next: { font_family: FontFamily; text_size: TextSize }): Promise<void> => {
    if (!user) return
    setTypographySaving(true)
    try {
      const res = await authFetch(user.token, api(`/api/books/${book.id}/typography`), {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(next),
      })
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok || parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Could not update the text appearance'))
      }
      setBook(parsed)
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Could not update the text appearance')
    } finally {
      setTypographySaving(false)
    }
  }

  const handleIllustrate = async (pageNum?: number) => {
    if (!user) return
    setIllustrating(true)
    // Clear this page's previous illustration failure before retrying — see
    // `lastIllustrateError` above for why the retry must not inherit it.
    if (lastIllustrateError.current !== null) {
      const stale = toasts.find(t => t.message === lastIllustrateError.current)
      if (stale) dismiss(stale.id)
      lastIllustrateError.current = null
    }
    try {
      const body: Record<string, unknown> = {}
      if (pageNum) {
        body.pageNumber = pageNum
        if (illustrationFeedback.trim()) body.feedback = illustrationFeedback.trim()
      }
      const res = await authFetch(user.token, api(`/api/books/${book.id}/illustrate`), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      })
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Illustration failed'))
      }
      if (parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Illustration failed'))
      }
      setBook(parsed)
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Illustration failed'
      lastIllustrateError.current = message
      showError(message)
    } finally {
      setIllustrating(false)
    }
  }

  /**
   * Draw a cover for a private book that has none (POST /api/books/:id/cover). Covers
   * are otherwise only drawn when a book is created, so a book whose cover was skipped
   * or failed showed its emoji for good. One paid image, so the button shows its price.
   */
  const handleMakeCover = async () => {
    if (!user) return
    setMakingCover(true)
    try {
      const res = await authFetch(user.token, api(`/api/books/${book.id}/cover`), { method: 'POST' })
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok || parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, "Couldn't make a cover"))
      }
      setBook(parsed)
    } catch (err) {
      showError(err instanceof Error ? err.message : "Couldn't make a cover")
    } finally {
      setMakingCover(false)
    }
  }

  const handleGeneratePortrait = async (characterIndex: number) => {
    if (!user || !book) return
    setGeneratingPortrait(characterIndex)
    setPortraitError(prev => ({ ...prev, [characterIndex]: '' }))
    try {
      const fb = (portraitFeedback[characterIndex] ?? '').trim()
      const body: { feedback?: string } = {}
      if (fb) body.feedback = fb
      const res = await authFetch(
        user.token,
        api(`/api/books/${book.id}/characters/${characterIndex}/portrait`),
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        }
      )
      if (handledStale403(res)) return
      const parsed = await safeReadJson<BookWithPages>(res)
      if (!res.ok) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Portrait generation failed'))
      }
      if (parsed === null || (typeof parsed === 'object' && 'error' in parsed)) {
        throw new Error(errorMessageFromResponse(parsed, res, 'Portrait generation failed'))
      }
      // Response is the hydrated book with the new portrait_url on characters[index].
      setBook(parsed)
      setPortraitFeedback(prev => ({ ...prev, [characterIndex]: '' }))
    } catch (err) {
      setPortraitError(prev => ({
        ...prev,
        [characterIndex]: err instanceof Error ? err.message : 'Portrait generation failed',
      }))
    } finally {
      setGeneratingPortrait(null)
    }
  }

  const loadVersions = async (pageNum: number) => {
    if (!user || !book) return
    const res = await authFetch(user.token, api(`/api/books/${book.id}/illustrations/${pageNum}`))
    if (res.ok) {
      const versions = await res.json() as IllustrationVersion[]
      setIllustrationVersions(versions)
      setShowVersions(true)
    }
  }

  const revertIllustration = async (pageNum: number, url: string) => {
    if (!user || !book) return
    const res = await authFetch(user.token, api(`/api/books/${book.id}/illustrations/${pageNum}/revert`), {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url }),
    })
    if (handledStale403(res)) return
    if (res.ok) {
      const updated = await res.json() as BookWithPages
      setBook(updated)
      setShowVersions(false)
    }
  }

  return (
    <div
      className={`mx-auto px-4 py-8 transition-all duration-200 ease-in-out ${
        theater ? 'max-w-[min(95vw,1700px)]' : 'max-w-4xl'
      }`}
    >
      <Link to={isOwner ? '/my-books' : '/'} className="inline-flex items-center gap-1 text-purple-600 dark:text-purple-400 hover:text-purple-800 dark:hover:text-purple-300 mb-6 no-underline font-semibold">
        <ArrowLeft size={18} /> {isOwner ? 'Back to My Books' : 'Back to catalog'}
      </Link>

      {/* Post-revise comparison banner */}
      {showRevisedBanner && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 mb-6 px-4 py-3 rounded-2xl border bg-emerald-50 dark:bg-emerald-900/30 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 shadow-sm"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 size={20} className="shrink-0 text-emerald-500 dark:text-emerald-400" />
            <span className="text-sm font-semibold truncate">
              Story revised to v{book.version} — see what changed
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {versionsLoading || !priorVersion ? (
              <span className="inline-flex items-center gap-1.5 text-xs text-emerald-700 dark:text-emerald-300">
                <Loader2 size={14} className="animate-spin" />
                Loading…
              </span>
            ) : (
              <button
                onClick={() => setShowDiffModal(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold bg-emerald-500 hover:bg-emerald-600 text-white border-none cursor-pointer"
              >
                <GitCompare size={14} />
                Show changes
              </button>
            )}
            <button
              onClick={dismissBanner}
              aria-label="Dismiss revision banner"
              className="inline-flex items-center justify-center w-8 h-8 rounded-lg text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 cursor-pointer border-none bg-transparent"
            >
              <X size={16} />
            </button>
          </div>
        </div>
      )}

      {/* Book Header */}
      <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg overflow-hidden mb-8 transition-colors">
        <div className="md:flex">
          <div
            className="md:w-1/3 h-64 md:h-auto flex items-center justify-center text-8xl relative"
            style={{ backgroundColor: book.cover_color + '20' }}
          >
            <FallbackImage
              url={book.cover_url}
              alt={`Cover of ${book.title}`}
              className="absolute inset-0 h-full w-full object-cover"
              fallback={<span className="drop-shadow-xl">{book.cover_emoji}</span>}
            />
            {isOwner && (
              <span className={`absolute top-4 right-4 text-xs font-bold px-2.5 py-1 rounded-full ${
                isDraft
                  ? 'bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300'
                  : 'bg-green-100 dark:bg-green-900/50 text-green-700 dark:text-green-300'
              }`}>
                {isDraft ? 'Private' : 'Public'} &middot; v{book.version}
              </span>
            )}
          </div>
          <div className="p-8 md:w-2/3">
            <h1 className="text-3xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">{book.title}</h1>
            <p className="text-gray-600 dark:text-gray-400 mb-1">by {book.author}</p>
            <p className="text-gray-600 dark:text-gray-300 mb-4">{book.description}</p>
            <div className="flex flex-wrap gap-2 mb-4">
              <span className="text-sm bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 px-3 py-1 rounded-full font-semibold">
                Ages {book.age_range}
              </span>
              <span className="text-sm bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 px-3 py-1 rounded-full font-semibold capitalize">
                {book.theme}
              </span>
              {book.is_user_created ? (
                <span className="text-sm bg-pink-100 dark:bg-pink-900/40 text-pink-700 dark:text-pink-300 px-3 py-1 rounded-full font-semibold">
                  AI Generated
                </span>
              ) : null}
            </div>
            {book.characters && book.characters.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mb-4">
                <span className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400 self-center mr-1">Cast:</span>
                {book.characters.map((c, i) => {
                  const tone =
                    c.role === 'primary' ? 'bg-purple-50 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800' :
                    c.role === 'antagonist' ? 'bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800' :
                    'bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800';
                  return (
                    <span key={i} className={`text-xs px-2.5 py-1 rounded-full font-semibold border ${tone}`} title={c.descriptor || c.relationship || c.role}>
                      {c.name}
                      {c.relationship ? ` · ${c.relationship}` : ''}
                    </span>
                  );
                })}
              </div>
            )}
            {/*
              flex-wrap, not a fixed row (#124). Up to four controls land here at once —
              Illustrate All, the approve-cast notice with its Skip-portraits escape hatch,
              and Download PDF — and at 393px the last of them was pushed past the container
              edge and clipped. Note that horizontal-overflow alone never caught this: the
              child was clipped by an ancestor's bounds while documentElement.scrollWidth
              stayed put, which is why e2e/tests/mobile/illustration-actions.spec.ts asserts
              on each control's own right edge as well.
            */}
            <div className="flex flex-wrap items-center gap-3">
              {isDraft && isOwner && (
                <button
                  onClick={() => {
                    const remaining = pages.filter(p => !p.illustration_url).length
                    const estimate = (remaining * 0.04).toFixed(2)
                    if (remaining > 1 && !window.confirm(`Generate ${remaining} illustration${remaining === 1 ? '' : 's'}? Estimated cost: $${estimate}.`)) return
                    void handleIllustrate()
                  }}
                  disabled={illustrating || pages.every(p => p.illustration_url) || !canBulkIllustrate}
                  title={
                    !canBulkIllustrate
                      ? 'Approve cast to illustrate with consistent characters, or skip portraits.'
                      : `Generates ${pages.filter(p => !p.illustration_url).length} image(s) at ~$0.04 each`
                  }
                  className="flex items-center gap-2 px-5 py-3 rounded-xl font-bold bg-purple-500 hover:bg-purple-600 text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
                >
                  {illustrating ? <Loader2 size={16} className="animate-spin" /> : <Paintbrush size={16} />}
                  {illustrating ? 'Illustrating...' : `Illustrate All (~$${(pages.filter(p => !p.illustration_url).length * 0.04).toFixed(2)})`}
                </button>
              )}
              {isDraft && isOwner && !book.cover_url && (
                <button
                  onClick={() => void handleMakeCover()}
                  disabled={makingCover || illustrating}
                  title="Draws one cover picture for this book, at about $0.04"
                  className="flex items-center gap-2 px-5 py-3 rounded-xl font-bold bg-amber-500 hover:bg-amber-600 dark:bg-amber-600 dark:hover:bg-amber-500 text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
                >
                  {makingCover ? <Loader2 size={16} className="animate-spin" /> : <ImagePlus size={16} />}
                  {makingCover ? 'Making a cover...' : 'Make a cover (~$0.04)'}
                </button>
              )}
              {isDraft && isOwner && !canBulkIllustrate && (
                <div className="flex flex-wrap items-center gap-2 text-sm text-amber-700 dark:text-amber-300">
                  <span>Approve cast to illustrate with consistent characters.</span>
                  <button
                    onClick={() => setSkipPortraits(true)}
                    className="min-h-11 inline-flex items-center px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 hover:bg-amber-200 dark:hover:bg-amber-900/60 cursor-pointer border-none"
                  >
                    Skip portraits — illustrate anyway
                  </button>
                </div>
              )}
              {!isDraft && commerceEnabled() && (
                <>
                  <span className="text-3xl font-bold text-gray-800 dark:text-gray-100">${book.price.toFixed(2)}</span>
                  <button
                    onClick={() => void handleAdd()}
                    className={`flex items-center gap-2 px-6 py-3 rounded-xl font-bold transition-all cursor-pointer ${
                      addFailed
                        ? 'bg-red-500 dark:bg-red-600 text-white'
                        : added
                          ? 'bg-green-700 text-white'
                          : 'bg-purple-500 hover:bg-purple-600 dark:bg-purple-500 dark:hover:bg-purple-400 text-white'
                    }`}
                  >
                    <ShoppingCart size={18} />
                    {addFailed ? "Offline \u2014 not added" : added ? 'Added!' : 'Add to Cart'}
                  </button>
                </>
              )}
              {/* Published books: any signed-in reader. Drafts: the owner only,
                  mirroring the route's authorization. */}
              {user && (!isDraft || isOwner) && (
                <button
                  onClick={() => void handleDownloadPdf()}
                  disabled={downloadingPdf}
                  aria-label="Download PDF"
                  className="flex items-center gap-2 px-5 py-3 rounded-xl font-bold border-2 border-amber-300 dark:border-amber-700 bg-white dark:bg-gray-800 text-amber-700 dark:text-amber-300 hover:bg-amber-50 dark:hover:bg-amber-900/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 dark:focus-visible:ring-amber-500 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
                >
                  {downloadingPdf
                    ? <Loader2 size={18} className="animate-spin text-amber-700 dark:text-amber-300" />
                    : <Download size={18} />}
                  {downloadingPdf ? 'Preparing...' : 'Download PDF'}
                </button>
              )}
              {pdfError && (
                <span className="text-sm text-red-500 dark:text-red-400">{pdfError}</span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Publish state (#20). Renders null for readers; for the owner it is the
          "Edit this book" withdraw affordance when published, and the
          out-of-the-catalog banner with "Publish changes" when a draft. */}
      <PublishStateBar
        isOwner={!!isOwner}
        isDraft={isDraft}
        title={book.title}
        pageCount={pages.length}
        unillustratedCount={pages.filter(p => !p.illustration_url).length}
        onWithdraw={handleWithdraw}
        onPublish={handlePublish}
        busy={publishBusy}
        error={publishError}
      />

      {/* Cast panel — draft + owner only. Generate/iterate per-character
          portraits so page illustration can reference a consistent cast. */}
      {isOwner && isDraft && cast.length > 0 && (
        <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-8 transition-colors mb-8">
          <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">
            <Users size={22} className="inline mr-2 text-purple-500 dark:text-purple-400" />
            Cast portraits
          </h2>
          <p className="text-gray-500 dark:text-gray-400 mb-1">
            Generate a portrait for each character so they stay visually consistent across every page.
          </p>
          <p className="text-sm text-gray-400 dark:text-gray-500 mb-6">
            {portraitStepCostNote(requiredCharacters.length)}
          </p>

          <div className="space-y-4">
            {cast.map((character, index) => {
              const required = isRequiredRole(character.role)
              const generating = generatingPortrait === index
              const err = portraitError[index]
              const roleTone =
                character.role === 'primary'
                  ? 'bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300'
                  : character.role === 'antagonist'
                  ? 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300'
                  : 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300'
              return (
                <div
                  key={index}
                  className="flex flex-col sm:flex-row gap-4 p-4 rounded-2xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/30"
                >
                  {/* Thumbnail or placeholder */}
                  {character.portrait_url ? (
                    <img
                      src={api(character.portrait_url)}
                      alt={`Portrait of ${character.name}`}
                      className="w-24 h-24 rounded-xl object-cover shrink-0 border border-gray-200 dark:border-gray-600"
                    />
                  ) : (
                    <div
                      className="w-24 h-24 rounded-xl shrink-0 flex items-center justify-center bg-gray-100 dark:bg-gray-800 border border-dashed border-gray-300 dark:border-gray-600 text-gray-400 dark:text-gray-500"
                      aria-label={`No portrait for ${character.name} yet`}
                    >
                      <Image size={28} />
                    </div>
                  )}

                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span className="font-bold text-gray-800 dark:text-gray-100">{character.name}</span>
                      <span className={`text-xs px-2 py-0.5 rounded-full font-semibold capitalize ${roleTone}`}>
                        {character.role}
                      </span>
                      {required && (
                        <span className="text-[10px] uppercase font-bold tracking-wide text-gray-400 dark:text-gray-500">
                          Required
                        </span>
                      )}
                    </div>
                    {(character.descriptor || character.relationship) && (
                      <p className="text-sm text-gray-500 dark:text-gray-400 mb-3">
                        {character.descriptor || character.relationship}
                      </p>
                    )}

                    <div className="flex flex-col sm:flex-row gap-2">
                      <VoiceInput
                        kind="input"
                        label={`Portrait changes for ${character.name}`}
                        className="flex-1 min-w-0"
                        disabled={generating}
                        onTranscript={(text) =>
                          setPortraitFeedback(prev => ({ ...prev, [index]: appendTranscript(prev[index] ?? '', text) }))
                        }
                      >
                        <input
                          type="text"
                          value={portraitFeedback[index] ?? ''}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                            setPortraitFeedback(prev => ({ ...prev, [index]: e.target.value }))
                          }
                          placeholder="e.g., curlier hair, friendlier smile, blue coat..."
                          disabled={generating}
                          className={`w-full min-h-11 px-3 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-sm focus:border-purple-400 focus:outline-none placeholder-gray-400 dark:placeholder-gray-500 disabled:opacity-50 ${voicePadding()}`}
                        />
                      </VoiceInput>
                      <button
                        onClick={() => void handleGeneratePortrait(index)}
                        disabled={generating}
                        aria-label={`${character.portrait_url ? 'Regenerate' : 'Generate'} portrait for ${character.name}`}
                        className="flex min-h-11 items-center justify-center gap-1.5 px-3 rounded-lg text-sm font-semibold bg-purple-100 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400 hover:bg-purple-200 dark:hover:bg-purple-900/50 cursor-pointer border-none disabled:opacity-40 whitespace-nowrap"
                      >
                        {generating ? <Loader2 size={14} className="animate-spin" /> : <Paintbrush size={14} />}
                        {generating
                          ? 'Generating...'
                          : `${character.portrait_url ? 'Regenerate' : 'Generate portrait'} (${fmtUsd(PER_IMAGE_COST_USD)})`}
                      </button>
                    </div>
                    {err && (
                      <p className="text-sm text-red-500 dark:text-red-400 mt-2">{err}</p>
                    )}
                  </div>
                </div>
              )
            })}
          </div>

          {requiredCharacters.length > 0 && (
            <p className="text-sm mt-5 font-semibold flex items-center gap-1.5">
              {castApproved ? (
                <span className="inline-flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
                  <CheckCircle2 size={16} /> Cast approved — required characters all have portraits.
                </span>
              ) : (
                <span className="text-amber-700 dark:text-amber-300">
                  Generate a portrait for each required character (primary &amp; antagonist) to approve the cast.
                </span>
              )}
            </p>
          )}
        </div>
      )}

      {/* View mode toggle */}
      {pages.length > 0 && (
        <div className="flex justify-end mb-3">
          <div className="inline-flex bg-white dark:bg-gray-800 rounded-xl p-1 shadow-sm">
            <button
              onClick={() => setViewMode('spread')}
              aria-pressed={viewMode === 'spread'}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold cursor-pointer border-none transition-colors ${
                viewMode === 'spread'
                  ? 'bg-amber-500 text-amber-950'
                  : 'bg-transparent text-gray-500 dark:text-gray-400 hover:bg-amber-50 dark:hover:bg-gray-700'
              }`}
            >
              <BookOpen size={14} /> Book view
            </button>
            <button
              onClick={() => setViewMode('reader')}
              aria-pressed={viewMode === 'reader'}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold cursor-pointer border-none transition-colors ${
                viewMode === 'reader'
                  ? 'bg-amber-500 text-amber-950'
                  : 'bg-transparent text-gray-500 dark:text-gray-400 hover:bg-amber-50 dark:hover:bg-gray-700'
              }`}
            >
              <FileText size={14} /> Reader view
            </button>
          </div>
        </div>
      )}

      {/* Book spread view */}
      {viewMode === 'spread' && pages.length > 0 && (
        <BookSpread
          book={book}
          isOwner={!!isOwner}
          isDraft={isDraft}
          illustrating={illustrating}
          onIllustratePage={async (pageNum, fb) => {
            if (fb !== undefined) setIllustrationFeedback(fb)
            await handleIllustrate(pageNum)
          }}
          onRevise={handleRevise}
          onEditPrompt={handleEditPrompt}
          revising={revising}
          reviseError={reviseError}
          onShowVersions={loadVersions}
          illustrationVersions={illustrationVersions}
          showVersions={showVersions}
          onRevertIllustration={revertIllustration}
          orphanedVersions={orphanedVersions}
          theater={theater}
          onToggleTheater={toggleTheater}
          onTypographyChange={handleTypographyChange}
          typographySaving={typographySaving}
        />
      )}

      {/* Page Reader (legacy reader view) */}
      {viewMode === 'reader' && pages.length > 0 && page && (
        <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-8 transition-colors mb-8">
          <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-6">Read the Story</h2>

          <div className="bg-amber-50 dark:bg-gray-700/50 rounded-2xl p-8 min-h-[300px] flex flex-col justify-between transition-colors">
            <div>
              <div className="text-sm text-amber-600 dark:text-amber-400 font-semibold mb-4">
                Page {currentPage + 1} of {pages.length}
              </div>

              {readerIllustration.src && (
                <div className="mb-6">
                  <div className="rounded-xl overflow-hidden shadow-md">
                    <img
                      key={readerIllustration.src}
                      src={api(readerIllustration.src)}
                      alt={page.illustration_description}
                      onError={readerIllustration.onError}
                      className="w-full h-auto"
                    />
                  </div>
                  {isOwner && isDraft && (
                    <div className="mt-3 space-y-2">
                      {/*
                       * flex-wrap + min-w-0 on the input, together (#144).
                       *
                       * A flex item's default `min-width: auto` refuses to shrink below its
                       * intrinsic width, and a bare <input type="text"> carries a ~175px one
                       * from its default `size`. So this row could not shrink: at a 393px
                       * viewport, with 128px eaten by two nested p-8 containers, the input
                       * held its floor and pushed both whitespace-nowrap buttons out to
                       * 464px — the document, not just the row, overflowed the phone.
                       *
                       * min-w-0 alone would let the input collapse to a unusably narrow
                       * sliver next to ~197px of buttons. So the input takes its own row
                       * below sm and the buttons wrap under it; at sm and up the single-row
                       * layout is unchanged.
                       */}
                      <div className="flex flex-wrap gap-2">
                        <VoiceInput
                          kind="input"
                          label="What to change in this picture"
                          className="basis-full sm:basis-auto flex-1 min-w-0"
                          disabled={illustrating}
                          onTranscript={(text) => setIllustrationFeedback(prev => appendTranscript(prev, text))}
                        >
                          <input
                            type="text"
                            value={illustrationFeedback}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => setIllustrationFeedback(e.target.value)}
                            placeholder="e.g., make the colors warmer, add more stars..."
                            disabled={illustrating}
                            className={`w-full min-h-11 px-3 rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 text-sm focus:border-purple-400 focus:outline-none placeholder-gray-400 dark:placeholder-gray-500 disabled:opacity-50 ${voicePadding()}`}
                          />
                        </VoiceInput>
                        <button
                          onClick={() => { void handleIllustrate(page.page_number); setIllustrationFeedback('') }}
                          disabled={illustrating}
                          className="flex min-h-11 items-center gap-1.5 px-3 rounded-lg text-sm font-semibold bg-purple-100 dark:bg-purple-900/30 text-purple-600 dark:text-purple-400 hover:bg-purple-200 dark:hover:bg-purple-900/50 cursor-pointer border-none disabled:opacity-40 whitespace-nowrap"
                        >
                          {illustrating ? <Loader2 size={14} className="animate-spin" /> : <Paintbrush size={14} />}
                          Regenerate
                        </button>
                        <button
                          onClick={() => void loadVersions(page.page_number)}
                          className="flex min-h-11 items-center gap-1.5 px-3 rounded-lg text-sm font-semibold bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600 cursor-pointer border-none whitespace-nowrap"
                        >
                          History
                        </button>
                      </div>
                      {showVersions && illustrationVersions.length > 1 && (
                        <div className="flex gap-3 overflow-x-auto pb-1">
                          {illustrationVersions.map(v => {
                            const isActive = mediaPath(v.url) === mediaPath(page.illustration_url)
                            const truncatedFeedback = v.feedback && v.feedback.length > 60
                              ? `${v.feedback.slice(0, 60).trimEnd()}…`
                              : v.feedback
                            const thumb = isActive ? (
                              <div
                                className="relative w-16 h-16 rounded-lg overflow-hidden border-2 border-purple-500 ring-2 ring-purple-400 dark:ring-purple-500"
                                aria-label={`Version ${v.version} (current)`}
                              >
                                <img src={api(v.url)} alt={`Version ${v.version}`} className="w-full h-full object-cover" />
                                <span className="absolute bottom-0 left-0 right-0 bg-purple-500 text-white text-[10px] font-bold text-center py-0.5">
                                  Current
                                </span>
                              </div>
                            ) : (
                              <button
                                onClick={() => void revertIllustration(page.page_number, v.url)}
                                aria-label={`Revert to version ${v.version}`}
                                className="w-16 h-16 rounded-lg overflow-hidden border-2 cursor-pointer border-gray-200 dark:border-gray-600 hover:border-purple-300 p-0"
                              >
                                <img src={api(v.url)} alt={`Version ${v.version}`} className="w-full h-full object-cover" />
                              </button>
                            )
                            return (
                              <div key={v.url} className="shrink-0 flex flex-col gap-1 w-32">
                                {thumb}
                                <div className="flex items-center gap-1.5 text-[10px]">
                                  <span className="inline-flex items-center justify-center px-1.5 rounded-full font-bold bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300">
                                    v{v.version}
                                  </span>
                                  <span className="text-gray-500 dark:text-gray-400">
                                    {formatRelativeTime(v.created_at)}
                                  </span>
                                </div>
                                {truncatedFeedback && (
                                  <span
                                    className="text-[10px] italic text-gray-500 dark:text-gray-400 truncate"
                                    title={v.feedback ?? undefined}
                                  >
                                    “{truncatedFeedback}”
                                  </span>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <p className={`${readerTextClass} mb-6`}>{page.text}</p>

              {page.illustration_description && !readerIllustration.src && (
                <div className="bg-white/60 dark:bg-gray-600/40 rounded-xl p-4 border border-amber-200 dark:border-gray-600 flex items-start gap-3">
                  <Image size={18} className="text-amber-500 mt-0.5 shrink-0" />
                  <div>
                    <p className="text-sm text-amber-700 dark:text-amber-300 italic">
                      {page.illustration_description}
                    </p>
                    {isOwner && isDraft && (
                      <button
                        onClick={() => void handleIllustrate(page.page_number)}
                        disabled={illustrating}
                        className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-purple-600 dark:text-purple-400 hover:text-purple-800 dark:hover:text-purple-300 cursor-pointer bg-transparent border-none disabled:opacity-40"
                      >
                        <Paintbrush size={13} />
                        {illustrating ? 'Generating...' : 'Generate illustration'}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="flex justify-between items-center mt-8">
              <button
                onClick={() => setCurrentPage(p => p - 1)}
                disabled={currentPage === 0}
                className="flex items-center gap-1 px-4 py-2 rounded-xl font-semibold transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-default bg-white dark:bg-gray-600 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-gray-500"
              >
                <ChevronLeft size={18} /> Previous
              </button>
              <div className="flex gap-1.5">
                {pages.map((_, i) => (
                  <button
                    key={i}
                    onClick={() => setCurrentPage(i)}
                    className={`w-3 h-3 rounded-full transition-colors cursor-pointer ${
                      i === currentPage ? 'bg-amber-500' : 'bg-amber-200 dark:bg-gray-500 hover:bg-amber-300 dark:hover:bg-gray-400'
                    }`}
                  />
                ))}
              </div>
              <button
                onClick={() => setCurrentPage(p => p + 1)}
                disabled={currentPage === pages.length - 1}
                className="flex items-center gap-1 px-4 py-2 rounded-xl font-semibold transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-default bg-white dark:bg-gray-600 text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-gray-500"
              >
                Next <ChevronRight size={18} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Feedback Panel — only for draft books owned by user */}
      {isOwner && isDraft && (
        <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-8 transition-colors">
          <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">
            <RefreshCw size={22} className="inline mr-2 text-purple-500" />
            Revise Your Story
          </h2>
          <p className="text-gray-500 dark:text-gray-400 mb-4">
            Read through the story above, then describe what you'd like changed. Our AI author will create a revised version.
          </p>

          <VoiceInput
            kind="textarea"
            label="What to change in the story"
            disabled={revising}
            onTranscript={(text) => setFeedback(prev => appendTranscript(prev, text, 1000))}
          >
            <textarea
              value={feedback}
              onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) => setFeedback(e.target.value)}
              placeholder="e.g., Make the ending happier, change the dragon to a unicorn, page 3 is too scary for young kids..."
              disabled={revising}
              className={`w-full px-4 py-3 rounded-xl border-2 border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 focus:border-purple-400 focus:outline-none text-base h-28 resize-none placeholder-gray-400 dark:placeholder-gray-500 disabled:opacity-50 ${voicePadding()}`}
              maxLength={1000}
            />
          </VoiceInput>

          {reviseError && (
            <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-3 rounded-xl mt-3 text-sm">
              {reviseError}
            </div>
          )}

          <div className="flex items-center justify-between mt-4">
            <span className="text-sm text-gray-400 dark:text-gray-500">
              {feedback.length}/1000
            </span>
            <button
              onClick={() => void handleRevise()}
              disabled={revising || !feedback.trim()}
              className="flex items-center gap-2 px-6 py-3 rounded-xl font-bold bg-purple-500 hover:bg-purple-600 text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default"
            >
              {revising ? (
                <>
                  <Loader2 size={18} className="animate-spin" />
                  Revising...
                </>
              ) : (
                <>
                  <RefreshCw size={18} />
                  Revise Story
                </>
              )}
            </button>
          </div>
        </div>
      )}

      {/* Version History — draft + owner only */}
      {isOwner && isDraft && (
        <div className="bg-white dark:bg-gray-800 rounded-3xl shadow-lg p-8 transition-colors mt-8">
          <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100 font-display mb-2">
            <History size={22} className="inline mr-2 text-purple-500" />
            Version history
          </h2>
          <p className="text-gray-500 dark:text-gray-400 mb-4">
            Restore a previous draft of the story. Illustrations are kept wherever matching art exists; other pages will be cleared.
          </p>

          {versionsLoading && (
            <div className="flex items-center gap-2 text-gray-500 dark:text-gray-400 text-sm py-2">
              <Loader2 size={16} className="animate-spin" />
              Loading version history...
            </div>
          )}

          {versionsError && !versionsLoading && (
            <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-3 rounded-xl text-sm">
              {versionsError}
            </div>
          )}

          {!versionsLoading && !versionsError && versions.length <= 1 && (
            <p className="text-sm text-gray-400 dark:text-gray-500 italic">
              No previous versions yet. Revise the story to create one.
            </p>
          )}

          {!versionsLoading && !versionsError && versions.length > 1 && (
            <ul className="divide-y divide-gray-100 dark:divide-gray-700">
              {versions.slice(1).map(v => (
                <li
                  key={v.id}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="flex items-center gap-3">
                    <span className="inline-flex items-center justify-center min-w-[2.5rem] px-2 py-1 rounded-full text-xs font-bold bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300">
                      v{v.version}
                    </span>
                    <span className="text-sm text-gray-700 dark:text-gray-200">
                      {v.pages.length} {v.pages.length === 1 ? 'page' : 'pages'}
                    </span>
                    <span className="text-sm text-gray-400 dark:text-gray-500">
                      {formatRelativeTime(v.created_at)}
                    </span>
                  </div>
                  <button
                    onClick={() => void handleRestore(v.version)}
                    disabled={restoringVersion !== null}
                    aria-label={`Restore version ${v.version}`}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300 hover:bg-purple-200 dark:hover:bg-purple-900/50 cursor-pointer border-none disabled:opacity-40 disabled:cursor-default"
                  >
                    {restoringVersion === v.version ? (
                      <>
                        <Loader2 size={14} className="animate-spin" />
                        Restoring...
                      </>
                    ) : (
                      <>
                        <RotateCcw size={14} />
                        Restore
                      </>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}

          {restoreError && (
            <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 p-3 rounded-xl mt-3 text-sm">
              {restoreError}
            </div>
          )}
        </div>
      )}

      {/* Revision diff modal */}
      {showDiffModal && priorVersion && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="diff-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60"
          onClick={() => { setShowDiffModal(false); setLastRevisedVersion(null) }}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-3xl shadow-2xl max-w-5xl w-full max-h-[90vh] flex flex-col overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-gray-700">
              <h2 id="diff-modal-title" className="text-xl font-bold text-gray-800 dark:text-gray-100 font-display">
                v{priorVersion.version} → v{book.version}
              </h2>
              <button
                onClick={() => { setShowDiffModal(false); setLastRevisedVersion(null) }}
                aria-label="Close changes modal"
                className="inline-flex items-center justify-center w-9 h-9 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 cursor-pointer border-none bg-transparent"
              >
                <X size={18} />
              </button>
            </div>
            <div className="overflow-y-auto px-6 py-4 space-y-4">
              <div className="grid grid-cols-2 gap-4 sticky top-0 bg-white dark:bg-gray-800 py-2 -my-2 z-10">
                <div className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  v{priorVersion.version} (before)
                </div>
                <div className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-gray-400">
                  v{book.version} (now)
                </div>
              </div>
              {diffRows.map(row => {
                const rowTint =
                  row.status === 'changed' ? 'bg-amber-50/60 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800' :
                  row.status === 'added' ? 'bg-emerald-50/60 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800' :
                  row.status === 'removed' ? 'bg-red-50/60 dark:bg-red-900/20 border-red-200 dark:border-red-800' :
                  'bg-gray-50 dark:bg-gray-700/30 border-gray-200 dark:border-gray-700'
                const statusLabel =
                  row.status === 'changed' ? 'Changed' :
                  row.status === 'added' ? 'Added' :
                  row.status === 'removed' ? 'Removed' :
                  'Unchanged'
                const labelTone =
                  row.status === 'changed' ? 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300' :
                  row.status === 'added' ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300' :
                  row.status === 'removed' ? 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300' :
                  'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300'
                return (
                  <div
                    key={row.pageNumber}
                    className={`rounded-2xl border p-4 ${rowTint}`}
                  >
                    <div className="flex items-center gap-2 mb-2">
                      <span className="text-xs font-bold uppercase tracking-wide text-gray-600 dark:text-gray-300">
                        Page {row.pageNumber}
                      </span>
                      <span className={`text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${labelTone}`}>
                        {statusLabel}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                      <div className="text-sm text-gray-700 dark:text-gray-200 whitespace-pre-wrap leading-relaxed">
                        {row.oldText !== null ? (
                          row.oldText
                        ) : (
                          <span className="italic text-gray-400 dark:text-gray-500">— not in v{priorVersion.version} —</span>
                        )}
                      </div>
                      <div className="text-sm text-gray-700 dark:text-gray-200 whitespace-pre-wrap leading-relaxed">
                        {row.newText !== null ? (
                          row.newText
                        ) : (
                          <span className="italic text-gray-400 dark:text-gray-500">— not in v{book.version} —</span>
                        )}
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
            <div className="flex items-center justify-end gap-2 px-6 py-3 border-t border-gray-200 dark:border-gray-700">
              <button
                onClick={() => { setShowDiffModal(false); setLastRevisedVersion(null) }}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600 cursor-pointer border-none"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
