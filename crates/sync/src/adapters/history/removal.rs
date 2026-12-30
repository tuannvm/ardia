use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use state::ProfileId;
use state::actions::Action;
use state::history::page_key;
use state::sync::SyncDoc;
use state::sync_engine::scope::Extraction;
use sync_protocol::history::history_since_ms;

use super::{CycleContext, HistoryValue};
use crate::SyncEngine;

pub(crate) const REMOVALS: &str = "historyRemovals";

pub struct HistoryRemoval {
    profile: ProfileId,
    pages: Vec<String>,
    since: Option<i64>,
    until: i64,
}

fn digest(url: &str) -> String {
    let (document, route) = page_key(url);
    let hash = Sha256::new()
        .chain_update(document)
        .chain_update([0])
        .chain_update(route);
    format!("{:x}", hash.finalize())
}

impl HistoryRemoval {
    pub fn from_action(action: &Action, now: impl FnOnce() -> i64) -> Option<Self> {
        let (profile, pages, since, until) = match action {
            Action::RemoveHistory { profile, url } => (profile, vec![digest(url)], None, now()),
            Action::RemoveHistoryPages { profile, urls } if !urls.is_empty() => (
                profile,
                urls.iter().map(|url| digest(url)).collect(),
                None,
                now(),
            ),
            Action::ClearHistory {
                profile,
                since,
                until,
            } => (profile, Vec::new(), *since, *until),
            _ => return None,
        };
        if profile.is_incognito() {
            return None;
        }
        Some(Self {
            profile: profile.clone(),
            pages,
            since,
            until,
        })
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Removals {
    pages: BTreeMap<String, i64>,
    ranges: Vec<(i64, i64)>,
    #[serde(skip)]
    targets: HashSet<String>,
}

fn scope(doc: &SyncDoc, profile: &ProfileId) -> Option<String> {
    let link = doc.profiles.get(profile.as_str())?;
    (doc.enabled && link.enabled && doc.types.get("history") == Some(&true))
        .then(|| crate::profile_scope(&link.sync_id))
}

impl SyncEngine {
    pub fn record_history_removal(self: &Arc<Self>, removal: HistoryRemoval) {
        let state = self.host.state();
        let owner = state
            .profiles
            .get(&removal.profile)
            .and_then(|profile| profile.data_id.as_deref())
            .map(ProfileId::new)
            .unwrap_or(removal.profile);
        let mut doc = self.doc.lock();
        let Some(scope) = scope(&doc, &owner) else {
            return;
        };
        let all = doc
            .extra
            .entry(REMOVALS)
            .or_insert_with(|| Value::Object(Default::default()));
        let Some(all) = all.as_object_mut() else {
            return;
        };
        let mut pending: Removals = all
            .get(&scope)
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let until = removal.until;
        let oldest = history_since_ms(until);
        pending.pages.retain(|_, at| *at >= oldest);
        pending.ranges.retain(|(_, end)| *end >= oldest);
        if removal.pages.is_empty() {
            let since = removal.since.unwrap_or(0);
            if removal.since.is_none() {
                pending.pages.retain(|_, at| *at > until);
                pending.ranges.retain(|(_, end)| *end > until);
            }
            pending.ranges.push((since, until));
        } else {
            for page in removal.pages {
                pending.pages.insert(page, until);
            }
        }
        all.insert(scope, serde_json::json!(pending));
        drop(doc);
        self.queue_setting_edit(|_| {}, |engine, _| engine.save_doc_now().is_ok(), None);
        self.note_store_edit();
    }
}

impl Removals {
    pub(super) fn read(cycle: &CycleContext, profile: &ProfileId) -> Option<(String, Self)> {
        let doc = cycle.doc.lock();
        let scope = scope(&doc, profile)?;
        let saved = doc.extra.get(REMOVALS)?.get(&scope)?;
        Some((scope, serde_json::from_value(saved.clone()).ok()?))
    }

    pub(super) fn remove(&mut self, key: &str, value: &mut HistoryValue) {
        let page = (!self.pages.is_empty()).then(|| digest(super::record_id(super::HISTORY, key)));
        let until = page.as_ref().and_then(|id| self.pages.get(id));
        let before = value.vt.len();
        value.vt.retain(|at| {
            until.is_none_or(|end| at > end)
                && !self
                    .ranges
                    .iter()
                    .any(|(start, end)| start <= at && at <= end)
        });
        if before != value.vt.len() {
            self.targets.insert(key.to_owned());
            value.n = f64::from(u32::try_from(value.vt.len()).unwrap_or(u32::MAX));
        }
    }

    pub(super) fn settle(
        self,
        cycle: &CycleContext,
        scope: String,
        extraction: Extraction,
    ) -> Extraction {
        let doc = cycle.doc.clone();
        let saved = serde_json::json!(self);
        extraction.on_published(move |keys| {
            if !self.targets.is_subset(keys) {
                return;
            }
            let mut doc = doc.lock();
            if let Some(all) = doc.extra.get_mut(REMOVALS).and_then(Value::as_object_mut)
                && all.get(&scope) == Some(&saved)
            {
                all.remove(&scope);
                if all.is_empty() {
                    doc.extra.shift_remove(REMOVALS);
                }
            }
        })
    }
}
