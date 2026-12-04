/**
 * Which executor owns an execution profile?
 *
 * ## The collision this exists to settle
 *
 * `ExecutionProfile` has TWO independent executors reading it:
 *
 *   · **Path A** — `ExecutionSchedulerService` → `PaperExecutionService`.
 *     Selects every `enabled`, `PAPER` profile and evaluates it. Writes
 *     `ExecutionIntent` and `ExecutionEvaluationLog`.
 *   · **Path B** — `BrainObserverService` → `AutonomousExecutionService`.
 *     Selects `agent: AUTONOMOUS_AGENT` only, and writes neither of those
 *     tables.
 *
 * Nothing divided the rows between them. Path A swept up the brain's profiles
 * too, evaluated each one, and was refused at `authorizeAccount`'s
 * `agent-allowed` check because `autonomous-brain` is not in
 * `DEFAULT_ALLOWED_AGENTS`. Four profiles, refused every 30-second tick, each
 * refusal persisted: about **2,880 `ExecutionEvaluationLog` rows a day** that
 * record nothing except that Path A is reading rows it does not own.
 *
 * ## Why the allowlist was the wrong place to fix it
 *
 * The obvious change — add `autonomous-brain` to `DEFAULT_ALLOWED_AGENTS` —
 * makes it worse. That allowlist is the ONLY thing currently stopping Path A
 * from acting on the four profiles Path B already trades, on the same paper
 * account. Adding the brain to it converts dead log noise into two executors
 * placing orders against one account.
 *
 * So ownership is settled HERE, as a fact about the profile, and the allowlist
 * is left to do its own job. After this, adding `autonomous-brain` to the
 * allowlist no longer makes Path A act on the brain's profiles — the sweep
 * never offers them to it in the first place. The trap is closed rather than
 * relocated.
 *
 * ## The casing trap
 *
 * Path B selects with `where: { agent: AUTONOMOUS_AGENT }`, and Prisma compares
 * strings case-sensitively. So a row reading `Autonomous-Brain` is invisible to
 * Path B. If Path A skipped only an EXACT match, it would pick that row up and
 * refuse it forever; if Path A skips case-insensitively and says nothing, the
 * row is owned by nobody and silently never trades.
 *
 * Neither is acceptable, so both are reported: the skip is case-insensitive
 * (Path A must never act on something that looks like another executor's), and
 * `orphanedByCasing` marks the row as belonging to no one so the caller can say
 * so out loud. An agent string that is nearly right is a configuration error,
 * not a resting state.
 */

/** The agent identity `AutonomousExecutionService` (Path B) trades under. */
export const AUTONOMOUS_AGENT = 'autonomous-brain';

/**
 * Agent identities claimed by an executor OTHER than the paper-execution
 * scheduler.
 *
 * A list rather than a single constant because the question "who owns this
 * profile" will outlive there being exactly one other executor; adding a third
 * path should be one entry here, not a new conditional in the sweep.
 */
export const NON_SCHEDULER_AGENTS: readonly string[] = [AUTONOMOUS_AGENT];

export interface AgentOwnership {
  /** Whether `ExecutionSchedulerService` should run this profile at all. */
  schedulerServes: boolean;
  /** The other executor's agent identity that claims it, when one does. */
  claimedBy: string | null;
  /**
   * The agent matches a claimed identity only when case is ignored — so Path B
   * will not select it either, and NO executor will run this profile.
   */
  orphanedByCasing: boolean;
}

/**
 * Who owns a profile with this `agent` string?
 *
 * Pure and total: every input produces an answer, including the empty string
 * (served, because an unrecognised agent is Path A's to refuse loudly at
 * `authorizeAccount` — see the note below).
 *
 * ## Why only CLAIMED agents are skipped, not everything unrecognised
 *
 * Skipping every agent outside `DEFAULT_ALLOWED_AGENTS` would be a smaller
 * change, and it would be wrong. A profile enabled with a typo'd agent would go
 * from refusing loudly every tick to being silently ignored forever — exactly
 * the failure mode that made the original problem take so long to see. Only
 * profiles another executor genuinely owns are skipped; everything else still
 * reaches the gate and is still refused in the open.
 */
export function classifyAgentOwnership(agent: string): AgentOwnership {
  const exact = NON_SCHEDULER_AGENTS.find((a) => a === agent);
  if (exact) return { schedulerServes: false, claimedBy: exact, orphanedByCasing: false };

  const folded = agent.trim().toLowerCase();
  const loose = NON_SCHEDULER_AGENTS.find((a) => a.toLowerCase() === folded);
  if (loose) return { schedulerServes: false, claimedBy: loose, orphanedByCasing: true };

  return { schedulerServes: true, claimedBy: null, orphanedByCasing: false };
}
