import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { INTERRUPT_SIGNALS, onInterrupt } from "../../scripts/lib/interrupt.mjs";

describe("onInterrupt", () => {
  it("covers Ctrl+C, Ctrl+Break, a closed console and a termination request", () => {
    expect(INTERRUPT_SIGNALS).toEqual(["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]);
  });

  it("calls the handler once and keeps holding off later signals", () => {
    const target = new EventEmitter();
    const handler = vi.fn();
    const repeated = vi.fn();
    onInterrupt(handler, { target, onRepeat: repeated });

    target.emit("SIGINT", "SIGINT");
    target.emit("SIGINT", "SIGINT");
    target.emit("SIGHUP", "SIGHUP");

    expect(handler).toHaveBeenCalledTimes(1);
    expect(repeated).toHaveBeenCalledTimes(2);
    for (const signal of INTERRUPT_SIGNALS) expect(target.listenerCount(signal)).toBe(1);
  });

  it("removes its listeners when disposed", () => {
    const target = new EventEmitter();
    const dispose = onInterrupt(() => {}, { target });
    dispose();
    for (const signal of INTERRUPT_SIGNALS) expect(target.listenerCount(signal)).toBe(0);
  });
});
