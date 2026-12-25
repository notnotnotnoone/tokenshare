use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use anyhow::{bail, Context, Result};
use sha2::{Digest, Sha256};

/// Returns the hidden ref path used for a TokenShare session.
pub fn shadow_ref_name(session_id: &str) -> String {
    format!("refs/tokenshare/{}", session_id)
}

/// The session a shadow ref belongs to, if it is one of ours.
fn shadow_ref_session(shadow_ref: &str) -> Option<&str> {
    shadow_ref
        .strip_prefix("refs/tokenshare/")
        .filter(|id| is_valid_session_id(id))
}

/// Session ids come from the other computer and become folder and ref names.
pub fn is_valid_session_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// A git command that fails instead of waiting for a password nobody can type.
fn git(cwd: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.current_dir(cwd)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    cmd
}

fn run_git(cwd: &Path, args: &[&str], extra_env: &[(&str, &str)]) -> Result<String> {
    let mut cmd = git(cwd);
    cmd.args(args);
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    let out = cmd
        .output()
        .with_context(|| format!("failed to run git {:?} in {}", args, cwd.display()))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!("git {:?} failed: {}", args, stderr.trim());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// Detects the `origin` remote URL for a git repository, if present.
pub fn get_remote_url(repo_path: &Path, remote: &str) -> Result<String> {
    run_git(repo_path, &["remote", "get-url", remote], &[])
}

/// The `origin` address to hand to a friend, without any password or token written into it.
pub fn shareable_remote_url(repo_path: &Path) -> Result<String> {
    Ok(without_password(&get_remote_url(repo_path, "origin")?))
}

fn without_password(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://").filter(|(s, _)| s.starts_with("http")) else {
        return url.to_string();
    };
    let host_end = rest.find('/').unwrap_or(rest.len());
    match rest[..host_end].rfind('@') {
        Some(at) => format!("{scheme}://{}", &rest[at + 1..]),
        None => url.to_string(),
    }
}

/// The top folder of a repository, and where in it `folder` is (empty at the top).
pub fn repo_root(folder: &Path) -> Result<(PathBuf, String)> {
    let root = run_git(folder, &["rev-parse", "--show-toplevel"], &[])?;
    let inside = run_git(folder, &["rev-parse", "--show-prefix"], &[])?;
    Ok((PathBuf::from(root), inside.trim_end_matches('/').to_string()))
}

/// Snapshots the borrower's working tree (including uncommitted & untracked files)
/// into an invisible commit using a temporary `GIT_INDEX_FILE`—never touching HEAD
/// or the user's real staging area—and force-pushes it to `refs/tokenshare/<session_id>`.
pub fn snapshot_and_push(repo_path: &Path, remote: &str, session_id: &str) -> Result<String> {
    let head = run_git(repo_path, &["rev-parse", "HEAD"], &[])?;
    let git_dir = PathBuf::from(run_git(repo_path, &["rev-parse", "--git-dir"], &[])?);
    let abs_git_dir = if git_dir.is_absolute() {
        git_dir
    } else {
        repo_path.join(git_dir)
    };

    let tmp_dir = tempfile::tempdir().context("create temp dir for shadow git index")?;
    let tmp_index = tmp_dir.path().join("shadow.index");
    let real_index = abs_git_dir.join("index");
    if real_index.exists() {
        fs::copy(&real_index, &tmp_index).context("copy real git index to temp shadow index")?;
    }

    let tmp_index_str = tmp_index.to_string_lossy().to_string();
    let env = [("GIT_INDEX_FILE", tmp_index_str.as_str())];

    // Stage all tracked + untracked (non-ignored) edits into the temporary index only.
    run_git(repo_path, &["add", "-A"], &env)?;
    let tree_oid = run_git(repo_path, &["write-tree"], &env)?;

    let commit_env = [
        ("GIT_AUTHOR_NAME", "TokenShare"),
        ("GIT_AUTHOR_EMAIL", "tokenshare@local"),
        ("GIT_COMMITTER_NAME", "TokenShare"),
        ("GIT_COMMITTER_EMAIL", "tokenshare@local"),
    ];
    let commit_oid = run_git(
        repo_path,
        &["commit-tree", &tree_oid, "-p", &head, "-m", "tokenshare snapshot"],
        &commit_env,
    )?;

    let refspec = format!("{}:{}", commit_oid, shadow_ref_name(session_id));
    run_git(repo_path, &["push", "--force", remote, &refspec], &[])?;
    Ok(commit_oid)
}

/// One download at a time per repository, so a second one waits and then has little left to do.
fn download_lock(repo: &Path) -> Arc<Mutex<()>> {
    static LOCKS: Mutex<Option<HashMap<PathBuf, Arc<Mutex<()>>>>> = Mutex::new(None);
    let mut locks = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    locks.get_or_insert_default().entry(repo.to_path_buf()).or_default().clone()
}

/// Gets the borrower's project, at its shadow ref, into the lender's cache. This is the slow part
/// the first time. Returns the cached repository.
pub fn download_project(cache_root: &Path, remote_url: &str, shadow_ref: &str) -> Result<PathBuf> {
    // These come from the borrower. A leading dash would be read as a git option.
    if shadow_ref_session(shadow_ref).is_none() {
        bail!("invalid session id");
    }
    if remote_url.starts_with('-') {
        bail!("invalid git remote");
    }
    let mut hasher = Sha256::new();
    hasher.update(remote_url.as_bytes());
    let repo_hash = format!("{:x}", hasher.finalize());
    let short_hash = &repo_hash[..16];

    let repos_dir = cache_root.join("repos");
    fs::create_dir_all(&repos_dir)?;

    let bare_repo = repos_dir.join(format!("{}.git", short_hash));
    let lock = download_lock(&bare_repo);
    let _downloading = lock.lock().unwrap_or_else(|e| e.into_inner());
    if !bare_repo.exists() {
        // Cloned under another name first, so an interrupted download isn't mistaken for a copy.
        let partial = tempfile::tempdir_in(&repos_dir)?;
        let target = partial.path().join("repo.git");
        run_git(
            &repos_dir,
            &["clone", "--bare", remote_url, &target.to_string_lossy()],
            &[],
        )?;
        if let Err(e) = fs::rename(&target, &bare_repo) {
            // Another session finished the same download first.
            if !bare_repo.exists() {
                return Err(e).context("save the project copy");
            }
        }
    }

    // Fetch the borrower's shadow ref into the bare repo cache.
    let fetch_spec = format!("+{}:{}", shadow_ref, shadow_ref);
    run_git(&bare_repo, &["fetch", "origin", &fetch_spec], &[])?;
    Ok(bare_repo)
}

/// Ensures an isolated parallel worktree named `name` exists on the lender's machine checked
/// out at the borrower's shadow-ref commit, which `download_project` put in `bare_repo`.
pub fn prepare_lender_worktree(
    cache_root: &Path,
    bare_repo: &Path,
    name: &str,
    shadow_ref: &str,
) -> Result<PathBuf> {
    if !is_valid_session_id(name) || shadow_ref_session(shadow_ref).is_none() {
        bail!("invalid session id");
    }
    let worktrees_dir = cache_root.join("worktrees");
    fs::create_dir_all(&worktrees_dir)?;
    let wt_path = worktrees_dir.join(name);
    if wt_path.join(".git").exists() {
        run_git(&wt_path, &["checkout", "--detach", shadow_ref], &[])?;
        run_git(&wt_path, &["reset", "--hard", shadow_ref], &[])?;
        run_git(&wt_path, &["clean", "-fd"], &[])?;
    } else {
        // Git only checks out into an empty folder, and may still list one deleted earlier. An
        // empty one stays: a tool may be running in it, and Windows won't remove it then.
        if fs::read_dir(&wt_path).is_ok_and(|mut files| files.next().is_some()) {
            fs::remove_dir_all(&wt_path)?;
        }
        run_git(bare_repo, &["worktree", "prune"], &[])?;
        run_git(
            bare_repo,
            &[
                "worktree",
                "add",
                "--detach",
                &wt_path.to_string_lossy(),
                shadow_ref,
            ],
            &[],
        )?;
    }

    Ok(wt_path)
}

/// Commits any changes made by the agent inside the lender's worktree and force-pushes
/// them back to the shared remote's `shadow_ref`. Returns `Some(new_commit_oid)` if
/// changes were pushed, or `None` if the worktree was clean.
pub fn commit_and_push_worktree(worktree_path: &Path, shadow_ref: &str) -> Result<Option<String>> {
    let status = run_git(worktree_path, &["status", "--porcelain"], &[])?;
    let commit_env = [
        ("GIT_AUTHOR_NAME", "TokenShare Agent"),
        ("GIT_AUTHOR_EMAIL", "agent@tokenshare.local"),
        ("GIT_COMMITTER_NAME", "TokenShare Agent"),
        ("GIT_COMMITTER_EMAIL", "agent@tokenshare.local"),
    ];
    if !status.is_empty() {
        run_git(worktree_path, &["add", "-A"], &[])?;
        run_git(
            worktree_path,
            &["-c", "commit.gpgsign=false", "commit", "--no-verify", "-m", "tokenshare turn result"],
            &commit_env,
        )?;
    }
    // The tool may have committed its work itself, which leaves a clean status.
    let new_oid = run_git(worktree_path, &["rev-parse", "HEAD"], &[])?;
    if new_oid == run_git(worktree_path, &["rev-parse", shadow_ref], &[])? {
        return Ok(None);
    }
    let refspec = format!("{}:{}", new_oid, shadow_ref);
    run_git(worktree_path, &["push", "--force", "origin", &refspec], &[])?;
    Ok(Some(new_oid))
}

/// Fetches the lender's updated shadow ref and applies the diff between `base_commit`
/// and the updated ref directly onto the borrower's working tree without moving HEAD.
pub fn fetch_and_apply_diff(
    repo_path: &Path,
    remote: &str,
    base_commit: &str,
    shadow_ref: &str,
) -> Result<bool> {
    run_git(repo_path, &["fetch", remote, shadow_ref], &[])?;
    let fetched_oid = run_git(repo_path, &["rev-parse", "FETCH_HEAD"], &[])?;
    if fetched_oid == base_commit {
        return Ok(false);
    }

    let diff_out = git(repo_path)
        .args(["diff", "--binary", base_commit, &fetched_oid])
        .output()
        .context("compute git diff from shadow ref")?;
    if !diff_out.status.success() {
        bail!(
            "git diff failed: {}",
            String::from_utf8_lossy(&diff_out.stderr)
        );
    }
    if diff_out.stdout.is_empty() {
        return Ok(false);
    }

    let patch_dir = tempfile::tempdir()?;
    let patch_file = patch_dir.path().join("turn.patch");
    fs::write(&patch_file, &diff_out.stdout)?;

    let applied = run_git(
        repo_path,
        &["apply", "--whitespace=nowarn", &patch_file.to_string_lossy()],
        &[],
    );
    if let Err(e) = applied {
        // The same lines were edited here during the turn. Keep the work somewhere.
        let git_dir = run_git(repo_path, &["rev-parse", "--absolute-git-dir"], &[])?;
        let kept = Path::new(&git_dir).join(format!("tokenshare-{}.patch", &fetched_oid[..10]));
        fs::copy(&patch_file, &kept)?;
        return Err(e.context(format!("they are saved in {}", kept.display())));
    }
    Ok(true)
}

/// Deletes the borrower's snapshot from the shared remote once a session is over.
pub fn delete_remote_snapshot(repo_path: &Path, remote: &str, session_id: &str) -> Result<()> {
    run_git(repo_path, &["push", remote, "--delete", &shadow_ref_name(session_id)], &[])?;
    Ok(())
}

/// Removes the lender's copy of the borrower's project once a session is over.
pub fn remove_lender_worktree(worktree_path: &Path, shadow_ref: &str) -> Result<()> {
    if worktree_path.join(".git").exists() {
        let git_dir = run_git(worktree_path, &["rev-parse", "--git-common-dir"], &[])?;
        // The borrower's side does this too, but T3 Code often ends it before it can.
        let _ = run_git(worktree_path, &["push", "origin", "--delete", shadow_ref], &[]);
        let path = worktree_path.to_string_lossy();
        run_git(Path::new(&git_dir), &["worktree", "remove", "--force", &path], &[])?;
        let _ = run_git(Path::new(&git_dir), &["update-ref", "-d", shadow_ref], &[]);
    }
    if worktree_path.exists() {
        fs::remove_dir_all(worktree_path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn a_saved_password_is_not_sent_to_a_friend() {
        assert_eq!(without_password("https://me:ghp_x@github.com/a/b.git"), "https://github.com/a/b.git");
        assert_eq!(without_password("https://github.com/a/b@c.git"), "https://github.com/a/b@c.git");
        assert_eq!(without_password("git@github.com:a/b.git"), "git@github.com:a/b.git");
    }

    #[test]
    fn a_borrower_cannot_choose_the_folder_or_pass_git_options() {
        let root = TempDir::new().unwrap();
        for (url, id) in [("https://x/y", "../../home"), ("https://x/y", ""), ("--upload-pack=x", "ok")] {
            assert!(download_project(root.path(), url, &shadow_ref_name(id)).is_err());
        }
        for (id, shadow_ref) in [
            ("../../home", shadow_ref_name("ok")),
            ("", shadow_ref_name("ok")),
            ("ok", shadow_ref_name("../../home")),
            ("ok", "HEAD:refs/heads/main".into()),
        ] {
            assert!(prepare_lender_worktree(root.path(), root.path(), id, &shadow_ref).is_err());
        }
        assert!(download_project(root.path(), "https://x/y", "HEAD:refs/heads/main").is_err());
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
    }

    #[test]
    fn shadow_ref_round_trips_uncommitted_edits_and_agent_changes() {
        let root = TempDir::new().unwrap();
        let remote_bare = root.path().join("origin.git");
        let borrower_repo = root.path().join("borrower");
        let lender_cache = root.path().join("lender-cache");
        fs::create_dir_all(&remote_bare).unwrap();
        fs::create_dir_all(&borrower_repo).unwrap();

        // 1. Initialize simulated GitHub bare remote + borrower clone with 1 commit.
        run_git(&remote_bare, &["init", "--bare"], &[]).unwrap();
        run_git(
            root.path(),
            &[
                "clone",
                &remote_bare.to_string_lossy(),
                &borrower_repo.to_string_lossy(),
            ],
            &[],
        )
        .unwrap();
        run_git(&borrower_repo, &["config", "user.name", "Daniel"], &[]).unwrap();
        run_git(
            &borrower_repo,
            &["config", "user.email", "daniel@test.local"],
            &[],
        )
        .unwrap();
        fs::write(borrower_repo.join("app.txt"), "hello v1\n").unwrap();
        run_git(&borrower_repo, &["add", "app.txt"], &[]).unwrap();
        run_git(&borrower_repo, &["commit", "-m", "initial"], &[]).unwrap();
        run_git(&borrower_repo, &["push", "-u", "origin", "HEAD"], &[]).unwrap();
        let orig_head = run_git(&borrower_repo, &["rev-parse", "HEAD"], &[]).unwrap();

        // 2. Borrower makes uncommitted edits + an untracked file.
        fs::write(borrower_repo.join("app.txt"), "hello v1\nlocal wip\n").unwrap();
        fs::write(borrower_repo.join("notes.txt"), "untracked note\n").unwrap();

        let session_id = "sess-test-1";
        let sref = shadow_ref_name(session_id);
        let snap_oid = snapshot_and_push(&borrower_repo, "origin", session_id).unwrap();

        // Borrower's HEAD and staging area must remain completely untouched!
        assert_eq!(
            run_git(&borrower_repo, &["rev-parse", "HEAD"], &[]).unwrap(),
            orig_head
        );

        // The folder already exists if a session opened before its first sync worked.
        fs::create_dir_all(lender_cache.join("worktrees").join(session_id).join("sub")).unwrap();

        // 3. Lender prepares parallel worktree from shadow ref and sees borrower's WIP + untracked file.
        let remote_url = get_remote_url(&borrower_repo, "origin").unwrap();
        let repo = download_project(&lender_cache, &remote_url, &sref).unwrap();
        let wt = prepare_lender_worktree(&lender_cache, &repo, session_id, &sref).unwrap();
        assert_eq!(
            fs::read_to_string(wt.join("app.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "hello v1\nlocal wip\n"
        );
        assert_eq!(
            fs::read_to_string(wt.join("notes.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "untracked note\n"
        );

        // 4. Lender's agent edits app.txt and creates a new file, then pushes back.
        fs::write(
            wt.join("app.txt"),
            "hello v1\nlocal wip\nagent feature\n",
        )
        .unwrap();
        fs::write(wt.join("feature.rs"), "pub fn hi() {}\n").unwrap();
        let new_oid = commit_and_push_worktree(&wt, &sref).unwrap();
        assert!(new_oid.is_some());

        // 5. Borrower fetches and applies diff cleanly onto working tree.
        let applied = fetch_and_apply_diff(&borrower_repo, "origin", &snap_oid, &sref).unwrap();
        assert!(applied);
        assert_eq!(
            fs::read_to_string(borrower_repo.join("app.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "hello v1\nlocal wip\nagent feature\n"
        );
        assert_eq!(
            fs::read_to_string(borrower_repo.join("feature.rs"))
                .unwrap()
                .replace("\r\n", "\n"),
            "pub fn hi() {}\n"
        );

        // 6. Work the tool committed itself comes back too.
        let snap_oid = snapshot_and_push(&borrower_repo, "origin", session_id).unwrap();
        let repo = download_project(&lender_cache, &remote_url, &sref).unwrap();
        let wt = prepare_lender_worktree(&lender_cache, &repo, session_id, &sref).unwrap();
        assert!(commit_and_push_worktree(&wt, &sref).unwrap().is_none());
        fs::write(wt.join("own.txt"), "committed by the tool\n").unwrap();
        run_git(&wt, &["add", "-A"], &[]).unwrap();
        run_git(&wt, &["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-m", "x"], &[]).unwrap();
        assert!(commit_and_push_worktree(&wt, &sref).unwrap().is_some());
        assert!(fetch_and_apply_diff(&borrower_repo, "origin", &snap_oid, &sref).unwrap());
        assert!(borrower_repo.join("own.txt").exists());

        // 7. Nothing is left behind when the session ends.
        remove_lender_worktree(&wt, &sref).unwrap();
        assert!(!wt.exists());
        assert_eq!(run_git(&remote_bare, &["for-each-ref", "refs/tokenshare"], &[]).unwrap(), "");

        // 8. If both sides changed the same lines, the borrower's edit stays and the work is kept.
        fs::write(borrower_repo.join("app.txt"), "one
").unwrap();
        let snap_oid = snapshot_and_push(&borrower_repo, "origin", session_id).unwrap();
        let repo = download_project(&lender_cache, &remote_url, &sref).unwrap();
        let wt = prepare_lender_worktree(&lender_cache, &repo, session_id, &sref).unwrap();
        fs::write(wt.join("app.txt"), "from the tool
").unwrap();
        commit_and_push_worktree(&wt, &sref).unwrap();
        fs::write(borrower_repo.join("app.txt"), "from me
").unwrap();
        let err = fetch_and_apply_diff(&borrower_repo, "origin", &snap_oid, &sref).unwrap_err();
        assert!(err.to_string().contains(".patch"), "{err}");
        assert_eq!(fs::read_to_string(borrower_repo.join("app.txt")).unwrap(), "from me
");
        delete_remote_snapshot(&borrower_repo, "origin", session_id).unwrap();

        // Borrower HEAD still untouched!
        assert_eq!(
            run_git(&borrower_repo, &["rev-parse", "HEAD"], &[]).unwrap(),
            orig_head
        );
    }
}
