/// Public Verified Skills Directory (#TSK1806): browsable without sign-in.
/// Shows ONLY verified public skills so unverified or malicious uploads never
/// surface globally.
import { useCallback, useEffect, useState } from "react"
import { Link } from "react-router-dom"
import { ArrowLeftIcon, CopyIcon, SearchIcon, ShieldCheckIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"

import { StateView } from "../components/state-view"
import { listPublicSkills, type SkillSummary } from "./skills-api"

export function PublicSkillsPage() {
  const [skills, setSkills] = useState<SkillSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [tag, setTag] = useState("")

  const load = useCallback(async (q = query, t = tag) => {
    setLoading(true)
    setError(null)
    try {
      const rows = await listPublicSkills({
        q: q.trim() || undefined,
        tag: t.trim() || undefined,
        limit: 100,
      })
      setSkills(rows)
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load public skills.")
    } finally {
      setLoading(false)
    }
  }, [query, tag])

  useEffect(() => {
    void load("", "")
  }, [load])

  const copyInstruction = (id: number) => {
    void navigator.clipboard.writeText(`Call read_skill with skill_id=${id}`)
    toast.success("Copied agent read_skill instruction.")
  }

  return (
    <div className="min-h-svh bg-background text-foreground">
      <header className="border-b border-border bg-card/50">
        <div className="flex w-full flex-wrap items-center gap-3 px-6 py-4">
          <Link to="/" className={buttonVariants({ variant: "ghost", size: "sm" })}>
            <ArrowLeftIcon className="size-4" />
            TaskFlow
          </Link>
          <div className="h-4 w-px bg-border" />
          <div className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4 text-primary" />
            <h1 className="text-base font-semibold tracking-tight">Verified Public Skills</h1>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <Link to="/account/skills" className={buttonVariants({ variant: "outline", size: "sm" })}>
              Manage my skills
            </Link>
          </div>
        </div>
      </header>

      <main className="w-full px-6 py-6">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4 border-b border-border/60 pb-5">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Public Skills Directory</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Every skill listed here has been reviewed and verified. Agents can find them with{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">search_skills</code> and load them with{" "}
              <code className="rounded bg-muted px-1 py-0.5 text-xs">read_skill</code>.
            </p>
          </div>

          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              void load(query, tag)
            }}
          >
            <div className="relative">
              <SearchIcon className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search verified skills…"
                className="w-64 pl-8"
              />
            </div>
            <Input
              value={tag}
              onChange={(e) => setTag(e.target.value)}
              placeholder="Tag filter"
              className="w-36"
            />
            <Button type="submit" size="sm">
              Search
            </Button>
          </form>
        </div>

        {error ? (
          <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm text-destructive">
            {error}
          </div>
        ) : loading ? (
          <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
            <Spinner className="size-4" /> Loading verified skills…
          </div>
        ) : skills.length === 0 ? (
          <StateView
            icon={ShieldCheckIcon}
            title="No verified public skills match"
            description="Publish a skill from your Account Skills page and submit it for verification to share it here."
          />
        ) : (
          <div className="grid w-full grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {skills.map((s) => (
              <article key={s.id} className="flex flex-col rounded-xl border border-border bg-card p-5">
                <div className="flex items-start justify-between gap-2">
                  <h3 className="font-semibold leading-snug">{s.title}</h3>
                  <Badge variant="outline" className="shrink-0 gap-1 border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
                    <ShieldCheckIcon className="size-3" />
                    Verified
                  </Badge>
                </div>
                <p className="mt-2 flex-1 text-sm text-muted-foreground">
                  {s.description || "Verified reusable agent skill."}
                </p>
                {s.tags?.length ? (
                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {s.tags.map((t) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => {
                          setTag(t)
                          void load(query, t)
                        }}
                        className="rounded-md bg-muted px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                      >
                        #{t}
                      </button>
                    ))}
                  </div>
                ) : null}
                <div className="mt-4 flex items-center justify-between border-t border-border pt-3 text-xs text-muted-foreground">
                  <span className="font-mono tabular-nums">skill_id: {s.id} · v{s.version}</span>
                  <Button size="sm" variant="outline" onClick={() => copyInstruction(s.id)}>
                    <CopyIcon className="size-3" />
                    Use with agent
                  </Button>
                </div>
              </article>
            ))}
          </div>
        )}
      </main>
    </div>
  )
}
