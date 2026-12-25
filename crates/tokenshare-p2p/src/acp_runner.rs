use std::path::Path;

use anyhow::{Context, Result};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::mpsc;
use tracing::debug;

use crate::tools::Launch;

/// Extracted usage metrics from an ACP `PromptResponse` JSON-RPC line.
#[derive(Debug, Clone, Copy, Default)]
pub struct TurnUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_tokens: u64,
    pub estimated_usd: f64,
}

/// Spawns a local ACP-compatible CLI child process inside a parallel session worktree.
pub struct AcpChildHandle {
    child: Child,
    stdin: ChildStdin,
    pub stdout_rx: mpsc::Receiver<String>,
}

impl AcpChildHandle {
    pub fn spawn(launch: &Launch, cwd: &Path) -> Result<Self> {
        let mut child = launch
            .command(cwd)
            .spawn()
            .with_context(|| format!("start {}", launch.program.display()))?;

        let stdin = child
            .stdin
            .take()
            .context("ACP child process missing stdin")?;
        let stdout = child
            .stdout
            .take()
            .context("ACP child process missing stdout")?;

        // Left unread, a chatty tool would fill the pipe and freeze.
        if let Some(stderr) = child.stderr.take() {
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    debug!("tool: {line}");
                }
            });
        }

        let (tx, rx) = mpsc::channel::<String>(256);
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if tx.send(line).await.is_err() {
                    break;
                }
            }
        });

        Ok(Self {
            child,
            stdin,
            stdout_rx: rx,
        })
    }

    pub async fn send_line(&mut self, line: &str) -> Result<()> {
        self.stdin.write_all(line.as_bytes()).await?;
        if !line.ends_with('\n') {
            self.stdin.write_all(b"\n").await?;
        }
        self.stdin.flush().await?;
        Ok(())
    }

    /// Lets the tool close itself first. Tools started through a `.cmd` file run in a second
    /// process that ending the first one would leave behind.
    pub async fn stop(mut self) {
        drop(self.stdin);
        drop(self.stdout_rx);
        let grace = std::time::Duration::from_secs(3);
        if tokio::time::timeout(grace, self.child.wait()).await.is_err() {
            let _ = self.child.kill().await;
        }
    }
}

/// Attempts to extract token/cost usage from an ACP JSON-RPC response line.
/// Supports standard ACP `result.usage` as well as common `inputTokens`/`outputTokens` shapes.
pub fn extract_usage_from_acp_line(line: &str) -> Option<TurnUsage> {
    let v: Value = serde_json::from_str(line).ok()?;
    let usage = v.get("result")?.get("usage")?;

    let input = usage
        .get("inputTokens")
        .or_else(|| usage.get("input_tokens"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let output = usage
        .get("outputTokens")
        .or_else(|| usage.get("output_tokens"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let cached = usage
        .get("cachedReadTokens")
        .or_else(|| usage.get("cached_tokens"))
        .or_else(|| usage.get("cacheReadInputTokens"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);

    if input == 0 && output == 0 && cached == 0 {
        return None;
    }

    // Use reported costUsd if provided, otherwise estimate using standard Sonnet-tier rates.
    let estimated_usd = usage
        .get("costUsd")
        .or_else(|| usage.get("cost_usd"))
        .and_then(|x| x.as_f64())
        .unwrap_or_else(|| {
            (input as f64 * 3.0 / 1_000_000.0)
                + (output as f64 * 15.0 / 1_000_000.0)
                + (cached as f64 * 0.30 / 1_000_000.0)
        });

    Some(TurnUsage {
        input_tokens: input,
        output_tokens: output,
        cached_tokens: cached,
        estimated_usd,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_usage_and_estimates_usd() {
        let line = r#"{"jsonrpc":"2.0","id":7,"result":{"stopReason":"end_turn","usage":{"inputTokens":100000,"outputTokens":10000,"cachedReadTokens":500000}}}"#;
        let u = extract_usage_from_acp_line(line).unwrap();
        assert_eq!(u.input_tokens, 100_000);
        assert_eq!(u.output_tokens, 10_000);
        assert_eq!(u.cached_tokens, 500_000);
        // 0.30 + 0.15 + 0.15 = 0.60
        assert!((u.estimated_usd - 0.60).abs() < 1e-6);
    }
}
