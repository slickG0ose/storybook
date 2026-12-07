import { describe, it, expect, afterEach } from 'vitest'
import { appendTranscript, describeSpeechError, getSpeechRecognition, speechInputSupported, voicePadding } from '../speechInput'
import { FakeRecognition, installFakeRecognition, uninstallFakeRecognition } from '../../test/fakeRecognition'

describe('appendTranscript', () => {
  it('fills an empty field with what was said', () => {
    expect(appendTranscript('', '  a dragon who bakes  ')).toBe('a dragon who bakes')
  })

  it('adds a single space after existing text', () => {
    expect(appendTranscript('A dragon', 'who bakes')).toBe('A dragon who bakes')
  })

  it('does not double a trailing space', () => {
    expect(appendTranscript('A dragon ', 'who bakes')).toBe('A dragon who bakes')
  })

  it('leaves the field alone when nothing was said', () => {
    expect(appendTranscript('A dragon', '   ')).toBe('A dragon')
  })

  it('cuts to the field limit', () => {
    expect(appendTranscript('abc', 'defgh', 6)).toBe('abc de')
  })
})

describe('describeSpeechError', () => {
  it('stays quiet on aborted, which is our own cancel', () => {
    expect(describeSpeechError('aborted')).toBeNull()
  })

  it.each(['not-allowed', 'service-not-allowed'])('points %s at browser settings', (code) => {
    expect(describeSpeechError(code)).toMatch(/browser settings/)
  })

  it('has a friendly fallback for unknown codes', () => {
    expect(describeSpeechError('bad-grammar')).toMatch(/type instead/)
  })
})

describe('support detection', () => {
  afterEach(() => uninstallFakeRecognition())

  it('is unsupported where the browser has no recogniser (jsdom, Firefox)', () => {
    expect(getSpeechRecognition()).toBeNull()
    expect(speechInputSupported()).toBe(false)
    expect(voicePadding()).toBe('')
  })

  it('finds the webkit-prefixed constructor (Chrome, Safari)', () => {
    installFakeRecognition()
    expect(getSpeechRecognition()).toBe(FakeRecognition)
    expect(voicePadding()).toBe('pr-14')
  })
})
