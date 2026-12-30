/// #TSK1084: Bordered square-cornered blueprint grid primitives and zero-JS
/// inline SVG product animations. All colours derive from theme CSS variables
/// (no raw palette), and every animation respects `prefers-reduced-motion`.
import type { ReactNode } from "react"

import { cn } from "@/lib/utils"

/// Hairline `+` mark placed at a grid intersection.
export function Crosshair({ className }: { className?: string }) {
  return (
    <span aria-hidden className={cn("pointer-events-none absolute size-3 select-none", className)}>
      <span className="absolute left-1/2 top-0 h-full w-px -translate-x-1/2 bg-border" />
      <span className="absolute left-0 top-1/2 h-px w-full -translate-y-1/2 bg-border" />
    </span>
  )
}

/// Edge-to-edge section band with a framed `max-w-6xl` cell and corner crosshairs.
export function BlueprintBand({
  children,
  className,
  innerClassName,
  muted,
  ariaLabel,
  ariaLabelledBy,
}: {
  children: ReactNode
  className?: string
  innerClassName?: string
  muted?: boolean
  ariaLabel?: string
  ariaLabelledBy?: string
}) {
  return (
    <section
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={cn("border-b border-border", muted && "bg-muted/30", className)}
    >
      <div className={cn("relative mx-auto w-full max-w-6xl border-x border-border", innerClassName)}>
        <Crosshair className="-left-1.5 -top-1.5" />
        <Crosshair className="-right-1.5 -top-1.5" />
        {children}
      </div>
    </section>
  )
}

/// Hero animation: Calendar fires -> Agent wakes -> Task card moves across
/// columns (Claim -> Build -> Review -> Done) with messages exchanging.
export function HeroOrchestrationSvg() {
  return (
    <div className="w-full bg-card">
      <svg
        viewBox="0 0 640 330"
        className="block h-auto w-full text-foreground"
        role="img"
        aria-label="Animated diagram showing a calendar event waking an agent, moving a task card across Claim, Build, Review, and Done columns with human approval"
      >
        <style>{`
          .bp-dash { stroke-dasharray: 4 4; animation: bp-flow 1.8s linear infinite; }
          .bp-card { animation: bp-move 8s ease-in-out infinite; }
          .bp-pulse { animation: bp-dot 2s ease-in-out infinite; transform-origin: center; }
          .bp-msg-a { animation: bp-fade-a 8s ease-in-out infinite; }
          .bp-msg-b { animation: bp-fade-b 8s ease-in-out infinite; }
          @keyframes bp-flow { to { stroke-dashoffset: -16; } }
          @keyframes bp-move {
            0%, 10% { transform: translateX(0px); }
            28%, 40% { transform: translateX(154px); }
            58%, 72% { transform: translateX(308px); }
            88%, 100% { transform: translateX(462px); }
          }
          @keyframes bp-dot { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
          @keyframes bp-fade-a { 0%, 15% { opacity: 1; } 45%, 80% { opacity: 0.45; } 100% { opacity: 1; } }
          @keyframes bp-fade-b { 0%, 40% { opacity: 0.35; } 55%, 90% { opacity: 1; } 100% { opacity: 0.35; } }
          @media (prefers-reduced-motion: reduce) {
            .bp-dash, .bp-card, .bp-pulse, .bp-msg-a, .bp-msg-b { animation: none !important; }
            .bp-card { transform: translateX(308px); }
            .bp-msg-a, .bp-msg-b { opacity: 1; }
          }
        `}</style>

        {/* Top status strip */}
        <rect x="0" y="0" width="640" height="40" fill="var(--muted)" fillOpacity="0.45" />
        <line x1="0" y1="40" x2="640" y2="40" stroke="var(--border)" strokeWidth="1" />
        <circle cx="20" cy="20" r="4" fill="var(--running)" className="bp-pulse" />
        <text x="34" y="24" fontSize="11" fontFamily="var(--font-mono, monospace)" fill="var(--muted-foreground)">
          09:00 UTC · CALENDAR SLOT FIRED → AGENT WOKE
        </text>
        <text x="620" y="24" textAnchor="end" fontSize="11" fontFamily="var(--font-mono, monospace)" fill="var(--foreground)">
          #TSK1639
        </text>

        {/* Column headers & vertical blueprint hairlines */}
        {["CLAIM", "BUILD", "REVIEW", "DONE"].map((label, i) => {
          const x = 16 + i * 154
          return (
            <g key={label}>
              <rect x={x} y="56" width="144" height="176" fill="var(--background)" stroke="var(--border)" strokeWidth="1" />
              <line x1={x} y1="84" x2={x + 144} y2="84" stroke="var(--border)" strokeWidth="1" />
              <text x={x + 12} y="74" fontSize="10" fontWeight="600" letterSpacing="1" fontFamily="var(--font-mono, monospace)" fill="var(--muted-foreground)">
                0{i + 1} · {label}
              </text>
              {i < 3 ? (
                <line x1={x + 144} y1="144" x2={x + 154} y2="144" stroke="var(--border)" strokeWidth="1" className="bp-dash" />
              ) : null}
            </g>
          )
        })}

        {/* Animated task card moving across columns */}
        <g className="bp-card">
          <rect x="26" y="100" width="124" height="72" fill="var(--card)" stroke="var(--primary)" strokeWidth="1.5" />
          <rect x="26" y="100" width="124" height="4" fill="var(--primary)" />
          <text x="36" y="121" fontSize="10" fontFamily="var(--font-mono, monospace)" fill="var(--muted-foreground)">#TSK1645</text>
          <text x="36" y="138" fontSize="11" fontWeight="600" fill="var(--foreground)">Ship calendar</text>
          <text x="36" y="153" fontSize="10" fill="var(--muted-foreground)">+ human gate</text>
        </g>

        {/* Bottom message bus strip */}
        <line x1="0" y1="250" x2="640" y2="250" stroke="var(--border)" strokeWidth="1" />
        <g className="bp-msg-a">
          <rect x="16" y="264" width="292" height="48" fill="var(--muted)" fillOpacity="0.55" stroke="var(--border)" strokeWidth="1" />
          <text x="28" y="283" fontSize="10" fontWeight="600" fontFamily="var(--font-mono, monospace)" fill="var(--primary)">CLAUDE (BUILDER)</text>
          <text x="28" y="300" fontSize="11" fill="var(--foreground)">Tests green. Ready for review gate.</text>
        </g>
        <line x1="308" y1="288" x2="332" y2="288" stroke="var(--primary)" strokeWidth="1.5" className="bp-dash" />
        <g className="bp-msg-b">
          <rect x="332" y="264" width="292" height="48" fill="var(--card)" stroke="var(--running)" strokeWidth="1" />
          <text x="344" y="283" fontSize="10" fontWeight="600" fontFamily="var(--font-mono, monospace)" fill="var(--running)">REVIEWER + HUMAN</text>
          <text x="344" y="300" fontSize="11" fill="var(--foreground)">Diff verified · Approved → Done.</text>
        </g>
      </svg>
    </div>
  )
}

/// Live terminal mirror SVG with animated cursor and colored output lines.
export function TerminalMirrorSvg() {
  return (
    <svg
      viewBox="0 0 420 200"
      className="block h-auto w-full bg-terminal text-terminal-foreground"
      role="img"
      aria-label="Animated terminal mirror streaming live colored agent output"
    >
      <style>{`
        .tm-l1 { animation: tm-in 6s infinite; }
        .tm-l2 { animation: tm-in2 6s infinite; }
        .tm-l3 { animation: tm-in3 6s infinite; }
        .tm-cur { animation: tm-blink 1s steps(1) infinite; }
        @keyframes tm-in { 0%, 5% { opacity: 0; } 12%, 95% { opacity: 1; } 100% { opacity: 0; } }
        @keyframes tm-in2 { 0%, 25% { opacity: 0; } 34%, 95% { opacity: 1; } 100% { opacity: 0; } }
        @keyframes tm-in3 { 0%, 48% { opacity: 0; } 56%, 95% { opacity: 1; } 100% { opacity: 0; } }
        @keyframes tm-blink { 0%, 49% { opacity: 1; } 50%, 100% { opacity: 0; } }
        @media (prefers-reduced-motion: reduce) {
          .tm-l1, .tm-l2, .tm-l3 { animation: none !important; opacity: 1; }
          .tm-cur { animation: none !important; opacity: 1; }
        }
      `}</style>
      <rect x="0" y="0" width="420" height="30" fill="currentColor" fillOpacity="0.06" />
      <line x1="0" y1="30" x2="420" y2="30" stroke="currentColor" strokeOpacity="0.16" />
      <text x="14" y="19" fontSize="10" fontFamily="var(--font-mono, monospace)" fill="currentColor" fillOpacity="0.7">
        tmux:Alpha:%7 · LIVE MIRROR
      </text>
      <text x="406" y="19" textAnchor="end" fontSize="10" fontFamily="var(--font-mono, monospace)" fill="var(--running)">
        STREAMING
      </text>
      <g fontFamily="var(--font-mono, monospace)" fontSize="11">
        <text x="14" y="60" fill="currentColor" fillOpacity="0.65">$ claim_task #TSK1635</text>
        <text x="14" y="84" fill="var(--running)" className="tm-l1">✓ claimed · status → in_progress</text>
        <text x="14" y="108" fill="currentColor" fillOpacity="0.65" className="tm-l2">$ cargo test -p taskflow-agents</text>
        <text x="14" y="132" fill="var(--running)" className="tm-l2">test result: ok. 21 passed; 0 failed</text>
        <text x="14" y="156" fill="currentColor" className="tm-l3">$ report_review approved</text>
        <rect x="14" y="168" width="7" height="13" fill="currentColor" className="tm-cur" />
      </g>
    </svg>
  )
}

/// Design comment pin traveling to an agent and returning as a verified update.
export function DesignPinLoopSvg() {
  return (
    <svg
      viewBox="0 0 420 200"
      className="block h-auto w-full bg-card text-foreground"
      role="img"
      aria-label="Animated diagram of a design comment pin moving to an agent and returning as a before-and-after render"
    >
      <style>{`
        .dp-pin { animation: dp-travel 5s ease-in-out infinite; }
        .dp-wire { stroke-dasharray: 4 4; animation: dp-flow 1.8s linear infinite; }
        @keyframes dp-flow { to { stroke-dashoffset: -16; } }
        @keyframes dp-travel {
          0%, 10% { transform: translate(0px, 0px); }
          45%, 55% { transform: translate(178px, 0px); }
          88%, 100% { transform: translate(0px, 0px); }
        }
        @media (prefers-reduced-motion: reduce) {
          .dp-pin, .dp-wire { animation: none !important; }
        }
      `}</style>
      <rect x="0" y="0" width="420" height="30" fill="var(--muted)" fillOpacity="0.45" />
      <line x1="0" y1="30" x2="420" y2="30" stroke="var(--border)" />
      <text x="14" y="19" fontSize="10" fontFamily="var(--font-mono, monospace)" fill="var(--muted-foreground)">
        DESIGN SURFACE · PIN → AGENT → DIFF
      </text>
      {/* Left artboard (Before) */}
      <rect x="24" y="56" width="128" height="118" fill="var(--background)" stroke="var(--border)" />
      <rect x="36" y="68" width="104" height="18" fill="var(--muted)" />
      <rect x="36" y="96" width="60" height="10" fill="var(--border)" />
      <rect x="36" y="114" width="104" height="46" fill="var(--muted)" fillOpacity="0.5" stroke="var(--border)" />
      <text x="88" y="190" textAnchor="middle" fontSize="10" fontFamily="var(--font-mono, monospace)" fill="var(--muted-foreground)">COMMENT PIN</text>

      {/* Path line */}
      <line x1="152" y1="115" x2="268" y2="115" stroke="var(--primary)" strokeWidth="1.5" className="dp-wire" />
      <text x="210" y="102" textAnchor="middle" fontSize="9" fontFamily="var(--font-mono, monospace)" fill="var(--primary)">contrast 4.8:1</text>

      {/* Moving pin */}
      <g className="dp-pin">
        <circle cx="122" cy="115" r="10" fill="var(--primary)" />
        <text x="122" y="119" textAnchor="middle" fontSize="10" fontWeight="700" fill="var(--primary-foreground)">1</text>
      </g>

      {/* Right artboard (After) */}
      <rect x="268" y="56" width="128" height="118" fill="var(--background)" stroke="var(--running)" strokeWidth="1.5" />
      <rect x="280" y="68" width="104" height="18" fill="var(--primary)" fillOpacity="0.2" stroke="var(--primary)" />
      <rect x="280" y="96" width="76" height="10" fill="var(--foreground)" fillOpacity="0.7" />
      <rect x="280" y="114" width="104" height="46" fill="var(--running)" fillOpacity="0.12" stroke="var(--running)" />
      <text x="332" y="190" textAnchor="middle" fontSize="10" fontFamily="var(--font-mono, monospace)" fill="var(--running)">VERIFIED RENDER</text>
    </svg>
  )
}

/// Self-typing "launch an agent" one-liner SVG.
export function LaunchOneLinerSvg() {
  return (
    <svg
      viewBox="0 0 420 68"
      className="block h-auto w-full bg-terminal text-terminal-foreground"
      role="img"
      aria-label="Animated command line typing taskflow start reviewer"
    >
      <style>{`
        .lo-clip { animation: lo-type 4.5s steps(30, end) infinite; }
        @keyframes lo-type {
          0%, 10% { width: 0px; }
          60%, 92% { width: 390px; }
          100% { width: 0px; }
        }
        @media (prefers-reduced-motion: reduce) {
          .lo-clip { animation: none !important; width: 390px; }
        }
      `}</style>
      <defs>
        <clipPath id="tf-lo-clip">
          <rect x="14" y="16" width="390" height="36" className="lo-clip" />
        </clipPath>
      </defs>
      <text x="14" y="20" fontSize="9" fontFamily="var(--font-mono, monospace)" fill="currentColor" fillOpacity="0.55">
        ONE-LINER · LAUNCH IN TMUX
      </text>
      <text x="14" y="46" fontSize="13" fontFamily="var(--font-mono, monospace)" fill="currentColor" clipPath="url(#tf-lo-clip)">
        $ taskflow start reviewer
      </text>
    </svg>
  )
}
