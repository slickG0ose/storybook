import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { PER_IMAGE_COST_USD, portraitStepCostNote } from '../../lib/cost'
import { AUTH_EXPIRED_EVENT } from '../../lib/authFetch'
import { AGE_RANGES } from '../../lib/ageRanges'
import { CREATE_DRAFT_KEY } from '../../lib/createDraft'
import { FakeRecognition, installFakeRecognition, uninstallFakeRecognition } from '../../test/fakeRecognition'
import CreateBook, {
  modePictureCount,
  modeCostEstimate,
  picturesLabel,
  pictureCostNote,
  laterClickCostNote,
} from '../CreateBook'

vi.mock('../../context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User', token: 'test-token', role: 'user' as const },
    loading: false,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
  }),
}))

// The wizard persists a draft to sessionStorage; start every test from a clean slate.
beforeEach(() => sessionStorage.clear())

describe('CreateBook — cost copy', () => {
  it('quick mode paints no pictures', () => {
    expect(modePictureCount('quick', 5, 2)).toBe(0)
    expect(picturesLabel(0)).toBe('No pictures')
  })

  it('cover mode paints one portrait per required character plus the cover', () => {
    expect(modePictureCount('cover', 5)).toBe(1)
    expect(modePictureCount('cover', 5, 2)).toBe(3)
    expect(picturesLabel(1)).toBe('1 picture')
  })

  it('full mode count scales with pageCount (portraits + cover + every page)', () => {
    expect(modePictureCount('full', 5)).toBe(6)
    expect(modePictureCount('full', 10, 2)).toBe(13)
    expect(modePictureCount('full', 8) - modePictureCount('full', 7)).toBe(1)
  })

  it('cost estimate is derived from the per-image constant', () => {
    expect(modeCostEstimate(6)).toBe(`about $${(6 * PER_IMAGE_COST_USD).toFixed(2)}`)
    const a = parseFloat(modeCostEstimate(7).match(/\$([\d.]+)/)![1]!)
    const b = parseFloat(modeCostEstimate(8).match(/\$([\d.]+)/)![1]!)
    expect(b - a).toBeCloseTo(PER_IMAGE_COST_USD, 5)
  })

  it('cost note quotes the estimate when commerce is on', () => {
    expect(pictureCostNote(true, 3)).toContain(`3 pictures, about $${(3 * PER_IMAGE_COST_USD).toFixed(2)}`)
    expect(pictureCostNote(true, 0)).toContain('no pictures')
  })

  it('cost note has no dollar figure in the tester build and says testers do not pay', () => {
    const note = pictureCostNote(false, 8)
    expect(note).not.toMatch(/\$/)
    expect(note).toMatch(/few cents/)
    expect(note).toMatch(/on us/)
  })

  it('later-click note quotes the per-image constant', () => {
    expect(laterClickCostNote()).toContain(`~$${PER_IMAGE_COST_USD.toFixed(2)}`)
  })

  it('portrait-step note scales with required-character count from the per-image constant', () => {
    // 1 required character -> 1 * PER_IMAGE_COST_USD; 3 required -> 3 * ...
    expect(portraitStepCostNote(1)).toContain(`~$${(1 * PER_IMAGE_COST_USD).toFixed(2)} to generate`)
    expect(portraitStepCostNote(3)).toContain(`~$${(3 * PER_IMAGE_COST_USD).toFixed(2)} to generate`)

    // The total figure is derived from the constant, not a literal: bumping the
    // required count by 1 adds exactly one PER_IMAGE_COST_USD.
    const a = parseFloat(portraitStepCostNote(2).match(/~\$([\d.]+) to generate/)![1]!)
    const b = parseFloat(portraitStepCostNote(3).match(/~\$([\d.]+) to generate/)![1]!)
    expect(b - a).toBeCloseTo(PER_IMAGE_COST_USD, 5)

    // Regenerate price is the single per-image constant, not a second figure.
    expect(portraitStepCostNote(2)).toContain(`Each regenerate is ~$${PER_IMAGE_COST_USD.toFixed(2)}`)
  })
})

// Step 2 (Cast & Age) is where the age picker lives. Getting there is: pick a
// theme on step 1, hit Next.
const renderAtStepTwo = (): void => {
  render(
    <MemoryRouter>
      <CreateBook />
    </MemoryRouter>,
  )
  fireEvent.click(screen.getByRole('button', { name: /Adventure/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
}

// The age buttons are the only ones on this step labelled "Ages <range>".
const ageButtons = (): HTMLElement[] => screen.getAllByRole('button', { name: /^Ages / })

describe('CreateBook — age range picker', () => {
  it('renders exactly one button per canonical AGE_RANGES entry', () => {
    renderAtStepTwo()

    // Iterating the imported constant is the point: re-typing the literals here
    // would let the client and server vocabularies diverge without failing a
    // test, which is the drift this exists to catch (#172).
    expect(ageButtons()).toHaveLength(AGE_RANGES.length)
    for (const range of AGE_RANGES) {
      expect(screen.getByRole('button', { name: `Ages ${range}` })).toBeInTheDocument()
    }
  })

  it('renders no button for the retired 2-4 / 6-10 vocabulary', () => {
    renderAtStepTwo()

    for (const retired of ['2-4', '6-10']) {
      expect(screen.queryByRole('button', { name: `Ages ${retired}` })).not.toBeInTheDocument()
      expect(AGE_RANGES).not.toContain(retired)
    }
  })

  it('selects an age on click and lets step 2 advance', () => {
    renderAtStepTwo()

    fireEvent.change(screen.getByPlaceholderText('Name (e.g., Luna)'), {
      target: { value: 'Luna' },
    })

    // A named primary character alone is not enough — an age range is required
    // to leave step 2.
    const next = screen.getByRole('button', { name: 'Next' })
    expect(next).toBeDisabled()

    const chosen = AGE_RANGES[0]!
    const chosenButton = screen.getByRole('button', { name: `Ages ${chosen}` })
    fireEvent.click(chosenButton)

    // Selected state is the purple fill; unselected chips keep the gray surface.
    expect(chosenButton.className).toContain('bg-purple-500')
    expect(
      screen.getByRole('button', { name: `Ages ${AGE_RANGES[1]!}` }).className,
    ).not.toContain('bg-purple-500')

    expect(next).toBeEnabled()
    fireEvent.click(next)
    expect(screen.getByText('Any Special Requests?')).toBeInTheDocument()
  })
})

describe('CreateBook — expired session (401)', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('dispatches the auth-expired event when generate returns 401 and does not throw', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: 'Session expired' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onExpired = vi.fn()
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired)
    try {
      renderAtStepTwo()
      fireEvent.change(screen.getByPlaceholderText('Name (e.g., Luna)'), { target: { value: 'Luna' } })
      fireEvent.click(screen.getByRole('button', { name: `Ages ${AGE_RANGES[0]!}` }))
      fireEvent.click(screen.getByRole('button', { name: 'Next' }))
      fireEvent.click(screen.getByRole('button', { name: /Generate My Story/ }))

      await waitFor(() => expect(onExpired).toHaveBeenCalledTimes(1))
      expect(fetchSpy).toHaveBeenCalledWith('/api/generate', expect.objectContaining({ method: 'POST' }))
      expect((onExpired.mock.calls[0]![0] as CustomEvent).detail).toEqual({ token: 'test-token' })
    } finally {
      window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired)
    }
  })
})

describe('CreateBook — draft kept across the sign-in bounce', () => {
  const stored = (over: Record<string, unknown> = {}) => ({
    v: 1,
    step: 2,
    theme: 'adventure',
    customTheme: '',
    stylePreset: 'storybook',
    cast: [{ role: 'primary', name: 'Mira', descriptor: '' }],
    ageRange: AGE_RANGES[1]!,
    additionalDetails: '',
    previewMode: 'quick',
    pageCount: 5,
    styleReferenceUrl: '',
    customStyleDescriptor: '',
    ...over,
  })

  beforeEach(() => sessionStorage.clear())
  afterEach(() => vi.restoreAllMocks())

  it('writes the filled-in fields to sessionStorage', () => {
    renderAtStepTwo()
    fireEvent.change(screen.getByPlaceholderText('Name (e.g., Luna)'), { target: { value: 'Luna' } })
    fireEvent.click(screen.getByRole('button', { name: `Ages ${AGE_RANGES[0]!}` }))
    const saved = JSON.parse(sessionStorage.getItem(CREATE_DRAFT_KEY) ?? 'null')
    expect(saved).toMatchObject({ v: 1, step: 2, theme: 'adventure', ageRange: AGE_RANGES[0]! })
    expect(saved.cast[0]).toMatchObject({ role: 'primary', name: 'Luna' })
  })

  it('restores step, theme, character name and age range from a stored draft', () => {
    sessionStorage.setItem(CREATE_DRAFT_KEY, JSON.stringify(stored()))
    render(<MemoryRouter><CreateBook /></MemoryRouter>)
    expect(screen.getByPlaceholderText('Name (e.g., Luna)')).toHaveValue('Mira')
    expect(screen.getByRole('button', { name: `Ages ${AGE_RANGES[1]!}` }).className).not.toBe(
      screen.getByRole('button', { name: `Ages ${AGE_RANGES[0]!}` }).className,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('button', { name: /Adventure/ })).toBeInTheDocument()
  })

  it('ignores a draft whose cast has no primary character', () => {
    sessionStorage.setItem(CREATE_DRAFT_KEY, JSON.stringify(stored({ cast: [{ role: 'supporting', name: 'Mira' }] })))
    render(<MemoryRouter><CreateBook /></MemoryRouter>)
    expect(screen.queryByPlaceholderText('Name (e.g., Luna)')).toBeNull()
    expect(screen.getByRole('button', { name: /Adventure/ })).toBeInTheDocument()
  })

  it('clears the draft after a successful generate', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 'book-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    )
    renderAtStepTwo()
    fireEvent.change(screen.getByPlaceholderText('Name (e.g., Luna)'), { target: { value: 'Luna' } })
    fireEvent.click(screen.getByRole('button', { name: `Ages ${AGE_RANGES[0]!}` }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(sessionStorage.getItem(CREATE_DRAFT_KEY)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Generate My Story/ }))
    await waitFor(() => expect(sessionStorage.getItem(CREATE_DRAFT_KEY)).toBeNull())
  })
})

describe('CreateBook — style reference preview fallback', () => {
  it('shows "Style picture attached" instead of a broken image when the preview fails to load', () => {
    sessionStorage.setItem(
      CREATE_DRAFT_KEY,
      JSON.stringify({
        v: 1,
        step: 1,
        theme: 'adventure',
        customTheme: '',
        stylePreset: 'storybook',
        cast: [{ role: 'primary', name: 'Mira', descriptor: '' }],
        ageRange: '',
        additionalDetails: '',
        previewMode: 'quick',
        pageCount: 5,
        styleReferenceUrl: '/uploads/style-refs/gone.jpg?e=1&s=expired',
        customStyleDescriptor: '',
      }),
    )
    render(<MemoryRouter><CreateBook /></MemoryRouter>)
    const img = screen.getByRole('img', { name: 'Style reference' })
    expect(screen.queryByText('Style picture attached')).toBeNull()

    fireEvent.error(img)

    expect(screen.getByText('Style picture attached')).toBeInTheDocument()
    expect(screen.queryByRole('img', { name: 'Style reference' })).toBeNull()
    // Dark-mode parity for the one new visible element.
    expect(screen.getByText('Style picture attached').className).toMatch(/text-gray-600/)
    expect(screen.getByText('Style picture attached').className).toMatch(/dark:text-gray-300/)
  })
})

describe('CreateBook — voice typing', () => {
  beforeEach(() => installFakeRecognition())
  afterEach(() => uninstallFakeRecognition())

  it('puts a mic on the character name and description, and types the spoken name', () => {
    renderAtStepTwo()

    expect(screen.getByRole('button', { name: 'Talk to fill in: Primary character description' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Talk to fill in: Primary character name' }))
    act(() => FakeRecognition.latest().say('Luna'))

    expect(screen.getByPlaceholderText('Name (e.g., Luna)')).toHaveValue('Luna')
  })

  it('types spoken special requests on step 3', () => {
    renderAtStepTwo()
    fireEvent.change(screen.getByPlaceholderText('Name (e.g., Luna)'), { target: { value: 'Luna' } })
    fireEvent.click(screen.getByRole('button', { name: `Ages ${AGE_RANGES[0]!}` }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    fireEvent.click(screen.getByRole('button', { name: 'Talk to fill in: Special requests' }))
    act(() => FakeRecognition.latest().say('a lesson about sharing'))

    expect(screen.getByRole('textbox', { name: 'Special requests' })).toHaveValue('a lesson about sharing')
  })
})

// Step 3 picture choice: no price on any tile; the one cost line depends on the commerce flag.
const renderAtStepThree = (): void => {
  renderAtStepTwo()
  fireEvent.change(screen.getByPlaceholderText('Name (e.g., Luna)'), { target: { value: 'Luna' } })
  fireEvent.click(screen.getByRole('button', { name: `Ages ${AGE_RANGES[0]!}` }))
  fireEvent.click(screen.getByRole('button', { name: 'Next' }))
}

describe('CreateBook — picture choice', () => {
  it('shows three choices with picture counts and no price on any tile', () => {
    renderAtStepThree()
    const choices = screen.getAllByRole('button', { name: /Just the words|Cover picture|Every page/ })
    expect(choices).toHaveLength(3)
    for (const choice of choices) expect(choice.textContent).not.toMatch(/\$/)
    // One portrait (Luna) + cover; one portrait + cover + 5 pages.
    expect(screen.getByRole('button', { name: /Cover picture/ }).textContent).toContain('2 pictures')
    expect(screen.getByRole('button', { name: /Every page/ }).textContent).toContain('7 pictures')
  })

  it('marks the chosen tile as pressed', () => {
    renderAtStepThree()
    const cover = screen.getByRole('button', { name: /Cover picture/ })
    expect(cover).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(cover)
    expect(cover).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Just the words/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('cost line gives the estimate for the chosen tile when commerce is on', () => {
    renderAtStepThree()
    fireEvent.click(screen.getByRole('button', { name: /Every page/ }))
    expect(screen.getByTestId('picture-cost-note').textContent).toContain(
      `7 pictures, about $${(7 * PER_IMAGE_COST_USD).toFixed(2)}`,
    )
  })

  describe('with commerce off (tester build)', () => {
    beforeEach(() => vi.stubEnv('VITE_COMMERCE_ENABLED', 'false'))
    afterEach(() => vi.unstubAllEnvs())

    it('says pictures cost a little and that testers do not pay, with no dollar figure', () => {
      renderAtStepThree()
      fireEvent.click(screen.getByRole('button', { name: /Every page/ }))
      const note = screen.getByTestId('picture-cost-note').textContent ?? ''
      expect(note).toMatch(/few cents/)
      expect(note).toMatch(/on us/)
      expect(note).not.toMatch(/\$/)
    })
  })
})
