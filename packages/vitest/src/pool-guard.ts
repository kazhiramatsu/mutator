import type { PoolRunnerInitializer, PoolWorker, Vitest } from 'vitest/node';

export const WORKERS_POOL = 'cloudflare-pool';

/**
 * The Workers pool asserts that its socket is open whenever a message passes through it. Vitest
 * and workerd do send messages outside that window, and the assertion then escapes from an event
 * handler and ends the process, leaving workerd behind:
 * - Stopping a worker by force (a mutant that timed out) drops the socket but keeps its listener,
 *   so a module request already on its way throws.
 * - Cancelling a run notifies every worker, including one that is still starting.
 * Nobody waits for either message. Drop them.
 */
export function guardWorkersPool(vitest: Vitest): void {
  for (const { config } of vitest.projects) {
    const pool = config.poolRunner;
    if (pool?.name === WORKERS_POOL) config.poolRunner = guardPool(pool);
  }
}

function guardPool(pool: PoolRunnerInitializer): PoolRunnerInitializer {
  return { ...pool, createPoolWorker: (options) => guardWorker(pool.createPoolWorker(options)) };
}

function guardWorker(worker: PoolWorker): PoolWorker {
  const start = worker.start.bind(worker);
  const stop = worker.stop.bind(worker);
  const send = worker.send.bind(worker);
  const on = worker.on.bind(worker);
  const listeners = new Set<(message: unknown) => void>();
  let connected = false;
  return Object.assign(worker, {
    async start() {
      await start();
      connected = true;
    },
    async stop() {
      connected = false;
      for (const listener of listeners) worker.off('message', listener);
      listeners.clear();
      await stop();
    },
    send(message: Parameters<PoolWorker['send']>[0]) {
      if (connected) send(message);
    },
    on(event: string, callback: (arg: any) => void) {
      if (event === 'message') listeners.add(callback);
      on(event, callback);
    },
  });
}
