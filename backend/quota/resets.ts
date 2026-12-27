// When a plan limit started over. Uses nothing from Node, so the window can use it too.
/** Reported reset times wobble a little between readings. */
const RESET_WOBBLE_MS = 5 * 60_000;
/** A drop this large, with no reset time to compare, means a new window started. */
const RESET_DROP_PERCENT = 15;

export interface ResetState {
  resetsAt: string | null;
  usedPercent: number;
}

export function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function clampUsed(value: number): number {
  // A corrupt/non-finite used percentage counts as fully used, never as free quota.
  if (!Number.isFinite(value)) return 100;
  return Math.min(100, Math.max(0, value));
}

/**
 * What the next rise of a limit that hasn't started over counts from. Its sources round differently, so
 * a small dip is noise, and coming back from it isn't new use. After a bigger drop, such as a bigger
 * plan, it counts from the new figure.
 */
export function countFrom(top: number, used: number): number {
  return top > used && top - used <= RESET_DROP_PERCENT ? top : used;
}

/** Whether a limit started over between two readings. */
export function startedOver(
  was: ResetState | null | undefined,
  is: ResetState | null | undefined,
  readAtMs: number,
): boolean {
  if (!was) return false;
  const wasAt = parseMs(was.resetsAt);
  const isAt = is ? parseMs(is.resetsAt) : null;
  const wasUsed = clampUsed(was.usedPercent);
  if (!is) return wasAt !== null && wasAt <= readAtMs;
  const isUsed = clampUsed(is.usedPercent);
  const dropped = wasUsed - isUsed > RESET_DROP_PERCENT;
  if (wasAt === null) {
    // With no reset time to compare, a sharp drop is the only sign a new window began.
    return dropped;
  }
  if (isAt === null) return wasAt <= readAtMs || dropped;
  if (isAt - wasAt > RESET_WOBBLE_MS) return true;
  return wasAt <= readAtMs && isUsed < wasUsed;
}
