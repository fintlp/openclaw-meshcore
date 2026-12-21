/**
 * Sequential test runner. One case at a time, never in parallel: the peer
 * radio has one transmitter and the gateway answers one turn per sender.
 *
 * Outcomes:
 *   PASS          the behaviour was seen on air and in the gateway log
 *   FAIL          the plugin did something it must not (a reply to a replay, ...)
 *   INCONCLUSIVE  the radio path hid the answer (frame lost, node-level dedupe, agent wording)
 *   SKIP          precondition missing (opt-in not given, nothing old enough to replay, ...)
 *
 * A SafetyStop (airtime cap, gateway restart, wrong node) ends the run at once.
 */
import { SafetyStop } from "./util.js";

export type Status = "PASS" | "FAIL" | "INCONCLUSIVE" | "SKIP";

export type Outcome = {
  status: Status;
  summary: string;
  evidence?: string[];
  /** The site, not the plugin, may explain bad results of this run. Shown at the top of the report. */
  siteWarning?: string;
};

export type OptIn = "cli" | "stress" | "interactive" | "ping";

export type TestCase<C> = {
  id: string;
  title: string;
  /** PRs or issues this case checks on air, for the report. */
  covers: string[];
  optIn?: OptIn;
  run(ctx: C): Promise<Outcome>;
};

export type CaseResult = Outcome & {
  id: string;
  title: string;
  covers: string[];
  startedAt: string;
  durationMs: number;
};

export type RunOptions = {
  only?: string[];
  optIns: Set<OptIn>;
  signal: AbortSignal;
  log: (line: string) => void;
  /** Runs between cases; throw SafetyStop to end the run. */
  betweenCases?: () => Promise<void>;
};

export async function runCases<C>(cases: TestCase<C>[], ctx: C, opts: RunOptions): Promise<{ results: CaseResult[]; stopped?: string }> {
  const results: CaseResult[] = [];
  const skip = (tc: TestCase<C>, summary: string): void => {
    results.push({ id: tc.id, title: tc.title, covers: tc.covers, status: "SKIP", summary, startedAt: new Date().toISOString(), durationMs: 0 });
  };
  for (const tc of cases) {
    if (opts.only && opts.only.length > 0 && !opts.only.includes(tc.id) && tc.id !== "preflight") {
      continue;
    }
    if (opts.signal.aborted) {
      skip(tc, "run interrupted");
      continue;
    }
    if (tc.optIn && !opts.optIns.has(tc.optIn)) {
      skip(tc, `opt-in: run with --with ${tc.optIn}`);
      continue;
    }
    const started = Date.now();
    opts.log(`--- ${tc.id}: ${tc.title}`);
    let outcome: Outcome;
    try {
      outcome = await tc.run(ctx);
    } catch (err) {
      if (err instanceof SafetyStop) {
        results.push({ id: tc.id, title: tc.title, covers: tc.covers, status: "FAIL", summary: `stopped: ${err.message}`, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started });
        opts.log(`STOP ${err.message}`);
        return { results, stopped: err.message };
      }
      outcome = { status: "FAIL", summary: `error: ${err instanceof Error ? err.message : String(err)}` };
    }
    results.push({ ...outcome, id: tc.id, title: tc.title, covers: tc.covers, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started });
    opts.log(`${outcome.status} ${tc.id}: ${outcome.summary}`);
    if (tc.id === "preflight" && outcome.status !== "PASS") {
      return { results, stopped: `preflight ${outcome.status}: ${outcome.summary}` };
    }
    if (opts.betweenCases) {
      try {
        await opts.betweenCases();
      } catch (err) {
        if (err instanceof SafetyStop) {
          opts.log(`STOP ${err.message}`);
          return { results, stopped: err.message };
        }
        throw err;
      }
    }
  }
  return { results };
}
