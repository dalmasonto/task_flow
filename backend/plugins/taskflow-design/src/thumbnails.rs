//! Server thumbnails (design page performance, 2026-12-06).
//!
//! WHY. The canvas shows a picture for every board without a live iframe. Those
//! pictures used to be made in the browser (a hidden iframe loads the page and
//! the page draws itself), so a cold visit to 150 screens was 150 page loads on
//! the viewer's device: a phone hung. Here the server renders each route once
//! per version with the existing renderer and stores a small WebP; the canvas
//! just shows images.
//!
//! STALENESS. A picture is shown only while its `stamp` equals the route's
//! current stamp ([`route_stamps`]), the same formula the frontend's
//! `routeVisualStamps` uses. A write moves the stamp, so the next request
//! re-renders exactly the routes that changed.

use std::collections::HashMap;

use crate::manifest::DesignManifest;
use crate::models::{DesignThumbnail, design_thumbnail};

/// Every route's visual stamp:
/// `{route version}|{tokens version}|{resources version}|{name@version,…}` over
/// the components the route uses, sorted. Must stay byte-identical to
/// `routeVisualStamps` in `v2_fe/src/pages/design/design-snapshots.ts`.
pub fn route_stamps(m: &DesignManifest) -> HashMap<String, String> {
    let mut by_route: HashMap<&str, Vec<String>> = HashMap::new();
    for c in &m.components {
        let tag = format!("{}@{}", c.name, c.version);
        for route in &c.used_on {
            by_route.entry(route.as_str()).or_default().push(tag.clone());
        }
    }
    m.routes
        .iter()
        .map(|r| {
            let mut tags = by_route.remove(r.path.as_str()).unwrap_or_default();
            tags.sort();
            (r.path.clone(), format!("{}|{}|{}|{}", r.version, m.tokens_version, m.resources_version, tags.join(",")))
        })
        .collect()
}

/// The stored thumbnail for one (route, device, theme), whatever its stamp.
pub async fn current(project: i64, route: &str, device: &str, theme: &str) -> Option<DesignThumbnail> {
    DesignThumbnail::objects()
        .filter(
            design_thumbnail::PROJECT.eq(project)
                & design_thumbnail::ROUTE.eq(route.to_string())
                & design_thumbnail::DEVICE.eq(device.to_string())
                & design_thumbnail::THEME.eq(theme.to_string()),
        )
        .first()
        .await
        .ok()
        .flatten()
}
