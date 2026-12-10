import { describe, expect, it } from "vitest"

import { parseAnsi, stripAnsi } from "./ansi"

const E = "\x1b"

describe("parseAnsi", () => {
  it("passes plain text through as one unstyled span", () => {
    expect(parseAnsi("hello\nworld")).toEqual([{ text: "hello\nworld" }])
  })

  it("colours text and resets on 0", () => {
    expect(parseAnsi(`${E}[31mred${E}[0mplain`)).toEqual([
      { text: "red", fg: "#cd3131" },
      { text: "plain" },
    ])
  })

  it("applies attributes and clears them individually", () => {
    expect(parseAnsi(`${E}[1;3;4mbiu${E}[23mnoitalic${E}[24mplain`)).toEqual([
      { text: "biu", bold: true, italic: true, underline: true },
      { text: "noitalic", bold: true, underline: true },
      { text: "plain", bold: true },
    ])
  })

  it("clears bold+dim on 22 and dim on its own", () => {
    expect(parseAnsi(`${E}[1;2mbd${E}[22mp`)).toEqual([
      { text: "bd", bold: true, dim: true },
      { text: "p" },
    ])
  })

  it("bright palette colours for 90s/100s", () => {
    expect(parseAnsi(`${E}[92;103mx`)).toEqual([{ text: "x", fg: "#23d18b", bg: "#f5f543" }])
  })

  it("256-colour foreground and background", () => {
    const spans = parseAnsi(`${E}[38;5;196;48;5;240mx`)
    expect(spans).toEqual([{ text: "x", fg: "rgb(255, 0, 0)", bg: "rgb(88, 88, 88)" }])
  })

  it("truecolor foreground, and parsing continues after it", () => {
    expect(parseAnsi(`${E}[38;2;255;0;128;1mx`)).toEqual([
      { text: "x", fg: "rgb(255, 0, 128)", bold: true },
    ])
  })

  it("default colours (39/49) clear fg/bg only", () => {
    expect(parseAnsi(`${E}[31;42mab${E}[39m`)).toEqual([
      { text: "ab", fg: "#cd3131", bg: "#0dbc79" },
    ])
    expect(parseAnsi(`${E}[31mab${E}[39mc`)).toEqual([
      { text: "ab", fg: "#cd3131" },
      { text: "c" },
    ])
  })

  it("drops non-SGR cursor/erase sequences without splitting text", () => {
    expect(parseAnsi(`ab${E}[2A${E}[Kcd`)).toEqual([{ text: "abcd" }])
  })

  it("never renders OSC hyperlinks — the URL is consumed, only the label shows", () => {
    const osc = `${E}]8;;https://example.com${E}\\label${E}]8;;${E}\\`
    expect(parseAnsi(osc)).toEqual([{ text: "label" }])
  })

  it("drops an unterminated trailing escape (frame cut mid-sequence)", () => {
    expect(parseAnsi(`ok${E}[31`)).toEqual([{ text: "ok" }])
    expect(parseAnsi(`ok${E}`)).toEqual([{ text: "ok" }])
  })

  it("backspace overwrites like a terminal", () => {
    expect(parseAnsi("ab\bc")).toEqual([{ text: "ac" }])
  })

  it("reverse video swaps fg/bg", () => {
    expect(parseAnsi(`${E}[31;47m${E}[7mx`)).toEqual([{ text: "x", fg: "#e5e5e5", bg: "#cd3131" }])
  })
})

describe("stripAnsi", () => {
  it("returns just the visible text", () => {
    expect(stripAnsi(`${E}[1m$ ls${E}[0m\nfile.txt`)).toBe("$ ls\nfile.txt")
  })
})
