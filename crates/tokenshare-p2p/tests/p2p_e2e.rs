use chrono::Utc;
use tempfile::TempDir;

use tokenshare_core::grant::{Grant, GrantPolicy, PolicyMode};
use tokenshare_core::scoreboard::UsageRecord;
use tokenshare_core::ticket::{decode_tickets, encode_tickets};
use tokenshare_p2p::p2p::TokenShareNode;
use tokenshare_p2p::state::AppStore;

#[tokio::test]
async fn two_iroh_peers_exchange_ticket_quota_and_gossip_scoreboard() {
    let dir_lender = TempDir::new().unwrap();
    let dir_borrower = TempDir::new().unwrap();

    let lender_store = AppStore::load(Some(dir_lender.path().to_path_buf())).unwrap();
    let borrower_store = AppStore::load(Some(dir_borrower.path().to_path_buf())).unwrap();

    // Lender creates a grant and records one usage event in its ledger.
    let mut grant = Grant::new(
        "Jeremy",
        "Daniel",
        "Claude",
        "claude-code",
        GrantPolicy {
            mode: PolicyMode::Combined,
            max_cost_usd: Some(20.0),
            max_tokens: None,
            lender_min_remaining_pct: Some(25.0),
            window_secs: Some(18_000),
            ..Default::default()
        },
    );
    grant.record_turn(5.0, 120_000, Utc::now());

    {
        let mut g = lender_store.inner.write().await;
        g.display_name = "Jeremy".into();
        g.lender_remaining_pct = Some(80.0);
        g.issued_grants.push(grant.clone());
        g.ledger.insert(UsageRecord::new(
            grant.id.clone(),
            "peer-jeremy",
            "peer-daniel",
            "Jeremy",
            "Daniel",
            "Claude",
            100_000,
            20_000,
            0,
            5.0,
        ));
    }

    let lender = TokenShareNode::bind(lender_store).await.unwrap();
    let borrower = TokenShareNode::bind(borrower_store.clone()).await.unwrap();

    // Lender mints a TS-... ticket and Borrower decodes it.
    let ticket = lender.create_ticket_for_grant(&grant).await.unwrap();
    let ticket_str = encode_tickets(&[ticket]).unwrap();
    let decoded = decode_tickets(&ticket_str).unwrap().remove(0);

    // Borrower pings Lender over Iroh QUIC P2P for live quota state.
    let quota = borrower.ping_grant_quota(&decoded).await.unwrap();
    assert!(quota.online);
    assert!(!quota.revoked);
    assert!((quota.used_percent - 26.666666).abs() < 0.2 || (quota.used_percent - 25.0).abs() < 0.2);

    // Borrower gossips scoreboard ledger over Iroh and receives Jeremy's record.
    let added = borrower.gossip_sync_with_ticket(&decoded).await.unwrap();
    assert_eq!(added, 1);

    let board = borrower_store.inner.read().await.ledger.leaderboard();
    assert_eq!(board.len(), 2);
    assert_eq!(board[0].display_name, "Jeremy");
    assert_eq!(board[1].display_name, "Daniel");
}

#[tokio::test]
async fn a_computer_keeps_its_address_after_a_restart() {
    let dir = TempDir::new().unwrap();
    let mut ids = Vec::new();
    for _ in 0..2 {
        let store = AppStore::load(Some(dir.path().to_path_buf())).unwrap();
        let node = TokenShareNode::bind(store).await.unwrap();
        ids.push(node.node_id_string());
        node.endpoint.close().await;
    }
    assert_eq!(ids[0], ids[1]);
}
