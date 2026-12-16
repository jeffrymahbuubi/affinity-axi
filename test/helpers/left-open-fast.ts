// Shrinks the left-open listing waits and budget so integration tests do not sit on real timers; returns the restore function.
import { LEFT_OPEN_TIMING } from "../../src/commands/left-open.js";

export function fastLeftOpen(over: Partial<typeof LEFT_OPEN_TIMING> = {}): () => void {
  const saved = { ...LEFT_OPEN_TIMING };
  Object.assign(LEFT_OPEN_TIMING, { waitMs: 5, budgetMs: 300, ...over });
  return () => {
    Object.assign(LEFT_OPEN_TIMING, saved);
  };
}
