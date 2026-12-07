import { useCallback, useEffect, useRef, useState } from 'react'
import { describeSpeechError, getSpeechRecognition, type SpeechRecognitionLike } from '../lib/speechInput'

export type SpeechInputStatus = 'idle' | 'listening'

export interface UseSpeechInputResult {
  supported: boolean
  status: SpeechInputStatus
  /** A plain-words message from the last attempt, cleared when the next one starts. */
  error: string | null
  start: () => void
  stop: () => void
}

/**
 * Only one mic listens at a time across the whole page. Starting a second field's mic
 * aborts the first, so words never land in a box the child has moved away from.
 */
let activeRecognition: SpeechRecognitionLike | null = null

/**
 * One-shot voice typing: tap, say a sentence, and it stops by itself when the speaker
 * pauses. `continuous` stays off because Safari on iOS ends continuous sessions
 * unpredictably; a single phrase per tap behaves the same everywhere.
 */
export function useSpeechInput(onTranscript: (text: string) => void): UseSpeechInputResult {
  const Ctor = getSpeechRecognition()
  const [status, setStatus] = useState<SpeechInputStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null)
  const onTranscriptRef = useRef(onTranscript)

  useEffect(() => {
    onTranscriptRef.current = onTranscript
  }, [onTranscript])

  useEffect(() => () => {
    const rec = recognitionRef.current
    if (rec) {
      rec.onresult = null
      rec.onerror = null
      rec.onend = null
      rec.abort()
      if (activeRecognition === rec) activeRecognition = null
    }
  }, [])

  const start = useCallback(() => {
    if (!Ctor) return
    if (activeRecognition) activeRecognition.abort()

    const rec = new Ctor()
    rec.lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-US'
    rec.continuous = false
    rec.interimResults = false
    rec.maxAlternatives = 1

    rec.onresult = (event) => {
      let text = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]
        if (result?.isFinal) text += result[0].transcript
      }
      if (text.trim()) onTranscriptRef.current(text)
    }
    rec.onerror = (event) => {
      setError(describeSpeechError(event.error))
    }
    rec.onend = () => {
      if (recognitionRef.current === rec) {
        recognitionRef.current = null
        setStatus('idle')
      }
      if (activeRecognition === rec) activeRecognition = null
    }

    recognitionRef.current = rec
    activeRecognition = rec
    setError(null)
    setStatus('listening')
    try {
      rec.start()
    } catch {
      // start() throws if a session is somehow already running; treat it as a failed try.
      recognitionRef.current = null
      if (activeRecognition === rec) activeRecognition = null
      setStatus('idle')
      setError(describeSpeechError('unknown'))
    }
  }, [Ctor])

  const stop = useCallback(() => {
    recognitionRef.current?.stop()
  }, [])

  return { supported: Ctor !== null, status, error, start, stop }
}
