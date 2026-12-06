//! The design-layout document: which arrangement the canvas uses, the canonical
//! page order, and the named page groups.
//!
//! One JSON document per project, for the same reason `styles/tokens.json` is
//! one document: order IS the content here, so normalising groups into rows
//! would buy nothing and cost an ordering column.
//!
//! Two directions, deliberately asymmetric (spec §A):
//!   * `validate` is STRICT — a caller sending a route we cannot render is
//!     told so, rather than silently storing a board that will never be drawn.
//!   * `filter_to_known` is FORGIVING — a stored document outlives the pages it
//!     names, and refusing to serve it would wedge the client against a
//!     document it has no way to repair.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::models::DesignView;

pub const MAX_GROUPS: usize = 24;
pub const MAX_GROUP_NAME: usize = 40;
pub const MAX_LABEL: usize = 40;
const MAX_GROUP_ID: usize = 64;
/// #508: the most flow edges one document may hold. A user flow over a design
/// board is tens of arrows; the cap only bounds a runaway writer.
pub const MAX_EDGES: usize = 400;
/// #508: an edge label ("new user", "existing user") — the same cap as a group
/// name, for the same reason: it is drawn inline on the canvas.
pub const MAX_EDGE_LABEL: usize = 40;
/// #508: canvas coordinates are clamped to ±this. Far beyond any real board, and
/// small enough that no renderer's arithmetic gets near precision trouble.
pub const MAX_COORD: f64 = 100_000.0;

/// The id alphabet for minted group ids: lowercase base36, so an id is a single
/// URL-safe token with nothing to escape.
const ID_ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
/// 36^12 is a shade under 2^63, so one `u64` of entropy fills an id exactly.
const GROUP_ID_DIGITS: usize = 12;

/// Mint a group id not already present in `existing`.
///
/// The panel mints its own as `g{time36}{seq36}` (`design-layout.ts:91`) from a
/// clock and a module-level counter, neither of which a server has. Uniqueness
/// is per-project only (spec §4 D3), so a random draw checked against this
/// document's ids is enough, and the `g` prefix keeps a minted id in the same
/// family as one the panel made.
pub fn mint_group_id(existing: &[String]) -> String {
    mint_id('g', existing)
}

/// #508: mint a flow-edge id: `e<n>`, where `n` is one more than the largest
/// `n` of any existing id spelled exactly `e` + ASCII digits (ids of any other
/// spelling are ignored), starting at `e1`.
///
/// Deterministic on purpose, unlike group ids: the operator's UI mints edges
/// CLIENT-side and PUTs the whole document, and the same rule on both sides
/// means either writer, starting from the document it holds, picks an id no
/// edge in that document has. (A deleted top id can be reused by the next
/// link — ids are unique within a document, not forever.)
pub fn mint_edge_id(existing: &[String]) -> String {
    let max = existing
        .iter()
        .filter_map(|id| {
            let digits = id.strip_prefix('e')?;
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            digits.parse::<u64>().ok()
        })
        .max()
        .unwrap_or(0);
    format!("e{}", max.saturating_add(1))
}

fn mint_id(prefix: char, existing: &[String]) -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    loop {
        // `RandomState` is seeded per process from the OS, so this is not a
        // predictable counter — and it needs no dependency the plugin lacks.
        let mut hasher = RandomState::new().build_hasher();
        hasher.write_usize(existing.len());
        let mut n = hasher.finish();

        let mut id = String::with_capacity(1 + GROUP_ID_DIGITS);
        id.push(prefix);
        for _ in 0..GROUP_ID_DIGITS {
            id.push(ID_ALPHABET[(n % 36) as usize] as char);
            n /= 36;
        }

        if !existing.iter().any(|e| e == &id) {
            return id;
        }
    }
}

/// Append a new empty group. Returns the document and the minted id.
///
/// The name rules — non-blank, length, uniqueness, the group cap — live in
/// `validate` and are deliberately NOT duplicated here, so create and rename
/// refuse a bad name through exactly the code that refuses it on the operator
/// route. A caller must validate the result before storing it.
pub fn create_group(doc: LayoutDoc, name: &str) -> (LayoutDoc, String) {
    let existing: Vec<String> = doc.groups.iter().map(|g| g.id.clone()).collect();
    let id = mint_group_id(&existing);
    let mut groups = doc.groups;
    groups.push(LayoutGroup {
        id: id.clone(),
        name: name.trim().to_string(),
        routes: Vec::new(),
    });
    (LayoutDoc { groups, ..doc }, id)
}

/// Rename one group. Membership and order are untouched — moving pages is
/// `place_page`'s job, so a rename can never empty a group by accident.
pub fn rename_group(doc: LayoutDoc, group_id: &str, name: &str) -> Result<LayoutDoc, String> {
    let mut groups = doc.groups;
    let group = groups
        .iter_mut()
        .find(|g| g.id == group_id)
        .ok_or_else(|| format!("no group with id \"{group_id}\""))?;
    group.name = name.trim().to_string();
    Ok(LayoutDoc { groups, ..doc })
}

/// #501: remove one group. Its pages are NOT deleted — they fall back to the
/// ungrouped section, in their flow order, which is what the panel's
/// `removeGroup` (`design-layout.ts`) does and what "remove this grouping"
/// means. An unknown id is refused, so a stale id is an error rather than a
/// silent no-op the caller reads as success.
pub fn delete_group(doc: LayoutDoc, group_id: &str) -> Result<LayoutDoc, String> {
    let mut groups = doc.groups;
    let before = groups.len();
    groups.retain(|g| g.id != group_id);
    if groups.len() == before {
        return Err(format!("no group with id \"{group_id}\""));
    }
    Ok(LayoutDoc { groups, ..doc })
}

/// Move one group to a 1-based slot in the group list.
///
/// A MOVE, not a swap: removing then inserting displaces the groups between,
/// which is what the panel's `moveGroup` does (`design-layout.ts:209`) and what
/// "put this group third" means to a person.
///
/// A slot outside `1..=len` is refused rather than clamped, because a clamped
/// move lands somewhere the caller did not ask for — and a caller told the range
/// can re-read and ask for a slot that exists.
pub fn move_group(doc: LayoutDoc, group_id: &str, position: usize) -> Result<LayoutDoc, String> {
    let mut groups = doc.groups;
    let from = groups
        .iter()
        .position(|g| g.id == group_id)
        .ok_or_else(|| format!("no group with id \"{group_id}\""))?;
    let len = groups.len();
    if position < 1 || position > len {
        return Err(format!(
            "position {position} is out of range: there are {len} group(s), so 1..={len} is valid"
        ));
    }
    let group = groups.remove(from);
    groups.insert(position - 1, group);
    Ok(LayoutDoc { groups, ..doc })
}

/// Place `route` into a group and/or at a position.
///
/// Membership lives in a group's `routes`; position lives in the global
/// `route_order`. This writes both, so "move it and put it here" is one call
/// rather than two that can half-succeed (spec §6).
///
/// `position` is 1-based WITHIN THE RESULTING SECTION — the numbering the Pages
/// panel shows, not an index into the flow, which is global and sparse and
/// which no reader ever sees. `len + 1` is the append slot; anything outside
/// `1..=len + 1` is refused rather than clamped. A position not asked for at all
/// joins the section at its end, which is the slot `assignRoute` appends to.
///
/// The flow comes back MATERIALISED (spec §4 D6): `route_order` names every page
/// afterwards. Behaviourally invisible — `resolve_route_order` already appends
/// an unnamed page — but it means a placement expresses the whole arrangement
/// rather than part of it, which is what makes a position mean anything.
///
/// A placement touches at most two sections: the one the page LEFT and the one
/// it JOINED — and only ONE of them when the page does not change section, the
/// two roles collapsing onto the section that already holds it. A third
/// section's numbering cannot move, because its members' relative order in the
/// flow is untouched by inserting a page that is not one of them — worth stating
/// because the opposite is an easy thing to believe about a global flow, and
/// `placing_a_page_leaves_other_sections_alone` pins it. Within the affected
/// sections, the other pages DO renumber.
pub fn place_page(
    doc: LayoutDoc,
    known_routes: &[String],
    route: &str,
    group_id: Option<&str>,
    position: Option<usize>,
) -> Result<LayoutDoc, String> {
    if !known_routes.iter().any(|r| r == route) {
        return Err(format!("\"{route}\" is not a page in this project"));
    }
    if let Some(gid) = group_id {
        if !doc.groups.iter().any(|g| g.id == gid) {
            return Err(format!("no group with id \"{gid}\""));
        }
    }

    // The section the route lands in: the named group, else whatever claims it
    // today, else ungrouped. Read from the ORIGINAL document, before the
    // membership edit below, because that is what "its current section" means.
    let target: Option<String> = match group_id {
        Some(gid) => Some(gid.to_string()),
        None => doc
            .groups
            .iter()
            .find(|g| g.routes.iter().any(|r| r == route))
            .map(|g| g.id.clone()),
    };

    // The flow, resolved before the membership edit: a position is applied to
    // the arrangement the caller is looking at, not to the stored array, which
    // names only the pages the document was last written with.
    let mut flow = resolve_route_order(&doc, known_routes);
    flow.retain(|r| r != route);

    // Membership: exactly one group claims a route. A route two groups claim
    // displays under the first only (`panel_sections`), so leaving it in both
    // would store a claim no reader ever shows.
    let mut groups = doc.groups;
    for group in groups.iter_mut() {
        group.routes.retain(|r| r != route);
    }
    if let Some(gid) = &target {
        if let Some(group) = groups.iter_mut().find(|g| &g.id == gid) {
            // Assignment order — `assignRoute` appends, and position is carried
            // by the flow, not by this array.
            group.routes.push(route.to_string());
        }
    }

    let in_section = |candidate: &str, groups: &[LayoutGroup]| -> bool {
        match &target {
            Some(gid) => groups
                .iter()
                .any(|g| &g.id == gid && g.routes.iter().any(|r| r == candidate)),
            None => !groups.iter().any(|g| g.routes.iter().any(|r| r == candidate)),
        }
    };

    // Indices in `flow` of the pages already in the target section, in order.
    let section: Vec<usize> = flow
        .iter()
        .enumerate()
        .filter(|&(_, candidate)| in_section(candidate, &groups))
        .map(|(i, _)| i)
        .collect();

    let len = section.len();
    let at = match position {
        // No position asked for: join at the end of the section.
        None => len,
        Some(0) => {
            return Err(format!(
                "position 0 is out of range: positions start at 1, so 1..={} is valid",
                len + 1
            ))
        }
        Some(p) if p > len + 1 => {
            // "other": `len` counts the section AFTER the page being placed is
            // taken out of it, so a page reordered within the section that
            // already holds it — the only member of that section, say — would
            // otherwise be told the section holds 0 pages. The RANGE is right
            // either way, which is the number the caller actually needs.
            return Err(format!(
                "position {p} is out of range: this section holds {len} other page(s), \
                 so 1..={} is valid",
                len + 1
            ))
        }
        Some(p) => p - 1,
    };

    // `at < len` sits the route immediately before the page currently holding
    // that slot. `at == len` (the append slot) sits it immediately after the
    // last member, or at the end of the flow when the section is empty.
    let insert_at = if at < len {
        section[at]
    } else {
        section.last().map(|i| i + 1).unwrap_or(flow.len())
    };
    flow.insert(insert_at, route.to_string());

    Ok(LayoutDoc { route_order: flow, groups, ..doc })
}

// ---------------------------------------------------------------------------
// #508: the user flow — arrows between pages, and where each page sits
// ---------------------------------------------------------------------------

/// Add an arrow `from → to`. Returns the document and the minted edge id.
///
/// The route, self-loop and duplicate checks are made HERE as well as in
/// `validate` so an agent gets a sentence about the link it asked for rather
/// than a document-level one; `validate` still runs over the result and is the
/// rule's enforcement for the operator's PUT. The label's rules (trim, blank is
/// no label, length) live in `validate` only.
pub fn link_pages(
    doc: LayoutDoc,
    known_routes: &[String],
    from: &str,
    to: &str,
    label: Option<&str>,
) -> Result<(LayoutDoc, String), String> {
    for route in [from, to] {
        if !known_routes.iter().any(|r| r == route) {
            return Err(format!("\"{route}\" is not a page in this project"));
        }
    }
    if from == to {
        return Err(format!("a page cannot link to itself (\"{from}\")"));
    }
    if let Some(existing) = doc.edges.iter().find(|e| e.from == from && e.to == to) {
        return Err(format!(
            "\"{from}\" already links to \"{to}\" (edge \"{}\"); use update_link to relabel it",
            existing.id
        ));
    }
    if doc.edges.len() >= MAX_EDGES {
        return Err(format!("at most {MAX_EDGES} flow links are allowed"));
    }
    let existing: Vec<String> = doc.edges.iter().map(|e| e.id.clone()).collect();
    let id = mint_edge_id(&existing);
    let mut edges = doc.edges;
    edges.push(FlowEdge {
        id: id.clone(),
        from: from.to_string(),
        to: to.to_string(),
        label: label.map(str::to_string),
    });
    Ok((LayoutDoc { edges, ..doc }, id))
}

/// Resolve an edge by id, or by its `(from, to)` pair — the two ways a caller
/// can name one. Exactly one of the two must be given.
pub fn find_edge(
    doc: &LayoutDoc,
    edge_id: Option<&str>,
    from: Option<&str>,
    to: Option<&str>,
) -> Result<String, String> {
    match (edge_id, from, to) {
        (Some(id), None, None) => doc
            .edges
            .iter()
            .find(|e| e.id == id)
            .map(|e| e.id.clone())
            .ok_or_else(|| format!("no flow link with id \"{id}\"")),
        (None, Some(from), Some(to)) => doc
            .edges
            .iter()
            .find(|e| e.from == from && e.to == to)
            .map(|e| e.id.clone())
            .ok_or_else(|| format!("\"{from}\" does not link to \"{to}\"")),
        _ => Err("name the link by `edge_id`, or by both `from` and `to` (one way, not both)".into()),
    }
}

/// Remove one arrow. An unknown id is refused, like `delete_group`.
pub fn unlink_pages(doc: LayoutDoc, edge_id: &str) -> Result<LayoutDoc, String> {
    let mut edges = doc.edges;
    let before = edges.len();
    edges.retain(|e| e.id != edge_id);
    if edges.len() == before {
        return Err(format!("no flow link with id \"{edge_id}\""));
    }
    Ok(LayoutDoc { edges, ..doc })
}

/// Relabel one arrow; `None` (or a blank label, which `validate` normalises to
/// `None`) clears it.
pub fn update_link(doc: LayoutDoc, edge_id: &str, label: Option<&str>) -> Result<LayoutDoc, String> {
    let mut edges = doc.edges;
    let edge = edges
        .iter_mut()
        .find(|e| e.id == edge_id)
        .ok_or_else(|| format!("no flow link with id \"{edge_id}\""))?;
    edge.label = label.map(str::to_string);
    Ok(LayoutDoc { edges, ..doc })
}

/// Pin a page's node on the Flow canvas. Coordinates are clamped by `validate`;
/// a non-finite one is refused there.
pub fn set_position(
    doc: LayoutDoc,
    known_routes: &[String],
    route: &str,
    x: f64,
    y: f64,
) -> Result<LayoutDoc, String> {
    if !known_routes.iter().any(|r| r == route) {
        return Err(format!("\"{route}\" is not a page in this project"));
    }
    let mut positions = doc.positions;
    positions.insert(route.to_string(), FlowPosition { x, y });
    Ok(LayoutDoc { positions, ..doc })
}

/// #508: one arrow of the user flow — "from this screen the user goes there".
/// Directed; `label` names the path ("new user", "existing user").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlowEdge {
    pub id: String,
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// #508: a page node's fixed place on the Flow canvas, in canvas units.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct FlowPosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayoutGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub routes: Vec<String>,
}

/// #1061: an app of the design project: the folder its pages live in
/// (`pages/<slug>/`, routes `/<slug>/...`) and the name people see. An app can
/// be listed before it has a page; one whose pages exist but that is not
/// listed shows under its slug.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LayoutApp {
    pub slug: String,
    pub name: String,
}

pub const MAX_APPS: usize = 24;

// Not `Eq`: `positions` holds floats.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutDoc {
    #[serde(default)]
    pub view: DesignView,
    #[serde(default)]
    pub route_order: Vec<String>,
    #[serde(default)]
    pub groups: Vec<LayoutGroup>,
    /// Display labels, route → human name. A *label* only: the page's own title
    /// and the real app are untouched. Absent for a route that has never been
    /// renamed, which is why every reader must fall back to the manifest title.
    #[serde(default)]
    pub page_labels: HashMap<String, String>,
    /// #508: the user flow's arrows, in creation order. Absent in a document
    /// written before #508, hence the default.
    #[serde(default)]
    pub edges: Vec<FlowEdge>,
    /// #508: route → fixed node position on the Flow canvas. A page with no
    /// entry is placed by the client's own auto-layout. Ordered so the stored
    /// bytes are stable across writes.
    #[serde(default)]
    pub positions: BTreeMap<String, FlowPosition>,
    /// #1061: the project's apps, in the order the switcher shows them. The
    /// default app (pages at `/`, `/<page>`) is implicit and never listed.
    #[serde(default)]
    pub apps: Vec<LayoutApp>,
}

/// What a project has before anyone has arranged anything: today's view, every
/// page in manifest order, nothing grouped.
pub fn default_doc() -> LayoutDoc {
    LayoutDoc {
        view: DesignView::Rows,
        route_order: Vec::new(),
        groups: Vec::new(),
        page_labels: HashMap::new(),
        edges: Vec::new(),
        positions: BTreeMap::new(),
        apps: Vec::new(),
    }
}

/// Tolerant on shape, strict on syntax. A caller that cannot parse falls back to
/// `default_doc()` rather than erroring the read.
pub fn parse(raw: &str) -> Result<LayoutDoc, String> {
    serde_json::from_str::<LayoutDoc>(raw).map_err(|e| format!("invalid layout document: {e}"))
}

pub fn to_json_string(doc: &LayoutDoc) -> String {
    // Serialising our own plain struct cannot fail; a panic here would be a bug
    // in this module, not bad input.
    serde_json::to_string(doc).expect("LayoutDoc serialises")
}

pub fn to_value(doc: &LayoutDoc) -> serde_json::Value {
    serde_json::to_value(doc).expect("LayoutDoc serialises")
}

/// Strict: everything a client sends must be renderable against the live
/// manifest. Names are trimmed and the document comes back normalised, so what
/// is stored is exactly what a later read will parse.
pub fn validate(doc: LayoutDoc, known_routes: &[String]) -> Result<LayoutDoc, String> {
    let apps = validate_apps(doc.apps)?;
    if doc.groups.len() > MAX_GROUPS {
        return Err(format!("at most {MAX_GROUPS} page groups are allowed"));
    }
    let known: HashSet<&str> = known_routes.iter().map(String::as_str).collect();

    let mut seen_names: HashSet<String> = HashSet::new();
    let mut claimed: HashSet<String> = HashSet::new();
    let mut groups = Vec::with_capacity(doc.groups.len());

    for group in doc.groups {
        let name = group.name.trim().to_string();
        if name.is_empty() {
            return Err("a group name cannot be empty".into());
        }
        if name.chars().count() > MAX_GROUP_NAME {
            return Err(format!("a group name is limited to {MAX_GROUP_NAME} characters"));
        }
        if !seen_names.insert(name.to_lowercase()) {
            return Err(format!("the group name \"{name}\" is already used"));
        }
        let id = group.id.trim().to_string();
        if id.is_empty() || id.chars().count() > MAX_GROUP_ID {
            return Err("a group needs a non-empty id of at most 64 characters".into());
        }

        let mut routes = Vec::with_capacity(group.routes.len());
        for route in group.routes {
            if !known.contains(route.as_str()) {
                return Err(format!("\"{route}\" is not a page in this project"));
            }
            if !claimed.insert(route.clone()) {
                return Err(format!("\"{route}\" is already in another group"));
            }
            routes.push(route);
        }
        groups.push(LayoutGroup { id, name, routes });
    }

    // Order is advisory but still names pages, so unknown entries are refused
    // for the same reason as group routes: a client sending one is stale.
    let mut route_order = Vec::with_capacity(doc.route_order.len());
    let mut seen_order: HashSet<String> = HashSet::new();
    for route in doc.route_order {
        if !known.contains(route.as_str()) {
            return Err(format!("\"{route}\" is not a page in this project"));
        }
        if seen_order.insert(route.clone()) {
            route_order.push(route);
        }
    }

    // Same rule as group routes: a label names a page, so a stale client
    // sending one for a route that does not exist is refused rather than stored.
    let mut page_labels = HashMap::with_capacity(doc.page_labels.len());
    for (route, label) in doc.page_labels {
        if !known.contains(route.as_str()) {
            return Err(format!("\"{route}\" is not a page in this project"));
        }
        let label = label.trim().to_string();
        if label.is_empty() {
            return Err(format!("the label for \"{route}\" cannot be empty"));
        }
        if label.chars().count() > MAX_LABEL {
            return Err(format!("a page label is limited to {MAX_LABEL} characters"));
        }
        page_labels.insert(route, label);
    }

    // #508: the flow. Same stance as groups — a stale route is refused, not
    // dropped — plus the graph's own rules: no self-loop, one arrow per
    // directed pair, unique ids.
    if doc.edges.len() > MAX_EDGES {
        return Err(format!("at most {MAX_EDGES} flow links are allowed"));
    }
    let mut edge_ids: HashSet<String> = HashSet::new();
    let mut pairs: HashSet<(String, String)> = HashSet::new();
    let mut edges = Vec::with_capacity(doc.edges.len());
    for edge in doc.edges {
        let id = edge.id.trim().to_string();
        if id.is_empty() || id.chars().count() > MAX_GROUP_ID {
            return Err("a flow link needs a non-empty id of at most 64 characters".into());
        }
        if !edge_ids.insert(id.clone()) {
            return Err(format!("the flow link id \"{id}\" is used twice"));
        }
        for route in [&edge.from, &edge.to] {
            if !known.contains(route.as_str()) {
                return Err(format!("\"{route}\" is not a page in this project"));
            }
        }
        if edge.from == edge.to {
            return Err(format!("a page cannot link to itself (\"{}\")", edge.from));
        }
        if !pairs.insert((edge.from.clone(), edge.to.clone())) {
            return Err(format!("\"{}\" already links to \"{}\"", edge.from, edge.to));
        }
        let label = match edge.label.map(|l| l.trim().to_string()) {
            Some(l) if l.is_empty() => None,
            Some(l) if l.chars().count() > MAX_EDGE_LABEL => {
                return Err(format!("a flow link label is limited to {MAX_EDGE_LABEL} characters"));
            }
            other => other,
        };
        edges.push(FlowEdge { id, from: edge.from, to: edge.to, label });
    }

    let mut positions = BTreeMap::new();
    for (route, pos) in doc.positions {
        if !known.contains(route.as_str()) {
            return Err(format!("\"{route}\" is not a page in this project"));
        }
        if !pos.x.is_finite() || !pos.y.is_finite() {
            return Err(format!("the position of \"{route}\" must be finite numbers"));
        }
        positions.insert(
            route,
            FlowPosition {
                x: pos.x.clamp(-MAX_COORD, MAX_COORD),
                y: pos.y.clamp(-MAX_COORD, MAX_COORD),
            },
        );
    }

    Ok(LayoutDoc { view: doc.view, route_order, groups, page_labels, edges, positions, apps })
}

/// #1061: an app list is a set of real folder names, each named once.
fn validate_apps(apps: Vec<LayoutApp>) -> Result<Vec<LayoutApp>, String> {
    if apps.len() > MAX_APPS {
        return Err(format!("at most {MAX_APPS} apps are allowed"));
    }
    let mut slugs: HashSet<String> = HashSet::new();
    let mut names: HashSet<String> = HashSet::new();
    let mut out = Vec::with_capacity(apps.len());
    for app in apps {
        let slug = app.slug.trim().to_string();
        if !crate::manifest::is_app_name(&slug) {
            return Err(format!(
                "\"{slug}\" can't be an app: use lowercase letters, digits, - or _, and not {}",
                crate::manifest::RESERVED_APPS.join(" or ")
            ));
        }
        let name = app.name.trim().to_string();
        if name.is_empty() || name.chars().count() > MAX_GROUP_NAME {
            return Err(format!("an app name is 1 to {MAX_GROUP_NAME} characters"));
        }
        if !slugs.insert(slug.clone()) {
            return Err(format!("the app \"{slug}\" is listed twice"));
        }
        if !names.insert(name.to_lowercase()) {
            return Err(format!("the app name \"{name}\" is already used"));
        }
        out.push(LayoutApp { slug, name });
    }
    Ok(out)
}

/// The presentation order — the FLOW — resolved over the pages the project
/// actually has: the stored `route_order` first, then every route it does not
/// name, appended in the order `known_routes` arrives in.
///
/// The mirror of the client's `resolveRouteOrder`
/// (`v2_fe/src/lib/design-layout.ts`), and the reason a read can answer at all:
/// the stored order is SPARSE. A page added after the document was written is
/// not in it, and `filter_to_known` has just dropped the pages that are gone,
/// so the stored list on its own is not an arrangement. Total and lossless: the
/// result is a permutation of `known_routes`, so every page has exactly one
/// position and none has two.
///
/// Repeats are dropped FIRST-WINS, the rule `validate` stores by
/// (`seen_order`), so a hand-edited document naming a page twice still lists it
/// once — and the unknown-route filter is repeated here rather than assumed,
/// because this is also called on a document that has not been through
/// `filter_to_known`.
pub fn resolve_route_order(doc: &LayoutDoc, known_routes: &[String]) -> Vec<String> {
    let known: HashSet<&str> = known_routes.iter().map(String::as_str).collect();
    let mut seen: HashSet<&str> = HashSet::new();
    let mut flow: Vec<String> = Vec::with_capacity(known_routes.len());
    for route in &doc.route_order {
        if !known.contains(route.as_str()) || !seen.insert(route.as_str()) {
            continue;
        }
        flow.push(route.clone());
    }
    for route in known_routes {
        if !seen.contains(route.as_str()) {
            flow.push(route.clone());
        }
    }
    flow
}

/// The Pages panel's two halves, as `groupedPages` builds them
/// (`v2_fe/src/pages/design/pages-order.ts`): each group with the pages it
/// claims, then the pages no listed group claims. Both lists are in flow order.
///
/// Three rules, all of them the panel's, and each one is the answer to a
/// question the raw document does not answer:
///  * a group's pages are read in RESOLVED-flow order, never in the order the
///    group's own `routes` array happens to hold — that array is assignment
///    order (`assignRoute` appends), which is not an arrangement;
///  * a route two groups both claim lists under the FIRST of them, which is what
///    makes the two halves a PARTITION of `known_routes`: every page is listed
///    exactly once, and no page is listed twice;
///  * an empty group keeps its section — `createGroup` makes one, the panel
///    draws it with its move arrows, so dropping it here would report an
///    arrangement the operator is not looking at.
pub fn panel_sections(doc: &LayoutDoc, known_routes: &[String]) -> (Vec<LayoutGroup>, Vec<String>) {
    let flow = resolve_route_order(doc, known_routes);
    let mut claimed: HashSet<&str> = HashSet::new();
    let mut groups = Vec::with_capacity(doc.groups.len());
    for group in &doc.groups {
        let mut routes = Vec::new();
        for route in &flow {
            if claimed.contains(route.as_str()) || !group.routes.iter().any(|r| r == route) {
                continue;
            }
            claimed.insert(route.as_str());
            routes.push(route.clone());
        }
        groups.push(LayoutGroup { id: group.id.clone(), name: group.name.clone(), routes });
    }
    let ungrouped: Vec<String> = flow
        .iter()
        .filter(|route| !claimed.contains(route.as_str()))
        .cloned()
        .collect();
    (groups, ungrouped)
}

/// The name a page is listed under: its label if the document has one, else the
/// manifest's own title.
///
/// The server's half of `pageLabel` (`v2_fe/src/lib/design-layout.ts`), and the
/// composite `agent_views::read_layout` writes into `pages[].name`. It lives
/// here, beside the panel's other two rules, so the shared case table can pin
/// it: the label-or-title CHOICE is implemented twice — here and in the client —
/// and a table asserting only the flow and the sections left it free to drift
/// (emptying `pageLabels` inside `normalizeLayout` kept both readers green).
///
/// A label is ABSENT rather than blank for a page that has never been renamed
/// (`validate` refuses a blank one), so absence is the fallback case and this
/// trims nothing. `pageLabel` re-checks its label for truthiness as
/// belt-and-braces over a document that has not been through `normalizeLayout`.
pub fn page_name(doc: &LayoutDoc, route: &str, title: &str) -> String {
    doc.page_labels.get(route).cloned().unwrap_or_else(|| title.to_string())
}

/// Forgiving read path: drop routes the manifest no longer has, keep the group
/// (a grouping is a decision about the project, and one deleted page is not
/// grounds to throw it away). A flow link touching a gone page goes with it —
/// an arrow with a missing end has nothing to draw — as does the page's
/// position, so a trashed page never wedges the next write.
pub fn filter_to_known(doc: LayoutDoc, known_routes: &[String]) -> LayoutDoc {
    let known: HashSet<&str> = known_routes.iter().map(String::as_str).collect();
    LayoutDoc {
        view: doc.view,
        route_order: doc
            .route_order
            .into_iter()
            .filter(|r| known.contains(r.as_str()))
            .collect(),
        groups: doc
            .groups
            .into_iter()
            .map(|g| LayoutGroup {
                routes: g.routes.into_iter().filter(|r| known.contains(r.as_str())).collect(),
                ..g
            })
            .collect(),
        page_labels: doc
            .page_labels
            .into_iter()
            .filter(|(route, _)| known.contains(route.as_str()))
            .collect(),
        edges: doc
            .edges
            .into_iter()
            .filter(|e| known.contains(e.from.as_str()) && known.contains(e.to.as_str()))
            .collect(),
        positions: doc
            .positions
            .into_iter()
            .filter(|(route, _)| known.contains(route.as_str()))
            .collect(),
        // Apps are folders, not pages: a list entry stays until it is removed.
        apps: doc.apps,
    }
}

/// #682: rename one page's LABEL — the name the Pages panel lists it under.
/// `None` (or a blank string) CLEARS it, which is the honest way back to the
/// manifest title: a label is an override, so removing it is a value, not an
/// error. The route must exist; a label names a page.
pub fn set_label(
    doc: LayoutDoc,
    known_routes: &[String],
    route: &str,
    label: Option<&str>,
) -> Result<LayoutDoc, String> {
    if !known_routes.iter().any(|known| known == route) {
        return Err(format!("\"{route}\" is not a page in this project"));
    }
    let mut doc = doc;
    match label.map(str::trim).filter(|text| !text.is_empty()) {
        Some(label) => {
            if label.chars().count() > MAX_LABEL {
                return Err(format!("a page label is limited to {MAX_LABEL} characters"));
            }
            doc.page_labels.insert(route.to_string(), label.to_string());
        }
        None => {
            doc.page_labels.remove(route);
        }
    }
    Ok(doc)
}

/// #682: move a page's ROUTE, with every reference in the arrangement
/// following it: its place in the flow order, its group memberships, its
/// label, both ends of every arrow that touched it, and its pinned position.
///
/// Pure because the alternative — a route rename that updates the page file
/// but leaves the arrangement pointing at a route nobody serves — is a silent
/// half-migration, and this is the half that can be tested exhaustively.
/// (The other half, references inside page fragments, is `rename::rewrite_hrefs`.)
pub fn rename_route(doc: LayoutDoc, from: &str, to: &str) -> LayoutDoc {
    let mut doc = doc;
    for route in doc.route_order.iter_mut() {
        if route == from {
            *route = to.to_string();
        }
    }
    for group in doc.groups.iter_mut() {
        for route in group.routes.iter_mut() {
            if route == from {
                *route = to.to_string();
            }
        }
    }
    if let Some(label) = doc.page_labels.remove(from) {
        doc.page_labels.insert(to.to_string(), label);
    }
    for edge in doc.edges.iter_mut() {
        if edge.from == from {
            edge.from = to.to_string();
        }
        if edge.to == from {
            edge.to = to.to_string();
        }
    }
    if let Some(position) = doc.positions.remove(from) {
        doc.positions.insert(to.to_string(), position);
    }
    doc
}

#[cfg(test)]
mod rename_tests {
    use super::*;

    fn doc() -> LayoutDoc {
        LayoutDoc {
            view: DesignView::Groups,
            route_order: vec!["/a".into(), "/b".into()],
            groups: vec![LayoutGroup { id: "g1".into(), name: "One".into(), routes: vec!["/a".into(), "/b".into()] }],
            page_labels: [("/a".to_string(), "Alpha".to_string())].into_iter().collect(),
            edges: vec![FlowEdge { id: "e1".into(), from: "/a".into(), to: "/b".into(), label: Some("next".into()) }],
            positions: [("/a".to_string(), FlowPosition { x: 1.0, y: 2.0 })].into_iter().collect(),
            apps: Vec::new(),
        }
    }

    #[test]
    fn renaming_a_route_moves_every_reference() {
        let next = rename_route(doc(), "/a", "/renamed");
        assert_eq!(next.route_order, ["/renamed", "/b"]);
        assert_eq!(next.groups[0].routes, ["/renamed", "/b"]);
        assert_eq!(next.page_labels.get("/renamed").map(String::as_str), Some("Alpha"));
        assert!(!next.page_labels.contains_key("/a"), "the old key is gone, not duplicated");
        assert_eq!(next.edges[0].from, "/renamed");
        assert_eq!(next.edges[0].to, "/b", "the other end is untouched");
        assert!(next.positions.contains_key("/renamed"));
        assert!(!next.positions.contains_key("/a"));
    }

    #[test]
    fn renaming_an_end_of_an_arrow_moves_that_end_only() {
        let next = rename_route(doc(), "/b", "/c");
        assert_eq!(next.edges[0].from, "/a");
        assert_eq!(next.edges[0].to, "/c");
    }

    #[test]
    fn set_label_sets_clears_and_refuses_unknown_routes() {
        let known = vec!["/a".to_string(), "/b".to_string()];
        let labelled = set_label(doc(), &known, "/b", Some("  Beta  ")).unwrap();
        assert_eq!(labelled.page_labels.get("/b").map(String::as_str), Some("Beta"), "trimmed");
        assert_eq!(labelled.page_labels.get("/a").map(String::as_str), Some("Alpha"), "others kept");

        let cleared = set_label(labelled.clone(), &known, "/a", None).unwrap();
        assert!(!cleared.page_labels.contains_key("/a"));
        let blanked = set_label(labelled, &known, "/a", Some("   ")).unwrap();
        assert!(!blanked.page_labels.contains_key("/a"), "a blank label clears, it does not error");

        assert!(set_label(doc(), &known, "/ghost", Some("x")).is_err(), "a label names a page");
        let too_long = "x".repeat(MAX_LABEL + 1);
        assert!(set_label(doc(), &known, "/a", Some(&too_long)).is_err());
    }
}
