/**
 * Scheduled jobs
 *
 * One place that owns how background work runs:
 * - cadence: a UTC cron expression or a fixed interval
 * - overlap: a tick that fires while the previous one is still running is skipped
 * - error isolation: a throwing tick is logged and the job keeps running
 * - deferred retry with backoff (ctx.retryWithBackoff), owned by the job so stop() cancels it
 * - a registry so shutdown can stop every job and wait for in-flight work
 *
 * Ticks are plain functions: tests call them directly without timers.
 */

import cron from 'node-cron';
import logger from '../../logger.js';

export type RetryAttemptResult = 'done' | 'retry';

export interface RetryOptions {
  /** Shown in logs, e.g. "nudge Clan A at 12:00". */
  label: string;
  /** Delay before each retry. Its length is the maximum number of retries. */
  delaysMs: readonly number[];
  /** Attempt number `n` (0 is the first, inline attempt). Return 'retry' to try again later. */
  attempt: (n: number) => Promise<RetryAttemptResult>;
  /** Called once when every retry returned 'retry'. */
  onGiveUp?: () => Promise<void> | void;
}

export interface JobContext {
  /**
   * Run `attempt(0)` now and await it. If it asks to retry, later attempts run on timers owned by the
   * job (they don't hold the tick open and are cancelled by stop()). Errors from the first attempt
   * propagate to the caller; errors from deferred attempts are logged and end the chain.
   */
  retryWithBackoff(options: RetryOptions): Promise<void>;
}

export type JobTick = (ctx: JobContext) => Promise<void> | void;

export type JobSpec = {
  name: string;
  tick: JobTick;
  /** Also run one tick as soon as the job is scheduled. */
  runOnStart?: boolean;
} & ({ cron: string; everyMs?: never } | { everyMs: number; cron?: never });

export type RunOutcome = 'ran' | 'skipped' | 'failed' | 'stopped';

export interface JobHandle {
  readonly name: string;
  /** Run one tick now, under the same overlap guard and error isolation as a scheduled tick. */
  runNow(): Promise<RunOutcome>;
  /** Stop the cadence and cancel pending retries. In-flight work is not interrupted. */
  stop(): void;
  /** Resolves when the current tick and any running retry attempts have settled. */
  idle(): Promise<void>;
}

const registry = new Set<JobHandle>();

export function scheduleJob(spec: JobSpec): JobHandle {
  const prefix = `[job:${spec.name}]`;
  let stopped = false;
  let currentTick: Promise<void> | null = null;
  const inFlight = new Set<Promise<unknown>>();
  const retryTimers = new Set<NodeJS.Timeout>();

  function track<T>(promise: Promise<T>): Promise<T> {
    inFlight.add(promise);
    const remove = () => inFlight.delete(promise);
    promise.then(remove, remove);
    return promise;
  }

  async function runDeferredAttempt(options: RetryOptions, n: number): Promise<void> {
    let result: RetryAttemptResult;
    try {
      result = await options.attempt(n);
    } catch (error) {
      logger.error(`${prefix} retry ${n} of ${options.label} failed:`, error);
      return;
    }
    await handleAttemptResult(options, n, result);
  }

  async function handleAttemptResult(options: RetryOptions, n: number, result: RetryAttemptResult): Promise<void> {
    if (result === 'done') return;

    if (n >= options.delaysMs.length) {
      logger.error(`${prefix} ${options.label} still failing after ${n} retries; giving up`);
      try {
        await options.onGiveUp?.();
      } catch (error) {
        logger.error(`${prefix} onGiveUp for ${options.label} failed:`, error);
      }
      return;
    }

    if (stopped) return;

    const delay = options.delaysMs[n];
    logger.warn(
      `${prefix} ${options.label} will retry in ${delay / 1000}s (retry ${n + 1}/${options.delaysMs.length})`,
    );
    const timer = setTimeout(() => {
      retryTimers.delete(timer);
      if (stopped) return;
      void track(runDeferredAttempt(options, n + 1));
    }, delay);
    timer.unref();
    retryTimers.add(timer);
  }

  const ctx: JobContext = {
    async retryWithBackoff(options) {
      const result = await options.attempt(0);
      await handleAttemptResult(options, 0, result);
    },
  };

  async function runTick(): Promise<RunOutcome> {
    if (stopped) return 'stopped';
    if (currentTick) {
      logger.warn(`${prefix} previous tick still running; skipping`);
      return 'skipped';
    }

    let outcome: RunOutcome = 'ran';
    const tick = (async () => {
      try {
        await spec.tick(ctx);
      } catch (error) {
        outcome = 'failed';
        logger.error(`${prefix} tick failed:`, error);
      }
    })();
    currentTick = tick;
    track(tick);
    try {
      await tick;
    } finally {
      currentTick = null;
    }
    return outcome;
  }

  let cancelCadence: () => void;
  if (spec.cron !== undefined) {
    const task = cron.schedule(spec.cron, () => void runTick(), {
      timezone: 'Etc/UTC',
      name: spec.name,
    });
    cancelCadence = () => void task.destroy();
  } else {
    const interval = setInterval(() => void runTick(), spec.everyMs);
    interval.unref();
    cancelCadence = () => clearInterval(interval);
  }

  const handle: JobHandle = {
    name: spec.name,
    runNow: runTick,
    stop() {
      if (stopped) return;
      stopped = true;
      cancelCadence();
      for (const timer of retryTimers) clearTimeout(timer);
      retryTimers.clear();
      registry.delete(handle);
    },
    async idle() {
      while (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
    },
  };

  registry.add(handle);
  logger.info(
    `${prefix} scheduled (${spec.cron !== undefined ? `cron "${spec.cron}" UTC` : `every ${spec.everyMs / 1000}s`})`,
  );

  if (spec.runOnStart) void runTick();

  return handle;
}

/**
 * Stop every scheduled job and cancel pending retries, then wait up to `graceMs` for ticks and retry
 * attempts that are already running. Returns false if the wait timed out.
 */
export async function stopAllJobs({ graceMs }: { graceMs: number }): Promise<boolean> {
  const handles = [...registry];
  for (const handle of handles) handle.stop();

  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), graceMs);
    timer.unref();
  });
  const settled = Promise.all(handles.map((h) => h.idle())).then(() => true as const);
  const result = await Promise.race([settled, timedOut]);
  clearTimeout(timer);

  if (!result) {
    logger.warn(`Shutdown: jobs still running after ${graceMs}ms; continuing anyway`);
  }
  return result;
}
