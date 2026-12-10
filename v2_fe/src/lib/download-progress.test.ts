import { describe, expect, it } from "vitest"

import { createDownloadProgress } from "./download-progress"

describe("createDownloadProgress", () => {
  it("sums files and never goes backwards", () => {
    const p = createDownloadProgress()
    const seen: (number | null)[] = []
    seen.push(p.update({ file: "encoder.onnx", status: "progress", loaded: 20, total: 100 })) // 20%
    seen.push(p.update({ file: "config.json", status: "progress", loaded: 1, total: 10 })) // a new small file: 21/110
    seen.push(p.update({ file: "decoder.onnx", status: "progress", loaded: 0, total: 90 })) // big new file joins: would be 10.5%
    seen.push(p.update({ file: "encoder.onnx", status: "progress", loaded: 100, total: 100 }))
    seen.push(p.update({ file: "config.json", status: "done" }))
    seen.push(p.update({ file: "decoder.onnx", status: "done" }))
    const nums = seen.map((n) => n ?? 0)
    for (let i = 1; i < nums.length; i++) expect(nums[i]).toBeGreaterThanOrEqual(nums[i - 1])
    expect(nums.at(-1)).toBe(100)
  })
  it("says nothing until a size is known", () => {
    expect(createDownloadProgress().update({ file: "x", status: "initiate" })).toBeNull()
  })
})
