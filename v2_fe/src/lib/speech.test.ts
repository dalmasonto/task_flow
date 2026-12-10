import { afterEach, describe, expect, it, vi } from "vitest"

import { finalTranscript, speechRecognitionSupported, startDictation } from "./speech"

const seg = (transcript: string, isFinal = true) => Object.assign([{ transcript }], { isFinal })

describe("finalTranscript", () => {
  it("joins final segments and skips interim ones", () => {
    expect(finalTranscript([seg("hello"), seg("wor", false), seg("world")])).toBe("hello world")
  })
  it("honours fromIndex so emitted finals are not repeated", () => {
    expect(finalTranscript([seg("hello"), seg("world")], 1)).toBe("world")
    expect(finalTranscript([seg("hello")], 5)).toBe("")
  })
  it("trims and drops empties", () => {
    expect(finalTranscript([seg("  spaced  "), seg("   ")])).toBe("spaced")
  })
})

/** A fake SpeechRecognition constructor capturing the instance's handlers. */
function fakeRecognizer() {
  const instances: Array<{
    continuous: boolean
    interimResults: boolean
    lang: string
    onresult: ((e: never) => void) | null
    onerror: ((e: never) => void) | null
    onend: (() => void) | null
    start: ReturnType<typeof vi.fn>
    stop: ReturnType<typeof vi.fn>
  }> = []
  class Fake {
    continuous = false
    interimResults = false
    lang = ""
    onresult: ((e: never) => void) | null = null
    onerror: ((e: never) => void) | null = null
    onend: (() => void) | null = null
    start = vi.fn()
    stop = vi.fn(() => this.onend?.())
    constructor() {
      instances.push(this)
    }
  }
  return { Fake, instances }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("startDictation", () => {
  it("reports unsupported where there is no SpeechRecognition", () => {
    vi.stubGlobal("window", {})
    expect(speechRecognitionSupported()).toBe(false)
    expect(startDictation({ onFinalText: () => {} })).toBeNull()
  })

  it("emits each final segment once and stops cleanly", () => {
    const { Fake, instances } = fakeRecognizer()
    vi.stubGlobal("window", { SpeechRecognition: Fake })
    const heard: string[] = []
    let ended = false
    const handle = startDictation({ onFinalText: (t) => heard.push(t), onEnd: () => (ended = true) })
    expect(handle).not.toBeNull()
    const rec = instances[0]!
    expect(rec.continuous).toBe(true)
    expect(rec.interimResults).toBe(true)
    expect(rec.start).toHaveBeenCalled()

    rec.onresult?.({ resultIndex: 0, results: [seg("hel", false), seg("hello", false)] } as never)
    rec.onresult?.({ resultIndex: 1, results: [seg("hello"), seg("hello", false)] } as never)
    rec.onresult?.({ resultIndex: 1, results: [seg("hello"), seg("hello world")] } as never)
    expect(heard).toEqual(["hello world "])

    handle?.stop()
    expect(rec.stop).toHaveBeenCalled()
    expect(ended).toBe(true)
  })

  it("surfaces a denied microphone as a friendly error", () => {
    const { Fake, instances } = fakeRecognizer()
    vi.stubGlobal("window", { SpeechRecognition: Fake })
    const errors: string[] = []
    startDictation({ onFinalText: () => {}, onError: (m) => errors.push(m) })
    instances[0]!.onerror?.({ error: "not-allowed" } as never)
    expect(errors[0]).toContain("denied")
  })
})
