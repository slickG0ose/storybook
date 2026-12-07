// Voice typing for text boxes, on the browser's own speech recognition.
//
// This is the Web Speech API's recognition half (the read-aloud player uses the synthesis
// half). It costs nothing and needs no server route: Chrome sends the audio to Google's
// recogniser, Safari (macOS 14.1+, iOS/iPadOS 14.5+) to Apple's. Firefox ships it off by
// default, so there the mic is simply not rendered. Every lookup goes through
// `getSpeechRecognition()` so tests can install a fake on `window`.

/** The slice of `SpeechRecognition` we use. TypeScript's DOM lib does not ship it. */
export interface SpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  onresult: ((event: SpeechRecognitionResultEventLike) => void) | null
  onerror: ((event: { error: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

export interface SpeechRecognitionResultEventLike {
  resultIndex: number
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>
}

export type SpeechRecognitionCtor = new () => SpeechRecognitionLike

/** The constructor, prefixed or not, or null where the browser has none. */
export function getSpeechRecognition(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null
}

/** Call inside the component body, not at module scope, so tests can stub `window`. */
export function speechInputSupported(): boolean {
  return getSpeechRecognition() !== null
}

/**
 * Right padding a field needs so typed text never runs under the mic. Empty where the
 * browser has no speech recognition, because there the mic is not rendered.
 */
export function voicePadding(): string {
  return speechInputSupported() ? 'pr-14' : ''
}

/**
 * Adds what was said to what is already typed: a space between them, never a double
 * space, and cut to the field's `maxLength` so a long ramble can't overflow the limit
 * the textbox itself would have enforced.
 */
export function appendTranscript(current: string, spoken: string, maxLength?: number): string {
  const words = spoken.trim()
  if (!words) return current
  const joined = current.length === 0 || /\s$/.test(current) ? current + words : `${current} ${words}`
  return maxLength !== undefined ? joined.slice(0, maxLength) : joined
}

/** Plain-words messages for the recogniser's error codes; null means stay quiet. */
export function describeSpeechError(code: string): string | null {
  switch (code) {
    case 'aborted':
      return null
    case 'not-allowed':
    case 'service-not-allowed':
      return 'The microphone is turned off for this site. Allow it in your browser settings, or type instead.'
    case 'no-speech':
      return "I didn't hear anything. Tap the mic and try again."
    case 'audio-capture':
      return "No microphone was found. You can type instead."
    case 'network':
      return 'Voice typing needs an internet connection. You can type instead.'
    default:
      return "Voice typing didn't work this time. You can type instead."
  }
}
