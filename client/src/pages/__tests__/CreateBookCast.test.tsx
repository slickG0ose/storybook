import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter, Routes, Route } from 'react-router-dom'
import { AGE_RANGES } from '../../lib/ageRanges'
import { CREATE_DRAFT_KEY } from '../../lib/createDraft'
import { PER_IMAGE_COST_USD } from '../../lib/cost'
import CreateBook, { coverModeCostLabel, fullModeCostLabel } from '../CreateBook'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User', token: 'test-token', role: 'user' as const },
    loading: false,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
  }),
}))

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const CAST = [
  { role: 'primary', name: 'Luna' },
  { role: 'antagonist', name: 'Fog' },
  { role: 'supporting', name: 'Pip', relationship: 'pet' },
]

/** A fake server: records every call in order and answers each route like the real one. */
function mockServer(over: { portraitStatus?: number } = {}) {
  const calls: { url: string; body: unknown }[] = []
  const characters = CAST.map(c => ({ ...c })) as { role: string; name: string; portrait_url?: string }[]
  let cover: string | null = null
  const book = () => ({ id: 'book-1', characters, cover_url: cover, pages: [] })
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ url, body })
    if (url === '/api/generate') return json(book())
    const portrait = url.match(/\/api\/books\/book-1\/characters\/(\d+)\/portrait$/)
    if (portrait) {
      if (over.portraitStatus) return json({ error: 'Image service is busy' }, over.portraitStatus)
      const i = Number(portrait[1])
      characters[i] = { ...characters[i]!, portrait_url: `/illustrations/book-1/portrait-${i}.png` }
      return json(book())
    }
    if (url === '/api/books/book-1/cover') { cover = '/illustrations/book-1/cover.png'; return json(book()) }
    if (url === '/api/books/book-1/illustrate') return json(book())
    if (url === '/api/books/book-1') return json(book())
    return json({ error: 'unexpected' }, 500)
  })
  return { calls, spy }
}

const renderApp = (): void => {
  render(
    <MemoryRouter initialEntries={['/create']}>
      <Routes>
        <Route path="/create" element={<CreateBook />} />
        <Route path="/book/:id" element={<p>Book page</p>} />
      </Routes>
    </MemoryRouter>,
  )
}

/** Walk steps 1-3 with a primary + antagonist + supporting cast and pick a mode. */
const fillWizard = (mode: RegExp): void => {
  fireEvent.click(screen.getByRole('button', { name: /Adventure/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  fireEvent.click(screen.getByRole('button', { name: /Add antagonist/ }))
  fireEvent.click(screen.getByRole('button', { name: /Add supporting character/ }))
  const names = screen.getAllByPlaceholderText('Name (e.g., Luna)')
  fireEvent.change(names[0]!, { target: { value: 'Luna' } })
  fireEvent.change(names[1]!, { target: { value: 'Fog' } })
  fireEvent.change(names[2]!, { target: { value: 'Pip' } })
  fireEvent.click(screen.getByRole('button', { name: `Ages ${AGE_RANGES[0]!}` }))
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
  fireEvent.click(screen.getByRole('button', { name: mode }))
}

beforeEach(() => sessionStorage.clear())
afterEach(() => vi.restoreAllMocks())

describe('CreateBook — cast before pictures', () => {
  it('prices both picture modes with one portrait per required character', () => {
    expect(coverModeCostLabel(2)).toBe(`~$${(3 * PER_IMAGE_COST_USD).toFixed(2)} — 3 image AI calls`)
    expect(fullModeCostLabel(5, 2)).toBe(`~$${(8 * PER_IMAGE_COST_USD).toFixed(2)} — 8 image AI calls`)
  })

  it('writes the story text-only, draws the cast, then paints cover and pages with it', async () => {
    const { calls } = mockServer()
    renderApp()
    fillWizard(/All images/)
    fireEvent.click(screen.getByRole('button', { name: /Write My Story/ }))

    // The story request draws nothing: pictures wait for the cast.
    await screen.findByText('Meet your cast')
    expect(calls[0]).toMatchObject({ url: '/api/generate', body: { previewMode: 'quick' } })

    // Primary and antagonist are drawn on arrival, one at a time; the supporting pet is not.
    await screen.findByRole('img', { name: 'Portrait of Fog' })
    expect(screen.getByRole('img', { name: 'Portrait of Luna' })).toBeInTheDocument()
    expect(calls.map(c => c.url).filter(u => u.includes('/portrait'))).toEqual([
      '/api/books/book-1/characters/0/portrait',
      '/api/books/book-1/characters/1/portrait',
    ])
    expect(calls.some(c => c.url.includes('/cover') || c.url.includes('/illustrate'))).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: /Illustrate my book/ }))
    await screen.findByText('Book page', undefined, { timeout: 3000 })

    // Cover and pages come only after every required portrait exists.
    const order = calls.map(c => c.url)
    expect(order.indexOf('/api/books/book-1/cover')).toBeGreaterThan(order.indexOf('/api/books/book-1/characters/1/portrait'))
    expect(order.indexOf('/api/books/book-1/illustrate')).toBeGreaterThan(order.indexOf('/api/books/book-1/cover'))
    expect(sessionStorage.getItem(CREATE_DRAFT_KEY)).toBeNull()
  })

  it('cover-only mode paints the cover and never calls bulk illustrate', async () => {
    const { calls } = mockServer()
    renderApp()
    fillWizard(/Cover only/)
    fireEvent.click(screen.getByRole('button', { name: /Write My Story/ }))
    await screen.findByRole('img', { name: 'Portrait of Fog' })
    fireEvent.click(screen.getByRole('button', { name: /Illustrate my book/ }))
    await screen.findByText('Book page', undefined, { timeout: 3000 })
    expect(calls.some(c => c.url === '/api/books/book-1/cover')).toBe(true)
    expect(calls.some(c => c.url === '/api/books/book-1/illustrate')).toBe(false)
  })

  it('keeps Illustrate locked after a failed portrait until the user retries or skips', async () => {
    const { calls } = mockServer({ portraitStatus: 503 })
    renderApp()
    fillWizard(/Cover only/)
    fireEvent.click(screen.getByRole('button', { name: /Write My Story/ }))
    await screen.findByRole('button', { name: /Try again/ })

    // One failure stops the run: the antagonist is not tried behind it.
    expect(calls.filter(c => c.url.includes('/portrait'))).toHaveLength(1)
    const illustrate = screen.getByRole('button', { name: /Illustrate my book/ })
    expect(illustrate).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Skip portraits' }))
    expect(illustrate).toBeEnabled()
  })

  it('quick mode still goes straight to the book with no cast step', async () => {
    const { calls } = mockServer()
    renderApp()
    fillWizard(/No images/)
    fireEvent.click(screen.getByRole('button', { name: /Generate My Story/ }))
    await screen.findByText('Book page', undefined, { timeout: 3000 })
    expect(calls.map(c => c.url)).toEqual(['/api/generate'])
  })

  it('resumes the cast step for the same book after a reload', async () => {
    const { calls } = mockServer()
    sessionStorage.setItem(CREATE_DRAFT_KEY, JSON.stringify({
      v: 1, step: 4, theme: 'adventure', customTheme: '', stylePreset: 'storybook',
      cast: CAST, ageRange: AGE_RANGES[0]!, additionalDetails: '', previewMode: 'cover',
      pageCount: 5, styleReferenceUrl: '', customStyleDescriptor: '', bookId: 'book-1',
    }))
    renderApp()
    await screen.findByText('Meet your cast')
    await screen.findByRole('img', { name: 'Portrait of Fog' })
    expect(calls[0]!.url).toBe('/api/books/book-1')
    expect(calls.some(c => c.url === '/api/generate')).toBe(false)
  })
})
