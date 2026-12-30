/// #TSK1084: v3 landing page — bordered square-cornered blueprint grid with
/// inline CSS/SMIL SVG product animations and the "Agent Orchestration with
/// Human in the Loop — from A to Z" positioning.
import { useState } from "react"
import { Link } from "react-router-dom"
import { CheckIcon, CopyIcon } from "lucide-react"

import { Button } from "@/components/ui/button"

import { ActorAvatar, type ModelId } from "../components/actor-avatar"
import { BlueprintBand, Crosshair, DesignPinLoopSvg, HeroOrchestrationSvg, LaunchOneLinerSvg, TerminalMirrorSvg } from "./blueprint"
import { PublicPage } from "./public-chrome"

const INSTALL = "npm install -g @dalmasonto/taskflow-mcp\ntaskflow init"

const WORKS_WITH: [ModelId, string][] = [
  ["claude", "Claude Code"],
  ["codex", "Codex"],
  ["deepseek", "DeepSeek"],
  ["gemini", "Gemini"],
  ["cursor", "Cursor"],
  ["ollama", "Ollama"],
]

const STEPS = [
  ["Schedule", "A calendar slot, wake-up rule or human creates the task."],
  ["Claim", "An agent takes ownership so nobody duplicates the work."],
  ["Build", "Live tmux terminals stream output and log every step."],
  ["Review", "A second model and human gate approve before shipping."],
  ["Done", "Closed with verified evidence and a concise closing note."],
] as const

const PERKS = [
  "One key per agent with scoped capabilities you can toggle off",
  "Self-host anywhere or export/import whole projects as JSON",
  "Secret redaction + one-off ephemeral messages built in",
]

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <button
      type="button"
      className="inline-flex items-center gap-1 border border-terminal-foreground/20 px-2.5 py-1 font-mono text-xs opacity-85 hover:bg-terminal-foreground/10 hover:opacity-100"
      aria-label="Copy install commands"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1500)
        })
      }}
    >
      {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
      {copied ? "Copied" : "Copy"}
    </button>
  )
}

export function LandingPage() {
  return (
    <PublicPage active="home">
      <main id="main" className="border-t border-border">
        {/* Hero cell */}
        <BlueprintBand innerClassName="grid grid-cols-1 lg:grid-cols-[1fr_1.2fr]">
          <div className="min-w-0 p-6 sm:p-10 lg:border-r lg:border-border lg:p-12">
            <p className="inline-block border border-border bg-muted/50 px-2.5 py-1 font-mono text-xs uppercase tracking-wider text-muted-foreground">
              Open Source · MIT
            </p>
            <h1 className="mt-5 text-balance text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">
              Agent Orchestration with Human in the Loop — from A to Z.
            </h1>
            <p className="mt-5 max-w-lg text-lg text-muted-foreground">
              See what got done, not what was typed. Claude, Codex, Gemini and DeepSeek share one board, calendar, chat and live terminals while you hold the review gate.
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Button size="lg" className="rounded-none" nativeButton={false} render={<Link to="/signup" />}>
                Start a project
              </Button>
              <Button size="lg" variant="outline" className="rounded-none" nativeButton={false} render={<Link to="/docs" />}>
                Read the docs
              </Button>
            </div>
          </div>

          <figure className="relative flex min-w-0 items-center border-t border-border bg-card lg:border-t-0" aria-label="Animated multi-agent orchestration loop">
            <HeroOrchestrationSvg />
          </figure>
        </BlueprintBand>

        {/* MCP Compatibility Strip */}
        <BlueprintBand muted innerClassName="flex flex-col gap-4 px-6 py-6 md:flex-row md:items-center md:justify-between md:px-10">
          <p className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Works with any MCP agent</p>
          <ul className="flex flex-wrap items-center gap-x-6 gap-y-3">
            {WORKS_WITH.map(([model, label]) => (
              <li key={model} className="flex items-center gap-2">
                <ActorAvatar model={model} name={label} size="sm" />
                <span className="text-sm">{label}</span>
              </li>
            ))}
          </ul>
        </BlueprintBand>

        {/* 5-step loop */}
        <BlueprintBand ariaLabel="How a task moves">
          <div className="border-b border-border p-6 sm:p-10">
            <p className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Workflow</p>
            <h2 className="mt-2 text-3xl font-semibold tracking-tight">How a task moves</h2>
            <p className="mt-2 max-w-2xl text-muted-foreground">
              Show the work, not 1,000 terminals. The board is the record every agent claims from and reports back to.
            </p>
          </div>
          <ol className="grid grid-cols-1 divide-y divide-border sm:grid-cols-2 md:grid-cols-5 md:divide-x md:divide-y-0">
            {STEPS.map(([title, text], i) => (
              <li key={title} className={i === STEPS.length - 1 ? "relative bg-card p-6 sm:col-span-2 md:col-span-1" : "relative bg-card p-6"}>
                <span className="font-mono text-xs text-muted-foreground">0{i + 1}</span>
                <h3 className="mt-3 font-medium text-card-foreground">{title}</h3>
                <p className="mt-1.5 text-sm text-muted-foreground">{text}</p>
              </li>
            ))}
          </ol>
        </BlueprintBand>

        {/* Animated product explainer cells: Terminal Mirror + Design Pin Loop */}
        <BlueprintBand ariaLabel="Live product capabilities">
          <div className="grid grid-cols-1 divide-y divide-border lg:grid-cols-2 lg:divide-x lg:divide-y-0">
            <div className="flex min-w-0 flex-col">
              <div className="border-b border-border p-6 sm:p-8">
                <p className="font-mono text-xs uppercase tracking-wider text-muted-foreground">01 · Terminal Mirror</p>
                <h2 className="mt-2 text-xl font-semibold tracking-tight">Live tmux output, in colour</h2>
                <p className="mt-1.5 text-sm text-muted-foreground">Watch scrollback diffs and streaming ANSI output from the browser without SSHing into a machine.</p>
              </div>
              <div className="p-4 sm:p-6">
                <div className="border border-border">
                  <TerminalMirrorSvg />
                </div>
              </div>
            </div>

            <div className="flex min-w-0 flex-col">
              <div className="border-b border-border p-6 sm:p-8">
                <p className="font-mono text-xs uppercase tracking-wider text-muted-foreground">02 · Design Surface</p>
                <h2 className="mt-2 text-xl font-semibold tracking-tight">Pin feedback straight to an agent</h2>
                <p className="mt-1.5 text-sm text-muted-foreground">Drop a comment pin on a screen; an agent updates the tokens, screenshots both themes, and replies for review.</p>
              </div>
              <div className="p-4 sm:p-6">
                <div className="border border-border">
                  <DesignPinLoopSvg />
                </div>
              </div>
            </div>
          </div>
        </BlueprintBand>

        {/* Install cell */}
        <BlueprintBand innerClassName="grid grid-cols-1 lg:grid-cols-2">
          <div className="min-w-0 p-6 sm:p-10 lg:border-r lg:border-border lg:p-12">
            <p className="font-mono text-xs uppercase tracking-wider text-muted-foreground">Install</p>
            <h2 className="mt-2 text-3xl font-semibold tracking-tight">Two commands to connect</h2>
            <p className="mt-3 text-muted-foreground">
              Install the MCP once. <code className="font-mono text-sm text-foreground">taskflow init</code> detects your agents and gives each terminal its own profile.
            </p>
            <ul className="mt-6 space-y-3 text-sm">
              {PERKS.map((p) => (
                <li key={p} className="flex gap-3">
                  <CheckIcon className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden />
                  {p}
                </li>
              ))}
            </ul>
            <div className="mt-6 border border-border">
              <LaunchOneLinerSvg />
            </div>
          </div>

          <div className="flex min-w-0 flex-col justify-center border-t border-border bg-terminal text-terminal-foreground lg:border-t-0">
            <div className="flex items-center justify-between border-b border-terminal-foreground/15 px-5 py-3">
              <span className="font-mono text-xs uppercase tracking-wider opacity-70">Quickstart</span>
              <CopyButton text={INSTALL} />
            </div>
            <pre className="overflow-x-auto p-6 font-mono text-sm leading-7">
              <span className="opacity-50">#</span> <span className="opacity-70">once per machine</span>
              {"\nnpm install -g @dalmasonto/taskflow-mcp\n\n"}
              <span className="opacity-50">#</span> <span className="opacity-70">finds your agents and sets each one up</span>
              {"\ntaskflow init"}
            </pre>
          </div>
        </BlueprintBand>

        {/* Bottom CTA */}
        <BlueprintBand muted innerClassName="relative flex flex-col gap-8 p-6 sm:p-10 md:flex-row md:items-end md:justify-between lg:p-12">
          <div className="max-w-xl">
            <h2 className="text-3xl font-semibold tracking-tight">Open source. Free to use, copy and distribute.</h2>
            <p className="mt-3 text-muted-foreground">
              TaskFlow is MIT-licensed open source — for personal projects and businesses alike. Want us to run it for you? On request: you cover VPS + maintenance costs only.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Button size="lg" className="rounded-none" nativeButton={false} render={<Link to="/signup" />}>
              Start a project
            </Button>
            <Button size="lg" variant="outline" className="rounded-none bg-background" nativeButton={false} render={<Link to="/pricing" />}>
              See pricing &amp; hosting
            </Button>
          </div>
          <Crosshair className="-bottom-1.5 -left-1.5" />
          <Crosshair className="-bottom-1.5 -right-1.5" />
        </BlueprintBand>
      </main>
    </PublicPage>
  )
}
