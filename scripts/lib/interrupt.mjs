/** Ctrl+C, a termination request, a closed console and Ctrl+Break. */
export const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"];

/**
 * Calls `handler` for the first of these signals. The listeners stay, because without one the next
 * signal ends the process in the middle of its cleanup. Returns a function that removes them.
 */
export function onInterrupt(handler, { target = process, onRepeat } = {}) {
  let interrupted = false;
  const listener = (signal) => {
    if (interrupted) return onRepeat?.(signal);
    interrupted = true;
    return handler(signal);
  };
  for (const signal of INTERRUPT_SIGNALS) target.on(signal, listener);
  return () => {
    for (const signal of INTERRUPT_SIGNALS) target.removeListener(signal, listener);
  };
}
