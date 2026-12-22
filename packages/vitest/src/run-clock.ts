/** How long a run may go without a test file to execute before it counts as stuck. */
const LOAD_TIMEOUT_MS = 60_000;

export interface RunClockOptions {
  timeoutMs: number;
  /** Budget between two progress signals. */
  stallMs: number | undefined;
  /** Whether the mutant can run while test files load; loading then counts against the budgets. */
  countLoading: boolean;
  /** Number of test files in the run. */
  files: number;
}

/**
 * The budgets of a mutant run. They derive from the dry run's test durations, which leave out
 * starting a worker and importing the test files. That can take longer than the tests (a Workers
 * project with a large entry), so the clock stands still while the run waits for a file to load:
 * a mutant that only runs inside tests cannot be what takes the time.
 */
export class RunClock {
  readonly expired: Promise<'timeout'>;
  private readonly options: RunClockOptions;
  private expire: () => void = () => {};
  private remainingMs: number;
  /** When the budget started running; undefined while it stands still. */
  private runningSince: number | undefined;
  private total: ReturnType<typeof setTimeout> | undefined;
  private stall: ReturnType<typeof setTimeout> | undefined;
  private load: ReturnType<typeof setTimeout> | undefined;
  private readonly executing = new Set<string>();
  private readonly ended = new Set<string>();

  constructor(options: RunClockOptions) {
    this.options = options;
    this.remainingMs = options.timeoutMs;
    this.expired = new Promise((resolve) => { this.expire = () => resolve('timeout'); });
    this.update();
  }

  /** A test started or finished. */
  progress(): void {
    if (this.options.stallMs === undefined || this.runningSince === undefined) return;
    clearTimeout(this.stall);
    this.stall = setTimeout(this.expire, this.options.stallMs);
  }

  /** A test file was imported: its tests run next. */
  loaded(file: string): void {
    this.executing.add(file);
    this.update();
  }

  finished(file: string): void {
    this.executing.delete(file);
    this.ended.add(file);
    this.update();
  }

  stop(): void {
    for (const timer of [this.total, this.stall, this.load]) clearTimeout(timer);
  }

  private update(): void {
    const loading = !this.options.countLoading && this.executing.size === 0 && this.ended.size < this.options.files;
    if (loading) {
      if (this.runningSince !== undefined) this.remainingMs -= performance.now() - this.runningSince;
      this.runningSince = undefined;
      this.stop();
      this.load = setTimeout(this.expire, Math.max(LOAD_TIMEOUT_MS, this.options.timeoutMs));
    } else if (this.runningSince === undefined) {
      clearTimeout(this.load);
      this.runningSince = performance.now();
      this.total = setTimeout(this.expire, this.remainingMs);
      this.progress();
    }
  }
}
