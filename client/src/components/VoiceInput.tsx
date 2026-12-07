import type { ReactNode } from 'react'
import { Mic, Square } from 'lucide-react'
import { useSpeechInput } from '../hooks/useSpeechInput'

interface VoiceInputProps {
  /** The field itself. Give it `voicePadding()` from `lib/speechInput` in its className. */
  children: ReactNode
  /** Receives the words that were said; append them to the field's value. */
  onTranscript: (text: string) => void
  /** Textareas get the mic in the top-right corner (clear of a resize handle); inputs get it centred. */
  kind: 'textarea' | 'input'
  /** What the field is for, read out with the mic's label ("Talk to fill in: Your feedback"). */
  label: string
  disabled?: boolean
  /** Layout classes for the wrapper, e.g. `flex-1` inside a flex row. */
  className?: string
}

/**
 * Wraps a text field and overlays a mic button that types what the speaker says.
 * Where the browser cannot recognise speech (Firefox), it renders the field alone.
 */
export default function VoiceInput({ children, onTranscript, kind, label, disabled, className = '' }: VoiceInputProps) {
  const { supported, status, error, start, stop } = useSpeechInput(onTranscript)

  if (!supported) return <div className={className}>{children}</div>

  const listening = status === 'listening'
  const position = kind === 'textarea' ? 'top-1 right-1' : 'top-1/2 right-1 -translate-y-1/2'

  return (
    <div className={className}>
      <div className="relative">
        {children}
        <button
          type="button"
          onClick={listening ? stop : start}
          disabled={disabled && !listening}
          aria-pressed={listening}
          aria-label={listening ? `Stop listening: ${label}` : `Talk to fill in: ${label}`}
          title={listening ? 'Stop listening' : 'Talk instead of typing'}
          className={`absolute ${position} inline-flex items-center justify-center min-w-11 min-h-11 rounded-full border-none cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-purple-500 dark:focus-visible:outline-purple-400 disabled:opacity-40 disabled:cursor-not-allowed ${
            listening
              ? 'bg-red-500 dark:bg-red-500 text-white dark:text-white animate-pulse'
              : 'bg-transparent dark:bg-transparent text-purple-500 dark:text-purple-300 hover:bg-purple-50 dark:hover:bg-gray-600'
          }`}
        >
          {listening ? <Square size={16} fill="currentColor" /> : <Mic size={20} />}
        </button>
      </div>
      <p role="status" aria-live="polite" className={error || listening ? 'mt-1 text-xs text-gray-600 dark:text-gray-300' : 'sr-only'}>
        {error ?? (listening ? 'Listening… say what you want, then pause.' : '')}
      </p>
    </div>
  )
}
