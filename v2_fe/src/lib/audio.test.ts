import { describe, expect, it } from "vitest"

import { mixToMono, resampleTo16k } from "./audio"

describe("mixToMono", () => {
  it("averages channels", () => {
    const out = mixToMono([new Float32Array([1, 0.5]), new Float32Array([0, 0.5])])
    expect(Array.from(out)).toEqual([0.5, 0.5])
  })

  it("pads a shorter channel with silence", () => {
    const out = mixToMono([new Float32Array([1, 1, 1]), new Float32Array([1])])
    expect(Array.from(out)).toEqual([1, 0.5, 0.5])
  })

  it("no channels is empty", () => {
    expect(mixToMono([])).toEqual(new Float32Array(0))
  })
})

describe("resampleTo16k", () => {
  it("passes 16 kHz through untouched", () => {
    const samples = new Float32Array([0.1, 0.2])
    expect(resampleTo16k(samples, 16000)).toBe(samples)
  })

  it("downsamples 32 kHz by picking alternate samples", () => {
    const out = resampleTo16k(new Float32Array([0, 0.9, 0.2, 0.9, 0.4]), 32000)
    expect(out.length).toBe(2)
    expect(out[0]).toBeCloseTo(0)
    expect(out[1]).toBeCloseTo(0.2)
  })

  it("upsamples 8 kHz with interpolation between samples", () => {
    const out = resampleTo16k(new Float32Array([0, 1]), 8000)
    expect(out.length).toBe(4)
    expect(out[1]).toBeCloseTo(0.5)
    expect(out[3]).toBeCloseTo(1)
  })

  it("empty stays empty", () => {
    expect(resampleTo16k(new Float32Array(0), 48000).length).toBe(0)
  })
})
