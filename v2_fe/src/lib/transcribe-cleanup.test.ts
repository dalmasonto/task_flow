import { describe, expect, it } from "vitest"

import { cleanupTranscript } from "./transcribe-cleanup"

describe("cleanupTranscript", () => {
  it("strips filler words and collapses the gaps", () => {
    expect(cleanupTranscript("um, so the uh build finally passed")).toBe("So the build finally passed")
  })

  it("strips repeated fillers mid-sentence", () => {
    expect(cleanupTranscript("I think umm umm we should ship it")).toBe("I think we should ship it")
  })

  it("does not eat filler-shaped parts of real words", () => {
    expect(cleanupTranscript("the umbrella and the human factors")).toBe("The umbrella and the human factors")
  })

  it("removes Whisper hallucination tokens on silence", () => {
    expect(cleanupTranscript("[BLANK_AUDIO]")).toBe("")
    expect(cleanupTranscript("hello [Music] there")).toBe("Hello there")
  })

  it("fixes spacing before punctuation", () => {
    expect(cleanupTranscript("ship it , then review .")).toBe("Ship it, then review.")
  })

  it("capitalizes sentence starts", () => {
    expect(cleanupTranscript("first part. second part here")).toBe("First part. Second part here")
  })

  it("leaves clean text otherwise untouched, and empty as empty", () => {
    expect(cleanupTranscript("Already clean text.")).toBe("Already clean text.")
    expect(cleanupTranscript("   ")).toBe("")
    expect(cleanupTranscript("um uh")).toBe("")
  })
})
