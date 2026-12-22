// Stand-ins for the parts of --relaunch that would start a process or sit on a timer.
import type { LaunchResult, RelaunchDeps } from "../../src/affinity/relaunch.js";

export type FakeRelaunch = RelaunchDeps & { launches: () => number };

function counting(launched: () => LaunchResult): FakeRelaunch {
  let count = 0;
  return {
    launch: () => {
      count++;
      return launched();
    },
    sleep: async () => {},
    timing: { graceMs: 0, budgetMs: 50, retryMs: 0, connectTimeoutMs: 0, readyMs: 0 },
    launches: () => count,
  };
}

/** A launcher that always starts; `onLaunch` runs on each launch (e.g. to accept connections again). */
export function fakeRelaunch(onLaunch?: () => void): FakeRelaunch {
  return counting(() => {
    onLaunch?.();
    return { ok: true, how: "fake" };
  });
}

/** A launcher that never starts, with `detail` as the reason. */
export function failingRelaunch(detail: string): FakeRelaunch {
  return counting(() => ({ ok: false, detail }));
}
