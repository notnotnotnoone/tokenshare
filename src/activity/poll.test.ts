import { afterEach, describe, expect, it, vi } from "vitest";
import { startPolling } from "./poll";
import { splitBars } from "./split";

function page() {
  let wake = () => {};
  const one = {
    hidden: false,
    addEventListener: (_: string, run: () => void) => void (wake = run),
    removeEventListener: () => {},
    show(hidden: boolean) {
      one.hidden = hidden;
      wake();
    },
  };
  return one;
}

afterEach(() => void vi.useRealTimers());

describe("polling", () => {
  it("never overlaps, waits while hidden and stops when told", async () => {
    vi.useFakeTimers();
    let done = () => {};
    const task = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
    const doc = page();
    const stop = startPolling(task, 1000, doc as unknown as Document);
    doc.show(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(task).toHaveBeenCalledTimes(1);

    doc.show(true);
    done();
    await vi.advanceTimersByTimeAsync(5000);
    expect(task).toHaveBeenCalledTimes(1);

    doc.show(false);
    expect(task).toHaveBeenCalledTimes(2);
    stop();
    done();
    await vi.advanceTimersByTimeAsync(5000);
    expect(task).toHaveBeenCalledTimes(2);
  });
});

describe("a limit's bar", () => {
  it("fills each part in turn and leaves the rest empty", () => {
    const bars = splitBars([{ who: "maya", points: 15 }, { who: "you", points: 10 }], 10);
    expect(bars[0]).toEqual([{ who: "maya", from: 0, to: 100 }]);
    expect(bars[1]).toEqual([{ who: "maya", from: 0, to: 50 }, { who: "you", from: 50, to: 100 }]);
    expect(bars[2]).toEqual([{ who: "you", from: 0, to: 50 }]);
    expect(bars[3]).toEqual([]);
  });
});
