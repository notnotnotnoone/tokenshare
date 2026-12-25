//! Runs one friend's session on the lender's own tool.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Result};
use chrono::Utc;
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{error, info, warn};

use tokenshare_core::acp::{self, PathMap};
use tokenshare_core::git_sync;
use tokenshare_core::grant::{Grant, GrantDecision, LocalProvider};
use tokenshare_core::protocol::{AcpStreamHello, BorrowerToLenderFrame, LenderToBorrowerFrame};
use tokenshare_core::quotas::BorrowedGrantQuotaState;
use tokenshare_core::scoreboard::UsageRecord;

use crate::acp_runner::{extract_usage_from_acp_line, AcpChildHandle, TurnUsage};
use crate::p2p::{format_deny_reason, judge_grant, write_lender_frame, TokenShareNode};
use crate::quota_reader::refresh_soon;
use crate::state::SharedThread;
use crate::tools::find_tool;

const NOT_FOUND: i64 = -32601;
const REFUSED: i64 = -32029;

/// Longer than it takes to notice that a friend's previous connection has dropped.
const FOLDER_WAIT: Duration = Duration::from_secs(40);

/// How long opening a thread waits for the project to download. T3 Code gives up on the whole
/// thing after 90 seconds; the first prompt waits for the rest.
const OPENING_WAIT: Duration = Duration::from_secs(20);

type Send = iroh::endpoint::SendStream;
type Recv = BufReader<iroh::endpoint::RecvStream>;

pub(crate) struct LenderSession<'a> {
    node: &'a TokenShareNode,
    hello: &'a AcpStreamHello,
    grant: &'a Grant,
    provider: &'a LocalProvider,
    /// Project copies this session has taken, with the folder each one stands in for.
    copies: HashMap<String, PathMap>,
    /// `session/new` requests waiting for the tool to name the thread.
    opening: Vec<Value>,
    /// Prompts the tool is working on, with the turn each one is counted as.
    prompting: Vec<(Value, u64)>,
}

impl<'a> LenderSession<'a> {
    pub fn new(
        node: &'a TokenShareNode,
        hello: &'a AcpStreamHello,
        grant: &'a Grant,
        provider: &'a LocalProvider,
    ) -> Self {
        Self {
            node,
            hello,
            grant,
            provider,
            copies: HashMap::new(),
            opening: Vec::new(),
            prompting: Vec::new(),
        }
    }

    /// Relays messages until either side ends the session, then removes the project copies.
    pub async fn run(
        mut self,
        send: &mut Send,
        reader: Recv,
        quota: BorrowedGrantQuotaState,
    ) -> Result<()> {
        let result = self.relay(send, reader, quota).await;
        for (_, turn) in std::mem::take(&mut self.prompting) {
            self.end_turn(turn, 0.0);
        }
        let shadow_ref = git_sync::shadow_ref_name(&self.hello.session_id);
        for name in self.copies.into_keys() {
            let (copy, sref) = (copies_dir(self.node).join(&name), shadow_ref.clone());
            let _ = tokio::task::spawn_blocking(move || {
                if let Err(e) = git_sync::remove_lender_worktree(&copy, &sref) {
                    warn!("could not remove {}: {e:#}", copy.display());
                }
            })
            .await;
            folders_in_use(self.node).remove(&name);
        }
        result
    }

    async fn relay(
        &mut self,
        send: &mut Send,
        reader: Recv,
        quota: BorrowedGrantQuotaState,
    ) -> Result<()> {
        // Say so now rather than after T3 Code has opened a thread that can't work.
        let Some(launch) = find_tool(self.provider, &self.node.store.data_dir) else {
            return write_lender_frame(send, &self.tool_problem("isn't set up")).await;
        };
        // Not inside a project copy: Windows can't remove a folder a program was started in.
        let start_folder = copies_dir(self.node);
        std::fs::create_dir_all(&start_folder)?;
        let mut child = match AcpChildHandle::spawn(&launch, &start_folder) {
            Ok(child) => child,
            Err(e) => {
                error!("{e:#}");
                return write_lender_frame(send, &self.tool_problem("wouldn't start")).await;
            }
        };
        info!(
            "Started session {} for '{}' on '{}'",
            self.hello.session_id, self.hello.borrower_name, self.provider.display_name
        );
        let result = self.relay_to(&mut child, send, reader, quota).await;
        child.stop().await;
        result
    }

    async fn relay_to(
        &mut self,
        child: &mut AcpChildHandle,
        send: &mut Send,
        reader: Recv,
        quota: BorrowedGrantQuotaState,
    ) -> Result<()> {
        let session_id = self.hello.session_id.clone();
        write_lender_frame(send, &LenderToBorrowerFrame::Ready { session_id, quota }).await?;

        // `next_line` keeps a half-received line when the other branch wins. `read_line` loses it.
        let mut frames = reader.lines();
        loop {
            tokio::select! {
                frame = frames.next_line() => {
                    let Ok(Some(raw)) = frame else { return Ok(()) };
                    let frame = match serde_json::from_str(raw.trim()) {
                        Ok(frame) => frame,
                        // Probably a newer version of TokenShare on the other side.
                        Err(e) => {
                            warn!("skipped a message: {e}");
                            continue;
                        }
                    };
                    match frame {
                        BorrowerToLenderFrame::SyncBeforePrompt { shadow_ref, git_remote_url, acp_session_id, .. } => {
                            let result = self.fetch_project(acp_session_id, git_remote_url, shadow_ref).await;
                            write_lender_frame(send, &sync_ack(result)).await?;
                        }
                        BorrowerToLenderFrame::SyncAfterPrompt { acp_session_id, .. } => {
                            let result = self.return_changes(acp_session_id).await;
                            write_lender_frame(send, &sync_ack(result)).await?;
                        }
                        BorrowerToLenderFrame::AcpJsonRpc { line, subfolder } => {
                            let Ok(mut message) = serde_json::from_str::<Value>(&line) else { continue };
                            if let Err((code, why)) = self.admit(&mut message, subfolder).await? {
                                if let Some(id) = message.get("id") {
                                    reply(send, &acp::error_reply(id, code, &why)).await?;
                                }
                                if code == REFUSED {
                                    if let Some(quota) = self.current_quota().await {
                                        write_lender_frame(send, &LenderToBorrowerFrame::QuotaUpdate { quota }).await?;
                                    }
                                }
                                continue;
                            }
                            if let Err(e) = child.send_line(&message.to_string()).await {
                                error!("failed writing to {}: {e}", self.provider.display_name);
                                return write_lender_frame(send, &self.tool_problem("stopped working")).await;
                            }
                        }
                        BorrowerToLenderFrame::Close => return Ok(()),
                    }
                }
                line = child.stdout_rx.recv() => {
                    let Some(line) = line else {
                        return write_lender_frame(send, &self.tool_problem("stopped working")).await;
                    };
                    // Tools sometimes print plain text, which T3 Code can't read.
                    let Ok(mut message) = serde_json::from_str::<Value>(&line) else { continue };
                    let usage = extract_usage_from_acp_line(&line);
                    if message.get("method").is_none() {
                        let done = self.prompting.iter().position(|(id, _)| message.get("id") == Some(id));
                        if let Some(at) = done {
                            let (_, turn) = self.prompting.remove(at);
                            self.end_turn(turn, usage.map_or(0.0, |u| u.estimated_usd));
                        }
                    }
                    if let Some(usage) = usage {
                        if let Some(quota) = self.record_usage(usage).await {
                            write_lender_frame(send, &LenderToBorrowerFrame::QuotaUpdate { quota }).await?;
                        }
                    }
                    self.remember_new_thread(&message).await?;
                    acp::hide_unshared_features(&mut message);
                    for paths in self.copies.values() {
                        paths.to_borrower(&mut message);
                    }
                    reply(send, &message).await?;
                }
            }
        }
    }

    /// Checks a message from the borrower and fits it to this computer. The inner error is what
    /// to tell the borrower.
    async fn admit(
        &mut self,
        message: &mut Value,
        subfolder: Option<String>,
    ) -> Result<std::result::Result<(), (i64, String)>> {
        let Some(method) = acp::method(message).map(str::to_string) else {
            return Ok(Ok(())); // An answer to something the tool asked.
        };
        if !acp::is_shared(&method) {
            return Ok(Err((NOT_FOUND, format!("{method} isn't available on a shared plan."))));
        }
        let thread = acp::session_id(message).map(str::to_string);
        // Ids of the lender's own chats must not work, only ones this friend opened.
        if let Some(id) = &thread {
            if self.folder_of(id).await.is_none() {
                return Ok(Err((
                    REFUSED,
                    "This thread isn't available any more. Start a new one.".into(),
                )));
            }
        }
        // Only new prompts are stopped, so a turn that is already running can finish.
        if method == "session/prompt" {
            if let Some(why) = self.reason_to_refuse().await {
                return Ok(Err((REFUSED, why)));
            }
            if let Some(id) = message.get("id") {
                self.prompting.push((id.clone(), self.node.store.start_turn(self.grant)));
            }
        }

        let name = match &thread {
            Some(id) => self.folder_of(id).await,
            None if method == "session/new" => Some(self.hello.session_id.clone()),
            None => None,
        };
        if acp::opens_session(&method) {
            let Some(name) = &name else {
                return Ok(Err((-32602, "The request doesn't say which thread to open.".into())));
            };
            let folder = match self.take_copy(name).await {
                Ok(copy) => match inside(&copy, subfolder.as_deref()) {
                    Some(folder) => folder,
                    None => return Ok(Err((-32602, "That folder is outside the project.".into()))),
                },
                Err(e) => return Ok(Err((REFUSED, format!("{e:#}")))),
            };
            std::fs::create_dir_all(&folder)?;
            self.copies.insert(name.clone(), PathMap::new(&folder));
            if thread.is_none() {
                self.opening.extend(message.get("id").cloned());
            }
        }
        match name.and_then(|n| self.copies.get_mut(&n)) {
            Some(paths) => paths.to_lender(message),
            None => PathMap::new(Path::new("")).to_lender(message),
        }
        Ok(Ok(()))
    }

    async fn reason_to_refuse(&self) -> Option<String> {
        let store = &self.node.store;
        let state = store.inner.read().await;
        let Some(grant) = state.issued_grants.iter().find(|g| g.id == self.grant.id) else {
            return Some("Your friend has stopped sharing this plan with you.".into());
        };
        match judge_grant(store, &state, grant).0 {
            GrantDecision::Allowed { .. } => None,
            GrantDecision::Denied { reason, .. } => Some(format_deny_reason(&reason)),
        }
    }

    async fn current_quota(&self) -> Option<BorrowedGrantQuotaState> {
        let store = &self.node.store;
        let state = store.inner.read().await;
        let grant = state.issued_grants.iter().find(|g| g.id == self.grant.id)?;
        Some(judge_grant(store, &state, grant).1)
    }

    fn end_turn(&self, turn: u64, cost: f64) {
        self.node.store.end_turn(turn, cost);
        if self.grant.policy.plan_share.is_some() {
            refresh_soon(&self.node.store);
        }
    }

    /// The project copy a thread uses, if this friend opened it.
    async fn folder_of(&self, thread: &str) -> Option<String> {
        let state = self.node.store.inner.read().await;
        let found = state.shared_threads.get(thread)?;
        (found.grant_id == self.grant.id).then(|| found.folder.clone())
    }

    async fn remember_new_thread(&mut self, message: &Value) -> Result<()> {
        if message.get("method").is_some() {
            return Ok(());
        }
        let Some(at) = self.opening.iter().position(|id| message.get("id") == Some(id)) else {
            return Ok(());
        };
        self.opening.remove(at);
        let Some(thread) = message.pointer("/result/sessionId").and_then(Value::as_str) else {
            return Ok(());
        };
        {
            let mut guard = self.node.store.inner.write().await;
            let state = &mut *guard;
            let grants = &state.issued_grants;
            state.shared_threads.retain(|_, t| grants.iter().any(|g| g.id == t.grant_id));
            state.shared_threads.insert(
                thread.to_string(),
                SharedThread {
                    grant_id: self.grant.id.clone(),
                    folder: self.hello.session_id.clone(),
                },
            );
        }
        self.node.store.save().await
    }

    /// Reserves a project copy, waiting for an earlier session on the same thread to let go.
    async fn take_copy(&mut self, name: &str) -> Result<PathBuf> {
        let folder = copies_dir(self.node).join(name);
        if self.copies.contains_key(name) {
            return Ok(folder);
        }
        let give_up = tokio::time::Instant::now() + FOLDER_WAIT;
        while !folders_in_use(self.node).insert(name.to_string()) {
            if tokio::time::Instant::now() > give_up {
                bail!("This thread is still open somewhere else. Close it there, then try again.");
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        self.copies.insert(name.to_string(), PathMap::new(&folder));
        Ok(folder)
    }

    async fn copy_name(&self, thread: Option<String>) -> Result<String> {
        match thread {
            Some(id) => match self.folder_of(&id).await {
                Some(name) => Ok(name),
                None => bail!("unknown thread"),
            },
            None => Ok(self.hello.session_id.clone()),
        }
    }

    async fn fetch_project(
        &mut self,
        thread: Option<String>,
        remote: String,
        shadow_ref: String,
    ) -> Result<Option<String>> {
        let name = self.copy_name(thread).await?;
        let opening = !self.copies.contains_key(&name);
        self.take_copy(&name).await?;
        let root = self.node.store.data_dir.clone();
        let (cache, sref) = (root.clone(), shadow_ref.clone());
        // Left running if it takes too long. The next sync waits for it instead of starting over.
        let mut download =
            tokio::task::spawn_blocking(move || git_sync::download_project(&cache, &remote, &sref));
        let repo = if opening {
            match tokio::time::timeout(OPENING_WAIT, &mut download).await {
                Ok(done) => done??,
                Err(_) => bail!("the project is still downloading"),
            }
        } else {
            download.await??
        };
        tokio::task::spawn_blocking(move || {
            git_sync::prepare_lender_worktree(&root, &repo, &name, &shadow_ref)
        })
        .await??;
        Ok(None)
    }

    async fn return_changes(&self, thread: Option<String>) -> Result<Option<String>> {
        let name = self.copy_name(thread).await?;
        let copy = copies_dir(self.node).join(&name);
        if !self.copies.contains_key(&name) || !copy.join(".git").exists() {
            return Ok(None);
        }
        let shadow_ref = git_sync::shadow_ref_name(&self.hello.session_id);
        tokio::task::spawn_blocking(move || git_sync::commit_and_push_worktree(&copy, &shadow_ref))
            .await?
    }

    async fn record_usage(&self, usage: TurnUsage) -> Option<BorrowedGrantQuotaState> {
        let store = &self.node.store;
        {
            let mut guard = store.inner.write().await;
            let lender_name = guard.display_name.clone();
            let total = usage.input_tokens + usage.output_tokens + usage.cached_tokens;
            if let Some(grant) = guard.issued_grants.iter_mut().find(|g| g.id == self.grant.id) {
                grant.record_turn(usage.estimated_usd, total, Utc::now());
            }
            guard.ledger.insert(UsageRecord::new(
                self.grant.id.clone(),
                self.node.node_id_string(),
                self.hello.borrower_peer_id.clone(),
                lender_name,
                self.hello.borrower_name.clone(),
                self.provider.display_name.clone(),
                usage.input_tokens,
                usage.output_tokens,
                usage.cached_tokens,
                usage.estimated_usd,
            ));
        }
        if let Err(e) = store.save().await {
            error!("could not save usage: {e:#}");
        }
        self.current_quota().await
    }

    fn tool_problem(&self, what: &str) -> LenderToBorrowerFrame {
        LenderToBorrowerFrame::Error {
            message: format!(
                "{} {what} on your friend's computer. Ask them to open Settings in TokenShare and press Set up and test.",
                self.provider.display_name
            ),
        }
    }
}

fn copies_dir(node: &TokenShareNode) -> PathBuf {
    node.store.data_dir.join("worktrees")
}

fn folders_in_use(
    node: &TokenShareNode,
) -> std::sync::MutexGuard<'_, std::collections::HashSet<String>> {
    node.store.folders_in_use.lock().unwrap_or_else(|e| e.into_inner())
}

/// Joins a folder sent by the borrower, or `None` if it would leave the project copy.
fn inside(copy: &Path, subfolder: Option<&str>) -> Option<PathBuf> {
    let subfolder = Path::new(subfolder.unwrap_or_default());
    subfolder
        .components()
        .all(|c| matches!(c, Component::Normal(_)))
        .then(|| subfolder.components().fold(copy.to_path_buf(), |path, part| path.join(part)))
}

async fn reply(send: &mut Send, message: &Value) -> Result<()> {
    let line = message.to_string();
    write_lender_frame(send, &LenderToBorrowerFrame::AcpJsonRpc { line }).await
}

fn sync_ack(result: Result<Option<String>>) -> LenderToBorrowerFrame {
    let (ok, new_commit_oid, error) = match result {
        Ok(oid) => (true, oid, None),
        Err(e) => (false, None, Some(format!("{e:#}"))),
    };
    LenderToBorrowerFrame::SyncAck {
        ok,
        new_commit_oid,
        error,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_session_stays_inside_the_project_copy() {
        let copy = Path::new("copy");
        assert_eq!(inside(copy, None).unwrap(), copy);
        assert_eq!(inside(copy, Some("apps/web")).unwrap(), copy.join("apps").join("web"));
        for bad in ["../other", "/etc", "a/../../b"] {
            assert_eq!(inside(copy, Some(bad)), None, "{bad}");
        }
        #[cfg(windows)]
        assert_eq!(inside(copy, Some("C:\\Users")), None);
    }
}
