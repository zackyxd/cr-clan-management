import { jest } from '@jest/globals';
import {
  scheduleJob,
  stopAllJobs,
  type JobContext,
  type JobHandle,
  type RetryAttemptResult,
} from '../../src/infrastructure/scheduler/scheduleJob.ts';

// Pure timer logic: no DB, no Discord. Jobs use everyMs so fake timers drive the cadence.

/** A promise the test resolves by hand, to hold a tick open. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

const handles: JobHandle[] = [];
function job(spec: Parameters<typeof scheduleJob>[0]) {
  const handle = scheduleJob(spec);
  handles.push(handle);
  return handle;
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  for (const h of handles.splice(0)) h.stop();
  jest.useRealTimers();
});

describe('scheduleJob', () => {
  it('runs the tick on its interval', async () => {
    const tick = jest.fn(async () => {});
    job({ name: 'test', everyMs: 1000, tick });

    await jest.advanceTimersByTimeAsync(3000);

    expect(tick).toHaveBeenCalledTimes(3);
  });

  it('runs once on start when asked', async () => {
    const tick = jest.fn(async () => {});
    job({ name: 'test', everyMs: 60_000, runOnStart: true, tick });

    await jest.advanceTimersByTimeAsync(0);

    expect(tick).toHaveBeenCalledTimes(1);
  });

  it('skips a tick while the previous one is still running', async () => {
    const hold = gate();
    const tick = jest.fn(() => hold.promise);
    const handle = job({ name: 'test', everyMs: 60_000, tick });

    const first = handle.runNow();
    expect(await handle.runNow()).toBe('skipped');
    await jest.advanceTimersByTimeAsync(60_000); // the interval also fires mid-tick
    hold.open();

    expect(await first).toBe('ran');
    expect(tick).toHaveBeenCalledTimes(1);
    expect(await handle.runNow()).toBe('ran');
  });

  it('isolates a failing tick and keeps running', async () => {
    let calls = 0;
    const handle = job({
      name: 'test',
      everyMs: 60_000,
      tick: async () => {
        if (++calls === 1) throw new Error('boom');
      },
    });

    expect(await handle.runNow()).toBe('failed');
    expect(await handle.runNow()).toBe('ran');
  });

  it('stops the cadence on stop()', async () => {
    const tick = jest.fn(async () => {});
    const handle = job({ name: 'test', everyMs: 1000, tick });

    handle.stop();
    await jest.advanceTimersByTimeAsync(5000);

    expect(tick).not.toHaveBeenCalled();
    expect(await handle.runNow()).toBe('stopped');
  });
});

describe('ctx.retryWithBackoff', () => {
  /** Run one tick that starts a retry chain; returns what each attempt was called with. */
  async function startRetry(results: RetryAttemptResult[], onGiveUp = jest.fn()) {
    const attempts: number[] = [];
    const handle = job({
      name: 'test',
      everyMs: 3_600_000,
      tick: (ctx: JobContext) =>
        ctx.retryWithBackoff({
          label: 'thing',
          delaysMs: [100, 200],
          attempt: async (n) => {
            attempts.push(n);
            return results[n];
          },
          onGiveUp,
        }),
    });
    await handle.runNow();
    return { handle, attempts, onGiveUp };
  }

  it('does not retry when the first attempt is done', async () => {
    const { attempts, onGiveUp } = await startRetry(['done']);
    await jest.advanceTimersByTimeAsync(1000);

    expect(attempts).toEqual([0]);
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('retries after each delay in turn, without holding the tick open', async () => {
    const { attempts } = await startRetry(['retry', 'retry', 'done']);
    expect(attempts).toEqual([0]); // the tick returned after the inline attempt

    await jest.advanceTimersByTimeAsync(99);
    expect(attempts).toEqual([0]);
    await jest.advanceTimersByTimeAsync(1);
    expect(attempts).toEqual([0, 1]);
    await jest.advanceTimersByTimeAsync(200);
    expect(attempts).toEqual([0, 1, 2]);
  });

  it('gives up once every retry has asked to retry', async () => {
    const { attempts, onGiveUp } = await startRetry(['retry', 'retry', 'retry']);
    await jest.advanceTimersByTimeAsync(1000);

    expect(attempts).toEqual([0, 1, 2]);
    expect(onGiveUp).toHaveBeenCalledTimes(1);
  });

  it('cancels pending retries when the job stops', async () => {
    const { handle, attempts, onGiveUp } = await startRetry(['retry', 'done']);
    handle.stop();
    await jest.advanceTimersByTimeAsync(1000);

    expect(attempts).toEqual([0]);
    expect(onGiveUp).not.toHaveBeenCalled();
  });

  it('propagates an error from the first attempt to the tick', async () => {
    const handle = job({
      name: 'test',
      everyMs: 3_600_000,
      tick: (ctx) =>
        ctx.retryWithBackoff({
          label: 'thing',
          delaysMs: [100],
          attempt: async () => {
            throw new Error('boom');
          },
        }),
    });

    expect(await handle.runNow()).toBe('failed');
  });

  it('ends the chain when a deferred attempt throws', async () => {
    const attempts: number[] = [];
    const onGiveUp = jest.fn();
    const handle = job({
      name: 'test',
      everyMs: 3_600_000,
      tick: (ctx) =>
        ctx.retryWithBackoff({
          label: 'thing',
          delaysMs: [100, 200],
          attempt: async (n) => {
            attempts.push(n);
            if (n === 1) throw new Error('boom');
            return 'retry';
          },
          onGiveUp,
        }),
    });

    await handle.runNow();
    await jest.advanceTimersByTimeAsync(1000);

    expect(attempts).toEqual([0, 1]);
    expect(onGiveUp).not.toHaveBeenCalled();
  });
});

describe('stopAllJobs', () => {
  it('waits for a running tick to finish', async () => {
    const hold = gate();
    let finished = false;
    const handle = job({
      name: 'test',
      everyMs: 60_000,
      tick: async () => {
        await hold.promise;
        finished = true;
      },
    });
    void handle.runNow();

    const stopping = stopAllJobs({ graceMs: 10_000 });
    await jest.advanceTimersByTimeAsync(1000);
    hold.open();

    expect(await stopping).toBe(true);
    expect(finished).toBe(true);
  });

  it('gives up waiting after the grace period', async () => {
    const hold = gate();
    const handle = job({ name: 'test', everyMs: 60_000, tick: () => hold.promise });
    void handle.runNow();

    const stopping = stopAllJobs({ graceMs: 5000 });
    await jest.advanceTimersByTimeAsync(5000);

    expect(await stopping).toBe(false);
    hold.open();
  });

  it('waits for a retry attempt that is already running', async () => {
    const hold = gate();
    const attempts: number[] = [];
    const handle = job({
      name: 'test',
      everyMs: 3_600_000,
      tick: (ctx) =>
        ctx.retryWithBackoff({
          label: 'thing',
          delaysMs: [100],
          attempt: async (n) => {
            attempts.push(n);
            if (n === 1) await hold.promise;
            return n === 0 ? 'retry' : 'done';
          },
        }),
    });
    await handle.runNow();
    await jest.advanceTimersByTimeAsync(100); // retry 1 starts and blocks

    let stopped = false;
    const stopping = stopAllJobs({ graceMs: 10_000 }).then((r) => (stopped = r));
    await jest.advanceTimersByTimeAsync(1000);
    expect(stopped).toBe(false);

    hold.open();
    await stopping;
    expect(stopped).toBe(true);
    expect(attempts).toEqual([0, 1]);
  });
});
