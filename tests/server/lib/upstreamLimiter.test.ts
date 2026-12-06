import { describe, expect, it } from "vitest";
import { createLimiter, UpstreamError } from "~server/lib/upstreamFetch.js";

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((r) => (open = r));
  return { promise, open };
}

describe("createLimiter", () => {
  it("serves the user with the fewest running requests first", async () => {
    const run = createLimiter(1, 50, 5_000);
    const order: string[] = [];
    const first = gate();
    const task = (name: string, g?: ReturnType<typeof gate>) => async () => {
      order.push(name);
      await g?.promise;
    };
    const p0 = run(task("a0", first), "a");
    const p1 = run(task("a1"), "a");
    const p2 = run(task("a2"), "a");
    const p3 = run(task("b1"), "b");
    first.open();
    await Promise.all([p0, p1, p2, p3]);
    expect(order).toEqual(["a0", "b1", "a1", "a2"]);
  });

  it("gives up waiting after the wait limit", async () => {
    const run = createLimiter(1, 50, 30);
    const block = gate();
    const running = run(() => block.promise, "a");
    await expect(run(async () => "never", "b")).rejects.toBeInstanceOf(UpstreamError);
    block.open();
    await running;
  });
});
