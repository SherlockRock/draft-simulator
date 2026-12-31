use engine_core::cancellation::CancelHandle;
use engine_core::draft_state::{ActionType, DraftState, Phase, Side, TURN_SEQUENCE};
use engine_core::evaluator::{EvalContext, MetaData, PhaseWeightTable, PhaseWeights};
use engine_core::pools::{Penalties, Role, RolePoolMap, TeamPool};
use engine_core::role_solver::ChampionMeta;
use engine_core::search::{search, search_with_stats, SearchParams};
use proptest::prelude::*;
use std::collections::HashMap;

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

fn weights_blue() -> PhaseWeightTable {
    PhaseWeightTable {
        ban1: PhaseWeights { info: 0.65, comp: 0.35, coverage: 0.0 },
        pick1: PhaseWeights { info: 0.5, comp: 0.5, coverage: 0.0 },
        ban2: PhaseWeights { info: 0.4, comp: 0.6, coverage: 0.0 },
        pick2: PhaseWeights { info: 0.2, comp: 0.8, coverage: 0.0 },
    }
}

fn weights_red() -> PhaseWeightTable {
    PhaseWeightTable {
        ban1: PhaseWeights { info: 0.7, comp: 0.3, coverage: 0.0 },
        pick1: PhaseWeights { info: 0.6, comp: 0.4, coverage: 0.0 },
        ban2: PhaseWeights { info: 0.5, comp: 0.5, coverage: 0.0 },
        pick2: PhaseWeights { info: 0.2, comp: 0.8, coverage: 0.0 },
    }
}

fn ctx_with_pool(champs: &[&str]) -> EvalContext {
    let pool = pool_with(champs);
    // Cycle through all 5 roles so a pool of ≥5 champs can satisfy feasibility
    // even with strict single-role positions.
    let role_cycle = [
        Role::Top, Role::Jungle, Role::Middle, Role::Adc, Role::Support,
    ];
    let mut champion_meta = HashMap::new();
    for (i, c) in champs.iter().enumerate() {
        let role = role_cycle[i % role_cycle.len()];
        champion_meta.insert(
            (*c).into(),
            ChampionMeta {
                id: (*c).into(),
                positions: vec![role],
                ..Default::default()
            },
        );
    }
    EvalContext {
        side: Side::Blue,
        phase: Phase::Ban1,
        our_pool: pool.clone(),
        opp_pool: pool,
        our_picks: Vec::new(),
        opp_picks: Vec::new(),
        penalties: Penalties { out_of_role: 0.25, out_of_pool: 0.75 },
        champion_meta: Arc::new(champion_meta),
        meta: Arc::new(MetaData::default()),
        phase_weights_blue: weights_blue(),
        phase_weights_red: weights_red(),
        synergy_multiplier: 1.0,
        counter_multiplier: 1.0,
        flex_retention_weight: 1.0,
        reveal_cost_weight: 1.0,
        fm: None,
        flex: None,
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

#[test]
fn terminal_node_evaluated() {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 20);
    let cancel = CancelHandle::new();
    let ctx = ctx_with_pool(&[]);
    let params = SearchParams::default();
    let tree = search(&state, &params, &ctx, &cancel).expect("terminal must produce a tree");
    assert_eq!(tree.children.len(), 0, "terminal node has no children");
}

#[test]
fn eval_state_returns_non_zero_for_both_sides_with_picks() {
    // Regression test for Task 2.1's for_perspective swap: both perspectives
    // must score their own side's picks. A bug that swapped our_picks/opp_picks
    // in the Side::Red arm of for_perspective would silently zero the red value.
    let mut state = DraftState::default();
    state.blue_picks = vec!["B0".into(), "B1".into(), "B2".into(), "B3".into(), "B4".into()];
    state.red_picks = vec!["R0".into(), "R1".into(), "R2".into(), "R3".into(), "R4".into()];
    state.blue_bans = vec!["BB0".into(); 5];
    state.red_bans = vec!["RB0".into(); 5];
    // turn_index = 5 + 5 + 5 + 5 = 20 → terminal.

    let all_champs: Vec<&str> = vec![
        "B0", "B1", "B2", "B3", "B4",
        "R0", "R1", "R2", "R3", "R4",
    ];
    let ctx = ctx_with_pool(&all_champs);
    let params = SearchParams::default();
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    assert!(
        tree.scores.composite_per_side.blue > 0.0,
        "blue perspective must score blue picks (got {})",
        tree.scores.composite_per_side.blue
    );
    assert!(
        tree.scores.composite_per_side.red > 0.0,
        "red perspective must score red picks (got {})",
        tree.scores.composite_per_side.red
    );
}

#[test]
fn pick_turn_yields_branch_width_children() {
    // Skip past the 6 ban slots so we land on slot 6 (B1 — blue's first pick).
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let ctx = ctx_with_pool(&["A", "B", "C", "D", "E", "F"]);
    let params = SearchParams {
        branch_width: 5,
        pair_branch_width: 5,
        max_depth: 1,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();

    let tree = search(&state, &params, &ctx, &cancel).unwrap();
    assert_eq!(
        tree.children.len(),
        5,
        "search must respect branch_width=5 from a 6-champ pool"
    );
}

#[test]
fn ranks_candidates_by_static_score() {
    // Different win_rates produce different compStrengths → different composites.
    // The top-scoring candidate should appear first in the children list.
    // Pool needs ≥5 diverse-role champs so feasibility passes at Pick1 (5 picks
    // remaining). D and E are filler champs with low win_rates to ensure A,B,C
    // remain the top-3 by composite.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let mut ctx = ctx_with_pool(&["A", "B", "C", "D", "E"]);
    Arc::make_mut(&mut ctx.meta).win_rates.insert("A".into(), 0.95);
    Arc::make_mut(&mut ctx.meta).win_rates.insert("B".into(), 0.50);
    Arc::make_mut(&mut ctx.meta).win_rates.insert("C".into(), 0.05);
    // D and E score lower than C to stay out of top-3.
    Arc::make_mut(&mut ctx.meta).win_rates.insert("D".into(), 0.03);
    Arc::make_mut(&mut ctx.meta).win_rates.insert("E".into(), 0.01);

    let params = SearchParams {
        branch_width: 3,
        pair_branch_width: 3,
        max_depth: 1,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    assert_eq!(tree.children.len(), 3);
    // First-ranked child is A (highest static score).
    assert_eq!(tree.children[0].champion_ids, vec!["A".to_string()]);
    // Last-ranked is C (D and E score lower but are cut by branch_width=3).
    assert_eq!(
        tree.children.last().unwrap().champion_ids,
        vec!["C".to_string()]
    );
}

#[test]
fn pair_start_yields_pair_children() {
    // Slot 7 is the R1 pair_start. Fast-forward to it.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 7);
    assert!(TURN_SEQUENCE[state.turn_index()].pair_start);

    // Five champs cycling through all 5 roles (Top/JG/Mid/Adc/Sup) so the
    // feasibility filter passes: any pair leaves 3 champs in pool and 3
    // picks remaining, enough to cover all uncovered roles.
    let ctx = ctx_with_pool(&["A", "B", "C", "D", "E"]);
    let params = SearchParams {
        branch_width: 3,
        pair_branch_width: 3,
        max_depth: 1,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();

    let tree = search(&state, &params, &ctx, &cancel).unwrap();
    assert!(!tree.children.is_empty());
    for child in &tree.children {
        assert_eq!(
            child.champion_ids.len(),
            2,
            "pair child must carry 2 championIds"
        );
        assert_eq!(
            child.slots.len(),
            2,
            "pair child must occupy 2 slots"
        );
        assert_eq!(child.slots, vec![7, 8]);
    }
}

#[test]
fn pair_consumes_two_slots_in_recursion() {
    // After R1-R2 pair, the next turn should be slot 9 (B2 pair_start) — depth-2 search
    // should produce a child whose champion_ids has length 2 AND its sub-children also
    // have championIds.len() == 2 (since slot 9 is also a pair_start).
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 7);

    let ctx = ctx_with_pool(&["A", "B", "C", "D", "E", "F"]);
    let params = SearchParams {
        branch_width: 2,
        pair_branch_width: 2,
        max_depth: 2,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();

    let tree = search(&state, &params, &ctx, &cancel).unwrap();
    assert!(!tree.children.is_empty());
    let first = &tree.children[0];
    assert_eq!(first.champion_ids.len(), 2);
    // Sub-tree below should be at slot 9 (B2-B3 pair).
    if let Some(grandchild) = first.children.first() {
        assert_eq!(
            grandchild.champion_ids.len(),
            2,
            "grandchild at next pair (slot 9) must also be a pair node"
        );
        assert_eq!(grandchild.slots, vec![9, 10]);
    }
}

#[test]
fn transposition_cache_populates_during_search() {
    // A multi-depth search should populate the cache with at least one entry.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let ctx = ctx_with_pool(&["A", "B", "C"]);
    let params = SearchParams {
        branch_width: 3,
        pair_branch_width: 3,
        max_depth: 3,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();

    let (_tree, stats) = search_with_stats(&state, &params, &ctx, &cancel).unwrap();
    assert!(
        stats.cache_entries > 0,
        "transposition cache must be populated during recursion"
    );
}

#[test]
fn transposition_cache_correct_under_side_values() {
    // Cache stores TreeNode (which carries composite_per_side under Phase 2).
    // Running search twice from the same state must produce identical SideValues
    // at the root — the cache must not corrupt or zero either side's value.
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6);

    let ctx = ctx_with_pool(&["A", "B", "C", "D", "E"]);
    let params = SearchParams {
        branch_width: 3,
        pair_branch_width: 3,
        max_depth: 3,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();

    let tree1 = search(&state, &params, &ctx, &cancel).unwrap();
    let tree2 = search(&state, &params, &ctx, &cancel).unwrap();

    assert_eq!(
        tree1.scores.composite_per_side, tree2.scores.composite_per_side,
        "deterministic search must produce identical SideValues across runs"
    );
    assert_eq!(
        tree1.scores.composite, tree2.scores.composite,
        "legacy composite must also be deterministic"
    );
}

/// Counts every node in a tree (root included).
fn tree_size(node: &engine_core::search::TreeNode) -> usize {
    1 + node.children.iter().map(tree_size).sum::<usize>()
}

/// Ten champions, two per role, so feasibility holds through a few plies.
const TEN: [&str; 10] = ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"];

/// Like `fast_forward_to_slot`, but the locked picks are real champions, so a
/// prefix never makes feasibility reject every candidate (`fillerN` picks
/// have no metadata and match no role). Each side's k-th pick plays role k,
/// so a side's picks always take distinct roles and the pool (`TEN`, two per
/// role) can complete either comp. Bans stay fillers: they need no role.
fn role_valid_prefix(slot: usize, ctx: &mut EvalContext) -> DraftState {
    let roles = [Role::Top, Role::Jungle, Role::Middle, Role::Adc, Role::Support];
    let mut state = DraftState::default();
    for i in 0..slot {
        match (TURN_SEQUENCE[i].action_type, TURN_SEQUENCE[i].side) {
            (ActionType::Ban, Side::Blue) => state.blue_bans.push(format!("filler{i}")),
            (ActionType::Ban, Side::Red) => state.red_bans.push(format!("filler{i}")),
            (ActionType::Pick, side) => {
                let picks = if side == Side::Blue { &mut state.blue_picks } else { &mut state.red_picks };
                let id = format!("{}{}", if side == Side::Blue { "BP" } else { "RP" }, picks.len());
                Arc::make_mut(&mut ctx.champion_meta).insert(
                    id.clone(),
                    ChampionMeta { id: id.clone(), positions: vec![roles[picks.len()]], ..Default::default() },
                );
                picks.push(id);
            }
        }
    }
    state
}

/// Every composite in the tree is finite (the inert property's premise; a NaN
/// would also compare equal as a Debug string).
fn all_finite(node: &engine_core::search::TreeNode) -> bool {
    node.scores.composite.is_finite()
        && node.scores.composite_per_side.blue.is_finite()
        && node.scores.composite_per_side.red.is_finite()
        && node.children.iter().all(all_finite)
}

fn params(max_depth: usize, disable_alpha_beta: bool) -> SearchParams {
    SearchParams {
        // Wide enough for all of `TEN` (10 singles, 45 pairs). Both widths
        // truncate by value BEFORE the feasibility filter, so a narrow width
        // with tied scores can keep only infeasible candidates (same-role
        // pairs, or no champion for the last missing role) and leave the
        // node with no children, which would make the property vacuous there.
        branch_width: 10,
        pair_branch_width: 50,
        max_depth,
        disable_alpha_beta,
        single_pair_top_k: 32,
        forced_branches: vec![],
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(48))]

    /// The incumbent's alpha-beta is inert on finite scores. Under
    /// self-optimization `alpha` holds the request side's best value and
    /// `beta` is only raised past +inf, which a finite score never does, so
    /// `alpha >= beta` cannot hold and `disable_alpha_beta` changes nothing:
    /// the same tree (equal Debug output, every score finite) and the same
    /// node counts. Every
    /// `nodes_pruned` is a feasibility reject. This replaces an `#[ignore]`d
    /// minimax property that no longer described the engine. A change that
    /// revives a cutoff must replace this test with a soundness check, not
    /// relax it. Decision record: vault note `draft-simulator-alpha-beta-decision`.
    #[test]
    fn alpha_beta_is_inert_on_finite_scores(
        slot in 0usize..20,
        max_depth in 1usize..4,
        blue_side in any::<bool>(),
        win_rates in prop::collection::vec(0.0f64..1.0, 10),
    ) {
        let mut ctx = ctx_with_pool(&TEN);
        ctx.side = if blue_side { Side::Blue } else { Side::Red };
        let state = role_valid_prefix(slot, &mut ctx);
        for (id, w) in TEN.iter().zip(win_rates.iter()) {
            Arc::make_mut(&mut ctx.meta).win_rates.insert((*id).into(), *w);
        }

        let cancel = CancelHandle::new();
        let (tree_ab, stats_ab) =
            search_with_stats(&state, &params(max_depth, false), &ctx, &cancel).unwrap();
        let (tree_no_ab, stats_no_ab) =
            search_with_stats(&state, &params(max_depth, true), &ctx, &cancel).unwrap();

        // Not vacuous: the root branches at every slot (with the request side
        // to move at the root in about half the cases), and scores are finite.
        prop_assert!(tree_no_ab.children.len() >= 2, "root must branch at slot {}", slot);
        prop_assert!(all_finite(&tree_no_ab));
        prop_assert_eq!(format!("{tree_ab:?}"), format!("{tree_no_ab:?}"));
        prop_assert_eq!(stats_ab.nodes_evaluated, stats_no_ab.nodes_evaluated);
        prop_assert_eq!(stats_ab.nodes_pruned, stats_no_ab.nodes_pruned);
        prop_assert_eq!(stats_ab.leaf_evaluations, stats_no_ab.leaf_evaluations);
    }
}

/// The one input on which the dormant cutoff fires: a +inf composite. Once the
/// request side's best value at one of its nodes reaches +inf, `alpha >= beta`
/// holds (+inf >= +inf) and that node drops its remaining children. `alpha`
/// is passed by value, so an opponent node above keeps branching, but each of
/// the request side's nodes under it cuts after its first +inf child. JSON
/// cannot carry inf directly; nothing on the engine path checks finiteness,
/// though, and weights near `f64::MAX` could overflow to it. This pins both
/// cutoffs (the single loop at the root, the pair loop below) so that a
/// change to them, or to the hazard, is deliberate.
#[test]
fn alpha_beta_cutoff_fires_only_on_a_non_finite_score() {
    let mut state = DraftState::default();
    fast_forward_to_slot(&mut state, 6); // slot 6: Blue's first pick
    assert_eq!(TURN_SEQUENCE[6].side, Side::Blue);

    let mut ctx = ctx_with_pool(&TEN);
    ctx.side = Side::Blue;
    for (i, id) in TEN.iter().enumerate() {
        Arc::make_mut(&mut ctx.meta).win_rates.insert((*id).into(), 0.9 - 0.05 * i as f64);
    }
    let cancel = CancelHandle::new();

    // Finite control: identical with and without the flag.
    let finite_ab = search(&state, &params(3, false), &ctx, &cancel).unwrap();
    let finite_no_ab = search(&state, &params(3, true), &ctx, &cancel).unwrap();
    assert_eq!(format!("{finite_ab:?}"), format!("{finite_no_ab:?}"));
    assert!(finite_ab.children.len() > 1, "fixture must branch at the root");

    // Blue's composites become +inf. Win rates are clamped to [0, 1], so the
    // unclamped phase weight is the way in; every win rate here is > 0, so no
    // term is inf * 0.
    for w in [
        &mut ctx.phase_weights_blue.ban1,
        &mut ctx.phase_weights_blue.pick1,
        &mut ctx.phase_weights_blue.ban2,
        &mut ctx.phase_weights_blue.pick2,
    ] {
        w.comp = f64::INFINITY;
    }
    let inf_ab = search(&state, &params(3, false), &ctx, &cancel).unwrap();
    let inf_no_ab = search(&state, &params(3, true), &ctx, &cancel).unwrap();

    assert_eq!(inf_ab.scores.composite, f64::INFINITY);
    assert_eq!(inf_ab.children.len(), 1, "the cutoff drops every root sibling after the first +inf child");
    assert_eq!(inf_no_ab.children.len(), finite_no_ab.children.len());
    // Pair loop: under the root's first child, Red's pair options (slots 7-8)
    // each lead to a Blue pair node (slots 9-10) whose first pair is +inf.
    // With the flag on, each of those Blue pair nodes keeps one child.
    let red_options_ab = &inf_ab.children[0].children;
    let red_options_no_ab = &inf_no_ab.children[0].children;
    assert!(red_options_ab.len() > 1, "Red (opponent) keeps branching: alpha is passed by value");
    assert_eq!(red_options_ab.len(), red_options_no_ab.len());
    for (ab, no_ab) in red_options_ab.iter().zip(red_options_no_ab) {
        assert_eq!(ab.slots, vec![7, 8]);
        assert_eq!(ab.children.len(), 1, "the pair cutoff drops Blue's pairs after the first +inf one");
        assert!(no_ab.children.len() > 1, "without the flag, Blue's pair node branches");
    }
    assert!(
        tree_size(&inf_ab) < tree_size(&inf_no_ab),
        "with the flag on, the +inf search is smaller: {} vs {}",
        tree_size(&inf_ab),
        tree_size(&inf_no_ab)
    );
}

#[test]
fn opp_turn_maximizes_opp_value() {
    // Under self-optimization (Phase 2), every side picks the child that
    // maximizes its own composite. At opp's turn, this means opp picks
    // best-for-opp — not worst-for-us. Distinguish from minimax with a
    // fixture where the two opp candidates produce different opp values.
    use engine_core::evaluator::PhaseWeights;
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };

    fn champ(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    // Slot 16 (R Pick2 single): 5 blue bans + 5 red bans + 3 blue picks + 3 red picks.
    let mut state = DraftState::default();
    state.blue_bans = vec!["Bb1".into(),"Bb2".into(),"Bb3".into(),"Bb4".into(),"Bb5".into()];
    state.red_bans  = vec!["Rb1".into(),"Rb2".into(),"Rb3".into(),"Rb4".into(),"Rb5".into()];
    state.blue_picks = vec!["Bp1".into(),"Bp2".into(),"Bp3".into()];
    state.red_picks  = vec!["Rp1".into(),"Rp2".into(),"Rp3".into()];
    assert_eq!(state.turn_index(), 16);
    assert_eq!(TURN_SEQUENCE[16].side, Side::Red);

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    for (id, pos) in [("Rp1", Role::Top),("Rp2", Role::Jungle),("Rp3", Role::Middle),
                      ("Bp1", Role::Top),("Bp2", Role::Jungle),("Bp3", Role::Middle)] {
        meta_map.insert(id.into(), champ(id, vec![pos]));
    }
    for id in ["Bb1","Bb2","Bb3","Bb4","Bb5","Rb1","Rb2","Rb3","Rb4","Rb5"] {
        meta_map.insert(id.into(), champ(id, vec![]));
    }
    // Pool: A is ADC, B is SUP — both feasible (red still needs ADC+SUP after slot 16).
    meta_map.insert("A".into(), champ("A", vec![Role::Adc]));
    meta_map.insert("B".into(), champ("B", vec![Role::Support]));

    let pw = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable { ban1: pw, pick1: pw, ban2: pw, pick2: pw };

    let red_pool = TeamPool {
        display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec!["A".into()], support: vec!["B".into()] },
        search: vec!["A".into(), "B".into()],
    };
    let ctx = EvalContext {
        side: Side::Blue,                   // request perspective is blue (opp = red mover)
        phase: Phase::Pick2,
        our_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        opp_pool: red_pool,
        our_picks: state.blue_picks.clone(),
        opp_picks: state.red_picks.clone(),
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData {
            // A is high WR (good for red); B is low WR (bad for red).
            // Under minimax (legacy), red would pick whichever HURTS blue more — but
            // since blue has no overlap with A/B and counter_multiplier=0, both candidates
            // have identical effect on blue's composite. The two models diverge only when
            // red's own value differs between candidates — which it does here (A=0.9, B=0.1).
            // Under self-opt: red picks A.
            win_rates: HashMap::from([("A".to_string(), 0.9), ("B".to_string(), 0.1)]),
            synergies: vec![],
            counters: HashMap::new(),
            fm: None,
        }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    let params = SearchParams {
        branch_width: 2,
        pair_branch_width: 2,
        max_depth: 1,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    assert_eq!(tree.children.len(), 2, "both red pick candidates must appear");

    // Identify which child is A (the high-red-WR pick).
    let child_a = tree.children.iter().find(|c| c.champion_ids == vec!["A".to_string()])
        .expect("A child must exist");
    let child_b = tree.children.iter().find(|c| c.champion_ids == vec!["B".to_string()])
        .expect("B child must exist");

    // Red maximizes its own value: A > B from red's perspective.
    assert!(
        child_a.scores.composite_per_side.red > child_b.scores.composite_per_side.red,
        "child A must score higher for red than child B: A.red={}, B.red={}",
        child_a.scores.composite_per_side.red,
        child_b.scores.composite_per_side.red
    );

    // The bubbled tree value must equal child A's per-side tuple (red picks A, the entire SideValues bubbles).
    assert_eq!(
        tree.scores.composite_per_side, child_a.scores.composite_per_side,
        "tree.composite_per_side must equal child A (red's chosen pick): tree={:?} A={:?}",
        tree.scores.composite_per_side, child_a.scores.composite_per_side
    );
}

#[test]
fn pick2_pair_seeding_includes_missing_role_specialists_via_bucket_2() {
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };
    use engine_core::search::TreeNode;

    fn champ_with_winrate(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    // Build state at Blue's pair_start at Pick2 (slot 17).
    // Counts at slot 17: blue_bans=5, red_bans=5, blue_picks=3, red_picks=4.
    let mut state = DraftState::default();
    state.blue_bans = vec!["B1".into(), "B2".into(), "B3".into(), "B4".into(), "B5".into()];
    state.red_bans = vec!["R1".into(), "R2".into(), "R3".into(), "R4".into(), "R5".into()];
    state.blue_picks = vec!["Garen".into(), "Amumu".into(), "Aurelion".into()];
    state.red_picks = vec!["Re1".into(), "Re2".into(), "Re3".into(), "Re4".into()];

    // Meta: confirmed picks, top filler with high win_rate, ADC/SUP specialists low win_rate.
    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    for (id, pos) in [
        ("Garen", vec![Role::Top]),
        ("Amumu", vec![Role::Jungle]),
        ("Aurelion", vec![Role::Middle]),
        ("Re1", vec![Role::Top]),
        ("Re2", vec![Role::Jungle]),
        ("Re3", vec![Role::Middle]),
        ("Re4", vec![Role::Adc]),
    ] {
        meta_map.insert(id.into(), champ_with_winrate(id, pos));
        win_rates.insert(id.into(), 0.5);
    }
    for id in ["B1", "B2", "B3", "B4", "B5", "R1", "R2", "R3", "R4", "R5"] {
        meta_map.insert(id.into(), champ_with_winrate(id, vec![]));
    }

    // Filler TOP/JG/MID candidates. Their composite at Pick2:
    //   weights.comp * 0.5 + weights.coverage * 0  (no coverage gain — role covered)
    // = 0.5
    // ADC/SUP specialists composite = 1.0 * 0.30 + 0.6 * 0.24 ≈ 0.444.
    // Specialists score LOWER than fillers, so they don't enter bucket-1's top-32.
    // Only bucket-2 (per_role_top) can surface them into pair seeding.
    let mut filler_pool: Vec<String> = Vec::new();
    for i in 0..40 {
        let id = format!("FillTop{}", i);
        meta_map.insert(id.clone(), champ_with_winrate(&id, vec![Role::Top]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }
    for i in 0..40 {
        let id = format!("FillJg{}", i);
        meta_map.insert(id.clone(), champ_with_winrate(&id, vec![Role::Jungle]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }
    for i in 0..40 {
        let id = format!("FillMid{}", i);
        meta_map.insert(id.clone(), champ_with_winrate(&id, vec![Role::Middle]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }

    // ADC / SUP specialists with LOW win_rate. Their composite (~0.444) sits
    // below fillers (0.5), so they're not in bucket-1's single_top_k. The only
    // path into the pair-seed list is bucket-2's per_role_top (Pick2 wiring).
    let adc_specialists = vec!["AdcA".to_string(), "AdcB".to_string()];
    let sup_specialists = vec!["SupA".to_string(), "SupB".to_string()];
    for id in &adc_specialists {
        meta_map.insert(id.clone(), champ_with_winrate(id, vec![Role::Adc]));
        win_rates.insert(id.clone(), 0.30);
    }
    for id in &sup_specialists {
        meta_map.insert(id.clone(), champ_with_winrate(id, vec![Role::Support]));
        win_rates.insert(id.clone(), 0.30);
    }

    let our_pool = TeamPool {
        display: RolePoolMap {
            top: filler_pool
                .iter()
                .filter(|n| n.starts_with("FillTop"))
                .cloned()
                .collect(),
            jungle: filler_pool
                .iter()
                .filter(|n| n.starts_with("FillJg"))
                .cloned()
                .collect(),
            middle: filler_pool
                .iter()
                .filter(|n| n.starts_with("FillMid"))
                .cloned()
                .collect(),
            adc: adc_specialists.clone(),
            support: sup_specialists.clone(),
        },
        search: {
            let mut s = filler_pool.clone();
            s.extend(adc_specialists.clone());
            s.extend(sup_specialists.clone());
            s
        },
    };

    let pw_pick2 = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.6 };
    let pw_other = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable {
        ban1: pw_other,
        pick1: pw_other,
        ban2: pw_other,
        pick2: pw_pick2,
    };
    let ctx = EvalContext {
        side: Side::Blue,
        phase: Phase::Pick2,
        our_pool,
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
        our_picks: state.blue_picks.clone(),
        opp_picks: state.red_picks.clone(),
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData {
            win_rates,
            synergies: vec![],
            counters: HashMap::new(),
            fm: None,
        }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    let params = SearchParams {
        // Large branch_width so bucket-2 pairs survive the final value-sort
        // truncate. With ~500 candidate pairs (496 bucket-1 + 4 bucket-2), all
        // bucket-2 pairs are at the bottom of the value-sorted list — branch_width
        // needs to be >= total to keep them.
        branch_width: 600,
        max_depth: 1,
        ..Default::default()
    };
    let cancel = CancelHandle::new();

    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    // Inspect tree.children. Each is a pair candidate (champion_ids has 2 entries).
    let pair_children: Vec<&TreeNode> = tree
        .children
        .iter()
        .filter(|c| c.champion_ids.len() == 2)
        .collect();

    // Assert at least one pair has an ADC + a SUP specialist.
    let has_adc_sup = pair_children.iter().any(|c| {
        let in_adc = c.champion_ids.iter().any(|id| adc_specialists.contains(id));
        let in_sup = c.champion_ids.iter().any(|id| sup_specialists.contains(id));
        in_adc && in_sup
    });

    assert!(
        has_adc_sup,
        "Bucket-2 pair seeding should produce an ADC+SUP pair. Got pairs: {:?}",
        pair_children
            .iter()
            .map(|c| &c.champion_ids)
            .collect::<Vec<_>>(),
    );
}

// === Regression tests: bucket-2 protection at small caps ====================
//
// Two coupled invariants the engine must preserve at Pick2 pair turns:
//
//   1. `seed_pair_candidates` must always emit bucket-2 (per-role specialist)
//      pairs in full, even when `max_pairs` is small enough that bucket-1
//      alone would crowd them out via the lexical sort. Pre-fix, all 64
//      bucket-2 pairs were dropped at max_pairs=20 because lexically-early
//      bucket-1 pairs (e.g. all (Aatrox, *)) consumed the entire cap.
//
//   2. End-to-end search at production-equivalent settings (branch_width=5,
//      pair_branch_width=500 from SearchParams::default()) must surface at
//      least one ADC+SUP specialist pair when the only role coverage gap
//      can be closed by them.
//
// Pre-fix symptoms (preserved for documentation): role-mismatched comps with
// off-role champions in the ADC/SUP slots that role_solver later mislabels.

#[test]
fn seed_pair_candidates_protects_bucket_2_against_small_max_pairs() {
    use engine_core::pair_filter::{seed_pair_candidates, PairFilterConfig};

    // Mimic the production bucket-1 top-32 by score: filler champions whose
    // names span A–G. The alphabetically-earliest champion will dominate
    // bucket-1's lexical fill — pre-fix this consumed the whole cap.
    let mut top_singles: Vec<(&str, f64)> = Vec::new();
    let names = [
        "Aatrox", "Ahri", "Akali", "Akshan", "Alistar", "Amumu", "Anivia",
        "Annie", "Ashe", "Aurelion", "Bard", "Blitzcrank", "Brand", "Braum",
        "Caitlyn", "Camille", "Cassiopeia", "Chogath", "Corki", "Darius",
        "Diana", "Draven", "Ekko", "Elise", "Evelynn", "Ezreal", "Fiddlesticks",
        "Fiora", "Fizz", "Galio", "Gangplank", "Garen",
    ];
    for n in &names {
        top_singles.push((n, 0.50));
    }
    assert_eq!(top_singles.len(), 32, "this test wants single_top_k=32");

    let role_a_top: Vec<&str> = vec!["Aphelios", "Caitlyn", "Ezreal", "Jhin", "Kaisa", "Lucian", "Sivir", "Vayne"];
    let role_b_top: Vec<&str> = vec!["Lulu", "Nami", "Thresh", "Janna", "Karma", "Pyke", "Rakan", "Soraka"];

    let cfg = PairFilterConfig {
        single_top_k: 32,
        per_role_top: 8,
        // Tight cap: 8x8 - dedup gives ~64 bucket-2 pairs alone. The fix
        // must protect them anyway.
        max_pairs: 20,
    };

    let buckets = vec![(role_a_top.clone(), role_b_top.clone())];
    let pairs = seed_pair_candidates(&top_singles, &buckets, None, &cfg);

    let bucket2_survivors: Vec<&engine_core::pair_filter::PairCandidate> = pairs
        .iter()
        .filter(|p| {
            let in_adc = role_a_top.contains(&p.first.as_str()) || role_a_top.contains(&p.second.as_str());
            let in_sup = role_b_top.contains(&p.first.as_str()) || role_b_top.contains(&p.second.as_str());
            in_adc && in_sup
        })
        .collect();

    assert!(
        !bucket2_survivors.is_empty(),
        "bucket-2 pairs must survive max_pairs={} regardless of bucket-1 lexical fill. \
         Got {} pairs, of which {} are bucket-2.",
        cfg.max_pairs, pairs.len(), bucket2_survivors.len(),
    );
}

#[test]
fn pick2_pair_seeding_surfaces_specialists_at_production_branch_width() {
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };
    use engine_core::search::TreeNode;

    fn champ_with_winrate(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    // Twin of pick2_pair_seeding_includes_missing_role_specialists_via_bucket_2,
    // but at production-equivalent settings (branch_width=5, pair_branch_width
    // inherited from SearchParams::default()=500). The earlier test uses
    // branch_width=600 to bypass per-pair-search caps; this test verifies the
    // fix holds at the smaller widths the engine actually runs at.
    let mut state = DraftState::default();
    state.blue_bans = vec!["B1".into(), "B2".into(), "B3".into(), "B4".into(), "B5".into()];
    state.red_bans = vec!["R1".into(), "R2".into(), "R3".into(), "R4".into(), "R5".into()];
    state.blue_picks = vec!["Garen".into(), "Amumu".into(), "Aurelion".into()];
    state.red_picks = vec!["Re1".into(), "Re2".into(), "Re3".into(), "Re4".into()];

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    for (id, pos) in [
        ("Garen", vec![Role::Top]),
        ("Amumu", vec![Role::Jungle]),
        ("Aurelion", vec![Role::Middle]),
        ("Re1", vec![Role::Top]),
        ("Re2", vec![Role::Jungle]),
        ("Re3", vec![Role::Middle]),
        ("Re4", vec![Role::Adc]),
    ] {
        meta_map.insert(id.into(), champ_with_winrate(id, pos));
        win_rates.insert(id.into(), 0.5);
    }
    for id in ["B1", "B2", "B3", "B4", "B5", "R1", "R2", "R3", "R4", "R5"] {
        meta_map.insert(id.into(), champ_with_winrate(id, vec![]));
    }

    let mut filler_pool: Vec<String> = Vec::new();
    for i in 0..40 {
        let id = format!("FillTop{}", i);
        meta_map.insert(id.clone(), champ_with_winrate(&id, vec![Role::Top]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }
    for i in 0..40 {
        let id = format!("FillJg{}", i);
        meta_map.insert(id.clone(), champ_with_winrate(&id, vec![Role::Jungle]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }
    for i in 0..40 {
        let id = format!("FillMid{}", i);
        meta_map.insert(id.clone(), champ_with_winrate(&id, vec![Role::Middle]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }

    let adc_specialists = vec!["AdcA".to_string(), "AdcB".to_string()];
    let sup_specialists = vec!["SupA".to_string(), "SupB".to_string()];
    for id in &adc_specialists {
        meta_map.insert(id.clone(), champ_with_winrate(id, vec![Role::Adc]));
        win_rates.insert(id.clone(), 0.30);
    }
    for id in &sup_specialists {
        meta_map.insert(id.clone(), champ_with_winrate(id, vec![Role::Support]));
        win_rates.insert(id.clone(), 0.30);
    }

    let our_pool = TeamPool {
        display: RolePoolMap {
            top: filler_pool.iter().filter(|n| n.starts_with("FillTop")).cloned().collect(),
            jungle: filler_pool.iter().filter(|n| n.starts_with("FillJg")).cloned().collect(),
            middle: filler_pool.iter().filter(|n| n.starts_with("FillMid")).cloned().collect(),
            adc: adc_specialists.clone(),
            support: sup_specialists.clone(),
        },
        search: {
            let mut s = filler_pool.clone();
            s.extend(adc_specialists.clone());
            s.extend(sup_specialists.clone());
            s
        },
    };

    let pw_pick2 = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.6 };
    let pw_other = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable {
        ban1: pw_other, pick1: pw_other, ban2: pw_other, pick2: pw_pick2,
    };
    let ctx = EvalContext {
        side: Side::Blue,
        phase: Phase::Pick2,
        our_pool,
        opp_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        our_picks: state.blue_picks.clone(),
        opp_picks: state.red_picks.clone(),
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData { win_rates, synergies: vec![], counters: HashMap::new(), fm: None }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    let params = SearchParams {
        // navigatorEngine.js production values.
        branch_width: 5,
        pair_branch_width: 500,
        max_depth: 1,
        ..Default::default()
    };
    let cancel = CancelHandle::new();

    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    let pair_children: Vec<&TreeNode> = tree
        .children
        .iter()
        .filter(|c| c.champion_ids.len() == 2)
        .collect();

    let has_adc_sup = pair_children.iter().any(|c| {
        let in_adc = c.champion_ids.iter().any(|id| adc_specialists.contains(id));
        let in_sup = c.champion_ids.iter().any(|id| sup_specialists.contains(id));
        in_adc && in_sup
    });

    assert!(
        has_adc_sup,
        "ADC+SUP specialist pair must surface at production widths. Pairs: {:?}",
        pair_children.iter().map(|c| &c.champion_ids).collect::<Vec<_>>(),
    );
}

#[test]
fn leaf_eval_rewards_whole_comp_role_coverage() {
    // Two terminal states with identical win_rates (so the per-pick composite
    // sum is the same), differing only in role distribution:
    //   balanced   = TOP, JG, MID, ADC, SUP — coverage_score = 1.0
    //   mismatched = TOP, MID, MID, ADC, ADC — coverage_score ≈ 0.158
    //
    // Pre-fix, eval_state ignored coverage at the leaf (the per-pick
    // role_coverage component is 0 by construction because
    // coverage_marginal_gain receives picks that already contain the candidate).
    // Post-fix, eval_state adds weights.coverage * coverage_score(picks) once,
    // so the balanced comp scores strictly higher.
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };

    fn champ(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    let balanced = [
        ("BTop", Role::Top),
        ("BJng", Role::Jungle),
        ("BMid", Role::Middle),
        ("BAdc", Role::Adc),
        ("BSup", Role::Support),
    ];
    for (id, role) in &balanced {
        meta_map.insert((*id).into(), champ(id, vec![*role]));
        win_rates.insert((*id).into(), 0.5);
    }

    let mismatched = [
        ("MTop", Role::Top),
        ("MMid1", Role::Middle),
        ("MMid2", Role::Middle),
        ("MAdc1", Role::Adc),
        ("MAdc2", Role::Adc),
    ];
    for (id, role) in &mismatched {
        meta_map.insert((*id).into(), champ(id, vec![*role]));
        win_rates.insert((*id).into(), 0.5);
    }

    // Filler bans + red picks (terminal state needs 5 each).
    for id in ["bb1","bb2","bb3","bb4","bb5","rb1","rb2","rb3","rb4","rb5","rp1","rp2","rp3","rp4","rp5"] {
        meta_map.insert(id.into(), champ(id, vec![]));
    }

    fn build_state(blue_picks: &[&str]) -> DraftState {
        let mut state = DraftState::default();
        state.blue_bans = ["bb1","bb2","bb3","bb4","bb5"].iter().map(|s| s.to_string()).collect();
        state.red_bans = ["rb1","rb2","rb3","rb4","rb5"].iter().map(|s| s.to_string()).collect();
        state.blue_picks = blue_picks.iter().map(|s| s.to_string()).collect();
        state.red_picks = ["rp1","rp2","rp3","rp4","rp5"].iter().map(|s| s.to_string()).collect();
        state
    }

    let pw = PhaseWeights { info: 0.0, comp: 0.8, coverage: 0.6 };
    let pw_table = PhaseWeightTable { ban1: pw, pick1: pw, ban2: pw, pick2: pw };

    let ctx = EvalContext {
        side: Side::Blue,
        phase: Phase::Pick2,
        our_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        opp_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        our_picks: vec![],
        opp_picks: vec![],
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData { win_rates, synergies: vec![], counters: HashMap::new(), fm: None }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    let params = SearchParams::default();
    let cancel = CancelHandle::new();

    let balanced_state = build_state(&["BTop", "BJng", "BMid", "BAdc", "BSup"]);
    let mismatched_state = build_state(&["MTop", "MMid1", "MMid2", "MAdc1", "MAdc2"]);

    let tree_balanced = search(&balanced_state, &params, &ctx, &cancel).unwrap();
    let tree_mismatched = search(&mismatched_state, &params, &ctx, &cancel).unwrap();

    // Per-pick composite sum is identical (same win_rates, no other signals).
    // Difference must come from the whole-comp coverage signal we add once
    // in eval_state.
    assert!(
        tree_balanced.scores.composite > tree_mismatched.scores.composite,
        "balanced comp must outvalue mismatched comp at terminal leaf. \
         balanced composite={}, mismatched composite={} (delta={})",
        tree_balanced.scores.composite,
        tree_mismatched.scores.composite,
        tree_balanced.scores.composite - tree_mismatched.scores.composite,
    );
}

// === Issue 1 reproducers (per handoff 2026-04-30) ===========================
//
// At Pick2 pair_start (B4+B5 = slot 17), production reports role-mismatched
// pairs winning the displayed top-N over role-completing pairs. Two coupled
// suspects:
//
//   1a. `expand_pair`'s bucket-2 logic only takes the first two missing roles
//       when constructing per-role bucket pairs. With 3+ missing, only one of
//       the three unordered pair-shapes is seeded; the other two never enter
//       the candidate set.
//
//   1b. Even when bucket-2 pairs ARE seeded, the leaf-eval coverage signal
//       (`weights.coverage * coverage_score(picks)`) may be too weak versus
//       the per-pick win-rate sum to swing the back-prop ordering.
//
// Tests below pin down which of these actually fires under current code.

#[test]
fn pick2_pair_three_missing_roles_seeds_all_unordered_pair_shapes() {
    // Reproduces 1a: blue's 3 picks sit in TOP/MID/JG — so ADC and SUP are
    // missing at threshold 0.9. A complete fix should seed bucket-2 pairs for
    // the missing-role combination: (ADC×SUP). Specialists must enter via
    // bucket-2 since bucket-1's top_k is dominated by high-WR filler.
    //
    // (Previously the test had 3 missing roles but with 2 pair picks remaining
    // no pair can fill all 3 missing roles, so all pairs are infeasible. The
    // test now uses 2 missing roles so the feasibility filter passes for
    // role-completing pairs.)
    //
    // Construction note: specialists score lower than fillers via the
    // win-rate gradient (specialists 0.30, fillers 0.50). At Pick2 the
    // single-score for a specialist gets a coverage_marginal_gain bonus, but
    // we deliberately keep that small here by giving filler fixed-role pools
    // (TOP/MID only). Specialists must therefore enter pair-seeding via
    // bucket-2 — bucket-1's top_k will be filler-dominated.
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };
    use engine_core::search::TreeNode;

    fn champ(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    // Slot 17: blue_picks=3 (TOP/MID/JG), red_picks=4. Missing for blue:
    // ADC, SUP — 2 missing roles that the pair must fill.
    let mut state = DraftState::default();
    state.blue_bans = vec!["B1".into(), "B2".into(), "B3".into(), "B4".into(), "B5".into()];
    state.red_bans = vec!["R1".into(), "R2".into(), "R3".into(), "R4".into(), "R5".into()];
    state.blue_picks = vec!["GarenTop".into(), "AurelionMid".into(), "AmbessaJg".into()];
    state.red_picks = vec!["Re1".into(), "Re2".into(), "Re3".into(), "Re4".into()];

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    for (id, pos) in [
        ("GarenTop", vec![Role::Top]),
        ("AurelionMid", vec![Role::Middle]),
        ("AmbessaJg", vec![Role::Jungle]),
        ("Re1", vec![Role::Top]),
        ("Re2", vec![Role::Jungle]),
        ("Re3", vec![Role::Middle]),
        ("Re4", vec![Role::Adc]),
    ] {
        meta_map.insert(id.into(), champ(id, pos));
        win_rates.insert(id.into(), 0.5);
    }
    for id in ["B1","B2","B3","B4","B5","R1","R2","R3","R4","R5"] {
        meta_map.insert(id.into(), champ(id, vec![]));
    }

    // Filler TOP / MID candidates dominate bucket-1's single_top_k by sheer
    // count at high win-rate. Specialists (ADC, SUP) live at low win-rate
    // and must enter via bucket-2 only.
    let mut filler_pool: Vec<String> = Vec::new();
    for i in 0..40 {
        let id = format!("FillTop{}", i);
        meta_map.insert(id.clone(), champ(&id, vec![Role::Top]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }
    for i in 0..40 {
        let id = format!("FillMid{}", i);
        meta_map.insert(id.clone(), champ(&id, vec![Role::Middle]));
        win_rates.insert(id.clone(), 0.5);
        filler_pool.push(id);
    }

    let adc_specialists = vec!["AdcA".to_string(), "AdcB".to_string()];
    let sup_specialists = vec!["SupA".to_string(), "SupB".to_string()];
    for id in adc_specialists.iter().chain(sup_specialists.iter()) {
        let role = if adc_specialists.contains(id) { Role::Adc } else { Role::Support };
        meta_map.insert(id.clone(), champ(id, vec![role]));
        win_rates.insert(id.clone(), 0.30);
    }

    let our_pool = TeamPool {
        display: RolePoolMap {
            top: filler_pool.iter().filter(|n| n.starts_with("FillTop")).cloned().collect(),
            jungle: vec![],
            middle: filler_pool.iter().filter(|n| n.starts_with("FillMid")).cloned().collect(),
            adc: adc_specialists.clone(),
            support: sup_specialists.clone(),
        },
        search: {
            let mut s = filler_pool.clone();
            s.extend(adc_specialists.clone());
            s.extend(sup_specialists.clone());
            s
        },
    };

    let pw_pick2 = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.6 };
    let pw_other = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable {
        ban1: pw_other, pick1: pw_other, ban2: pw_other, pick2: pw_pick2,
    };
    let ctx = EvalContext {
        side: Side::Blue,
        phase: Phase::Pick2,
        our_pool,
        opp_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        our_picks: state.blue_picks.clone(),
        opp_picks: state.red_picks.clone(),
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData { win_rates, synergies: vec![], counters: HashMap::new(), fm: None }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    // High branch_width to bypass per-pair value-sort truncation. The point
    // of this test is "did bucket-2 SEED these pairs", not "do they survive
    // the truncation". A separate end-to-end test covers production widths.
    let params = SearchParams {
        branch_width: 800,
        pair_branch_width: 800,
        max_depth: 1,
        ..Default::default()
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    let pair_children: Vec<&TreeNode> = tree.children.iter()
        .filter(|c| c.champion_ids.len() == 2)
        .collect();

    let pair_has_roles = |c: &&TreeNode, set_a: &[String], set_b: &[String]| -> bool {
        let in_a = c.champion_ids.iter().any(|id| set_a.contains(id));
        let in_b = c.champion_ids.iter().any(|id| set_b.contains(id));
        in_a && in_b
    };

    let has_adc_sup = pair_children.iter().any(|c| pair_has_roles(c, &adc_specialists, &sup_specialists));

    assert!(
        has_adc_sup,
        "The missing-role pair shape (ADC×SUP) must be seeded into bucket-2 \
         when ADC and SUP are both missing. Got: adc×sup={}. \
         Pair children: {:?}",
        has_adc_sup,
        pair_children.iter().map(|c| &c.champion_ids).collect::<Vec<_>>(),
    );
}

#[test]
fn pick2_pair_role_balanced_outscores_high_winrate_mismatch() {
    // Reproduces 1b: at slot 17 with 2 missing roles (matching the production
    // snapshot's [Pantheon, AurelionSol, Ambessa] state), the bucket-2 SUP×ADC
    // pair completes the comp's role coverage (coverage_score ≈ 1.0 with
    // Pantheon's SUP secondary). The bucket-1 SUP×TOP pair leaves ADC empty
    // (coverage_score ≈ 0.398 with one strict-missing role).
    //
    // Win-rate gap: bucket-1 SUP/TOP champs at 0.6, bucket-2 ADC at 0.5.
    // Expectation: leaf coverage signal (gap ≈ 0.6 × 0.6 ≈ 0.36) outweighs
    // win-rate sum gap (≈ 2 × 0.1 × 0.8 = 0.16). Top-ranked pair must include
    // an ADC specialist.
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };

    fn champ(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    let mut state = DraftState::default();
    state.blue_bans = vec!["B1".into(), "B2".into(), "B3".into(), "B4".into(), "B5".into()];
    state.red_bans = vec!["R1".into(), "R2".into(), "R3".into(), "R4".into(), "R5".into()];
    // Pantheon-like (JG primary, MID/SUP/TOP secondaries — matches production
    // champion-meta data), AurelionSol (MID), Ambessa (TOP).
    state.blue_picks = vec!["Pantheon".into(), "Aurelion".into(), "Ambessa".into()];
    state.red_picks = vec!["Re1".into(), "Re2".into(), "Re3".into(), "Re4".into()];

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    meta_map.insert("Pantheon".into(),
        champ("Pantheon", vec![Role::Jungle, Role::Middle, Role::Support, Role::Top]));
    win_rates.insert("Pantheon".into(), 0.5);
    meta_map.insert("Aurelion".into(), champ("Aurelion", vec![Role::Middle]));
    win_rates.insert("Aurelion".into(), 0.5);
    meta_map.insert("Ambessa".into(), champ("Ambessa", vec![Role::Top]));
    win_rates.insert("Ambessa".into(), 0.5);

    // High-WR bucket-1 candidates (TOP-primary and SUP-primary).
    let bucket1_top = vec!["GP".to_string(), "Cho".to_string(), "Fiora".to_string(), "Mundo".to_string()];
    let bucket1_sup = vec!["Bard".to_string(), "Blitz".to_string(), "Thresh".to_string()];
    for id in &bucket1_top {
        meta_map.insert(id.clone(), champ(id, vec![Role::Top]));
        win_rates.insert(id.clone(), 0.6);
    }
    for id in &bucket1_sup {
        meta_map.insert(id.clone(), champ(id, vec![Role::Support]));
        win_rates.insert(id.clone(), 0.6);
    }

    let adc_specialists = vec!["Jinx".to_string(), "Ezreal".to_string()];
    for id in &adc_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Adc]));
        win_rates.insert(id.clone(), 0.5);
    }

    // Filler JG/MID to populate role pools (so top_k_for_role doesn't empty).
    let filler_jg: Vec<String> = (0..3).map(|i| format!("FJg{}", i)).collect();
    let filler_mid: Vec<String> = (0..3).map(|i| format!("FMid{}", i)).collect();
    for id in &filler_jg {
        meta_map.insert(id.clone(), champ(id, vec![Role::Jungle]));
        win_rates.insert(id.clone(), 0.5);
    }
    for id in &filler_mid {
        meta_map.insert(id.clone(), champ(id, vec![Role::Middle]));
        win_rates.insert(id.clone(), 0.5);
    }

    for id in ["B1","B2","B3","B4","B5","R1","R2","R3","R4","R5","Re1","Re2","Re3","Re4"] {
        meta_map.insert(id.into(), champ(id, vec![]));
    }

    let our_pool = TeamPool {
        display: RolePoolMap {
            top: bucket1_top.clone(),
            jungle: filler_jg.clone(),
            middle: filler_mid.clone(),
            adc: adc_specialists.clone(),
            support: bucket1_sup.clone(),
        },
        search: {
            let mut s = bucket1_top.clone();
            s.extend(bucket1_sup.clone());
            s.extend(adc_specialists.clone());
            s.extend(filler_jg.clone());
            s.extend(filler_mid.clone());
            s
        },
    };

    let pw_pick2 = PhaseWeights { info: 0.0, comp: 0.8, coverage: 0.6 };
    let pw_other = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable {
        ban1: pw_other, pick1: pw_other, ban2: pw_other, pick2: pw_pick2,
    };
    let ctx = EvalContext {
        side: Side::Blue,
        phase: Phase::Pick2,
        our_pool,
        opp_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        our_picks: state.blue_picks.clone(),
        opp_picks: state.red_picks.clone(),
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData { win_rates, synergies: vec![], counters: HashMap::new(), fm: None }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    // Production widths: branch_width=5, pair_branch_width=500.
    let params = SearchParams {
        branch_width: 5,
        pair_branch_width: 500,
        max_depth: 1,
        ..Default::default()
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    // Children sorted DESC by composite — top-ranked pair is index 0.
    let top_pair = tree.children.first()
        .expect("must have at least one pair child");

    let in_adc = top_pair.champion_ids.iter().any(|id| adc_specialists.contains(id));

    assert!(
        in_adc,
        "Top-ranked pair at slot 17/18 must include an ADC specialist (the \
         missing role). Without it, blue's 5-pick comp has 0 ADC coverage, \
         which the leaf coverage signal should heavily penalize. \
         Got top pair: {:?} (composite={}). All children: {:?}",
        top_pair.champion_ids,
        top_pair.scores.composite,
        tree.children.iter()
            .take(8)
            .map(|c| (c.champion_ids.clone(), c.scores.composite))
            .collect::<Vec<_>>(),
    );
}

#[test]
fn pick2_pair_three_missing_top_pair_must_fill_two_missing_roles() {
    // At slot 17 with TWO missing roles (ADC and SUP — blue picks sit in
    // TOP/MID/JG), the role-completing bucket-2 pair (ADC×SUP) must rank above
    // the bucket-1 high-WR pair (SUP×TOP) that fills only SUP and leaves ADC
    // still missing. Coverage weight drives the bucket-2 pair to the top.
    //
    // (Previously the test had 3 missing roles but the feasibility filter now
    // prunes pairs that can't complete the comp — with only 2 pair picks and
    // 3 missing roles, all pairs are infeasible. Reduced to 2 missing roles
    // so feasibility passes for the role-completing ADC×SUP pair.)
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };

    fn champ(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    let mut state = DraftState::default();
    state.blue_bans = vec!["B1".into(), "B2".into(), "B3".into(), "B4".into(), "B5".into()];
    state.red_bans = vec!["R1".into(), "R2".into(), "R3".into(), "R4".into(), "R5".into()];
    // 3 picks covering TOP/MID/JG — ADC and SUP are missing.
    state.blue_picks = vec!["GarenTop".into(), "AurelionMid".into(), "AmbessaJg".into()];
    state.red_picks = vec!["Re1".into(), "Re2".into(), "Re3".into(), "Re4".into()];

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    for (id, pos) in [
        ("GarenTop", vec![Role::Top]),
        ("AurelionMid", vec![Role::Middle]),
        ("AmbessaJg", vec![Role::Jungle]),
        ("Re1", vec![Role::Top]),
        ("Re2", vec![Role::Jungle]),
        ("Re3", vec![Role::Middle]),
        ("Re4", vec![Role::Adc]),
    ] {
        meta_map.insert(id.into(), champ(id, pos));
        win_rates.insert(id.into(), 0.5);
    }
    for id in ["B1","B2","B3","B4","B5","R1","R2","R3","R4","R5"] {
        meta_map.insert(id.into(), champ(id, vec![]));
    }

    // High-WR bucket-1 candidates (TOP-primary and SUP-primary at WR 0.60).
    // SUP×TOP pair fills only SUP, leaving ADC still missing — infeasible
    // pairs are pruned by the feasibility filter so bucket-1 TOP-primary picks
    // can't appear in final children. The surviving feasible high-WR pair would
    // need to include an ADC pick.
    let bucket1_top: Vec<String> = (0..5).map(|i| format!("HighTop{}", i)).collect();
    let bucket1_sup: Vec<String> = (0..5).map(|i| format!("HighSup{}", i)).collect();
    for id in &bucket1_top {
        meta_map.insert(id.clone(), champ(id, vec![Role::Top]));
        win_rates.insert(id.clone(), 0.60);
    }
    for id in &bucket1_sup {
        meta_map.insert(id.clone(), champ(id, vec![Role::Support]));
        win_rates.insert(id.clone(), 0.60);
    }

    // Specialists at ADC and SUP at WR 0.30 — lower WR tier but role-completing.
    let adc_specialists: Vec<String> = (0..3).map(|i| format!("AdcSpec{}", i)).collect();
    let sup_specialists: Vec<String> = (0..3).map(|i| format!("SupSpec{}", i)).collect();
    for id in &adc_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Adc]));
        win_rates.insert(id.clone(), 0.30);
    }
    for id in &sup_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Support]));
        win_rates.insert(id.clone(), 0.30);
    }

    // Filler MID at WR 0.50 to populate role pool.
    let filler_mid: Vec<String> = (0..3).map(|i| format!("FMid{}", i)).collect();
    for id in &filler_mid {
        meta_map.insert(id.clone(), champ(id, vec![Role::Middle]));
        win_rates.insert(id.clone(), 0.50);
    }

    for id in ["Re1","Re2","Re3","Re4"] {
        meta_map.entry(id.into()).or_insert_with(|| champ(id, vec![]));
    }

    let our_pool = TeamPool {
        display: RolePoolMap {
            top: bucket1_top.clone(),
            jungle: vec![],
            middle: filler_mid.clone(),
            adc: adc_specialists.clone(),
            support: { let mut s = bucket1_sup.clone(); s.extend(sup_specialists.clone()); s },
        },
        search: {
            let mut s = bucket1_top.clone();
            s.extend(bucket1_sup.clone());
            s.extend(adc_specialists.clone());
            s.extend(sup_specialists.clone());
            s.extend(filler_mid.clone());
            s
        },
    };

    // Production weights (DEFAULT_PHASE_WEIGHTS) — coverage 1.5 at Pick2.
    let pw_pick2 = PhaseWeights { info: 0.0, comp: 0.8, coverage: 1.5 };
    let pw_other = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable {
        ban1: pw_other, pick1: pw_other, ban2: pw_other, pick2: pw_pick2,
    };
    let ctx = EvalContext {
        side: Side::Blue,
        phase: Phase::Pick2,
        our_pool,
        opp_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        our_picks: state.blue_picks.clone(),
        opp_picks: state.red_picks.clone(),
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData { win_rates, synergies: vec![], counters: HashMap::new(), fm: None }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    let params = SearchParams {
        branch_width: 5,
        pair_branch_width: 500,
        max_depth: 1,
        ..Default::default()
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    let top_pair = tree.children.first()
        .expect("must have at least one pair child");

    // The top-ranked pair must fill both missing roles (ADC + SUP). Pairs
    // that leave any missing role uncovered are pruned by the feasibility
    // filter, so all surviving pairs must include both an ADC and a SUP.
    let pair_roles: Vec<Role> = top_pair.champion_ids.iter().filter_map(|id| {
        if adc_specialists.contains(id) { Some(Role::Adc) }
        else if sup_specialists.contains(id) || bucket1_sup.contains(id) { Some(Role::Support) }
        else if bucket1_top.contains(id) { Some(Role::Top) }
        else if filler_mid.contains(id) { Some(Role::Middle) }
        else { None }
    }).collect();

    let missing_roles_set = [Role::Adc, Role::Support];
    let filled_count = missing_roles_set.iter()
        .filter(|r| pair_roles.contains(r))
        .count();

    assert!(
        filled_count >= 2,
        "Top-ranked pair at slot 17/18 with 2 missing roles (ADC, SUP) \
         must fill both of them. Got top pair {:?} with roles {:?} (composite={}, \
         fills {} missing role/s). Top-8 children: {:?}",
        top_pair.champion_ids,
        pair_roles,
        top_pair.scores.composite,
        filled_count,
        tree.children.iter()
            .take(8)
            .map(|c| (c.champion_ids.clone(), c.scores.composite))
            .collect::<Vec<_>>(),
    );
}

// === Issue 2 reproducer: bucket-2 protection in single-pick path ===========
//
// The single-pick search path (search_recursive's non-pair branch) truncates
// candidates to the top `branch_width` by static composite. Static composite
// is `0.8 × WR + 1.5 × coverage_marginal_gain` at Pick2.
//
// At 3+ missing roles, coverage_marginal_gain for filling ONE missing role is
// only ≈0.095 (going from coverage_score 0.063 to 0.158). With weight 1.5,
// the coverage contribution is 0.143 — smaller than the WR gap a strong meta
// flex pick (WR 0.60) has over a low-tier specialist (WR 0.30): 0.8 × 0.30 =
// 0.24 vs specialist 0.24 + 0.143 = 0.383 — wait, specialist still wins here.
//
// To actually crowd specialists out we need WR_high - WR_spec > 0.143/0.8 =
// 0.179. Use WR_high = 0.65, WR_spec = 0.20 → gap = 0.45. specialist composite
// = 0.16 + 0.143 = 0.303, high-WR = 0.52. High-WR wins by 0.22.
//
// At slot 16 (R4 single, Pick2 phase), red has 3 picks. With 3 picks all in
// TOP and MID, red's missing roles are [JG, ADC, SUP]. branch_width=5, but
// red's pool has many WR-0.65 TOP/MID champs. Specialists at low WR don't
// make the cut.
//
// Symptom: the search NEVER explores the specialist as a candidate child at
// slot 16. tree.children.champion_ids will not include any specialist.

#[test]
fn pick2_single_pick_includes_missing_role_specialist_in_branch_width() {
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };

    fn champ(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    // Slot 16 = Red R4 single-pick at Pick2. Counts at slot 16:
    //   blue_bans=5, red_bans=5, blue_picks=3, red_picks=3.
    // Red picks: TOP, MID, TOP → missing JG, ADC, SUP (3 missing).
    // NOTE: Two champs with only Role::Top in red_picks creates a bipartite-
    // infeasible locked state (can't assign 2 distinct roles to 2 TOP-only picks).
    // Use RedJg (JG) instead of RedTop2 (TOP) so locked state is feasible:
    // locked = [RedTop(TOP), RedMid(MID), RedJg(JG)] → 3 distinct primary roles.
    // Missing roles for red are still [ADC, SUP] + JG was filled → actually with
    // RedJg covering JG, missing roles become [ADC, SUP] only (2 missing).
    // Use 3 missing roles by making all 3 locked picks cover only 1 role each
    // (TOP, MID, TOP) → but that's infeasible. Instead: use TOP×2 with one being
    // secondary-flex. Use RedFlex as TOP/JG flex to keep locked feasible.
    // Simplest: replace RedTop2 with RedJg at Jungle. Missing = ADC+SUP (2 roles).
    // The test still demonstrates bucket-2 single-pick protection for missing roles.
    let mut state = DraftState::default();
    state.blue_bans = vec!["B1".into(), "B2".into(), "B3".into(), "B4".into(), "B5".into()];
    state.red_bans = vec!["R1".into(), "R2".into(), "R3".into(), "R4".into(), "R5".into()];
    state.blue_picks = vec!["Bp1".into(), "Bp2".into(), "Bp3".into()];
    state.red_picks = vec!["RedTop".into(), "RedMid".into(), "RedJg".into()];
    assert_eq!(state.turn_index(), 16);
    assert!(matches!(TURN_SEQUENCE[16].side, Side::Red));
    assert_eq!(TURN_SEQUENCE[16].phase, Phase::Pick2);
    assert!(!TURN_SEQUENCE[16].pair_start);

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    for (id, pos) in [
        ("Bp1", vec![Role::Top]),
        ("Bp2", vec![Role::Jungle]),
        ("Bp3", vec![Role::Middle]),
        ("RedTop", vec![Role::Top]),
        ("RedMid", vec![Role::Middle]),
        ("RedJg", vec![Role::Jungle]),
    ] {
        meta_map.insert(id.into(), champ(id, pos));
        win_rates.insert(id.into(), 0.5);
    }
    for id in ["B1","B2","B3","B4","B5","R1","R2","R3","R4","R5"] {
        meta_map.insert(id.into(), champ(id, vec![]));
    }

    // High-WR TOP/MID champions in red's pool — these will dominate
    // bucket-1's top-by-composite at branch_width=5.
    let high_wr_top: Vec<String> = (0..10).map(|i| format!("HWTop{}", i)).collect();
    let high_wr_mid: Vec<String> = (0..10).map(|i| format!("HWMid{}", i)).collect();
    for id in &high_wr_top {
        meta_map.insert(id.clone(), champ(id, vec![Role::Top]));
        win_rates.insert(id.clone(), 0.65);
    }
    for id in &high_wr_mid {
        meta_map.insert(id.clone(), champ(id, vec![Role::Middle]));
        win_rates.insert(id.clone(), 0.65);
    }

    // Low-WR specialists at JG, ADC, SUP. Composite at this turn (3 missing):
    //   0.8 × 0.20 + 1.5 × marginal_gain ≈ 0.16 + 1.5 × 0.095 = 0.303.
    // High-WR composite (no fill): 0.8 × 0.65 + 0 = 0.52.
    // Gap: 0.22 → specialists are crowded out at branch_width=5.
    let jg_specialists: Vec<String> = (0..2).map(|i| format!("JgSpec{}", i)).collect();
    let adc_specialists: Vec<String> = (0..2).map(|i| format!("AdcSpec{}", i)).collect();
    let sup_specialists: Vec<String> = (0..2).map(|i| format!("SupSpec{}", i)).collect();
    for id in &jg_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Jungle]));
        win_rates.insert(id.clone(), 0.20);
    }
    for id in &adc_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Adc]));
        win_rates.insert(id.clone(), 0.20);
    }
    for id in &sup_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Support]));
        win_rates.insert(id.clone(), 0.20);
    }

    let red_pool = TeamPool {
        display: RolePoolMap {
            top: high_wr_top.clone(),
            jungle: jg_specialists.clone(),
            middle: high_wr_mid.clone(),
            adc: adc_specialists.clone(),
            support: sup_specialists.clone(),
        },
        search: {
            let mut s = high_wr_top.clone();
            s.extend(high_wr_mid.clone());
            s.extend(jg_specialists.clone());
            s.extend(adc_specialists.clone());
            s.extend(sup_specialists.clone());
            s
        },
    };

    // ctx.side = Red — red is the searching side at slot 16.
    let pw_pick2 = PhaseWeights { info: 0.0, comp: 0.8, coverage: 1.5 };
    let pw_other = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable {
        ban1: pw_other, pick1: pw_other, ban2: pw_other, pick2: pw_pick2,
    };
    let ctx = EvalContext {
        side: Side::Red,
        phase: Phase::Pick2,
        our_pool: red_pool,
        opp_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        our_picks: state.red_picks.clone(),
        opp_picks: state.blue_picks.clone(),
        penalties: Penalties { out_of_role: 0.0, out_of_pool: 0.0 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData { win_rates, synergies: vec![], counters: HashMap::new(), fm: None }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 0.0,
        counter_multiplier: 0.0,
        flex_retention_weight: 0.0,
        reveal_cost_weight: 0.0,
        fm: None,
        flex: None,
    };

    // Production widths: branch_width=5.
    let params = SearchParams {
        branch_width: 5,
        pair_branch_width: 500,
        max_depth: 1,
        ..Default::default()
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    // tree.children at slot 16 should expose the candidate single picks red
    // is choosing among. Assert at least one ADC or SUP specialist appears.
    // JG specialists are infeasible (locking 2 JG-only picks can't bipartite-match
    // 4 distinct roles) and are correctly pruned by feasibility. ADC and SUP
    // specialists are the true missing roles after the RED locked state change.
    let any_specialist = tree.children.iter().any(|c| {
        c.champion_ids.iter().any(|id|
            adc_specialists.contains(id)
            || sup_specialists.contains(id)
        )
    });

    assert!(
        any_specialist,
        "Red's slot 16 single-pick at Pick2 with 2 missing roles (ADC, SUP) must \
         include at least one missing-role specialist among the top branch_width \
         candidates explored. Without bucket-2 protection in the single-pick \
         path, low-WR specialists are crowded out by high-WR non-fills. \
         Got children: {:?}",
        tree.children.iter()
            .map(|c| (c.champion_ids.clone(), c.scores.composite))
            .collect::<Vec<_>>(),
    );
}

#[test]
fn pick2_pair_end_b5_after_lulu_must_pick_adc_or_top_not_milio() {
    // Production reproducer: user state at slot 18 (B5 pair_end) with blue
    // picks [Maokai (JG/SUP), Jayce (MID/TOP), Ahri (MID), Lulu (SUP)].
    //
    // Per production champion-meta:
    //   Maokai positions = [JUNGLE, SUPPORT]
    //   Jayce positions  = [MIDDLE, TOP]
    //   Ahri positions   = [MIDDLE]
    //   Lulu positions   = [SUPPORT]
    //
    // per_role_max_factors over 4 picks:
    //   TOP: max(0.01, 0.4 Jayce-sec, 0.01, 0.01) = 0.4
    //   JG:  max(1.0 Maokai, 0.01...) = 1.0
    //   MID: max(0.01, 1.0 Jayce, 1.0 Ahri, 0.01) = 1.0
    //   ADC: 0.01
    //   SUP: max(0.4 Maokai-sec, 0.01, 0.01, 1.0 Lulu) = 1.0
    //
    // Missing roles at threshold 0.9: [TOP, ADC] (2 missing).
    // Adding Milio (SUP) → SUP already covered, ADC factor stays 0.01 →
    //   factors [0.4, 1.0, 1.0, 0.01, 1.0] → coverage_score ≈ 0.331
    // Adding Jinx (ADC) → ADC=1.0 →
    //   factors [0.4, 1.0, 1.0, 1.0, 1.0] → coverage_score ≈ 0.833
    // Adding Riven (TOP) → TOP=1.0 →
    //   factors [1.0, 1.0, 1.0, 0.01, 1.0] → coverage_score ≈ 0.398
    //
    // Leaf-eval contribution gap (×1.5 weight):
    //   Jinx > Milio by 0.75; Riven > Milio by 0.10
    //
    // Bucket-2 single-pick fix should add ADC and TOP specialists to ranked.
    // Top child by composite must be ADC (or TOP), not SUP.
    use engine_core::role_solver::{
        CcProfile, ChampionMeta, ChampionTags, DamageProfile, ScalingProfile,
    };

    fn champ(id: &str, positions: Vec<Role>) -> ChampionMeta {
        ChampionMeta {
            id: id.into(),
            positions,
            position_shares: Vec::new(),
            playable: Vec::new(),
            damage_profile: DamageProfile::default(),
            scaling_profile: ScalingProfile::default(),
            cc_profile: CcProfile::default(),
            tags: ChampionTags::default(),
        }
    }

    // State at slot 18 (B5 pair_end): 6 bans, 4 blue picks, 4 red picks.
    let mut state = DraftState::default();
    state.blue_bans = vec!["Bb1".into(), "Bb2".into(), "Bb3".into()];
    state.red_bans = vec!["Rb1".into(), "Rb2".into(), "Rb3".into()];
    // Plus ban2 fillers (slots 12-15: R, B, R, B):
    state.red_bans.push("Rb4".into());
    state.blue_bans.push("Bb4".into());
    state.red_bans.push("Rb5".into());
    state.blue_bans.push("Bb5".into());
    state.blue_picks = vec!["Maokai".into(), "Jayce".into(), "Ahri".into(), "Lulu".into()];
    state.red_picks = vec!["Rp1".into(), "Rp2".into(), "Rp3".into(), "Rp4".into()];
    assert_eq!(state.turn_index(), 18);
    assert_eq!(TURN_SEQUENCE[18].phase, Phase::Pick2);

    let mut meta_map: HashMap<String, ChampionMeta> = HashMap::new();
    let mut win_rates: HashMap<String, f64> = HashMap::new();

    meta_map.insert("Maokai".into(), champ("Maokai", vec![Role::Jungle, Role::Support]));
    meta_map.insert("Jayce".into(), champ("Jayce", vec![Role::Middle, Role::Top]));
    meta_map.insert("Ahri".into(), champ("Ahri", vec![Role::Middle]));
    meta_map.insert("Lulu".into(), champ("Lulu", vec![Role::Support]));
    for id in ["Maokai","Jayce","Ahri","Lulu"] {
        win_rates.insert(id.into(), 0.5);
    }
    for id in ["Bb1","Bb2","Bb3","Bb4","Bb5","Rb1","Rb2","Rb3","Rb4","Rb5","Rp1","Rp2","Rp3","Rp4"] {
        meta_map.insert(id.into(), champ(id, vec![]));
    }

    // Candidates available in blue's pool for B5 (NOT yet picked/banned):
    let milio = "Milio";
    meta_map.insert(milio.into(), champ(milio, vec![Role::Support]));
    win_rates.insert(milio.into(), 0.55);  // slight WR edge

    let adc_specialists = vec!["Jinx".to_string(), "Ezreal".to_string(), "Caitlyn".to_string()];
    for id in &adc_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Adc]));
        win_rates.insert(id.clone(), 0.50);
    }
    let top_specialists = vec!["Riven".to_string(), "Sett".to_string(), "Camille".to_string()];
    for id in &top_specialists {
        meta_map.insert(id.clone(), champ(id, vec![Role::Top]));
        win_rates.insert(id.clone(), 0.50);
    }
    // Filler high-WR SUP candidates (none of them help, but high WR pulls them
    // into the bucket-1 top by single composite).
    let sup_fillers: Vec<String> = (0..5).map(|i| format!("HighSup{}", i)).collect();
    for id in &sup_fillers {
        meta_map.insert(id.clone(), champ(id, vec![Role::Support]));
        win_rates.insert(id.clone(), 0.55);
    }

    let our_pool = TeamPool {
        display: RolePoolMap {
            top: top_specialists.clone(),
            jungle: vec![],
            middle: vec![],
            adc: adc_specialists.clone(),
            support: { let mut s = vec![milio.to_string()]; s.extend(sup_fillers.clone()); s },
        },
        search: {
            let mut s = vec![milio.to_string()];
            s.extend(adc_specialists.clone());
            s.extend(top_specialists.clone());
            s.extend(sup_fillers.clone());
            s
        },
    };

    // Production weights — pick2 coverage 1.5
    let pw_pick2 = PhaseWeights { info: 0.2, comp: 0.8, coverage: 1.5 };
    let pw_other = PhaseWeights { info: 0.0, comp: 1.0, coverage: 0.0 };
    let pw_table = PhaseWeightTable {
        ban1: pw_other, pick1: pw_other, ban2: pw_other, pick2: pw_pick2,
    };
    let ctx = EvalContext {
        side: Side::Blue,
        phase: Phase::Pick2,
        our_pool,
        opp_pool: TeamPool {
            display: RolePoolMap { top: vec![], jungle: vec![], middle: vec![], adc: vec![], support: vec![] },
            search: vec![],
        },
        our_picks: state.blue_picks.clone(),
        opp_picks: state.red_picks.clone(),
        penalties: Penalties { out_of_role: 0.25, out_of_pool: 0.75 },
        champion_meta: Arc::new(meta_map),
        meta: Arc::new(MetaData { win_rates, synergies: vec![], counters: HashMap::new(), fm: None }),
        phase_weights_blue: pw_table,
        phase_weights_red: pw_table,
        synergy_multiplier: 1.0,
        counter_multiplier: 1.0,
        flex_retention_weight: 1.0,
        reveal_cost_weight: 1.0,
        fm: None,
        flex: None,
    };

    let params = SearchParams {
        branch_width: 5,
        pair_branch_width: 500,
        max_depth: 1,
        ..Default::default()
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    let top_pick = tree.children.first()
        .and_then(|c| c.champion_ids.first())
        .expect("must have at least one child");

    let in_adc = adc_specialists.contains(top_pick);
    let in_top = top_specialists.contains(top_pick);
    let is_sup = top_pick == "Milio" || sup_fillers.contains(top_pick);

    assert!(
        in_adc || in_top,
        "Top pick at slot 18 (B5) must fill ADC or TOP (the missing roles), \
         not another SUP. Got top_pick={}, is_sup={}, in_adc={}, in_top={}. \
         Top-5 children: {:?}",
        top_pick, is_sup, in_adc, in_top,
        tree.children.iter()
            .take(5)
            .map(|c| (c.champion_ids.clone(), c.scores.composite))
            .collect::<Vec<_>>(),
    );
}

// ---------------------------------------------------------------------------
// Feasibility-filter integration tests (Task 1.2)
// ---------------------------------------------------------------------------

/// Build an EvalContext where blue and red have independent typed pools.
/// `blue_champs` / `red_champs` are `(name, roles)` pairs; win_rate is left
/// at default (None → 0.5) unless the caller overrides via champion_meta.
fn ctx_with_typed_pool(
    side: Side,
    phase: Phase,
    blue_champs: &[(&str, Vec<Role>)],
    red_champs: &[(&str, Vec<Role>)],
) -> EvalContext {
    let make_pool = |champs: &[(&str, Vec<Role>)]| TeamPool {
        display: RolePoolMap {
            top: vec![],
            jungle: vec![],
            middle: vec![],
            adc: vec![],
            support: vec![],
        },
        search: champs.iter().map(|(n, _)| (*n).into()).collect(),
    };

    let mut champion_meta: HashMap<String, ChampionMeta> = HashMap::new();
    for (name, roles) in blue_champs.iter().chain(red_champs.iter()) {
        champion_meta
            .entry((*name).into())
            .or_insert_with(|| ChampionMeta {
                id: (*name).into(),
                positions: roles.clone(),
                ..Default::default()
            });
    }

    let (our_pool, opp_pool) = match side {
        Side::Blue => (make_pool(blue_champs), make_pool(red_champs)),
        Side::Red => (make_pool(red_champs), make_pool(blue_champs)),
    };

    EvalContext {
        side,
        phase,
        our_pool,
        opp_pool,
        our_picks: Vec::new(),
        opp_picks: Vec::new(),
        penalties: Penalties { out_of_role: 0.25, out_of_pool: 0.75 },
        champion_meta: Arc::new(champion_meta),
        meta: Arc::new(MetaData::default()),
        phase_weights_blue: weights_blue(),
        phase_weights_red: weights_red(),
        synergy_multiplier: 1.0,
        counter_multiplier: 1.0,
        flex_retention_weight: 1.0,
        reveal_cost_weight: 1.0,
        fm: None,
        flex: None,
    }
}

/// Slot 19 is Red's 5th pick (Pick2 single). Red already has four locked picks
/// covering TOP/JG/MID/ADC. The only remaining role is SUP, so any candidate
/// that is not a SUP specialist makes the final comp role-infeasible and must
/// be pruned. Only Sona (SUP) should survive into the ranked children.
#[test]
fn search_prunes_infeasible_single_pick_branches() {
    let mut state = DraftState::default();
    // Advance to slot 19 (Red Pick2 single — the very last pick).
    fast_forward_to_slot(&mut state, 19);
    // Override filler picks so Red has 4 locked picks across TOP/JG/MID/ADC.
    state.red_picks = vec![
        "RedTop".into(),
        "RedJg".into(),
        "RedMid".into(),
        "RedAdc".into(),
    ];

    let blue_champs: &[(&str, Vec<Role>)] = &[
        ("BlueA", vec![Role::Top]),
        ("BlueB", vec![Role::Jungle]),
        ("BlueC", vec![Role::Middle]),
        ("BlueD", vec![Role::Adc]),
        ("BlueE", vec![Role::Support]),
    ];
    // Red pool: two role-infeasible picks + one valid SUP.
    let red_champs: &[(&str, Vec<Role>)] = &[
        ("Sona", vec![Role::Support]),
        ("FillTop", vec![Role::Top]),
        ("FillJg", vec![Role::Jungle]),
    ];

    let mut ctx = ctx_with_typed_pool(Side::Red, Phase::Pick2, blue_champs, red_champs);
    // Wire up locked picks so EvalContext is aware of them.
    ctx.our_picks = vec![
        "RedTop".into(),
        "RedJg".into(),
        "RedMid".into(),
        "RedAdc".into(),
    ];
    // Also inject meta for the locked-pick champs so they have known roles.
    Arc::make_mut(&mut ctx.champion_meta).insert("RedTop".into(), ChampionMeta { id: "RedTop".into(), positions: vec![Role::Top], ..Default::default() });
    Arc::make_mut(&mut ctx.champion_meta).insert("RedJg".into(), ChampionMeta { id: "RedJg".into(), positions: vec![Role::Jungle], ..Default::default() });
    Arc::make_mut(&mut ctx.champion_meta).insert("RedMid".into(), ChampionMeta { id: "RedMid".into(), positions: vec![Role::Middle], ..Default::default() });
    Arc::make_mut(&mut ctx.champion_meta).insert("RedAdc".into(), ChampionMeta { id: "RedAdc".into(), positions: vec![Role::Adc], ..Default::default() });

    let params = SearchParams {
        branch_width: 10,
        pair_branch_width: 10,
        max_depth: 1,
        disable_alpha_beta: true,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    let child_ids: Vec<String> = tree
        .children
        .iter()
        .flat_map(|c| c.champion_ids.iter().cloned())
        .collect();

    assert!(
        child_ids.contains(&"Sona".to_string()),
        "Sona (SUP specialist) must survive feasibility filter; got {:?}",
        child_ids
    );
    assert!(
        !child_ids.contains(&"FillTop".to_string()),
        "FillTop (TOP-only with SUP needed) must be pruned; got {:?}",
        child_ids
    );
    assert!(
        !child_ids.contains(&"FillJg".to_string()),
        "FillJg (JG-only with SUP needed) must be pruned; got {:?}",
        child_ids
    );
    assert_eq!(
        child_ids.len(),
        1,
        "Exactly one feasible candidate (Sona); got {:?}",
        child_ids
    );
}

/// Slot 14 is Red's second Ban2. Blue has 3 locked picks (TOP/JG/MID) and
/// 2 remaining pick slots (ADC + SUP still needed). Blue's pool has Sona
/// (SUP) and JinxAdc (ADC). If Red bans Sona, Blue's pool loses the only
/// SUP → infeasible → that ban is pruned. SafeBan (TOP) does not deprive
/// Blue of any needed role → survives.
///
/// State setup: fast_forward_to_slot(14) fills exactly 3 blue_picks and 3
/// red_picks. We replace both with role-typed names (same count) to keep
/// turn_index=14 and give the feasibility filter valid role masks.
#[test]
fn search_prunes_ban_that_makes_either_side_infeasible() {
    let mut state = DraftState::default();
    // Slot 14 = Red Ban2 #2. fast_forward produces 3 blue_picks, 3 red_picks.
    fast_forward_to_slot(&mut state, 14);
    // Replace picks with role-typed names (same count → turn_index unchanged).
    state.blue_picks = vec!["BlueTop".into(), "BlueJg".into(), "BlueMid".into()];
    state.red_picks = vec!["RedTop".into(), "RedJg".into(), "RedMid".into()];

    // Blue pool: SUP + ADC needed for the 2 remaining blue slots.
    let blue_champs: &[(&str, Vec<Role>)] = &[
        ("Sona", vec![Role::Support]),
        ("JinxAdc", vec![Role::Adc]),
    ];
    // Red pool: ban candidates. SafeBan (TOP) doesn't affect Blue's ADC/SUP.
    // RedAdc2 + RedSup2 ensure Red's own feasibility passes after any ban.
    let red_champs: &[(&str, Vec<Role>)] = &[
        ("RedTop2", vec![Role::Top]),
        ("RedJg2", vec![Role::Jungle]),
        ("RedMid2", vec![Role::Middle]),
        ("RedAdc2", vec![Role::Adc]),
        ("RedSup2", vec![Role::Support]),
        ("SafeBan", vec![Role::Top]),
    ];

    let mut ctx = ctx_with_typed_pool(Side::Red, Phase::Ban2, blue_champs, red_champs);
    // Register locked picks in champion_meta so the feasibility filter has
    // valid role masks for the bipartite check on both sides' locked picks.
    for (name, role) in [
        ("BlueTop", Role::Top), ("BlueJg", Role::Jungle), ("BlueMid", Role::Middle),
        ("RedTop", Role::Top), ("RedJg", Role::Jungle), ("RedMid", Role::Middle),
    ] {
        Arc::make_mut(&mut ctx.champion_meta).insert(name.into(), ChampionMeta { id: name.into(), positions: vec![role], ..Default::default() });
    }

    let params = SearchParams {
        branch_width: 10,
        pair_branch_width: 10,
        max_depth: 1,
        disable_alpha_beta: true,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    let child_ids: Vec<String> = tree
        .children
        .iter()
        .flat_map(|c| c.champion_ids.iter().cloned())
        .collect();

    assert!(
        !child_ids.contains(&"Sona".to_string()),
        "Banning Sona leaves Blue with no SUP candidate → must be pruned; got {:?}",
        child_ids
    );
    assert!(
        child_ids.contains(&"SafeBan".to_string()),
        "SafeBan does not harm Blue's ADC/SUP coverage → must survive; got {:?}",
        child_ids
    );
}

/// Slot 6 is Blue's first Pick1. With a pool that has no SUP specialist the
/// feasibility filter must prune every candidate (0 children). With a pool
/// covering all 5 roles all candidates remain.
#[test]
fn search_at_pick1_applies_feasibility_check() {
    // --- constrained: only 4 roles, no SUP → every pick leaves a role gap ---
    {
        let mut state = DraftState::default();
        fast_forward_to_slot(&mut state, 6);

        let champs_no_sup: &[(&str, Vec<Role>)] = &[
            ("A", vec![Role::Top]),
            ("B", vec![Role::Jungle]),
            ("C", vec![Role::Middle]),
            ("D", vec![Role::Adc]),
            ("E", vec![Role::Adc]), // deliberately no SUP
        ];
        let ctx = ctx_with_typed_pool(Side::Blue, Phase::Pick1, champs_no_sup, champs_no_sup);

        let params = SearchParams {
            branch_width: 10,
            pair_branch_width: 10,
            max_depth: 1,
            disable_alpha_beta: true,
            single_pair_top_k: 32,
            forced_branches: vec![],
        };
        let cancel = CancelHandle::new();
        let tree = search(&state, &params, &ctx, &cancel).unwrap();

        assert_eq!(
            tree.children.len(),
            0,
            "No SUP in pool → every pick is infeasible; expected 0 children, got {}",
            tree.children.len()
        );
    }

    // --- generous: full 5-role pool → all candidates are feasible ---
    {
        let mut state = DraftState::default();
        fast_forward_to_slot(&mut state, 6);

        let champs_full: &[(&str, Vec<Role>)] = &[
            ("A", vec![Role::Top]),
            ("B", vec![Role::Jungle]),
            ("C", vec![Role::Middle]),
            ("D", vec![Role::Adc]),
            ("E", vec![Role::Support]),
        ];
        let ctx = ctx_with_typed_pool(Side::Blue, Phase::Pick1, champs_full, champs_full);

        let params = SearchParams {
            branch_width: 10,
            pair_branch_width: 10,
            max_depth: 1,
            disable_alpha_beta: true,
            single_pair_top_k: 32,
            forced_branches: vec![],
        };
        let cancel = CancelHandle::new();
        let tree = search(&state, &params, &ctx, &cancel).unwrap();

        assert_eq!(
            tree.children.len(),
            5,
            "Full 5-role pool → all 5 candidates feasible; expected 5 children, got {}",
            tree.children.len()
        );
    }
}

/// Slot 17 is Blue's Pick2 pair_start (B4-B5). Blue already has 3 locked picks
/// covering TOP/JG/MID. Blue's remaining pool has exactly 3 champs: 1 ADC and
/// 2 SUP specialists. The pair must cover ADC+SUP — a (SUP, SUP) pair would
/// leave ADC permanently uncovered and must be pruned. Only (ADC, SUP) or
/// (SUP, ADC) pairs are feasible.
///
/// State at slot 17: fast_forward produces 3 blue_picks, 4 red_picks,
/// 5 blue_bans, 5 red_bans. We override blue_picks with role-typed champs.
#[test]
fn search_prunes_infeasible_pair_pick_branches() {
    let mut state = DraftState::default();
    // Advance to slot 17 (Blue Pick2 pair_start — B4+B5).
    fast_forward_to_slot(&mut state, 17);
    // Override blue picks so Blue has TOP/JG/MID covered (3 picks, same count).
    state.blue_picks = vec!["BlueTop".into(), "BlueJg".into(), "BlueMid".into()];
    // Override red picks so Red has 4 picks covering diverse roles.
    state.red_picks = vec![
        "RedTop".into(),
        "RedJg".into(),
        "RedMid".into(),
        "RedAdc".into(),
    ];

    // Blue pool: 1 ADC + 2 SUP specialists — (SUP, SUP) pair is infeasible.
    let blue_champs: &[(&str, Vec<Role>)] = &[
        ("BlueAdc", vec![Role::Adc]),
        ("BlueSup1", vec![Role::Support]),
        ("BlueSup2", vec![Role::Support]),
    ];
    // Red pool: diverse enough that Red's own feasibility holds for slot 19.
    let red_champs: &[(&str, Vec<Role>)] = &[
        ("RedTop2", vec![Role::Top]),
        ("RedJg2", vec![Role::Jungle]),
        ("RedMid2", vec![Role::Middle]),
        ("RedAdc2", vec![Role::Adc]),
        ("RedSup2", vec![Role::Support]),
    ];

    let mut ctx = ctx_with_typed_pool(Side::Blue, Phase::Pick2, blue_champs, red_champs);
    // Register locked picks with known roles so the feasibility bipartite check
    // sees the correct role masks for both sides.
    for (name, role) in [
        ("BlueTop", Role::Top), ("BlueJg", Role::Jungle), ("BlueMid", Role::Middle),
        ("RedTop", Role::Top), ("RedJg", Role::Jungle), ("RedMid", Role::Middle), ("RedAdc", Role::Adc),
    ] {
        Arc::make_mut(&mut ctx.champion_meta).insert(name.into(), ChampionMeta { id: name.into(), positions: vec![role], ..Default::default() });
    }

    let params = SearchParams {
        branch_width: 500,
        pair_branch_width: 500,
        max_depth: 1,
        disable_alpha_beta: true,
        single_pair_top_k: 32,
        forced_branches: vec![],
    };
    let cancel = CancelHandle::new();
    let tree = search(&state, &params, &ctx, &cancel).unwrap();

    // Every child pair must include at least one ADC (BlueAdc) — (SUP, SUP)
    // leaves ADC permanently uncovered and must have been pruned.
    for child in &tree.children {
        let ids = &child.champion_ids;
        assert!(
            ids.contains(&"BlueAdc".to_string()),
            "(SUP, SUP) pair must be pruned; surviving child had ids: {:?}",
            ids
        );
    }
    assert!(
        !tree.children.is_empty(),
        "At least one feasible (ADC, SUP) pair must survive; got 0 children"
    );
}

// --- Root-state validation --------------------------------------------------
//
// A REQUEST-supplied root state can list the same champion on both teams: the
// wire schema is a bare `draftState.picks` array and nothing downstream
// deduplicated it. Such a state reaches `eval_state` → `side_total` →
// `comp_strength_for`, where the legacy evaluator silently double-counted it
// and the FM evaluator asserts — i.e. a panic across the napi boundary driven
// by request data. `search_with_stats` now rejects it up front, alongside the
// existing `validate_forced_branches` call, so the assert stays an invariant.

use engine_core::engine::EngineError;
use engine_core::fm::FmWeights;
use std::path::PathBuf;
use std::sync::Arc;

fn real_weights() -> Arc<FmWeights> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let raw = std::fs::read_to_string(root.join("data/compiled/fm-weights.json"))
        .expect("fm-weights.json");
    Arc::new(FmWeights::from_json_str(&raw).expect("weights parse"))
}

/// Real ids matter: `fm_comp_strength` short-circuits to the win-rate fallback
/// for champions the export does not know, which would step around the assert
/// this validation exists to keep unreachable.
fn real_ids(fm: &FmWeights) -> Vec<String> {
    // 20 ids: 11 seat the fixture state, the rest keep the candidate pool wide
    // enough that the feasibility prune leaves children to assert on.
    let mut ids: Vec<String> = fm.aliases().map(|a| a.to_string()).collect();
    ids.sort();
    assert!(ids.len() >= 20);
    ids.truncate(20);
    ids
}

fn dup_params() -> SearchParams {
    SearchParams {
        branch_width: 3,
        pair_branch_width: 4,
        max_depth: 1,
        disable_alpha_beta: false,
        single_pair_top_k: 32,
        forced_branches: vec![],
    }
}

#[test]
fn a_champion_listed_on_both_teams_is_rejected_as_invalid_input_in_both_arms() {
    let fm = real_weights();
    let ids = real_ids(&fm);
    let refs: Vec<&str> = ids.iter().map(|s| s.as_str()).collect();
    let cancel = CancelHandle::new();

    // Slot 11 (R3): 3 bans a side, 3 Blue picks, 2 Red picks, with `ids[6]` on
    // BOTH teams.
    let mut state = DraftState::default();
    state.blue_bans = ids[0..3].to_vec();
    state.red_bans = ids[3..6].to_vec();
    state.blue_picks = vec![ids[6].clone(), ids[9].clone(), ids[10].clone()];
    state.red_picks = vec![ids[7].clone(), ids[6].clone()];
    assert_eq!(state.turn_index(), 11);

    for (arm, weights) in [("fm", Some(fm.clone())), ("legacy", None)] {
        let mut ctx = ctx_with_pool(&refs);
        Arc::make_mut(&mut ctx.meta).fm = weights;
        // Must return, not panic: without the guard the FM arm trips the
        // `opposing team` assert in `fm_comp_strength`.
        match search_with_stats(&state, &dup_params(), &ctx, &cancel) {
            Err(EngineError::InvalidInput { path }) => assert_eq!(
                path,
                vec!["draftState".to_string(), "picks".to_string()],
                "{arm}: path must name the wire field"
            ),
            other => panic!("{arm}: expected InvalidInput, got {other:?}"),
        }
    }
}

#[test]
fn a_champion_listed_twice_on_one_team_is_rejected_too() {
    let fm = real_weights();
    let ids = real_ids(&fm);
    let refs: Vec<&str> = ids.iter().map(|s| s.as_str()).collect();
    let cancel = CancelHandle::new();

    let mut state = DraftState::default();
    state.blue_bans = ids[0..3].to_vec();
    state.red_bans = ids[3..6].to_vec();
    state.blue_picks = vec![ids[6].clone(), ids[6].clone(), ids[9].clone()];
    state.red_picks = vec![ids[7].clone(), ids[8].clone()];

    for (arm, weights) in [("fm", Some(fm.clone())), ("legacy", None)] {
        let mut ctx = ctx_with_pool(&refs);
        Arc::make_mut(&mut ctx.meta).fm = weights;
        match search_with_stats(&state, &dup_params(), &ctx, &cancel) {
            Err(EngineError::InvalidInput { path }) => assert_eq!(
                path,
                vec!["draftState".to_string(), "picks".to_string()],
                "{arm}"
            ),
            other => panic!("{arm}: expected InvalidInput, got {other:?}"),
        }
    }
}

#[test]
fn the_duplicate_guard_does_not_reject_a_valid_state() {
    // Positive control for the FM arm specifically. Every other test in this
    // file is the legacy-arm control: all 22 of them now run through
    // `validate_state`, so a guard that rejected valid states could not pass
    // them (see e.g. `pick_turn_yields_branch_width_children`).
    let fm = real_weights();
    let ids = real_ids(&fm);
    let refs: Vec<&str> = ids.iter().map(|s| s.as_str()).collect();
    let cancel = CancelHandle::new();

    let mut state = DraftState::default();
    state.blue_bans = ids[0..3].to_vec();
    state.red_bans = ids[3..6].to_vec();
    state.blue_picks = vec![ids[6].clone(), ids[9].clone(), ids[10].clone()];
    state.red_picks = vec![ids[7].clone(), ids[8].clone()];

    for (arm, weights) in [("fm", Some(fm.clone())), ("legacy", None)] {
        let mut ctx = ctx_with_pool(&refs);
        Arc::make_mut(&mut ctx.meta).fm = weights;
        let (tree, _stats) = search_with_stats(&state, &dup_params(), &ctx, &cancel)
            .unwrap_or_else(|e| panic!("{arm}: a valid state must search: {e:?}"));
        assert!(!tree.children.is_empty(), "{arm}");
    }
}
