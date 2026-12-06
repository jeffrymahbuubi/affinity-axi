// Shrinks the recovery waits (and the budget, which also caps the quiet-window watch) so integration tests do not sit on real timers; returns the restore function.
import { RECOVER_TIMING } from "../../src/commands/recover.js";

export function fastRecovery(over: Partial<typeof RECOVER_TIMING> = {}): () => void {
  const saved = { ...RECOVER_TIMING };
  Object.assign(RECOVER_TIMING, { settleMs: 5, waitMs: 5, budgetMs: 300, ...over });
  return () => {
    Object.assign(RECOVER_TIMING, saved);
  };
}
