export interface DirectHedgeLink {
  id: string
  hedged_strategy_id?: string | null
}

export function resolveDirectPair<T extends DirectHedgeLink>(
  linkedStrategy: T,
  referencedStrategy: T,
): { main: T; hedge: T } | null {
  if (!linkedStrategy.hedged_strategy_id || linkedStrategy.hedged_strategy_id !== referencedStrategy.id) {
    return null
  }

  // SIS stores the direct link on the hedge and points it at the main.
  return { main: referencedStrategy, hedge: linkedStrategy }
}
