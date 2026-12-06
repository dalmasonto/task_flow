/// #1120: the TaskFlow mark, direction A "Lanes" (Dalmas, 2026-12-06): three
/// board columns, work flowing right, and a dot, the agent carrying a card to
/// the last lane. Colours are the theme's (`primary` tile, `primary-foreground`
/// bars), so it follows light, dark and every v3 theme. The static copies in
/// public/ (favicons, app icons, the social image) are drawn from the same
/// geometry; see docs/brand.md.
///
/// Two drawings of one mark: the full one on a 32-unit grid, and a SMALL one on
/// a 16-unit grid with whole-pixel bars and gaps, because the full drawing
/// blurs into a smudge at favicon size. `size` picks: 20 px and under is small.
import { cn } from "@/lib/utils"

export const SMALL_MARK_MAX = 20

export function TaskFlowMark({ size = 28, className, title }: { size?: number; className?: string; title?: string }) {
  const small = size <= SMALL_MARK_MAX
  return (
    <svg
      viewBox={small ? "0 0 16 16" : "0 0 32 32"}
      width={size}
      height={size}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      className={cn("shrink-0", className)}
    >
      {small ? (
        <>
          <rect width="16" height="16" rx="4" className="fill-primary" />
          <rect x="3" y="3" width="2" height="10" rx="1" className="fill-primary-foreground" />
          <rect x="7" y="3" width="2" height="7" rx="1" className="fill-primary-foreground" opacity="0.85" />
          <rect x="11" y="3" width="2" height="4" rx="1" className="fill-primary-foreground" opacity="0.7" />
          <circle cx="12" cy="11.5" r="1.75" className="fill-primary-foreground" />
        </>
      ) : (
        <>
          <rect width="32" height="32" rx="8" className="fill-primary" />
          <rect x="6.5" y="7" width="4.5" height="18" rx="2.25" className="fill-primary-foreground" />
          <rect x="13.75" y="7" width="4.5" height="12" rx="2.25" className="fill-primary-foreground" opacity="0.8" />
          <rect x="21" y="7" width="4.5" height="7" rx="2.25" className="fill-primary-foreground" opacity="0.6" />
          <circle cx="23.25" cy="21.5" r="2.75" className="fill-primary-foreground" />
        </>
      )}
    </svg>
  )
}

/// The mark and the wordmark together. The word is the app's own sans,
/// semibold, tight tracking; the mark sits at about 1.75x the text's cap height.
export function TaskFlowLogo({ size = 28, className, textClassName }: { size?: number; className?: string; textClassName?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <TaskFlowMark size={size} />
      <span className={cn("font-semibold tracking-tight text-foreground", textClassName)}>TaskFlow</span>
    </span>
  )
}
