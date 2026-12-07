import type { SpeechRecognitionLike, SpeechRecognitionResultEventLike } from '../lib/speechInput'

/**
 * A fake `webkitSpeechRecognition` for unit tests. jsdom has none, so without this every
 * mic is hidden and no voice-typing assertion could run. Tests drive it by hand: `say()`
 * delivers a final result and ends the session, `fail()` fires an error then ends.
 */
export class FakeRecognition implements SpeechRecognitionLike {
  static instances: FakeRecognition[] = []

  lang = ''
  continuous = true
  interimResults = true
  maxAlternatives = 0
  onresult: ((event: SpeechRecognitionResultEventLike) => void) | null = null
  onerror: ((event: { error: string }) => void) | null = null
  onend: (() => void) | null = null
  started = false
  stopped = false
  aborted = false

  constructor() {
    FakeRecognition.instances.push(this)
  }

  start(): void {
    this.started = true
  }

  stop(): void {
    this.stopped = true
    this.onend?.()
  }

  abort(): void {
    this.aborted = true
    this.onerror?.({ error: 'aborted' })
    this.onend?.()
  }

  say(transcript: string): void {
    this.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript } }] })
    this.onend?.()
  }

  fail(error: string): void {
    this.onerror?.({ error })
    this.onend?.()
  }

  static latest(): FakeRecognition {
    const last = FakeRecognition.instances.at(-1)
    if (!last) throw new Error('no recognition session was started')
    return last
  }
}

export function installFakeRecognition(): void {
  FakeRecognition.instances = []
  Object.defineProperty(window, 'webkitSpeechRecognition', {
    configurable: true,
    writable: true,
    value: FakeRecognition,
  })
}

export function uninstallFakeRecognition(): void {
  delete (window as unknown as Record<string, unknown>).webkitSpeechRecognition
  FakeRecognition.instances = []
}
