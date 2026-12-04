/** Idle (sliding) session lifetime: long enough that a household member isn't repeatedly logged
 *  out, short enough to bound how long a leaked but idle token stays valid. */
export const SESSION_IDLE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Absolute session lifetime, counted from creation and never renewed: the hard cap on how long a
 *  token stays valid, also under continuous use. */
export const SESSION_ABSOLUTE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
