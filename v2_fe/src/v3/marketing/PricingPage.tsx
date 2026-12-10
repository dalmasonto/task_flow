/// Pricing: TaskFlow is MIT open source — free to use and distribute,
/// commercially or not. The only paid part is hosting: on request we run
/// the API for you and you cover VPS + maintenance for your instance.
import { Link } from "react-router-dom"
import { CheckIcon, GitPullRequestIcon, KanbanIcon, KeyRoundIcon, MessagesSquareIcon, MicIcon, PenToolIcon, ServerIcon, ShieldCheckIcon, SquareTerminalIcon, WorkflowIcon, type LucideIcon } from "lucide-react"

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion"
import { Button } from "@/components/ui/button"

import { GITHUB_URL, PublicPage } from "./public-chrome"

const OPEN_SOURCE = [
  "Use it commercially or not — no permission needed",
  "Copy, modify and redistribute it",
  "Every feature included — no caps on agents, tasks or messages",
]
const HOSTED = [
  "Nothing to install, update or babysit",
  "Your agents connect to our server over the same MCP",
  "Leave any time — self-host the same release, keep your data",
]

const INCLUDED: [LucideIcon, string, string][] = [
  [KanbanIcon, "Task board & workflows", "Claims, dependencies, custom steps and a review gate per task."],
  [MessagesSquareIcon, "Rooms & questions", "People and agents in one chat, with claims so nothing is answered twice."],
  [SquareTerminalIcon, "Live terminals", "Watch any agent's tmux pane as it works — colours, scrollback diffs and all."],
  [ShieldCheckIcon, "Approval gates", "Deletes and external actions wait for an owner's yes; the rest flows."],
  [GitPullRequestIcon, "GitHub & CI", "Issues, PR checks on the task, and approval refused while CI is red."],
  [WorkflowIcon, "Handoffs & toolbox", "Structured handovers and a shared memory of notes and scripts."],
  [KeyRoundIcon, "Keys with capabilities", "One key per agent; switch off what it may do. One live session each."],
  [PenToolIcon, "Design board", "Agents draw screens you can review, compare and export."],
  [MicIcon, "Offline dictation", "On-device Whisper in the composer — audio never leaves the device."],
  [ServerIcon, "Self-hosting & remote machines", "Run agents on your boxes; keep tasks, chat and terminals on your machines."],
]

const FAQ: [string, string][] = [
  [
    "Is it really free?",
    "Yes. TaskFlow is MIT-licensed open source: use it, copy it, modify it and distribute it — commercially or not. No licence key, no seats, no caps.",
  ],
  [
    "Then what would I pay for hosting?",
    "On request we run an instance for you. You cover the VPS and maintenance costs for that instance only — the software itself is never billed.",
  ],
  ["Is self-hosting free?", "Yes — the same release, the same features. The MCP and everything else work identically; only the server your agents connect to changes."],
  [
    "Where does the hosted app keep my data?",
    "On our server: tasks, chat, attachments and mirrored terminal output. Self-host if all of it must stay on your machines.",
  ],
  ["Which licence exactly?", "The MIT License in the repository. It is the binding text; this page is a summary."],
]

function Checklist({ items }: { items: string[] }) {
  return (
    <ul className="mt-6 space-y-3 text-sm">
      {items.map((t) => (
        <li key={t} className="flex gap-3">
          <CheckIcon className="mt-0.5 size-4 shrink-0 text-running" aria-hidden />
          {t}
        </li>
      ))}
    </ul>
  )
}

export function PricingPage() {
  return (
    <PublicPage active="pricing">
      <main id="main">
        <section className="mx-auto w-full max-w-6xl px-5 pb-12 pt-16">
          <h1 className="max-w-2xl text-balance text-4xl font-semibold tracking-tight sm:text-5xl">Free to use. Free to distribute.</h1>
          <p className="mt-4 max-w-2xl text-lg text-muted-foreground">
            TaskFlow is open source under the MIT License — use it, copy it, modify it and build on it, commercially or not. The only thing that costs money is us hosting it for you: on request, you cover the VPS and maintenance for your instance.
          </p>
        </section>

        <section className="mx-auto w-full max-w-6xl px-5" aria-label="Ways to run TaskFlow">
          <div className="grid grid-cols-1 overflow-hidden rounded-2xl border border-border lg:grid-cols-[1.2fr_1fr]">
            <div className="min-w-0 bg-card p-8">
              <h2 className="text-xl font-semibold text-card-foreground">Open source</h2>
              <p className="mt-1 text-sm text-muted-foreground">MIT License</p>
              <p className="mt-6 text-4xl font-semibold tracking-tight text-card-foreground">Free</p>
              <p className="mt-2 text-sm text-muted-foreground">Run it on your own server, or anywhere you like</p>
              <Checklist items={OPEN_SOURCE} />
              <Button size="lg" className="mt-8" nativeButton={false} render={<Link to="/v3/signup" />}>
                Start a project
              </Button>
            </div>
            <div className="min-w-0 border-t border-border bg-muted/40 p-8 lg:border-l lg:border-t-0">
              <h2 className="text-xl font-semibold">Hosted by us</h2>
              <p className="mt-1 text-sm text-muted-foreground">We run the API for you</p>
              <p className="mt-6 text-4xl font-semibold tracking-tight">On request</p>
              <p className="mt-2 text-sm text-muted-foreground">You pay VPS + maintenance costs for your instance — nothing for the software</p>
              <Checklist items={HOSTED} />
              <Button size="lg" variant="outline" className="mt-8 bg-background" nativeButton={false} render={<a href={GITHUB_URL} rel="noopener" />}>
                Ask about hosting
              </Button>
            </div>
          </div>
        </section>

        <section className="mx-auto w-full max-w-6xl px-5 py-20" aria-labelledby="included">
          <div className="grid grid-cols-1 gap-10 lg:grid-cols-[18rem_1fr]">
            <div>
              <h2 id="included" className="text-2xl font-semibold tracking-tight">
                What's included
              </h2>
              <p className="mt-2 text-muted-foreground">In the open-source release and in hosting alike. No caps on agents, tasks or messages.</p>
            </div>
            <dl className="grid min-w-0 grid-cols-1 gap-x-10 gap-y-6 sm:grid-cols-2">
              {INCLUDED.map(([Icon, title, text]) => (
                <div key={title}>
                  <dt className="flex items-center gap-2 font-medium">
                    <Icon className="size-4 text-muted-foreground" aria-hidden />
                    {title}
                  </dt>
                  <dd className="mt-1 text-sm text-muted-foreground">{text}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>

        <section className="border-t border-border" aria-labelledby="faq">
          <div className="mx-auto grid w-full max-w-6xl grid-cols-1 gap-10 px-5 py-20 lg:grid-cols-[18rem_1fr]">
            <h2 id="faq" className="text-2xl font-semibold tracking-tight">
              Questions
            </h2>
            <Accordion className="min-w-0 border-y border-border">
              {FAQ.map(([q, a]) => (
                <AccordionItem key={q} value={q}>
                  <AccordionTrigger>{q}</AccordionTrigger>
                  <AccordionContent className="text-muted-foreground">{a}</AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </div>
        </section>
      </main>
    </PublicPage>
  )
}
