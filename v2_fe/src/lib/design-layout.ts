/// The canvas arrangement document — mirrors the backend's `layout_doc::LayoutDoc`
/// serde shape exactly.
///
/// Deliberately free of any device/preset import so `design-devices.ts` can
/// depend on it one-way; the layout *engines* live there.

/// #508: `flow` is the user-flow canvas (pages as nodes, `edges` as arrows,
/// `positions` pinning each node), drawn by `pages/design/flow/flow-canvas`.
export type CanvasView = "rows" | "bands" | "groups" | "flow"

export type LayoutGroup = { id: string; name: string; routes: string[] }

/// #508: one arrow of the user flow — "from this screen the user goes there".
/// Directed; `label` names the path ("new user" / "existing user"). Ids are
/// minted as `nextEdgeId` spells them, the same rule the server uses.
export type FlowEdge = { id: string; from: string; to: string; label?: string }

/// #508: a page node's fixed place on the Flow canvas, in canvas units.
export type FlowPosition = { x: number; y: number }

export type LayoutDoc = {
  view: CanvasView
  routeOrder: string[]
  groups: LayoutGroup[]
  /// Display names, route → human name. A *label* only: the page's own title
  /// and the real app are untouched, and the real route is what everything
  /// else keys on. A route that has never been renamed is ABSENT rather than
  /// blank, so every reader must fall back to the manifest title — that is
  /// what `pageLabel` is for.
  pageLabels: Record<string, string>
  /// #508: the user flow's arrows. OPTIONAL on this type so every document
  /// literal written before #508 still builds, but the server always sends it —
  /// and because the operator's save PUTs the WHOLE document back,
  /// `normalizeLayout` must carry it through, or a human save would silently
  /// wipe every link an agent drew.
  edges?: FlowEdge[]
  /// #508: route → fixed node position on the Flow canvas; a page with no entry
  /// is auto-placed. Same round-trip rule as `edges`.
  positions?: Record<string, FlowPosition>
  /// #1061: the project's apps (folder slug + name), in switcher order. Same
  /// round-trip rule as `edges`: a save PUTs the whole document, so dropping
  /// this would wipe the app list an agent or a teammate made.
  apps?: LayoutApp[]
}

/// #1061: an app of the design project; the default app is never listed.
export type LayoutApp = { slug: string; name: string }

export const DEFAULT_LAYOUT: LayoutDoc = { view: "rows", routeOrder: [], groups: [], pageLabels: {} }

export const MAX_GROUPS = 24
export const MAX_GROUP_NAME = 40
export const MAX_LABEL = 40

/** Toolbar order and labels for the arrangement picker. */
export const CANVAS_VIEWS: { id: CanvasView; label: string; hint: string }[] = [
  { id: "rows", label: "Rows", hint: "One row per page, a column per device" },
  { id: "bands", label: "Bands", hint: "One band per device, its pages across" },
  { id: "groups", label: "Groups", hint: "Named groups as columns, the rest flow right" },
  { id: "flow", label: "Flow", hint: "A user flow: drag screens, link them with arrows" },
]

const VIEW_IDS: CanvasView[] = ["rows", "bands", "groups", "flow"]

const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []

/// Tolerant read-side parse of a server document.
///
/// The backend already validates and self-heals, so this is belt-and-braces for
/// the cases it cannot cover: a response from a newer build, a schema that moved
/// under a cached tab, or a proxy returning something unexpected. A canvas that
/// renders the default is recoverable; one that throws on load is not.
export function normalizeLayout(raw: unknown): LayoutDoc {
  if (!raw || typeof raw !== "object") return DEFAULT_LAYOUT
  const obj = raw as Record<string, unknown>
  const view = VIEW_IDS.includes(obj.view as CanvasView) ? (obj.view as CanvasView) : "rows"
  const groups: LayoutGroup[] = Array.isArray(obj.groups)
    ? obj.groups.flatMap((g): LayoutGroup[] => {
        if (!g || typeof g !== "object") return []
        const candidate = g as Record<string, unknown>
        if (typeof candidate.id !== "string" || typeof candidate.name !== "string") return []
        return [{ id: candidate.id, name: candidate.name, routes: asStrings(candidate.routes) }]
      })
    : []
  // Same tolerant read as `groups`, and for the same reason: the server refuses
  // to store a blank label, so a non-string or blank entry here is a document
  // this build should not trust. Dropping it costs a fallback title; keeping it
  // would render an empty page name.
  const rawLabels = obj.pageLabels
  const pageLabels: Record<string, string> = {}
  if (rawLabels && typeof rawLabels === "object" && !Array.isArray(rawLabels)) {
    for (const [route, label] of Object.entries(rawLabels as Record<string, unknown>)) {
      if (typeof label === "string" && label.trim()) pageLabels[route] = label
    }
  }
  const doc: LayoutDoc = { view, routeOrder: asStrings(obj.routeOrder), groups, pageLabels }
  // #508: carried only when the server sent them, so a pre-#508 document
  // normalises to exactly what it did before. Malformed entries are dropped
  // (the server would refuse them on the next save anyway).
  if (Array.isArray(obj.edges)) {
    doc.edges = obj.edges.flatMap((e): FlowEdge[] => {
      if (!e || typeof e !== "object") return []
      const c = e as Record<string, unknown>
      if (typeof c.id !== "string" || typeof c.from !== "string" || typeof c.to !== "string") return []
      const edge: FlowEdge = { id: c.id, from: c.from, to: c.to }
      if (typeof c.label === "string" && c.label.trim()) edge.label = c.label
      return [edge]
    })
  }
  const rawPositions = obj.positions
  if (rawPositions && typeof rawPositions === "object" && !Array.isArray(rawPositions)) {
    const positions: Record<string, FlowPosition> = {}
    for (const [route, pos] of Object.entries(rawPositions as Record<string, unknown>)) {
      if (!pos || typeof pos !== "object") continue
      const { x, y } = pos as Record<string, unknown>
      if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
        positions[route] = { x, y }
      }
    }
    doc.positions = positions
  }
  if (Array.isArray(obj.apps)) {
    doc.apps = obj.apps.flatMap((a): LayoutApp[] => {
      if (!a || typeof a !== "object") return []
      const c = a as Record<string, unknown>
      return typeof c.slug === "string" && typeof c.name === "string" ? [{ slug: c.slug, name: c.name }] : []
    })
  }
  return doc
}

/// #508: the id for a new flow edge — `e<n>`, where `n` is one more than the
/// largest `n` among ids spelled exactly `e` + digits (others are ignored),
/// starting at `e1`. The SAME rule as the server's `layout_doc::mint_edge_id`,
/// so an id minted here against the document in hand never collides with an
/// edge in it, whichever side drew that edge.
export function nextEdgeId(doc: LayoutDoc): string {
  let max = 0
  for (const edge of doc.edges ?? []) {
    const m = /^e(\d+)$/.exec(edge.id)
    if (m) max = Math.max(max, Number(m[1]))
  }
  return `e${max + 1}`
}

/** The group a route belongs to, if any. */
export function groupOf(doc: LayoutDoc, route: string): LayoutGroup | undefined {
  return doc.groups.find((g) => g.routes.includes(route))
}

/** The name to show for a page: its label if it has one, else the manifest's
 *  own title, else the raw route. One resolver so the three places that render
 *  a page name can never disagree. */
export function pageLabel(doc: LayoutDoc, route: string, fallback: string): string {
  const label = doc.pageLabels[route]
  return label && label.trim() ? label : fallback
}

/// Group ids are opaque to the server; a counter plus a nonce is enough (they
/// only need to be unique inside one document and stable across a save).
let groupSeq = 0
function nextGroupId(): string {
  groupSeq += 1
  return `g${Date.now().toString(36)}${groupSeq.toString(36)}`
}

/// The rule a new group's name must satisfy, as a sentence the UI can show —
/// `null` when the name is usable, otherwise the reason to refuse it.
///
/// # Why the reason is a string and not a boolean
///
/// `createGroup` refuses a blank name, an over-long one, a duplicate and a call
/// at the cap — all four the same way: the document back unchanged and an empty
/// id. Behind `window.prompt` that was invisible (the dialog closed, nothing
/// appeared), and behind the Pages panel's dialog it would still be invisible
/// without something to ASK. So the panel asks this before it ever calls
/// `createGroup`, disables Create on a reason, and prints the sentence under
/// the field.
///
/// The precedent is `setNameProblem` (`lib/resources.ts`), the resource
/// editor's live reason under its Add button: same shape, same purpose, same
/// wording style, and — since both live beside the function that enforces them
/// — the same arrangement, one rule in one place.
///
/// # The measure is the SERVER's
///
/// Length is counted in CODE POINTS (`[...trimmed].length`), which is what
/// `layout_doc.rs:95` does (`name.chars().count()`). JS's `.length` counts
/// UTF-16 units, so an astral character would be 2 here and 1 there, and a
/// 40-emoji name the server accepts would be refused in front of the user with
/// a sentence claiming a cap it has not reached. A client stricter than the
/// server is a defect either way; for resource sets `setNameProblem` counts
/// code points for this exact reason.
///
/// null when `name` is usable for a new group, otherwise the reason to show.
///
/// The checks run blank → over-long → duplicate → cap, and the order is the
/// SENTENCE's: a name that is both blank and at the cap reads as blank — the
/// thing the user can act on — rather than as the cap, which no amount of
/// typing in this dialog can clear.
export function groupNameProblem(doc: LayoutDoc, name: string): string | null {
  const trimmed = name.trim()
  if (!trimmed) return "A group needs a name."
  if ([...trimmed].length > MAX_GROUP_NAME) {
    return `A group name is limited to ${MAX_GROUP_NAME} characters.`
  }
  // Case-insensitive, like the engine's and the server's, and compared TRIMMED
  // on both sides: "  auth  " is as taken as "Auth" is.
  if (doc.groups.some((g) => g.name.trim().toLowerCase() === trimmed.toLowerCase())) {
    return `"${trimmed}" is already a group name.`
  }
  if (doc.groups.length >= MAX_GROUPS) return `At most ${MAX_GROUPS} groups.`
  return null
}

/** A new empty group, or the document unchanged when `groupNameProblem` has a
 *  reason — blank, over-long, already taken, or at the cap — matching the
 *  server's rule, so the UI cannot build a document the server will reject.
 *
 *  The refusal is not restated here: this is the rule's ONE enforcement, and
 *  the panel's Create button reads the same function to decide whether it is
 *  offered at all. What keeps the two from disagreeing is that there is nothing
 *  to disagree with — the sentence the user sees and the refusal that builds
 *  the document are the same check. */
export function createGroup(doc: LayoutDoc, name: string): { doc: LayoutDoc; id: string } {
  if (groupNameProblem(doc, name) !== null) return { doc, id: "" }
  const id = nextGroupId()
  return { doc: { ...doc, groups: [...doc.groups, { id, name: name.trim(), routes: [] }] }, id }
}

/// Why `name` cannot be `id`'s new name, or null. `groupNameProblem` minus the
/// group itself (so "Auth" -> "auth" is a valid rename) and minus the count cap
/// (renaming does not add a group).
export function renameProblem(doc: LayoutDoc, id: string, name: string): string | null {
  const others = { ...doc, groups: doc.groups.filter((g) => g.id !== id) }
  const problem = groupNameProblem(others, name)
  return problem?.startsWith("At most") ? null : problem
}

/// `id` renamed to `name` (trimmed), or the document ITSELF when the name is
/// unchanged, refused by `renameProblem`, or `id` is unknown, so a caller can
/// skip the save by identity, as with `moveGroup`.
export function renameGroup(doc: LayoutDoc, id: string, name: string): LayoutDoc {
  const group = doc.groups.find((g) => g.id === id)
  const trimmed = name.trim()
  if (!group || group.name === trimmed || renameProblem(doc, id, trimmed) !== null) return doc
  return { ...doc, groups: doc.groups.map((g) => (g.id === id ? { ...g, name: trimmed } : g)) }
}

/** Move a route into `groupId`, or out of every group when it is null. A route
 *  lives in at most one group, so this removes it from wherever it was. */
export function assignRoute(doc: LayoutDoc, route: string, groupId: string | null): LayoutDoc {
  return {
    ...doc,
    groups: doc.groups.map((g) => {
      const without = g.routes.filter((r) => r !== route)
      const withRoute = g.id === groupId ? [...without, route] : without
      return withRoute.length === g.routes.length && without.length === g.routes.length
        ? g
        : { ...g, routes: withRoute }
    }),
  }
}

/// Remove a group. Its pages are not deleted — they fall back to the ungrouped
/// tail, which is what "remove this grouping" should mean.
export function removeGroup(doc: LayoutDoc, id: string): LayoutDoc {
  return { ...doc, groups: doc.groups.filter((g) => g.id !== id) }
}

/// Move a GROUP `delta` places along `doc.groups` (the panel's group arrows are
/// ±1), from where it sits now — `moveRoute`'s sibling for the other list this
/// document orders.
///
/// It is a MOVE, not a swap, exactly as `moveRoute` is: the groups between the
/// two positions shift one place the other way. `delta` is a WHOLE number of
/// places and anything else is refused by returning the document itself, for
/// `moveRoute`'s reason — `Math.max(0, NaN)` is `NaN`, `to === from` is then
/// false, and `splice(NaN, 0, …)` reads its start as 0, which would send a group
/// nobody asked to move to the top and, in `groups` view, jump its whole column
/// to the left edge. A whole `delta` past an end is clamped rather than refused,
/// so a large delta spells a move to the top or the bottom; a call that would
/// not change the order returns the document ITSELF, so a caller can skip a save
/// by identity rather than comparing lists.
///
/// # Why this needs neither a `routes` argument nor a normalisation pass
///
/// `moveRoute` takes the pages because the list it moves in (`routeOrder`) is
/// sparse: it can name pages this project no longer has, so the move is applied
/// to the RESOLVED flow and stored through `setRouteOrder`. `groups` is not
/// sparse — every group in the document is drawn, whole — and the server's
/// `validate` judges each group ON ITS OWN (`layout_doc.rs:79-120`: the id, the
/// name, the name's uniqueness against the others, the group's own routes), so
/// a PERMUTATION of groups it already accepted is a document it accepts. There
/// is nothing here to normalise away, and a `routes` parameter that only widened
/// the signature would be the seam someone later mistakes for a link.
///
/// The order it rewrites is the one the canvas draws (`layoutGroups` lays its
/// columns out in `doc.groups` order) and the one the panel numbers its group
/// headings from, which is the order the user means by a group's "position".
export function moveGroup(doc: LayoutDoc, id: string, delta: number): LayoutDoc {
  if (!Number.isInteger(delta)) return doc
  /// The FIRST group with this id, like `groupOf`/`assignRoute`, which both
  /// resolve by `find`: ids are unique in every document this client can build
  /// (`createGroup` mints one with a nonce) and the server does not check for
  /// repeats, so a hand-built document with two of them moves the one the other
  /// readers would resolve to.
  const from = doc.groups.findIndex((group) => group.id === id)
  if (from < 0) return doc
  const to = Math.min(doc.groups.length - 1, Math.max(0, from + delta))
  if (to === from) return doc
  const groups = [...doc.groups]
  // The removal shortens the list, so inserting at `to` in the shortened array
  // is the position `to` the caller asked for — the groups it passed shift one
  // place back and nothing else moves.
  const [moved] = groups.splice(from, 1)
  groups.splice(to, 0, moved)
  return { ...doc, groups }
}

/// Set or clear a page's display label. An empty (or whitespace) label CLEARS
/// the key rather than storing a blank — a blank label must render identically
/// to no label, and storing one would mean two spellings of the same state.
///
/// Non-mutating, like every other edit here. An over-cap label is refused by
/// returning the document itself, so the caller can tell "nothing happened" by
/// identity rather than comparing contents.
export function setPageLabel(doc: LayoutDoc, route: string, label: string): LayoutDoc {
  const trimmed = label.trim()
  if (trimmed.length > MAX_LABEL) return doc
  const pageLabels = { ...doc.pageLabels }
  if (!trimmed) delete pageLabels[route]
  else pageLabels[route] = trimmed
  return { ...doc, pageLabels }
}

// ---------------------------------------------------------------------------
// The flow: the order the pages are presented in
// ---------------------------------------------------------------------------

/// `routeOrder` is ONE global presentation order, not a per-group one.
///
/// The user's ask was a single sequence that CROSSES groups — "signup screen 1
/// > signup screen 2 > login with email > login with phone > password recovery"
/// — and groups are the other, separate axis they already have. A per-group
/// order would be a different feature (and a different field: the one that
/// exists is a flat list of routes, and a route lives in at most one group).
///
/// So: this order is the flow of the whole project, and it is what the panel
/// lists pages in and what the canvas draws them in — in every view. Grouping
/// is untouched by it and does not touch it: a grouping edit must not reflow the
/// canvas, and only an explicit reorder does (see `boardsForView`).
///
/// # Both directions are the SERVER's, and the strict one is the write
///
/// `layout_doc.rs` is asymmetric, and this half of the client has to match both
/// sides:
/// * **Strict write** (`validate`, :121-130): a `routeOrder` entry that is not a
///   known route is refused with a **400**; duplicates are dropped
///   **first-wins** (`seen_order.insert`). The document is PUT whole — every
///   layout edit sends `routeOrder` back — so a stale entry does not merely
///   fail to save itself, it fails the NEXT save of anything, including a
///   rename. That is why `setRouteOrder`/`moveRoute` normalise before they
///   return, and why the surface filters the order on its way out
///   (`filterRouteOrder`).
/// * **Forgiving read** (`filter_to_known`, :159-163): unknown entries are
///   dropped, not repaired. An optimistic render that keeps one is therefore a
///   row that disappears on the next reload — the other half of why the order
///   is deduped and filtered here rather than left to the server.
///
/// Nothing here mutates its input, and a refusal is by IDENTITY (the document
/// itself comes back), the way every other refusal in this module reads.

/// The document with its `routeOrder` cut down to what `routes` can answer for:
/// entries that are not in `routes` dropped, repeats dropped FIRST-WINS so the
/// result is a permutation of a subset of `routes` — exactly the shape
/// `validate` accepts.
///
/// `null` for `routes` means "the caller cannot know" (the manifest is still
/// loading, or the copy in hand belongs to another project). Nothing is judged,
/// so nothing is dropped and the document comes back untouched: filtering
/// against an empty list instead would wipe the user's flow on any save that
/// happened to land before the manifest did.
///
/// #508: the flow's `edges` and `positions` name pages too, and `validate`
/// refuses a stale one just as strictly, so they are cut down here by the same
/// rule — an arrow with an end that is gone, and a gone page's position, are
/// dropped — keeping this the one outgoing filter that makes a save writable.
export function filterRouteOrder(doc: LayoutDoc, routes: string[] | null): LayoutDoc {
  if (!routes) return doc
  const known = new Set(routes)
  const seen = new Set<string>()
  const routeOrder: string[] = []
  for (const route of doc.routeOrder) {
    if (!known.has(route) || seen.has(route)) continue
    seen.add(route)
    routeOrder.push(route)
  }
  const next: LayoutDoc = { ...doc, routeOrder }
  if (doc.edges) next.edges = doc.edges.filter((e) => known.has(e.from) && known.has(e.to))
  if (doc.positions) {
    next.positions = Object.fromEntries(Object.entries(doc.positions).filter(([route]) => known.has(route)))
  }
  return next
}

/// The order the pages are presented in: the stored flow first, then every page
/// it does not name, appended in the order `routes` arrives in.
///
/// Total and lossless, which is the property everything else rests on: the
/// result is a permutation of `routes`, so every page has a position and none
/// has two. `routes` is the candidate set — the pages of the project for the
/// panel, the OPEN pages for the canvas — and its own order is the fallback,
/// which is why an empty `routeOrder` renders the pages in their manifest order
/// rather than in nothing.
///
/// The append is what repairs a stored flow: a page added after it was written
/// is not in it (the state is reachable and ordinary), and dropping unnamed
/// pages instead of appending them would lose them from every listing at once.
/// The mirror case is a page that is GONE — its entry is dropped here rather
/// than carried, which is also what keeps the document writable.
///
/// The tail keeps the INPUT's order, so a caller that passes its pages in
/// manifest order gets manifest order for the tail. `openRoutes` is maintained
/// that way (`DesignSurfacePage`'s `openRoute`) and is the canvas's argument.
export function resolveRouteOrder(doc: LayoutDoc, routes: string[]): string[] {
  const named = filterRouteOrder(doc, routes).routeOrder
  const placed = new Set(named)
  return [...named, ...routes.filter((route) => !placed.has(route))]
}

/// Store a new flow. The order asked for is NORMALISED against `routes` — the
/// pages it names, in its order, then the rest of `routes` appended — so what
/// lands in the document is always a permutation of `routes` and can never be
/// a document the server refuses.
///
/// Appending rather than storing the caller's list verbatim means the stored
/// array is a complete flow of its own: a later reader (another viewer's tab, a
/// fresh load) resolves it to exactly this order without having to know what
/// the manifest looked like at the time.
export function setRouteOrder(doc: LayoutDoc, order: string[], routes: string[]): LayoutDoc {
  // ONE normalisation, and it is `resolveRouteOrder`'s: it filters what `order`
  // names (unknown dropped, repeats first-wins) and appends the rest of
  // `routes`. There is deliberately no `filterRouteOrder` pass over
  // `doc.routeOrder` as well — the value below REPLACES that field, so a stale
  // entry in the document is gone by construction rather than by a second
  // sweep, and a reader cannot mistake one for the other.
  return { ...doc, routeOrder: resolveRouteOrder({ ...doc, routeOrder: order }, routes) }
}

/// Move a page `delta` places along the flow (the panel's move up/down is
/// ±1), from where it sits now.
///
/// It is a MOVE, not a swap: the pages between the two positions shift one place
/// the other way, so "two places down" leaves the page two places further along
/// rather than trading it with whichever page happened to be there.
///
/// `delta` is a WHOLE number of places, and anything else — `NaN`, `±Infinity`,
/// a fraction — is refused by returning the document itself. That is not
/// tidiness: the clamp below cannot express `NaN` (`Math.max(0, NaN)` is `NaN`),
/// and `splice(NaN, 0, …)` reads its start as 0, so a `NaN` delta would silently
/// insert the page at the TOP of the flow instead of leaving it alone. A whole
/// `delta` past an end is clamped rather than refused: the page stops at that
/// end, which makes a large delta the spelling of a move to the top or the
/// bottom. A call that would not change the order — an end, a delta of zero, a
/// route that is not one of the pages — returns the document ITSELF, so the
/// caller can skip a save by identity rather than comparing lists.
///
/// The move is applied to the RESOLVED flow, not to the pages' own order: in a
/// document with no flow stored the two are the same list, and in one that has
/// a flow it is the user's list that moves. Going through `setRouteOrder` is
/// what makes the result writable, stale entries and all.
export function moveRoute(doc: LayoutDoc, route: string, delta: number, routes: string[]): LayoutDoc {
  if (!Number.isInteger(delta)) return doc
  const order = resolveRouteOrder(doc, routes)
  const from = order.indexOf(route)
  if (from < 0) return doc
  const to = Math.min(order.length - 1, Math.max(0, from + delta))
  if (to === from) return doc
  const next = [...order]
  // The removal shortens the list, so inserting at `to` in the shortened array
  // is the position `to` the caller asked for — the pages it passed shift one
  // place back and nothing else moves.
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return setRouteOrder(doc, next, routes)
}

/// The routes a page is listed WITH: the group that claims it, or the pages no
/// group claims at all. `groupedPages`' partition read from the page's side.
///
/// The group is resolved with `groupOf` — the FIRST group that names the route —
/// which is the same rule the panel's picker and the sections use, so a document
/// putting one page in two groups (the server refuses it; a hand-built one can
/// still arrive) agrees with what is drawn.
function sectionOf(doc: LayoutDoc, routes: string[], route: string): Set<string> {
  const group = groupOf(doc, route)
  if (group) return new Set(group.routes)
  const claimed = new Set(doc.groups.flatMap((g) => g.routes))
  return new Set(routes.filter((r) => !claimed.has(r)))
}

/// Move a page one VISIBLE place in the section it is listed under — the group
/// that claims it, or the ungrouped section — which is what the Pages panel's
/// row arrows mean now that the rows are drawn under their group.
///
/// # Why `moveRoute` alone is not enough
///
/// A project's flow starts as the manifest's order and groups are subsets of it,
/// so two screens of one group are routinely several places apart in the flow.
/// With a plain ±1 move, ordering those two under their group costs one click
/// per place BETWEEN them, and every click but the last changes nothing in the
/// panel and nothing in the `groups` canvas while reordering other groups' pages
/// in `rows`/`bands`. Measured on the fixture in the tests: `Ops`' two screens
/// three places apart took three clicks, the first two invisible.
///
/// So: with a page of the same section in the direction asked, the move is TO
/// JUST PAST IT — one click, one place in the list being looked at, and the row's
/// number always changes. With no page of that section in that direction (a
/// section's first page going up, a single-page section either way) it is the
/// flow's own one place, and the arrow stays ENABLED: nothing that worked before
/// stops working, and no page's place in the flow becomes unreachable from the
/// panel. The residue is that one click — the section's own first page, which is
/// exactly the row about which "order the screens in this group" has nothing to
/// say, because there is nothing above it in its group.
///
/// # What is NOT a reason for this shape, because it was wrong once
///
/// An earlier version of this code rejected the section-local move because it
/// "pushes other groups' pages along the flow". The ±1 flow move does that too:
/// ANY move crosses what it passes (`[A, X, B]` with `B` moved above `A` lands
/// `[B, A, X]`, and `X` moved). The difference between the two rules is the
/// MAGNITUDE of one click and whether a section's own pages are reachable at all
/// — not whether other pages are disturbed, which is unavoidable in a single
/// flat sequence.
///
/// # The parameter is a DIRECTION
///
/// `direction` is ±1 and nothing else. It is not a distance: "two visible places
/// in a section" is not a move this function can honour (two places in the FLOW
/// is a different move, and the caller must ask `moveRoute` for it and know that
/// is what it is asking). Anything else — `0`, `2`, `NaN` — is refused by
/// returning the document ITSELF, like every other refusal in this module.
export function moveRouteInSection(
  doc: LayoutDoc,
  route: string,
  direction: number,
  routes: string[],
): LayoutDoc {
  if (direction !== 1 && direction !== -1) return doc
  const order = resolveRouteOrder(doc, routes)
  const from = order.indexOf(route)
  if (from < 0) return doc
  const section = sectionOf(doc, routes, route)
  /// The nearest page of the same section in the direction asked, walked over
  /// the RESOLVED flow: a section entry that is not a page has no position to
  /// be found at, so it can never be the page a click stops at.
  let distance = 0
  for (let i = from + direction; i >= 0 && i < order.length; i += direction) {
    if (section.has(order[i])) {
      distance = i - from
      break
    }
  }
  // The ENDS are `moveRoute`'s: it clamps and refuses against the flow, so the
  // first page of the flow still cannot be moved up and this stays the one place
  // that decides where a page may land.
  return moveRoute(doc, route, distance === 0 ? direction : distance, routes)
}
