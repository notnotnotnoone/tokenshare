use std::time::Duration;

use chrono::Utc;
use tempfile::TempDir;

use tokenshare_core::grant::{Ends, PlanShare, PlanWindow, PolicyMode};
use tokenshare_core::provider_quota::{QuotaReading, QuotaSource, QuotaWindow};
use tokenshare_core::squad::ShareStop;
use tokenshare_p2p::codes::{self, CodePreview, CreateGrantInput, Redeemed};
use tokenshare_p2p::daemon::find_ticket;
use tokenshare_p2p::p2p::TokenShareNode;
use tokenshare_p2p::squads::{self, ContributeInput, MemberView, SquadView};
use tokenshare_p2p::state::{ActiveSessionInfo, AppStore};

const CLAUDE: &str = "claude-code";
const RESET: Ends = Ends::Reset { window: PlanWindow::Weekly };

async fn computer(name: &str) -> (TempDir, TokenShareNode) {
    let dir = TempDir::new().unwrap();
    let store = AppStore::load(Some(dir.path().to_path_buf())).unwrap();
    store.inner.write().await.display_name = name.into();
    let now = Utc::now();
    let window = |id: &str, label: &str, used_percent, hours| QuotaWindow {
        id: id.into(),
        label: label.into(),
        used_percent,
        resets_at: Some(now + chrono::Duration::hours(hours)),
    };
    let windows = vec![window("five_hour", "Session", 10.0, 3), window("seven_day", "Weekly", 20.0, 90)];
    store.take_reading(CLAUDE, QuotaReading { source: QuotaSource::Cli, checked_at: now, windows }).await;
    (dir, TokenShareNode::bind(store).await.unwrap())
}

fn weekly(squad_id: &str, percent: f64, ends: Ends) -> ContributeInput {
    ContributeInput {
        squad_id: squad_id.into(),
        local_provider_id: CLAUDE.into(),
        plan_share: Some(PlanShare { window: PlanWindow::Weekly, percent }),
        usd: None,
        ends,
    }
}

async fn see(node: &TokenShareNode) -> SquadView {
    let active = node.store.active_sessions.read().await.clone();
    squads::views(node, &*node.store.inner.read().await, &active).remove(0)
}

fn member<'a>(squad: &'a SquadView, name: &str) -> &'a MemberView {
    let found = squad.members.iter().find(|m| m.name == name);
    found.unwrap_or_else(|| panic!("no {name} in {squad:?}"))
}

/// Waits for news to arrive on its own, without asking for it.
async fn until(node: &TokenShareNode, what: &str, seen: impl Fn(&SquadView) -> bool) {
    for _ in 0..100 {
        if seen(&see(node).await) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("never saw: {what}. {:?}", see(node).await);
}

async fn join(node: &TokenShareNode, code: &str) -> SquadView {
    match codes::redeem(node, code, false).await.unwrap() {
        Redeemed::Squad { squad } => squad,
        other => panic!("{other:?}"),
    }
}

#[tokio::test]
async fn three_friends_share_a_pool() {
    let ((_a, ana), (_b, bo), (_c, cy)) = tokio::join!(computer("Ana"), computer("Bo"), computer("Cy"));
    let id = squads::create(&ana, "The crew").await.unwrap().id;
    let code = squads::invite_code(&ana, &id).await.unwrap();
    assert!(codes::redeem(&ana, &code, false).await.unwrap_err().to_string().contains("own"));

    join(&bo, &code).await;
    // Cy only ever talks to Bo, and still meets Ana.
    let squad = join(&cy, &squads::invite_code(&bo, &id).await.unwrap()).await;
    assert_eq!(squad.members.len(), 3, "{squad:?}");
    assert!(squad.members.iter().all(|m| m.online), "{squad:?}");
    until(&ana, "Cy", |s| s.members.len() == 3).await;

    // What Ana puts in shows up everywhere, and adds up.
    squads::contribute(&ana, weekly(&id, 40.0, RESET)).await.unwrap();
    squads::contribute(&ana, weekly(&id, 2.0, RESET)).await.unwrap();
    for node in [&bo, &cy] {
        until(node, "42%", |s| {
            let shares = &member(s, "Ana").shares;
            shares.len() == 1 && shares[0].plan_share.is_some_and(|p| p.percent == 42.0)
        })
        .await;
    }
    let share = member(&see(&cy).await, "Ana").shares[0].clone();
    assert_eq!((share.tool.as_str(), share.used_percent), ("Claude Code", 0.0));
    assert_eq!(share.expires_at, share.resets_at, "a one-time share ends with the week");

    // The pool runs on someone else's share, whoever has the most left, and then stays there.
    let pool = format!("{id}-claude-code");
    assert!(find_ticket(&ana, &pool).await.unwrap_err().contains("Nobody else"));
    assert_eq!(find_ticket(&cy, &pool).await.unwrap().lender_name, "Ana");
    squads::contribute(&bo, weekly(&id, 80.0, Ends::Never)).await.unwrap();
    until(&cy, "Bo's share", |s| !member(s, "Bo").shares.is_empty()).await;
    assert_eq!(find_ticket(&ana, &pool).await.unwrap().lender_name, "Bo");
    assert_eq!(find_ticket(&cy, &pool).await.unwrap().lender_name, "Ana");
    cy.store.inner.write().await.squads[0].last_used.clear();
    assert_eq!(find_ticket(&cy, &pool).await.unwrap().lender_name, "Bo");

    // Taking it back moves the pool on, even before the news arrives.
    let bos = member(&see(&bo).await, "Bo").shares[0].grant_id.clone();
    squads::take_back(&bo, &id, Some(&bos)).await.unwrap();
    assert_eq!(find_ticket(&cy, &pool).await.unwrap().lender_name, "Ana");
    until(&cy, "Bo's share gone", |s| member(s, "Bo").shares.is_empty()).await;

    // A contribution after that is a new share.
    squads::contribute(&bo, weekly(&id, 5.0, Ends::Never)).await.unwrap();
    let again = member(&see(&bo).await, "Bo").shares[0].clone();
    assert_ne!(again.grant_id, bos);
    assert_eq!((again.plan_share.unwrap().percent, again.expires_at), (5.0, None));

    squads::leave(&ana, &id).await.unwrap();
    assert!(ana.store.inner.read().await.squads.is_empty());
    until(&cy, "Ana gone", |s| s.members.iter().all(|m| m.name != "Ana")).await;
    // An old copy from someone else doesn't bring her back.
    squads::sync(&bo, &id).await;
    assert_eq!(see(&cy).await.members.len(), 2);
}

#[tokio::test]
async fn strangers_cannot_ask_about_a_squad() {
    let ((_a, ana), (_b, bo)) = tokio::join!(computer("Ana"), computer("Bo"));
    let id = squads::create(&ana, "The crew").await.unwrap().id;
    join(&bo, &squads::invite_code(&ana, &id).await.unwrap()).await;
    let (_c, eve) = computer("Eve").await;
    let mut copy = bo.store.inner.read().await.squads[0].clone();
    copy.secret = "guess".into();
    copy.members.clear();
    let contact = bo.store.inner.read().await.squads[0].members[&ana.node_id_string()].clone();
    copy.members.insert(ana.node_id_string(), contact);
    eve.store.inner.write().await.squads.push(copy);
    squads::sync(&eve, &id).await;
    assert!(!member(&see(&eve).await, "Ana").online);
    assert_eq!(see(&ana).await.members.len(), 2);
}

#[tokio::test]
async fn one_code_adds_every_tool_and_ends_as_one() {
    let ((_a, ana), (_b, bo)) = tokio::join!(computer("Ana"), computer("Bo"));
    let input = CreateGrantInput {
        borrower_name: "Bo".into(),
        local_provider_ids: vec![CLAUDE.into(), "opencode".into()],
        mode: PolicyMode::PerFriendBudget,
        plan_share: None,
        ends: Ends::After { secs: 7200 },
        max_cost_usd: Some(10.0),
        max_tokens: None,
        lender_min_remaining_pct: None,
        window_secs: None,
    };
    let share = Some(PlanShare { window: PlanWindow::Session, percent: 30.0 });
    let unreadable = codes::create(&ana, CreateGrantInput { plan_share: share, ..input.clone() }).await;
    assert!(unreadable.unwrap_err().to_string().contains("OpenCode"), "its limits can't be read");
    assert!(ana.store.inner.read().await.issued_grants.is_empty());

    let made = codes::create(&ana, input).await.unwrap();
    let CodePreview::Friend { lender_name, tools, .. } = codes::preview(&made.ticket_code).unwrap() else {
        panic!("not a friend's code");
    };
    assert_eq!((lender_name.as_str(), tools), ("Ana", vec!["Claude Code".to_string(), "OpenCode".into()]));
    assert!(codes::redeem(&ana, &made.ticket_code, false).await.is_err(), "it is her own");

    let added = codes::redeem(&bo, &format!("here: {}", made.ticket_code), false).await.unwrap();
    let json = serde_json::to_value(&added).unwrap();
    assert_eq!((json["kind"].as_str(), json["usageConnected"].as_bool()), (Some("friend"), Some(false)));
    assert_eq!(json["grants"][1]["quota"]["online"], true, "{json}");

    // Dollars spent on one tool count against the other.
    ana.store.inner.write().await.issued_grants[0].record_turn(4.0, 100, Utc::now());
    bo.sync_everyone().await;
    let used: Vec<f64> = bo.store.inner.read().await.borrowed_grants.iter().map(|b| b.quota.used_percent).collect();
    assert_eq!(used, [40.0, 40.0]);

    codes::revoke(&ana, &made.grants[1].id).await.unwrap();
    bo.sync_everyone().await;
    assert!(bo.store.inner.read().await.borrowed_grants.iter().all(|b| b.quota.revoked));
}

fn plan(session_used: f64, weekly_used: f64) -> QuotaReading {
    let now = Utc::now();
    let window = |id: &str, used_percent, hours| QuotaWindow {
        id: id.into(),
        label: id.into(),
        used_percent,
        resets_at: Some(now + chrono::Duration::hours(hours)),
    };
    let windows = vec![window("five_hour", session_used, 3), window("seven_day", weekly_used, 90)];
    QuotaReading { source: QuotaSource::Cli, checked_at: now, windows }
}

#[tokio::test]
async fn a_pool_says_who_is_on_what_and_who_drained_it() {
    let ((_a, ana), (_b, bo)) = tokio::join!(computer("Ana"), computer("Bo"));
    let id = squads::create(&ana, "The crew").await.unwrap().id;
    join(&bo, &squads::invite_code(&ana, &id).await.unwrap()).await;
    squads::contribute(&ana, weekly(&id, 10.0, RESET)).await.unwrap();
    until(&bo, "Ana's share", |s| !member(s, "Ana").shares.is_empty()).await;
    let seen = see(&bo).await;
    let share = member(&seen, "Ana").shares[0].clone();
    assert_eq!(seen.tools[0].next_grant_id.as_ref(), Some(&share.grant_id));

    // Bo runs on Ana's plan, and both of them can tell.
    ana.store.active_sessions.write().await.push(ActiveSessionInfo {
        session_id: "s".into(),
        grant_id: share.grant_id.clone(),
        borrower_name: "Bo".into(),
        borrower_peer_id: bo.node_id_string(),
        provider_label: "Claude Code".into(),
        started_at: Utc::now(),
    });
    squads::sync(&ana, &id).await;
    for node in [&ana, &bo] {
        until(node, "Bo on Ana's", |s| {
            member(s, "Ana").shares[0].users.iter().any(|u| u.peer_id == bo.node_id_string())
        })
        .await;
    }
    ana.store.active_sessions.write().await.clear();
    squads::sync(&ana, &id).await;
    until(&bo, "nobody", |s| member(s, "Ana").shares[0].users.is_empty()).await;

    // Ana uses 94% herself, which leaves 6 of the 10 points she put in.
    ana.store.take_reading(CLAUDE, plan(10.0, 94.0)).await;
    let mine = member(&see(&ana).await, "Ana").shares[0].clone();
    assert!((mine.used_percent - 40.0).abs() < 1e-6 && (mine.owner_used_percent - 40.0).abs() < 1e-6, "{mine:?}");
    assert_eq!(mine.stopped, None);

    // A full 5-hour limit stops a weekly share too, until that limit resets.
    ana.store.take_reading(CLAUDE, plan(100.0, 20.0)).await;
    squads::sync(&ana, &id).await;
    until(&bo, "Ana ran out", |s| member(s, "Ana").shares[0].stopped == Some(ShareStop::PlanEmpty)).await;
    let gone = member(&see(&bo).await, "Ana").shares[0].clone();
    assert_eq!((gone.used_percent, gone.owner_used_percent), (100.0, 100.0));
    assert!(gone.resets_at.unwrap() < Utc::now() + chrono::Duration::hours(4), "{gone:?}");
    assert_eq!(see(&bo).await.tools[0].next_grant_id, None);
    assert!(find_ticket(&bo, &format!("{id}-claude-code")).await.is_err());

    ana.store.inner.write().await.lending_enabled = false;
    assert_eq!(member(&see(&ana).await, "Ana").shares[0].stopped, Some(ShareStop::Paused));
}

#[tokio::test]
async fn shares_end_when_they_were_meant_to() {
    let (_a, ana) = computer("Ana").await;
    let id = squads::create(&ana, "The crew").await.unwrap().id;
    let shares = || async { member(&see(&ana).await, "Ana").shares.clone() };
    squads::contribute(&ana, weekly(&id, 10.0, Ends::Never)).await.unwrap();
    squads::contribute(&ana, weekly(&id, 5.0, Ends::After { secs: 7200 })).await.unwrap();
    let both = shares().await;
    assert_eq!(both.len(), 2, "a short extra leaves the lasting share alone: {both:?}");
    assert!(both[0].expires_at.is_none() && both[1].expires_at.is_some());

    // A weekly share can end with the 5-hour limit, and dollars can end with either.
    let session = Ends::Reset { window: PlanWindow::Session };
    squads::contribute(&ana, weekly(&id, 20.0, session)).await.unwrap();
    let dollars = ContributeInput { plan_share: None, usd: Some(5.0), ..weekly(&id, 1.0, RESET) };
    squads::contribute(&ana, dollars.clone()).await.unwrap();
    let hours = |s: &tokenshare_p2p::squads::PoolShare| (s.expires_at.unwrap() - Utc::now()).num_minutes() as f64 / 60.0;
    let all = shares().await;
    assert!((hours(&all[2]) - 3.0).abs() < 0.1 && (hours(&all[3]) - 90.0).abs() < 0.1, "{all:?}");

    // There is only one plan to give away.
    squads::contribute(&ana, weekly(&id, 100.0, Ends::Never)).await.unwrap();
    assert_eq!(shares().await[0].plan_share.unwrap().percent, 75.0);
    assert!(squads::contribute(&ana, weekly(&id, 1.0, Ends::Never)).await.is_err());

    // Nothing says when an unreadable limit resets.
    let unreadable = ContributeInput { local_provider_id: "opencode".into(), ..dollars };
    let why = squads::contribute(&ana, unreadable).await.unwrap_err().to_string();
    assert!(why.contains("OpenCode"), "{why}");

    let made = codes::create(
        &ana,
        CreateGrantInput {
            borrower_name: "Bo".into(),
            local_provider_ids: vec![CLAUDE.into()],
            mode: PolicyMode::PerFriendBudget,
            plan_share: Some(PlanShare { window: PlanWindow::Session, percent: 20.0 }),
            ends: session,
            max_cost_usd: None,
            max_tokens: None,
            lender_min_remaining_pct: None,
            window_secs: None,
        },
    )
    .await
    .unwrap();
    let CodePreview::Friend { policy, .. } = codes::preview(&made.ticket_code).unwrap() else { panic!() };
    assert!((policy.expires_at.unwrap() - Utc::now()).num_minutes() <= 180);
}
