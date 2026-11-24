import { useContext, type ReactNode } from "react"
import Markdown, { defaultUrlTransform, type Components } from "react-markdown"
import remarkGfm from "remark-gfm"

import { cn } from "@/lib/utils"
import { parseRefHref, refHref, splitRefs } from "@/lib/refs"
import { ActorMentionContext, ActorNameContext, TaskChipContext, GithubRepoContext, MessageRefContext, PageMentionContext } from "@/lib/markdown-contexts"
import { MENTION_URL, parseMentionHref, type MentionKind } from "@/lib/mention-tokens"

/// Remark plugin: rewrite typed reference tags (`#TSK12`, `#MSG34`, `#GHI5`,
/// `#GHP6`, `#NOTE7`, plus the legacy prefixed forms; see lib/refs.ts) inside
/// TEXT nodes into link nodes with a `#ref-…` fragment url (which the URL
/// sanitizer allows), so the `a` component below renders them as chips. Skips
/// text inside existing links (no nested links) and never touches `inlineCode` /
/// `code`: those are their own node types, so a tag in backticks stays literal.
/// The mention chip's look: a fully round pill in the primary colour.
const MENTION_CHIP = "inline-flex items-center rounded-full bg-primary px-2 py-px align-baseline text-[0.88em] font-medium text-primary-foreground"

/// A plain-typed `@name` (what agents write) drawn as the same pill as a
/// picked mention. Only at the start or after whitespace/brackets, so an email
/// address (`a@b.c`) stays text.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function plainMentions(value: string): any[] {
  const re = /(^|[\s([{>])@([A-Za-z][\w.-]*[\w])/g
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: any[] = []
  let last = 0
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const start = m.index + m[1].length
    if (start > last) out.push({ type: "text", value: value.slice(last, start) })
    out.push({ type: "link", url: `mention-name:${m[2]}`, children: [{ type: "text", value: `@${m[2]}` }] })
    last = start + 1 + m[2].length
  }
  if (!out.length) return [{ type: "text", value }]
  if (last < value.length) out.push({ type: "text", value: value.slice(last) })
  return out
}

function remarkRefChips() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const visit = (node: any): void => {
    if (!node || !Array.isArray(node.children) || node.type === "link") return
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const next: any[] = []
    for (const child of node.children) {
      if (child.type === "text") {
        const segments = splitRefs(child.value as string)
        if (segments.length === 1 && segments[0].type === "text") {
          next.push(...plainMentions(child.value as string))
          continue
        }
        for (const segment of segments) {
          if (segment.type === "text") next.push(...plainMentions(segment.value))
          else next.push({ type: "link", url: refHref(segment), children: [{ type: "text", value: segment.raw }] })
        }
      } else {
        visit(child)
        next.push(child)
      }
    }
    node.children = next
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (tree: any) => visit(tree)
}

/// One `#TSK<n>` chip. Clickable when an opener is in context; inert otherwise.
function TaskChip({ taskId, children }: { taskId: number; children?: ReactNode }) {
  const onOpenTask = useContext(TaskChipContext)
  const chipClass =
    "inline-flex items-center gap-0.5 rounded-md bg-primary/10 px-1.5 py-0.5 align-baseline text-[0.82em] font-medium text-primary ring-1 ring-primary/25"
  if (!onOpenTask) return <span className={chipClass}>{children}</span>
  return (
    <button
      type="button"
      onClick={() => onOpenTask(taskId)}
      className={cn(chipClass, "cursor-pointer transition hover:bg-primary/20")}
      title={`Open task #TSK${taskId}`}
    >
      {children}
    </button>
  )
}

/// One `#gh<n>` chip. Deliberately styled unlike the task chip — telling the two
/// apart at a glance is the entire point of #54. Links out when the project has a
/// repo; otherwise inert with a reason, never a dead click.
function GithubIssueChip({ issue, repo: named, pull, children }: { issue: number; repo?: string; pull?: boolean; children?: ReactNode }) {
  const contextRepo = useContext(GithubRepoContext)
  // #606: a reference that named its repo uses it; one that did not means the
  // project's default.
  const repo = named ?? contextRepo
  const chipClass =
    "inline-flex items-center gap-0.5 rounded-md bg-muted px-1.5 py-0.5 align-baseline text-[0.82em] font-medium text-muted-foreground ring-1 ring-border"
  if (!repo) {
    return (
      <span className={chipClass} title="Link a GitHub repo in project settings to open issues">
        {children}
      </span>
    )
  }
  return (
    <a
      href={`https://github.com/${repo}/${pull ? "pull" : "issues"}/${issue}`}
      target="_blank"
      rel="noreferrer"
      className={cn(chipClass, "cursor-pointer transition hover:bg-muted/70 hover:text-foreground")}
      title={`Open ${repo} ${pull ? "pull request" : "issue"} #${issue} on GitHub`}
    >
      {children}
    </a>
  )
}

/// One `#MSG<n>` chip. Styled apart from the task and GitHub chips; telling the
/// references apart at a glance is the point. Opens in place when a surface
/// provides an opener (v3); otherwise inert, because a message id alone doesn't
/// say which channel it lives in and guessing would point at the wrong place.
function MessageChip({ message, children }: { message: number; children?: ReactNode }) {
  const open = useContext(MessageRefContext)
  const chipClass =
    "inline-flex items-center gap-0.5 rounded-md bg-link/10 px-1.5 py-0.5 align-baseline text-[0.82em] font-medium text-link ring-1 ring-link/25"
  if (!open) return <span className={chipClass} title={`Chat message #MSG${message}`}>{children}</span>
  return (
    <button type="button" onClick={() => open(message)} className={cn(chipClass, "cursor-pointer transition hover:bg-link/20")} title={`Open message #MSG${message}`}>
      {children}
    </button>
  )
}

/// `#NOTE<n>`: reserved. Notes don't exist yet, so the chip is labelled and inert.
function NoteChip({ children }: { children?: ReactNode }) {
  return (
    <span className="inline-flex items-center rounded-md bg-muted px-1.5 py-0.5 align-baseline text-[0.82em] font-medium text-muted-foreground ring-1 ring-border" title="Notes aren't available yet">
      {children}
    </span>
  )
}

/// #318 / #506: a mention stored by identity — `[@Name](agent:12)`. Drawn as a
/// highlighted chip whose tooltip says exactly who (or which page) it is, so
/// two people with similar names are never confused. A page chip opens the page
/// where the design surface provides a way to.
function MentionChip({ kind, id, children }: { kind: MentionKind; id: string; children?: ReactNode }) {
  const openPage = useContext(PageMentionContext)
  const openActor = useContext(ActorMentionContext)
  const chipClass =
    kind === "page"
      ? "inline-flex items-center rounded-full bg-emerald-500/10 px-2 py-0.5 align-baseline text-[0.9em] font-medium text-emerald-700 ring-1 ring-emerald-500/25 dark:text-emerald-300"
      : MENTION_CHIP
  const title = kind === "page" ? `Design page ${id}` : `${kind === "agent" ? "Agent" : "User"} #${id}`
  if (kind === "page" && openPage) {
    return (
      <button type="button" className={cn(chipClass, "cursor-pointer hover:bg-emerald-500/20")} title={`Open ${id}`} onClick={() => openPage(id)}>
        {children}
      </button>
    )
  }
  if ((kind === "user" || kind === "agent") && openActor && Number(id)) {
    return (
      <button type="button" className={cn(chipClass, "cursor-pointer hover:bg-primary/85")} title={`${title}: see details`} data-mention={`${kind}:${id}`} onClick={() => openActor(kind, Number(id))}>
        {children}
      </button>
    )
  }
  return (
    <span className={chipClass} title={title} data-mention={`${kind}:${id}`}>
      {children}
    </span>
  )
}

/// A plain `@name`: the same pill, and clickable when the name resolves to a
/// person or agent here (ActorNameContext) and an opener is provided.
function PlainMention({ name, children }: { name: string; children?: ReactNode }) {
  const resolve = useContext(ActorNameContext)
  const openActor = useContext(ActorMentionContext)
  const who = resolve?.(name) ?? null
  if (who && openActor) {
    return (
      <button type="button" className={cn(MENTION_CHIP, "cursor-pointer hover:bg-primary/85")} title={`${name}: see details`} data-mention={`${who.kind}:${who.id}`} onClick={() => openActor(who.kind, who.id)}>
        {children}
      </button>
    )
  }
  return <span className={MENTION_CHIP} data-mention="plain">{children}</span>
}

/// Keep mention URLs (`agent:`, `user:`, `page:`) — react-markdown's default
/// transform would blank them as unknown protocols — and sanitise every other
/// URL exactly as before.
const urlTransform = (url: string) => (MENTION_URL.test(url) || url.startsWith("mention-name:") ? url : defaultUrlTransform(url))

type MarkdownRendererProps = {
  content: string
  compact?: boolean
  tone?: "default" | "inverse"
  className?: string
}

const markdownComponents: Components = {
  h1: ({ children }) => <h1 className="break-words text-lg font-semibold leading-7">{children}</h1>,
  h2: ({ children }) => <h2 className="break-words text-base font-semibold leading-6">{children}</h2>,
  h3: ({ children }) => <h3 className="break-words text-sm font-semibold leading-5">{children}</h3>,
  p: ({ children }) => <p className="break-words leading-6 text-muted-foreground">{children}</p>,
  ul: ({ children }) => <ul className="ml-4 list-disc space-y-1 text-muted-foreground">{children}</ul>,
  ol: ({ children }) => <ol className="ml-4 list-decimal space-y-1 text-muted-foreground">{children}</ol>,
  li: ({ children }) => <li className="break-words pl-1 leading-6">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="rounded-lg border bg-muted/45 px-3 py-2 text-sm text-muted-foreground [&_p]:text-muted-foreground">
      {children}
    </blockquote>
  ),
  a: ({ children, href }) => {
    if (href?.startsWith("mention-name:")) return <PlainMention name={href.slice("mention-name:".length)}>{children}</PlainMention>
    const mention = parseMentionHref(href)
    if (mention) return <MentionChip kind={mention.kind} id={mention.id}>{children}</MentionChip>
    const ref = parseRefHref(href)
    if (ref?.kind === "task") return <TaskChip taskId={ref.id}>{children}</TaskChip>
    if (ref?.kind === "message") return <MessageChip message={ref.id}>{children}</MessageChip>
    if (ref?.kind === "github-issue" || ref?.kind === "github-pr")
      return (
        <GithubIssueChip issue={ref.id} repo={ref.repo} pull={ref.kind === "github-pr"}>
          {children}
        </GithubIssueChip>
      )
    if (ref?.kind === "note") return <NoteChip>{children}</NoteChip>
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        className="break-words font-medium text-primary underline-offset-4 hover:underline"
      >
        {children}
      </a>
    )
  },
  code: ({ children, className }) => (
    <code className={cn("rounded-md bg-muted px-1.5 py-0.5 font-mono text-[0.85em] text-foreground", className)}>
      {children}
    </code>
  ),
  pre: ({ children }) => (
    <pre className="scrollbar-y max-w-full overflow-x-auto rounded-lg border bg-muted/70 p-3 text-xs leading-5 text-foreground [&_code]:bg-transparent [&_code]:p-0">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="scrollbar-y max-w-full overflow-x-auto rounded-lg border">
      <table className="w-full min-w-96 border-collapse text-sm">
        {children}
      </table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border-b bg-muted/60 px-2 py-1.5 text-left text-xs font-semibold text-muted-foreground">
      {children}
    </th>
  ),
  td: ({ children }) => <td className="border-b px-2 py-1.5 text-muted-foreground">{children}</td>,
  input: (props) => (
    <input
      {...props}
      disabled
      className="mr-2 size-3.5 rounded border-border align-middle accent-primary"
    />
  ),
  img: ({ alt, src }) => (
    <a
      href={src}
      target="_blank"
      rel="noreferrer"
      className="inline-flex max-w-full items-center rounded-md border bg-muted px-2 py-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:underline"
    >
      Image: {alt || src || "attachment"}
    </a>
  ),
  hr: () => <hr className="border-border" />,
}

export function MarkdownRenderer({ content, compact, tone = "default", className }: MarkdownRendererProps) {
  return (
    <div
      className={cn(
        // `break-words` (overflow-wrap: break-word), NOT overflow-wrap: anywhere.
        // `anywhere` also collapses the element's MIN-CONTENT width, so inside a
        // flex or grid parent this box shrinks to roughly one character and the
        // text wraps early — lines looked capped while the space beside them sat
        // empty. `break-word` still breaks a long URL or token, but leaves
        // intrinsic sizing alone, so the block claims the width it actually has.
        "max-w-full space-y-3 overflow-hidden break-words text-sm text-foreground",
        compact &&
          "space-y-1.5 text-xs [&_h1]:text-sm [&_h1]:leading-5 [&_h2]:text-sm [&_h2]:leading-5 [&_h3]:text-xs [&_li]:leading-5 [&_p]:leading-5 [&_pre]:text-[0.72rem] [&_table]:text-xs",
        tone === "inverse" &&
          [
            "text-primary-foreground",
            "[&_a]:text-primary-foreground [&_a]:decoration-primary-foreground/60",
            "[&_blockquote]:border-primary-foreground/20 [&_blockquote]:bg-primary-foreground/10 [&_blockquote]:text-primary-foreground/85",
            "[&_blockquote_p]:text-primary-foreground/85",
            "[&_code]:bg-primary-foreground/15 [&_code]:text-primary-foreground",
            "[&_li]:text-primary-foreground/90 [&_ol]:text-primary-foreground/90 [&_p]:text-primary-foreground/90 [&_ul]:text-primary-foreground/90",
            "[&_pre]:border-primary-foreground/15 [&_pre]:bg-primary-foreground/10 [&_td]:text-primary-foreground/85 [&_th]:text-primary-foreground/85",
          ],
        className
      )}
    >
      <Markdown remarkPlugins={[remarkGfm, remarkRefChips]} components={markdownComponents} urlTransform={urlTransform} skipHtml>
        {content}
      </Markdown>
    </div>
  )
}
