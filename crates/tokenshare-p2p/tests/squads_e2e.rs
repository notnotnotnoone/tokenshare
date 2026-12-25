use std::time::Duration;

use chrono::Utc;
use tempfile::TempDir;

use tokenshare_core::grant::{PlanShare, PlanWindow, PolicyMode};
use tokenshare_core::provider_quota::{QuotaReading, QuotaSource, QuotaWindow};
use tokenshare_p2p::codes::{self, CodePreview, CreateGrantInput, Redeemed};
use tokenshare_p2p::daemon::find_ticket;
use tokenshare_p2p::p2p::TokenShareNode;
use tokenshare_p2p::squads::{self, ContributeInput, MemberView, SquadView};
use tokenshare_p2p::state::AppStore;

const CLAUDE: &str = "claude-code";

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

fn weekly(squad_id: &str, percent: f64, keep_going: bool) -> ContributeInput {
    ContributeInput {
        squad_id: squad_id.into(),
        local_provider_id: CLAUDE.into(),
        plan_share: Some(PlanShare { window: PlanWindow::Weekly, percent }),
        usd: None,
        keep_going,
    }
}

async fn see(node: &TokenShareNode) -> SquadView {
    squads::views(node, &*node.store.inner.read().await).remove(0)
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
    squads::contribute(&ana, weekly(&id, 40.0, false)).await.unwrap();
    squads::contribute(&ana, weekly(&id, 2.0, false)).await.unwrap();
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
    squads::contribute(&bo, weekly(&id, 80.0, true)).await.unwrap();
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
    squads::contribute(&bo, weekly(&id, 5.0, true)).await.unwrap();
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
        expires_in_secs: Some(7200),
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
