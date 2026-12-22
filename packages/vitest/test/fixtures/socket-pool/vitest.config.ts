// A forks pool with the socket handling of @cloudflare/vitest-plugin: messages assert that the
// socket is open, `stop` leaves the message listener attached, and a start can take a while.
import assert from 'node:assert';
import { type PoolOptions, ForksPoolWorker } from 'vitest/node';
import { defineConfig } from 'vitest/config';

let created = 0;

class SocketPoolWorker extends ForksPoolWorker {
  override name = 'cloudflare-pool';
  private open = false;
  private listener: ((message: unknown) => void) | undefined;
  // One of the two files of a run starts well after the other has failed.
  private readonly startDelayMs = created++ % 2 ? 1500 : 0;

  override async start() {
    await new Promise((resolve) => setTimeout(resolve, this.startDelayMs));
    await super.start();
    this.open = true;
  }

  override async stop() {
    this.open = false;
    // A message workerd sent before it noticed the close.
    setImmediate(() => this.listener?.({ late: true }));
    await super.stop();
  }

  override send(message: Parameters<ForksPoolWorker['send']>[0]) {
    assert(this.open, 'Message sent to Worker before initialisation');
    super.send(message);
  }

  override on(event: string, callback: (arg: any) => void) {
    if (event !== 'message') return super.on(event, callback);
    this.listener = (message) => {
      assert(this.open, 'Message received from Worker before initialisation');
      callback(message);
    };
    super.on(event, this.listener);
  }

  override off(event: string, callback: (arg: any) => void) {
    if (event !== 'message') return super.off(event, callback);
    if (this.listener) super.off(event, this.listener);
    this.listener = undefined;
  }
}

export default defineConfig({
  plugins: [{
    name: 'socket-pool',
    configureVitest({ project }) {
      project.config.pool = 'cloudflare-pool';
      project.config.poolRunner = { name: 'cloudflare-pool', createPoolWorker: (options: PoolOptions) => new SocketPoolWorker(options) };
    },
  }],
  test: { include: ['test/*.test.ts'] },
});
