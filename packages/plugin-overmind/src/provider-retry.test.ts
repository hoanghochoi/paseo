import { afterEach, describe, expect, test, vi } from "vitest";
import { ProviderRetry, isTransientProviderError } from "../server/provider-retry.js";

const capacity = {
  kind: "failed" as const,
  error: { message: "Selected model is at capacity. Please try a different model." },
};

afterEach(() => {
  vi.useRealTimers();
});

describe("provider retry", () => {
  test("classifies provider-side failures, not task failures", () => {
    for (const message of [
      "Selected model is at capacity. Please try a different model.",
      "stream disconnected before completion: Transport error: network error",
      "HTTP 429 Too Many Requests",
      "503 Service Unavailable",
    ])
      expect(isTransientProviderError(message)).toBe(true);
    for (const message of ["Validation failed", "Provider unavailable", "tests failed: 3"])
      expect(isTransientProviderError(message)).toBe(false);
  });

  test("retries quickly three times, then once a minute, and never gives up", async () => {
    vi.useFakeTimers();
    const retry = new ProviderRetry({ quick: 10_000, pause: 60_000 });
    const sent: string[] = [];
    const send = async (text: string) => {
      sent.push(text);
    };
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(retry.onTurnEnded("lead", capacity, send)).toBe(true);
      const delay = attempt > 3 ? 60_000 : 10_000;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(sent).toHaveLength(attempt - 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(attempt);
      expect(sent.at(-1)).toContain(`Retry ${attempt}, after ${delay / 1000} s.`);
      retry.onTurnStarted("lead");
    }
    // A completed turn resets the count, so the next failure retries quickly again.
    expect(retry.onTurnEnded("lead", { kind: "completed" }, send)).toBe(false);
    retry.onTurnEnded("lead", capacity, send);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent.at(-1)).toContain("Retry 1, after 10 s.");
  });

  test("a new prompt, an archive or a task failure supersedes the pending retry", async () => {
    vi.useFakeTimers();
    const retry = new ProviderRetry({ quick: 10, pause: 60 });
    const send = vi.fn(async () => undefined);
    retry.onTurnEnded("peer", capacity, send);
    retry.onTurnStarted("peer");
    retry.onTurnEnded("lead", capacity, send);
    retry.cancel("lead");
    expect(
      retry.onTurnEnded("other", { kind: "failed", error: { message: "Validation failed" } }, send),
    ).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(send).not.toHaveBeenCalled();
    retry.dispose();
  });
});
