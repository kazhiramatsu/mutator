/** How long a run may go without a test file to execute before it counts as stuck. */
const LOAD_TIMEOUT_MS = 60_000;

export interface RunClockOptions {
  timeoutMs: number;
  /** Budget between two progress signals. */
  stallMs: number | undefined;
  /** Past `timeoutMs`, go on while a test started or finished within `idleMs`, up to `maxMs` in total. */
  extension?: { idleMs: number; maxMs: number } | undefined;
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
  /** `extensionTime`: tests still made progress when the extension ran out. */
  readonly expired: Promise<'time' | 'extensionTime'>;
  private readonly options: RunClockOptions;
  private expire: (cause: 'time' | 'extensionTime') => void = () => {};
  /** Budget spent before `runningSince`. */
  private spentMs = 0;
  /** What was spent at the last progress. A run without any gets no extension: a loop at module level looks like a slow load. */
  private lastProgress = -Infinity;
  /** When the budget started running; undefined while it stands still. */
  private runningSince: number | undefined;
  private total: ReturnType<typeof setTimeout> | undefined;
  private stall: ReturnType<typeof setTimeout> | undefined;
  private load: ReturnType<typeof setTimeout> | undefined;
  private readonly executing = new Set<string>();
  private readonly ended = new Set<string>();

  constructor(options: RunClockOptions) {
    this.options = options;
    this.expired = new Promise((resolve) => { this.expire = resolve; });
    this.update();
  }

  /** A test started or finished. */
  progress(): void {
    this.lastProgress = this.spent();
    this.renewStall();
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

  private spent(): number {
    return this.spentMs + (this.runningSince === undefined ? 0 : performance.now() - this.runningSince);
  }

  private renewStall(): void {
    if (this.options.stallMs === undefined || this.runningSince === undefined) return;
    clearTimeout(this.stall);
    this.stall = setTimeout(() => this.expire('time'), this.options.stallMs);
  }

  private outOfBudget(): void {
    const { idleMs, maxMs } = this.options.extension ?? { idleMs: 0, maxMs: 0 };
    const spent = this.spent();
    const wait = Math.min(maxMs - spent, this.lastProgress + idleMs - spent);
    if (wait > 0) this.total = setTimeout(() => this.outOfBudget(), wait);
    // By which limit came first, not by the clock: this can run late on a busy machine.
    else this.expire(this.options.extension && this.lastProgress + idleMs >= maxMs ? 'extensionTime' : 'time');
  }

  private update(): void {
    const loading = !this.options.countLoading && this.executing.size === 0 && this.ended.size < this.options.files;
    if (loading) {
      this.spentMs = this.spent();
      this.runningSince = undefined;
      this.stop();
      this.load = setTimeout(() => this.expire('time'), Math.max(LOAD_TIMEOUT_MS, this.options.timeoutMs));
    } else if (this.runningSince === undefined) {
      clearTimeout(this.load);
      this.runningSince = performance.now();
      this.total = setTimeout(() => this.outOfBudget(), Math.max(0, this.options.timeoutMs - this.spentMs));
      this.renewStall();
    }
  }
}
