import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isOver, startOnDemand, type TestPostgres } from "./postgres-setup";

const running = () => ({ url: "db.example.test", stop: vi.fn(async () => {}) }) satisfies TestPostgres;

describe("startOnDemand", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts nothing until it is asked, then once for everyone who asks, and stops it at the end", async () => {
    const only = running();
    const start = vi.fn(async () => only);
    const onDemand = startOnDemand(start, 1_000);
    expect(start).not.toHaveBeenCalled();
    expect(await Promise.all([onDemand.ask(), onDemand.ask()])).toEqual([only, only]);
    expect(await onDemand.ask()).toBe(only);
    expect(start).toHaveBeenCalledTimes(1);
    await onDemand.stop();
    expect(only.stop).toHaveBeenCalledTimes(1);
  });

  it("stops nothing when nobody asked", async () => {
    const start = vi.fn(async () => running());
    await startOnDemand(start, 1_000).stop();
    expect(start).not.toHaveBeenCalled();
  });

  it("gives up on a start that hangs, says how long it waited and on what, and stops it if it turns up late", async () => {
    vi.useFakeTimers();
    const late = running();
    let turnUp!: (arrived: TestPostgres) => void;
    const start = vi.fn((at: (step: string) => void) => {
      at("starting the container");
      return new Promise<TestPostgres>((resolve) => (turnUp = resolve));
    });
    const onDemand = startOnDemand(start, 50_000);
    const asked = Promise.allSettled([onDemand.ask(), onDemand.ask()]);
    await vi.advanceTimersByTimeAsync(50_000);
    for (const answer of await asked) {
      expect(answer).toMatchObject({
        status: "rejected",
        reason: { message: expect.stringMatching(/not ready within 50 seconds; it was still starting the container\./) },
      });
    }
    // Not tried again: the next suite hears the same at once.
    await expect(onDemand.ask()).rejects.toThrow(/not ready within 50 seconds/);
    expect(start).toHaveBeenCalledTimes(1);

    expect(late.stop).not.toHaveBeenCalled();
    turnUp(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.stop).toHaveBeenCalledTimes(1);
  });

  it("passes on a start that failed, to everyone who asks", async () => {
    const start = vi.fn(async (): Promise<TestPostgres> => {
      throw new Error("no such image");
    });
    const onDemand = startOnDemand(start, 1_000);
    await expect(onDemand.ask()).rejects.toThrow("no such image");
    await expect(onDemand.ask()).rejects.toThrow("no such image");
    expect(start).toHaveBeenCalledTimes(1);
    await onDemand.stop();
  });
});

describe("isOver: whose container the next run may remove", () => {
  it("a run whose process is gone, and no other", () => {
    const { pid: gone } = spawnSync(process.execPath, ["-e", ""]);
    expect(isOver(`${hostname()} ${gone}`)).toBe(true);
    expect(isOver(`${hostname()} ${process.pid}`)).toBe(false);
    // Another machine's process ids say nothing here, nor does a label that names none.
    expect(isOver(`elsewhere.example ${gone}`)).toBe(false);
    expect(isOver(hostname())).toBe(false);
    expect(isOver("")).toBe(false);
  });
});
