// The grant, borrowed-tool, squad and leaderboard parts of the dashboard snapshot.
import type {
  BorrowedGrant as BorrowedGrantView,
  Grant as GrantView,
  MemberScore,
  Squad as SquadView,
} from "../../src/types";
import { leaderboard } from "../domain/scoreboard";
import type { PersistedState } from "../types";
import type { AppContext } from "./context";
import { squadViews } from "./squads";
import { borrowedView, grantView } from "./views";

export interface DashboardParts {
  issuedGrants: GrantView[];
  borrowedGrants: BorrowedGrantView[];
  squads: SquadView[];
  leaderboard: MemberScore[];
}

export function dashboardIssuedGrants(state: PersistedState): GrantView[] {
  return state.issuedGrants.map(grantView);
}

export function dashboardBorrowedGrants(state: PersistedState): BorrowedGrantView[] {
  return state.borrowedGrants.map(borrowedView);
}

export function dashboardSquads(context: AppContext): SquadView[] {
  return squadViews(context);
}

export function dashboardLeaderboard(state: PersistedState): MemberScore[] {
  return leaderboard(state.ledger);
}

export function dashboardParts(context: AppContext): DashboardParts {
  const { state } = context.store;
  return {
    issuedGrants: dashboardIssuedGrants(state),
    borrowedGrants: dashboardBorrowedGrants(state),
    squads: dashboardSquads(context),
    leaderboard: dashboardLeaderboard(state),
  };
}

export const getDashboardParts = dashboardParts;
