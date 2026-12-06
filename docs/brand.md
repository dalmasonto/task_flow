# TaskFlow brand mark

Direction A, "Lanes" (#1120, chosen by Dalmas on 2026-12-06): three board columns
with work flowing right, and a dot, an agent carrying a card to the last lane.
A board, plus agents working on it.

## In the app

Use the component; don't copy the SVG:

```tsx
import { TaskFlowMark, TaskFlowLogo } from "@/components/brand/taskflow-mark"

<TaskFlowMark size={28} />          // the mark alone
<TaskFlowLogo size={28} />          // mark + "TaskFlow"
```

`BrandMark` in `v3/marketing/public-chrome.tsx` (public nav, auth, onboarding)
already uses it. The colours are the theme's: a `primary` tile with
`primary-foreground` lanes. The mark follows light, dark and every v3 theme on
its own.

## Two drawings, one mark

- **Full** (32-unit grid): 24 px and up. The lanes fade (100%, 80%, 60%) as the
  work moves right.
- **Small** (16-unit grid, whole-pixel lanes and gaps): 20 px and under, where the
  full drawing blurs. `TaskFlowMark` switches at `SMALL_MARK_MAX` (20 px).

## Rules

- **Minimum size:** 16 px (the small drawing). Never below.
- **Clear space:** at least a quarter of the mark's width on every side; nothing
  inside that.
- **Lockup:** the mark, then "TaskFlow" in Geist semibold with slightly tight
  tracking. The gap is about a third of the mark's width. The word is never
  set without the mark beside it in the product chrome.
- **Colour:** the tile is always the primary colour, with the lanes and dot in
  its foreground. On a photo or a busy background, use the one-colour mark.
- **Don't:** rotate it, add a stroke or shadow, recolour the lanes separately,
  add a fourth lane, or put the dot anywhere but the last lane.

## Files (v2_fe/public)

| File | What |
| --- | --- |
| `favicon.svg` | Small drawing; switches to the dark palette under `prefers-color-scheme: dark` |
| `favicon.ico` | 16, 32 and 48 px in one file, for older browsers |
| `favicon-16.png`, `favicon-32.png` | PNG favicons |
| `apple-touch-icon.png` | 180 px, full square (iOS rounds it) |
| `icon-192.png`, `icon-512.png` | App icons, listed in `manifest.webmanifest` |
| `og.png` | 1200x630 social card: mark, name, one-line description |
| `brand/mark.svg`, `brand/mark-dark.svg` | The full mark, light and dark palette |
| `brand/mark-mono.svg` | One colour (`currentColor`), lanes cut out of the tile |
| `brand/lockup.svg` | Mark + wordmark |

Static files can't read CSS variables, so they carry v3's primary converted
from oklch: light `#1c69e3` tile with `#f8fafd` lanes; dark `#5598f9` with
`#060d1a`. If the primary token changes, re-render them (the PNGs were drawn
in headless Chrome from the same geometry, with Geist for the card).

`og:image` is the relative `/og.png`. Some link previewers need an absolute
URL, so a deployment with a fixed host can set it in `index.html`.
