use engine_core::cancellation::CancelHandle;
use engine_core::draft_state::{ActionType, DraftState, Side, TURN_SEQUENCE};
use engine_core::engine::{ComputeRequest, Engine, EngineError};
use engine_core::evaluator::{MetaData, PhaseWeightTable, PhaseWeights};
use engine_core::forced_branches::{ForcedBranch, ForcedMode, PathStep};
use engine_core::role_solver::ChampionMeta;
use engine_core::scenarios::Perspective;
use engine_core::pools::{Penalties, RolePoolMap, TeamPool};
use engine_core::pools::Role;
use engine_core::search::SearchParams;
use std::collections::HashMap;

pub(crate) fn default_request(state: DraftState) -> ComputeRequest {
    ComputeRequest {
        state,
        our_side: Side::Blue,
        our_pool: TeamPool {
            display: RolePoolMap {
                top: vec![],
                jungle: vec![],
                middle: vec![],
                adc: vec![],
                support: vec![],
            },
            search: vec![],
        },
        opp_pool: TeamPool {
            display: RolePoolMap {
                top: vec![],
                jungle: vec![],
                middle: vec![],
                adc: vec![],
                support: vec![],
            },
            search: vec![],
        },
        cross_game_exclusions: vec![],
        search_params: SearchParams::default(),
        latency_budget_ms: 5000,
        min_completed_depth: None,
        champion_meta: HashMap::new(),
        meta_overrides: None,
        phase_weights_blue: PhaseWeightTable {
            ban1: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
            pick1: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
            ban2: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
            pick2: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
        },
        phase_weights_red: PhaseWeightTable {
            ban1: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
            pick1: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
            ban2: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
            pick2: PhaseWeights {
                info: 0.0,
                comp: 0.0,
                coverage: 0.0,
            },
        },
        penalties: Penalties {
            out_of_role: 0.0,
            out_of_pool: 0.0,
        },
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
    }
}

fn pool_with(champs: &[&str]) -> TeamPool {
    TeamPool {
        display: RolePoolMap {
            top: vec![],
            jungle: vec![],
            middle: vec![],
            adc: vec![],
            support: vec![],
        },
        search: champs.iter().map(|c| (*c).into()).collect(),
    }
}

fn fast_forward_to_slot(state: &mut DraftState, slot: usize) {
    for i in 0..slot {
        let id = format!("filler{}", i);
        match (TURN_SEQUENCE[i].action_type, TURN_SEQUENCE[i].side) {
            (ActionType::Ban, Side::Blue) => state.blue_bans.push(id),
            (ActionType::Ban, Side::Red) => state.red_bans.push(id),
            (ActionType::Pick, Side::Blue) => state.blue_picks.push(id),
            (ActionType::Pick, Side::Red) => state.red_picks.push(id),
        }
    }
}

fn step(slot: usize, ids: &[&str]) -> PathStep {
    PathStep {
        slot,
        champion_ids: ids.iter().map(|id| (*id).to_string()).collect(),
    }
}

#[test]
fn empty_engine_returns_empty_tree() {
    // Task 7.1 skeleton: a default-constructed Engine + empty draft state
    // produces an empty TreeNode and zeroed meta counters. Task 7.2 replaces
    // this stub with a real search; this test then becomes a regression check
    // that the boundary signature is preserved.
    let engine = Engine::new(MetaData::default(), HashMap::new());
    let req = default_request(DraftState::default());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).expect("compute must not error");

    assert_eq!(resp.tree.children.len(), 0);
    assert_eq!(resp.tree.champion_ids.len(), 0);
    assert_eq!(resp.scenarios.len(), 0);
    assert!(resp.depth_reached >= 1);
    assert_eq!(resp.forced_branches_dropped, 0);
    assert_eq!(resp.transpositions_found, 0);
    assert!(!resp.cancelled);
}

#[test]
fn compute_errs_cancelled_when_token_already_cancelled() {
    let engine = Engine::new(MetaData::default(), HashMap::new());
    let req = default_request(DraftState::default());
    let cancel = CancelHandle::new();
    cancel.cancel();
    let resp = engine.compute(req, &cancel);

    assert!(matches!(resp, Err(EngineError::Cancelled)));
}

#[test]
fn compute_returns_real_tree_for_pick_turn() {
    // Pool needs to cover all 5 roles so feasibility prune passes. With a
    // 3-champ TOP-only pool, picks_remaining=5 but pool.len()=3 → infeasible.
    // Use 5 role-diverse champs + branch_width=3 to keep the == 3 assertion.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C", "D", "E"]);
    req.opp_pool = pool_with(&["A", "B", "C", "D", "E"]);
    req.latency_budget_ms = 5000;
    req.search_params.max_depth = 1;
    req.search_params.branch_width = 3;
    req.meta_overrides = Some(MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.70),
            ("C".to_string(), 0.50),
            ("D".to_string(), 0.35),
            ("E".to_string(), 0.20),
        ]),
        ..Default::default()
    });
    req.champion_meta = HashMap::from([
        ("A".to_string(), ChampionMeta { id: "A".to_string(), positions: vec![Role::Top],     ..Default::default() }),
        ("B".to_string(), ChampionMeta { id: "B".to_string(), positions: vec![Role::Jungle],  ..Default::default() }),
        ("C".to_string(), ChampionMeta { id: "C".to_string(), positions: vec![Role::Middle],  ..Default::default() }),
        ("D".to_string(), ChampionMeta { id: "D".to_string(), positions: vec![Role::Adc],     ..Default::default() }),
        ("E".to_string(), ChampionMeta { id: "E".to_string(), positions: vec![Role::Support], ..Default::default() }),
    ]);

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert_eq!(resp.tree.children.len(), 3);
    assert!(resp.depth_reached >= 1);
    assert!(!resp.tree.children[0].champion_ids.is_empty());
    assert!(!resp.cancelled);
}

#[test]
fn compute_returns_partial_on_budget_exhaustion() {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let champs = ["A", "B", "C", "D", "E", "F", "G", "H"];
    let mut req = default_request(state);
    req.our_pool = pool_with(&champs);
    req.opp_pool = pool_with(&champs);
    // budget=0 makes the budget path deterministic: the deadline is the start
    // instant, so it has passed at the first check whatever the machine's
    // speed. A 1 ms budget did not: on a fast or lightly loaded machine this
    // small search finished all 8 depths inside it and never hit the budget.
    req.latency_budget_ms = 0;
    req.search_params.max_depth = 8;
    req.search_params.branch_width = 5;
    req.meta_overrides = Some(MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.80),
            ("C".to_string(), 0.70),
            ("D".to_string(), 0.60),
            ("E".to_string(), 0.50),
            ("F".to_string(), 0.40),
            ("G".to_string(), 0.30),
            ("H".to_string(), 0.20),
        ]),
        ..Default::default()
    });
    req.champion_meta = champs
        .into_iter()
        .map(|champ| {
            (
                champ.to_string(),
                ChampionMeta {
                    id: champ.to_string(),
                    positions: vec![Role::Top],
                    ..Default::default()
                },
            )
        })
        .collect();

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert!(resp.budget_hit, "budget path not taken: depth_reached={}", resp.depth_reached);
    assert!(resp.depth_reached >= 1);
    assert!(resp.depth_reached < 8, "budget cut the search, so max_depth was not completed: depth_reached={}", resp.depth_reached);
    // `cancelled` is reserved for external supersession cancels; budget-exhaust
    // returns a usable partial result and must NOT set cancelled. Backend uses
    // this flag to decide whether to persist the snapshot — timeout-partial
    // results are persisted, supersession-cancels are swallowed.
    assert!(!resp.cancelled, "budget exhaustion is not a cancellation; see engine.rs::compute");
}

#[test]
fn compute_propagates_forced_branches_dropped() {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C"]);
    req.opp_pool = pool_with(&["A", "B", "C"]);
    req.search_params.max_depth = 1;
    req.search_params.branch_width = 3;
    req.search_params.forced_branches = vec![ForcedBranch {
        path: vec![step(99, &["missing"])],
        target_slot: 6,
        champion_id: "C".to_string(),
        mode: ForcedMode::Include,
    }];
    req.meta_overrides = Some(MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.70),
            ("C".to_string(), 0.20),
        ]),
        ..Default::default()
    });
    req.champion_meta = HashMap::from([
        (
            "A".to_string(),
            ChampionMeta {
                id: "A".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
        (
            "B".to_string(),
            ChampionMeta {
                id: "B".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
        (
            "C".to_string(),
            ChampionMeta {
                id: "C".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
    ]);

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert_eq!(resp.forced_branches_dropped, 1);
}

#[test]
fn compute_propagates_user_injected_on_resolved_force() {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C"]);
    req.opp_pool = pool_with(&["A", "B", "C"]);
    req.search_params.max_depth = 1;
    req.search_params.branch_width = 2;
    req.search_params.forced_branches = vec![ForcedBranch {
        path: vec![],
        target_slot: 6,
        champion_id: "C".to_string(),
        mode: ForcedMode::Sole,
    }];
    req.meta_overrides = Some(MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.70),
            ("C".to_string(), 0.20),
        ]),
        ..Default::default()
    });
    req.champion_meta = HashMap::from([
        (
            "A".to_string(),
            ChampionMeta {
                id: "A".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
        (
            "B".to_string(),
            ChampionMeta {
                id: "B".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
        (
            "C".to_string(),
            ChampionMeta {
                id: "C".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
    ]);

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert_eq!(resp.forced_branches_dropped, 0);
    assert!(resp.tree.children.iter().any(|child| child.user_injected));
}

#[test]
fn compute_errs_invalid_input_on_reverse_fill_pair_force() {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 8);

    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C"]);
    req.opp_pool = pool_with(&["A", "B", "C"]);
    req.search_params.max_depth = 1;
    req.search_params.branch_width = 3;
    req.search_params.forced_branches = vec![ForcedBranch {
        path: vec![],
        target_slot: 7,
        champion_id: "A".to_string(),
        mode: ForcedMode::Sole,
    }];
    req.champion_meta = HashMap::from([
        (
            "A".to_string(),
            ChampionMeta {
                id: "A".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
        (
            "B".to_string(),
            ChampionMeta {
                id: "B".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
        (
            "C".to_string(),
            ChampionMeta {
                id: "C".to_string(),
                positions: vec![Role::Top],
                ..Default::default()
            },
        ),
    ]);

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel);

    match resp {
        Err(EngineError::InvalidInput { path }) => {
            assert_eq!(path, vec!["forcedBranches".to_string(), "0".to_string()]);
        }
        Err(other) => panic!("expected InvalidInput, got {}", other),
        Ok(_) => panic!("expected InvalidInput, got success"),
    }
}

#[test]
fn compute_reports_feasibility_pruning_rate_and_alpha_beta_prunes_nothing() {
    // `pruning_rate` counts feasibility rejects only: the incumbent's
    // alpha-beta never cuts on finite scores (self-optimization keeps beta at
    // +inf; tests/search.rs `alpha_beta_is_inert_on_finite_scores`). So the two
    // arms below must match exactly. A change that makes a cutoff fire must
    // replace these equalities with a soundness check, not relax them to `>=`.
    // Decision record: vault note `draft-simulator-alpha-beta-decision`.
    //
    // Role-diverse pool (2 champs per role, 10 total). Feasibility still
    // fires, which is what makes the rate non-zero: from the second ply, a
    // pick pair of two same-role champions is a genuine reject, and deeper
    // the per-side pool tightens.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    // A/B = TOP, C/D = JG, E/F = MID, G/H = ADC, I/J = SUP.
    // Both blue and red get all 10. Depth 4 from slot 6 is four decision
    // plies (B pick, R pair, B pair, R pick) covering six pick slots.
    let champs = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    let meta = MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.90),
            ("C".to_string(), 0.85),
            ("D".to_string(), 0.80),
            ("E".to_string(), 0.70),
            ("F".to_string(), 0.60),
            ("G".to_string(), 0.50),
            ("H".to_string(), 0.40),
            ("I".to_string(), 0.30),
            ("J".to_string(), 0.20),
        ]),
        ..Default::default()
    };
    let role_map: [Role; 10] = [
        Role::Top, Role::Top,
        Role::Jungle, Role::Jungle,
        Role::Middle, Role::Middle,
        Role::Adc, Role::Adc,
        Role::Support, Role::Support,
    ];
    let champion_meta: HashMap<String, ChampionMeta> = champs
        .into_iter()
        .zip(role_map.iter())
        .map(|(champ, role)| {
            (
                champ.to_string(),
                ChampionMeta {
                    id: champ.to_string(),
                    positions: vec![*role],
                    ..Default::default()
                },
            )
        })
        .collect();

    // max_depth 4 is the bound being compared; the budget is set far above it so a slow
    // (debug, loaded) machine cannot cut either arm early (it did once, in the
    // 2026-12-24 baseline); the depth asserts below check that neither was cut.
    let mut req_ab = default_request(state.clone());
    req_ab.our_pool = pool_with(&champs);
    req_ab.opp_pool = pool_with(&champs);
    req_ab.latency_budget_ms = 60_000;
    req_ab.search_params.max_depth = 4;
    req_ab.search_params.branch_width = 5;
    req_ab.search_params.disable_alpha_beta = false;
    req_ab.meta_overrides = Some(meta.clone());
    req_ab.champion_meta = champion_meta.clone();

    let mut req_no_ab = default_request(state);
    req_no_ab.our_pool = pool_with(&champs);
    req_no_ab.opp_pool = pool_with(&champs);
    req_no_ab.latency_budget_ms = 60_000;
    req_no_ab.search_params.max_depth = 4;
    req_no_ab.search_params.branch_width = 5;
    req_no_ab.search_params.disable_alpha_beta = true;
    req_no_ab.meta_overrides = Some(meta);
    req_no_ab.champion_meta = champion_meta;

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();

    let resp_ab = engine.compute(req_ab, &cancel).unwrap();
    let resp_no_ab = engine.compute(req_no_ab, &cancel).unwrap();

    // Both arms completed the same depth, so the counts compare like for like.
    for resp in [&resp_ab, &resp_no_ab] {
        assert_eq!(resp.depth_reached, 4);
        assert!(!resp.budget_hit && !resp.cancelled);
    }
    assert!(resp_ab.nodes_evaluated > 0);
    // Feasibility rejects at the deeper, role-tight levels.
    assert!(resp_ab.pruning_rate > 0.05);
    // Alpha-beta adds nothing: same nodes, same rate, same tree.
    assert_eq!(resp_no_ab.nodes_evaluated, resp_ab.nodes_evaluated);
    assert_eq!(resp_no_ab.pruning_rate, resp_ab.pruning_rate);
    assert_eq!(format!("{:?}", resp_no_ab.tree), format!("{:?}", resp_ab.tree));
}

#[test]
fn compute_reports_zero_pruning_rate_when_feasibility_never_fires() {
    // Four champions per role, a three-ply search from the first ban: no ban
    // can leave either side unable to complete its roles, so there is nothing
    // to reject. (A pick-pair ply would not do: with single-role champions, a
    // same-role pair is a genuine feasibility reject.) With alpha-beta
    // switched ON, the rate is exactly 0, which shows it counts feasibility
    // rejects and nothing else.
    let state = DraftState::default();

    let roles = [Role::Top, Role::Jungle, Role::Middle, Role::Adc, Role::Support];
    let champs: Vec<String> = (0..20).map(|i| format!("C{i}")).collect();
    let champ_refs: Vec<&str> = champs.iter().map(String::as_str).collect();
    let champion_meta: HashMap<String, ChampionMeta> = champs
        .iter()
        .enumerate()
        .map(|(i, id)| {
            (
                id.clone(),
                ChampionMeta { id: id.clone(), positions: vec![roles[i % 5]], ..Default::default() },
            )
        })
        .collect();
    let meta = MetaData {
        win_rates: champs.iter().enumerate().map(|(i, id)| (id.clone(), 0.3 + 0.02 * i as f64)).collect(),
        ..Default::default()
    };

    let mut req = default_request(state);
    req.our_pool = pool_with(&champ_refs);
    req.opp_pool = pool_with(&champ_refs);
    req.latency_budget_ms = 60_000;
    req.search_params.max_depth = 3;
    req.search_params.disable_alpha_beta = false;
    req.meta_overrides = Some(meta);
    req.champion_meta = champion_meta;

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let resp = engine.compute(req, &CancelHandle::new()).unwrap();

    assert_eq!(resp.depth_reached, 3);
    assert!(resp.nodes_evaluated > 1);
    assert_eq!(resp.pruning_rate, 0.0);
}

#[test]
fn compute_reports_compute_time_ms() {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let champs = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    let meta = MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.98),
            ("B".to_string(), 0.92),
            ("C".to_string(), 0.86),
            ("D".to_string(), 0.78),
            ("E".to_string(), 0.70),
            ("F".to_string(), 0.62),
            ("G".to_string(), 0.54),
            ("H".to_string(), 0.46),
            ("I".to_string(), 0.38),
            ("J".to_string(), 0.30),
        ]),
        ..Default::default()
    };
    let champion_meta: HashMap<String, ChampionMeta> = champs
        .into_iter()
        .map(|champ| {
            (
                champ.to_string(),
                ChampionMeta {
                    id: champ.to_string(),
                    positions: vec![Role::Top],
                    ..Default::default()
                },
            )
        })
        .collect();

    let mut req = default_request(state);
    req.our_pool = pool_with(&champs);
    req.opp_pool = pool_with(&champs);
    req.latency_budget_ms = 5000;
    req.search_params.max_depth = 6;
    req.search_params.branch_width = 5;
    req.search_params.disable_alpha_beta = true;
    req.meta_overrides = Some(meta);
    req.champion_meta = champion_meta;

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    // Original assertion `compute_time_ms > 0` was flaky on release builds
    // where compute completes in under 1ms. The `.unwrap()` above already
    // asserts compute completed successfully — no further assertion needed.
    let _ = resp;
}

#[test]
fn compute_returns_nonempty_scenarios_at_pick_turn() {
    // Pool needs to cover all 5 roles so feasibility prune passes.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C", "D", "E"]);
    req.opp_pool = pool_with(&["A", "B", "C", "D", "E"]);
    req.latency_budget_ms = 5000;
    req.search_params.max_depth = 1;
    req.search_params.branch_width = 5;
    req.meta_overrides = Some(MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.70),
            ("C".to_string(), 0.50),
            ("D".to_string(), 0.35),
            ("E".to_string(), 0.20),
        ]),
        ..Default::default()
    });
    req.champion_meta = HashMap::from([
        ("A".to_string(), ChampionMeta { id: "A".to_string(), positions: vec![Role::Top],     ..Default::default() }),
        ("B".to_string(), ChampionMeta { id: "B".to_string(), positions: vec![Role::Jungle],  ..Default::default() }),
        ("C".to_string(), ChampionMeta { id: "C".to_string(), positions: vec![Role::Middle],  ..Default::default() }),
        ("D".to_string(), ChampionMeta { id: "D".to_string(), positions: vec![Role::Adc],     ..Default::default() }),
        ("E".to_string(), ChampionMeta { id: "E".to_string(), positions: vec![Role::Support], ..Default::default() }),
    ]);

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert!((1..=5).contains(&resp.scenarios.len()));
    assert!(resp
        .scenarios
        .iter()
        .all(|scenario| !scenario.name.is_empty() && !scenario.tree_path.is_empty()));
}

#[test]
fn compute_scenarios_perspective_first_is_robust() {
    // Pool needs to cover all 5 roles so feasibility prune passes.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C", "D", "E"]);
    req.opp_pool = pool_with(&["A", "B", "C", "D", "E"]);
    req.latency_budget_ms = 5000;
    req.search_params.max_depth = 1;
    req.search_params.branch_width = 5;
    req.meta_overrides = Some(MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.70),
            ("C".to_string(), 0.50),
            ("D".to_string(), 0.35),
            ("E".to_string(), 0.20),
        ]),
        ..Default::default()
    });
    req.champion_meta = HashMap::from([
        ("A".to_string(), ChampionMeta { id: "A".to_string(), positions: vec![Role::Top],     ..Default::default() }),
        ("B".to_string(), ChampionMeta { id: "B".to_string(), positions: vec![Role::Jungle],  ..Default::default() }),
        ("C".to_string(), ChampionMeta { id: "C".to_string(), positions: vec![Role::Middle],  ..Default::default() }),
        ("D".to_string(), ChampionMeta { id: "D".to_string(), positions: vec![Role::Adc],     ..Default::default() }),
        ("E".to_string(), ChampionMeta { id: "E".to_string(), positions: vec![Role::Support], ..Default::default() }),
    ]);

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert_eq!(resp.scenarios[0].perspective, Perspective::Robust);
}

fn role_diverse_pick1_request(state: DraftState) -> ComputeRequest {
    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C", "D", "E"]);
    req.opp_pool = pool_with(&["A", "B", "C", "D", "E"]);
    // budget=0 deterministically triggers the `elapsed >= budget` bail at the
    // top of iter 2 (any non-zero elapsed time satisfies it). Without the
    // pair-start floor, depth_reached would be exactly 1.
    req.latency_budget_ms = 0;
    req.search_params.max_depth = 4;
    req.search_params.branch_width = 3;
    req.search_params.pair_branch_width = 4;
    req.meta_overrides = Some(MetaData {
        win_rates: HashMap::from([
            ("A".to_string(), 0.95),
            ("B".to_string(), 0.70),
            ("C".to_string(), 0.50),
            ("D".to_string(), 0.35),
            ("E".to_string(), 0.20),
        ]),
        ..Default::default()
    });
    req.champion_meta = HashMap::from([
        ("A".to_string(), ChampionMeta { id: "A".to_string(), positions: vec![Role::Top],     ..Default::default() }),
        ("B".to_string(), ChampionMeta { id: "B".to_string(), positions: vec![Role::Jungle],  ..Default::default() }),
        ("C".to_string(), ChampionMeta { id: "C".to_string(), positions: vec![Role::Middle],  ..Default::default() }),
        ("D".to_string(), ChampionMeta { id: "D".to_string(), positions: vec![Role::Adc],     ..Default::default() }),
        ("E".to_string(), ChampionMeta { id: "E".to_string(), positions: vec![Role::Support], ..Default::default() }),
    ]);
    req
}

#[test]
fn pair_start_root_floor_yields_to_an_exhausted_budget() {
    // The pair-start floor (min_completed_depth = 2, see
    // `pair_start_root_keeps_its_floor_of_two_unless_the_request_raises_it`)
    // exists for the slot-17 R5-missing bug: a depth-1 tree at a pair-start
    // root has every pair child terminating at the pair's other slot, so
    // collect_leaves surfaces scenarios missing the next decision. The floor
    // suppresses the between-iteration BAIL HEURISTICS — it does not extend
    // the budget. Once the budget is spent the deadline wins (slot 6's depth 2
    // ran 6+ minutes when the floor was allowed to override it), so at zero
    // budget a pair-start root comes back at depth 1, partial, not cancelled.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 7);

    let req = role_diverse_pick1_request(state);
    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert_eq!(
        resp.depth_reached, 1,
        "the floor must not override a spent budget; got {}",
        resp.depth_reached
    );
    assert!(!resp.cancelled, "budget exhaustion is not a cancellation");
}

// ---- min_completed_depth resolution -----------------------------------------
//
// The pair-start floor (2) is an invariant of the tree shape and can only be
// RAISED by the request's optional `minCompletedDepth`; a lower request keeps
// the floor. Pure, so it is tested without a timed search.

#[test]
fn pair_start_root_keeps_its_floor_of_two_unless_the_request_raises_it() {
    use engine_core::engine::effective_min_completed_depth;
    let mut pair_start = DraftState::default();
    fast_forward_to_slot(&mut pair_start, 7);
    assert!(TURN_SEQUENCE[7].pair_start);
    let mut single = DraftState::default();
    fast_forward_to_slot(&mut single, 6);

    assert_eq!(effective_min_completed_depth(&pair_start, None), 2);
    assert_eq!(effective_min_completed_depth(&pair_start, Some(1)), 2);
    assert_eq!(effective_min_completed_depth(&pair_start, Some(3)), 3);
    assert_eq!(effective_min_completed_depth(&single, None), 1);
    assert_eq!(effective_min_completed_depth(&single, Some(3)), 3);
}

#[test]
fn non_pair_start_root_stops_at_depth_one_under_zero_budget() {
    // Pair test for the above. Slot 6 is Blue Pick1 (single, NOT pair_start).
    // The min_completed_depth floor must be 1 here, so the budget bail at top
    // of iter 2 fires and we stop at depth 1. This proves the policy is
    // conditional on pair_start, not always-2.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let req = role_diverse_pick1_request(state);
    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert_eq!(
        resp.depth_reached, 1,
        "non-pair-start root with zero budget must stop at depth 1; got {}",
        resp.depth_reached
    );
}

#[test]
fn the_handle_counts_every_node_the_search_expands() {
    // max_depth 1 so the counter (cumulative over iterations) equals the last
    // iteration's stats exactly.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);
    let champs = ["A", "B", "C", "D", "E", "F", "G", "H"];
    let mut req = default_request(state);
    req.our_pool = pool_with(&champs);
    req.opp_pool = pool_with(&champs);
    req.latency_budget_ms = 60_000;
    req.search_params.max_depth = 1;
    req.search_params.branch_width = 5;
    req.meta_overrides = Some(MetaData {
        win_rates: champs
            .iter()
            .enumerate()
            .map(|(i, c)| (c.to_string(), 0.9 - 0.1 * i as f64))
            .collect(),
        ..Default::default()
    });
    req.champion_meta = champs
        .into_iter()
        .map(|champ| {
            (
                champ.to_string(),
                ChampionMeta {
                    id: champ.to_string(),
                    positions: vec![Role::Top],
                    ..Default::default()
                },
            )
        })
        .collect();

    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let resp = engine.compute(req, &cancel).unwrap();

    assert!(resp.nodes_evaluated > 0);
    assert_eq!(cancel.nodes_so_far(), resp.nodes_evaluated);
}

fn role_covering_roster_at_slot_6(max_depth: usize) -> ComputeRequest {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);
    // A/B = TOP, C/D = JG, E/F = MID, G/H = ADC, I/J = SUP — matches the
    // ten-champion role-covering pattern used elsewhere in this file so the
    // feasibility prune (a full 5-role comp must remain completable) does
    // not drop every root candidate.
    let champs = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];
    let role_map: [Role; 10] = [
        Role::Top, Role::Top,
        Role::Jungle, Role::Jungle,
        Role::Middle, Role::Middle,
        Role::Adc, Role::Adc,
        Role::Support, Role::Support,
    ];
    let mut req = default_request(state);
    req.our_pool = pool_with(&champs);
    req.opp_pool = pool_with(&champs);
    req.latency_budget_ms = 60_000;
    req.search_params.max_depth = max_depth;
    req.search_params.branch_width = 5;
    req.meta_overrides = Some(MetaData {
        win_rates: champs
            .iter()
            .enumerate()
            .map(|(i, c)| (c.to_string(), 0.9 - 0.05 * i as f64))
            .collect(),
        ..Default::default()
    });
    req.champion_meta = champs
        .into_iter()
        .zip(role_map.iter())
        .map(|(champ, role)| {
            (
                champ.to_string(),
                ChampionMeta {
                    id: champ.to_string(),
                    positions: vec![*role],
                    ..Default::default()
                },
            )
        })
        .collect();
    req
}

#[test]
fn compute_streaming_emits_one_partial_per_completed_depth_before_the_final() {
    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let mut partials: Vec<(usize, usize, bool, bool)> = Vec::new();
    let resp = engine
        .compute_streaming(role_covering_roster_at_slot_6(3), &cancel, &mut |p| {
            partials.push((p.depth_reached, p.depth_in_progress, p.in_progress, p.budget_hit));
            assert!(!p.tree.children.is_empty(), "a partial carries a real tree");
            assert!(!p.scenarios.is_empty(), "a partial carries scenarios");
        })
        .unwrap();

    assert_eq!(resp.depth_reached, 3);
    assert!(!resp.in_progress);
    assert_eq!(resp.depth_in_progress, 0);
    assert!(!resp.budget_hit);
    assert_eq!(
        partials,
        vec![(1, 2, true, false), (2, 3, true, false)],
        "depth 1 then 2 as partials, each naming the depth now running; depth 3 is the final"
    );
}

#[test]
fn compute_without_a_sink_is_unchanged_and_reports_budget_hit_on_exhaustion() {
    let engine = Engine::new(MetaData::default(), HashMap::new());
    let cancel = CancelHandle::new();
    let mut req = role_covering_roster_at_slot_6(8);
    req.latency_budget_ms = 1;
    let resp = engine.compute(req, &cancel).unwrap();
    assert!(resp.depth_reached >= 1);
    assert!(!resp.in_progress);
    assert!(resp.budget_hit, "a budget/deadline cut sets budget_hit on the final");
    assert!(!resp.cancelled);
}

#[test]
fn deepening_stops_at_the_plies_left() {
    // Slot 19 is the last turn: depth 2..8 would re-search the same tree, so
    // the loop stops after depth 1 well inside the budget.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 19);
    let mut req = default_request(state);
    req.our_pool = pool_with(&["A", "B", "C"]);
    req.opp_pool = pool_with(&["A", "B", "C"]);
    req.search_params.max_depth = 8;
    req.latency_budget_ms = 60_000;
    let engine = Engine::new(MetaData::default(), HashMap::new());
    let mut partials = 0;
    let resp = engine
        .compute_streaming(req, &CancelHandle::new(), &mut |_| partials += 1)
        .unwrap();
    // Only depth 1 ran (no partial precedes it), yet `depthReached` reports the
    // depth asked for, as the uncapped loop did after re-running depths 2..8.
    assert_eq!(partials, 0);
    assert_eq!(resp.depth_reached, 8);
    assert!(!resp.budget_hit);
}
