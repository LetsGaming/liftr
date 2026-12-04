/** Runs at most `maxRunning` tasks at once and lets `maxQueued` more wait. A task beyond that is
 *  refused with `refusal()`, so that a burst fails fast instead of piling up memory. */
export function createLimiter(maxRunning: number, maxQueued: number, refusal: () => Error) {
  let running = 0;
  const queued: Array<() => void> = [];

  return async function limit<T>(task: () => Promise<T>): Promise<T> {
    if (running < maxRunning) {
      running++;
    } else {
      if (queued.length >= maxQueued) throw refusal();
      await new Promise<void>((resolve) => queued.push(resolve));
    }
    try {
      return await task();
    } finally {
      // A finished task hands its slot straight to the next waiter, so the count does not change.
      const next = queued.shift();
      if (next) next();
      else running--;
    }
  };
}
