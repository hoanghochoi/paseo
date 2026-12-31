import type { PluginTurnOutcome } from "@getpaseo/plugin/server";

/** Failures on the provider's side: no anti-pattern of the seat, so they never count as one. */
const TRANSIENT_PROVIDER_ERROR =
  /at capacity|overloaded|rate.?limit|too many requests|\b(?:429|500|502|503|504)\b|service unavailable|temporarily unavailable|stream disconnected|transport error|network error|connection (?:reset|closed|refused)|econnreset|etimedout|timed out/i;

export function isTransientProviderError(message: string): boolean {
  return TRANSIENT_PROVIDER_ERROR.test(message);
}

/** Quick retries before the seat waits a full pause between attempts. */
export const QUICK_RETRIES = 3;

export interface RetryDelays {
  quick: number;
  pause: number;
}

/**
 * Resumes a seat whose turn failed on the provider's side. The first QUICK_RETRIES come
 * fast; after that the seat retries once per pause and never gives up, because a busy
 * model is not a reason to drop delegated work. A completed or canceled turn resets it.
 */
export class ProviderRetry {
  private readonly failures = new Map<string, number>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly delays: RetryDelays = { quick: 10_000, pause: 60_000 }) {}

  /**
   * True when the turn failed on the provider's side and a retry is scheduled; the caller
   * then holds the seat's report, since the work is not finished.
   */
  onTurnEnded(
    agentId: string,
    outcome: PluginTurnOutcome,
    send: (text: string) => Promise<unknown>,
  ): boolean {
    if (outcome.kind !== "failed" || !isTransientProviderError(outcome.error.message)) {
      this.cancel(agentId);
      return false;
    }
    const attempt = (this.failures.get(agentId) ?? 0) + 1;
    this.failures.set(agentId, attempt);
    this.clearTimer(agentId);
    const delay = attempt > QUICK_RETRIES ? this.delays.pause : this.delays.quick;
    // shortcut: timers live in memory; a plugin reload drops a pending retry, resend by hand.
    const timer = setTimeout(() => {
      this.timers.delete(agentId);
      void send(
        `[Overmind] Your last turn failed on the provider side (${outcome.error.message.slice(0, 300)}). Retry ${attempt}, after ${Math.round(delay / 1000)} s. Continue the same task from where it stopped: do not redo finished steps, and do not change approach or replace agents because of this error.`,
      ).catch(() => undefined);
    }, delay);
    this.timers.set(agentId, timer);
    return true;
  }

  /** Another prompt started a turn; it supersedes the pending retry. */
  onTurnStarted(agentId: string): void {
    this.clearTimer(agentId);
  }

  pending(agentId: string): boolean {
    return this.timers.has(agentId);
  }

  cancel(agentId: string): void {
    this.clearTimer(agentId);
    this.failures.delete(agentId);
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.failures.clear();
  }

  private clearTimer(agentId: string): void {
    const timer = this.timers.get(agentId);
    if (timer) clearTimeout(timer);
    this.timers.delete(agentId);
  }
}
