import { useState } from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import VoiceInput from '../VoiceInput'
import { appendTranscript, voicePadding } from '../../lib/speechInput'
import { FakeRecognition, installFakeRecognition, uninstallFakeRecognition } from '../../test/fakeRecognition'

function Field({ label = 'Special requests', disabled = false, max }: { label?: string; disabled?: boolean; max?: number }) {
  const [value, setValue] = useState('')
  return (
    <VoiceInput kind="textarea" label={label} disabled={disabled} onTranscript={(t) => setValue(prev => appendTranscript(prev, t, max))}>
      <textarea aria-label={label} value={value} onChange={e => setValue(e.target.value)} className={voicePadding()} />
    </VoiceInput>
  )
}

describe('VoiceInput where the browser cannot recognise speech', () => {
  it('renders the field with no mic', () => {
    render(<Field />)
    expect(screen.getByRole('textbox', { name: 'Special requests' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /talk to fill in/i })).not.toBeInTheDocument()
  })
})

describe('VoiceInput with speech recognition', () => {
  beforeEach(() => installFakeRecognition())
  afterEach(() => uninstallFakeRecognition())

  it('shows a mic labelled for its field', () => {
    render(<Field />)
    const mic = screen.getByRole('button', { name: 'Talk to fill in: Special requests' })
    expect(mic).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('textbox')).toHaveClass('pr-14')
  })

  it('starts a one-shot session in the browser language', () => {
    render(<Field />)
    fireEvent.click(screen.getByRole('button', { name: /talk to fill in/i }))
    const rec = FakeRecognition.latest()
    expect(rec.started).toBe(true)
    expect(rec.continuous).toBe(false)
    expect(rec.interimResults).toBe(false)
    expect(rec.lang).toBe(navigator.language)
    expect(screen.getByRole('button', { name: /stop listening/i })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('status')).toHaveTextContent(/listening/i)
  })

  it('types what was said into the field, after what is already there', () => {
    render(<Field />)
    const box = screen.getByRole('textbox')
    fireEvent.change(box, { target: { value: 'A dragon' } })
    fireEvent.click(screen.getByRole('button', { name: /talk to fill in/i }))
    act(() => FakeRecognition.latest().say('who bakes cookies'))
    expect(box).toHaveValue('A dragon who bakes cookies')
    expect(screen.getByRole('button', { name: /talk to fill in/i })).toHaveAttribute('aria-pressed', 'false')
  })

  it('respects the field limit', () => {
    render(<Field max={10} />)
    fireEvent.click(screen.getByRole('button', { name: /talk to fill in/i }))
    act(() => FakeRecognition.latest().say('a very long ramble about dragons'))
    expect(screen.getByRole('textbox')).toHaveValue('a very lon')
  })

  it('stops when the mic is tapped again', () => {
    render(<Field />)
    fireEvent.click(screen.getByRole('button', { name: /talk to fill in/i }))
    fireEvent.click(screen.getByRole('button', { name: /stop listening/i }))
    expect(FakeRecognition.latest().stopped).toBe(true)
    expect(screen.getByRole('button', { name: /talk to fill in/i })).toBeInTheDocument()
  })

  it('explains a blocked microphone in plain words', () => {
    render(<Field />)
    fireEvent.click(screen.getByRole('button', { name: /talk to fill in/i }))
    act(() => FakeRecognition.latest().fail('not-allowed'))
    expect(screen.getByRole('status')).toHaveTextContent(/browser settings/)
  })

  it('is disabled while its field is', () => {
    render(<Field disabled />)
    expect(screen.getByRole('button', { name: /talk to fill in/i })).toBeDisabled()
  })

  it('lets only one field listen at a time', () => {
    render(<><Field label="First" /><Field label="Second" /></>)
    fireEvent.click(screen.getByRole('button', { name: 'Talk to fill in: First' }))
    const first = FakeRecognition.latest()
    fireEvent.click(screen.getByRole('button', { name: 'Talk to fill in: Second' }))
    expect(first.aborted).toBe(true)
    expect(screen.getByRole('button', { name: 'Talk to fill in: First' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'Stop listening: Second' })).toBeInTheDocument()
    expect(screen.queryByText(/didn't work/)).not.toBeInTheDocument()
  })

  it('cancels the session when the field goes away', () => {
    const { unmount } = render(<Field />)
    fireEvent.click(screen.getByRole('button', { name: /talk to fill in/i }))
    const rec = FakeRecognition.latest()
    unmount()
    expect(rec.aborted).toBe(true)
  })
})
