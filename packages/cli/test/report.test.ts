import { describe, expect, test } from 'vitest';
import type { Mutant } from '@mizchi/mutator-core';
import { changeLine, formatAnnotations, formatSummary, NO_COVERAGE_MESSAGE } from '../src/report.ts';
import type { Report, ReportEntry } from '../src/run.ts';

const entry = (i: number, status: ReportEntry['status']): ReportEntry => ({
  mutant: { key: `k${i}`, file: '/p/src/a.ts', mutator: 'ArithmeticOperator', range: { start: i, end: i + 1 }, location: { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } }, original: 'a + b', replacement: 'a - b', scope: { id: 'f', hash: 'h', range: { start: 0, end: 1 }, location: { start: { line: 1, column: 0 }, end: { line: 1, column: 1 } } } } as Mutant,
  status,
  source: 'run',
  killedBy: [],
  coveredBy: [],
});

describe('formatSummary', () => {
  test('a diff whose only scored entry is a recheck also says n/a: rechecks are outside the changed-code score', () => {
    const report: Report = { entries: [{ ...entry(0, 'Killed'), focus: 'recheck' }], executed: 1, dryRunFiles: [], scope: 'diff', score: 1, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    expect(formatSummary(report, '/p')).toMatch(/^score \(changed code\): n\/a/m);
  });

  test('a diff with no mutants to score says n/a, not 100%', () => {
    const report: Report = { entries: [entry(0, 'Killed')], executed: 0, dryRunFiles: [], scope: 'diff', score: 1, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    const text = formatSummary(report, '/p');
    expect(text).toMatch(/^score \(changed code\): n\/a \(no mutants to score\)/m);
    expect(text).not.toContain('100.0%');
  });

  test('lists at most 20 mutants per kind of gap, and counts the rest', () => {
    const entries = [...Array.from({ length: 30 }, (_, i) => entry(i, 'NoCoverage')), ...Array.from({ length: 5 }, (_, i) => entry(100 + i, 'Survived'))];
    const report: Report = { entries, executed: 35, dryRunFiles: [], scope: 'all', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    const lines = formatSummary(report, '/p').split('\n');
    const listed = lines.filter((l) => l.startsWith('  src/'));
    expect(listed).toHaveLength(25);
    expect(listed.slice(0, 5).every((l) => l.includes('Survived'))).toBe(true);
    expect(lines.at(-1)).toMatch(/10 more .*--reporter json/);
  });

  test('splits undetected mutants by where the test stopped short: detection, infection, reach', () => {
    const entries = [entry(0, 'NoCoverage'), { ...entry(1, 'Survived'), reason: 'notInfected' as const }, entry(2, 'Survived'), entry(3, 'Killed')];
    const report: Report = { entries, executed: 2, dryRunFiles: [], scope: 'all', score: 0.25, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    const text = formatSummary(report, '/p');
    expect(text).toContain('Killed 1 · Survived 2 (1 not infected) · NoCoverage 1');
    expect(text).toMatch(
      /\nnot detected - tests run it, but none fails:\n  src\/a\.ts:3:1 .*\n\nnot infected - tests run it, but never with a value it changes:\n  src\/a\.ts:2:1 .*\n\nnot reached - no test runs it:\n  src\/a\.ts:1:1 /,
    );
  });

  test('every listed mutant ends with its key, for mutator accept and --only', () => {
    const entries = [entry(0, 'NoCoverage'), { ...entry(1, 'Survived'), reason: 'notInfected' as const }, entry(2, 'Survived')];
    const report: Report = { entries, executed: 1, dryRunFiles: [], scope: 'all', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    const listed = formatSummary(report, '/p').split('\n').filter((l) => l.startsWith('  src/'));
    expect(listed).toEqual([
      '  src/a.ts:3:1  Survived   a + b -> a - b  k2',
      '  src/a.ts:2:1  Survived   a + b -> a - b  k1',
      '  src/a.ts:1:1  NoCoverage a + b -> a - b  k0',
    ]);
  });

  test('warns about changed test files the runner did not collect', () => {
    const report: Report = { entries: [entry(0, 'Survived')], executed: 1, dryRunFiles: [], scope: 'diff', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 }, uncollectedTests: ['test/x.test.ts'] };
    expect(formatSummary(report, '/p')).toContain('warning: test/x.test.ts changed, but the test runner does not collect it');
    expect(formatAnnotations(report, '/p')).toContain('::warning file=test/x.test.ts,title=Test file not collected::');
    expect(formatSummary({ ...report, uncollectedTests: [] }, '/p')).not.toContain('warning:');
  });

  test('warns about skipped tests in the change', () => {
    const report: Report = { entries: [], executed: 0, dryRunFiles: [], scope: 'diff', score: 1, durationMs: 1, notRun: { sampled: 0, budget: 0 }, skippedTests: [{ file: 'test/x.test.ts', line: 3, text: "it.skip('b', () => {" }] };
    expect(formatSummary(report, '/p')).toContain("warning: test/x.test.ts:3 skips a test in the change, so it checks nothing: it.skip('b', () => {");
    expect(formatAnnotations(report, '/p')).toContain('::warning file=test/x.test.ts,line=3,title=Skipped test::');
  });

  test('counts accepted mutants and lists accepted entries that are killed now or gone', () => {
    const entries = [{ ...entry(0, 'Ignored'), accepted: 'equivalent' }, entry(1, 'Killed')];
    const report: Report = { entries, executed: 1, dryRunFiles: [], scope: 'all', score: 1, durationMs: 1, notRun: { sampled: 0, budget: 0 }, acceptance: { killed: ['k1'], stale: ['gone'], compileError: [] } };
    const text = formatSummary(report, '/p');
    expect(text).toContain('accepted: 1 undetected mutant (mutator.accepted.json)');
    expect(text).toMatch(/\naccepted, but detected now - remove from mutator\.accepted\.json:\n  src\/a\.ts:2:1 .*k1/);
    expect(text).toMatch(/\naccepted, but the mutant no longer exists - remove from mutator\.accepted\.json:\n  gone/);
  });

  test('lists accepted mutants that no longer type-check, but not pending ones', () => {
    const entries = [entry(0, 'CompileError'), entry(1, 'Pending')];
    const report: Report = { entries, executed: 0, dryRunFiles: [], scope: 'all', score: 1, durationMs: 1, notRun: { sampled: 1, budget: 0 }, acceptance: { killed: [], stale: [], compileError: ['k0'] } };
    const text = formatSummary(report, '/p');
    expect(text).toMatch(/\naccepted, but it no longer type-checks - remove from mutator\.accepted\.json or update its type:\n  src\/a\.ts:1:1 .*CompileError .*k0/);
    expect(text).not.toContain('k1');
  });

  test('past 20 accepted mutants to clean up, points to the agent report, which lists every key', () => {
    const entries = [...Array.from({ length: 21 }, (_, i) => entry(i, 'CompileError')), ...Array.from({ length: 21 }, (_, i) => entry(100 + i, 'Killed'))];
    const report: Report = { entries, executed: 42, dryRunFiles: [], scope: 'all', score: 1, durationMs: 1, notRun: { sampled: 0, budget: 0 }, acceptance: { killed: entries.slice(21).map((e) => e.mutant.key), stale: [], compileError: entries.slice(0, 21).map((e) => e.mutant.key) } };
    const text = formatSummary(report, '/p');
    expect(text).toContain('  … 1 more (see acceptance.killed in --reporter agent)');
    expect(text).toContain('  … 1 more (see acceptance.compileError in --reporter agent)');
  });

  test('with --only, says the mutants were selected', () => {
    const report: Report = { entries: [{ ...entry(0, 'Killed'), focus: 'diff' }, entry(1, 'Pending')], executed: 1, dryRunFiles: [], scope: 'diff', score: 1, durationMs: 1, notRun: { sampled: 0, budget: 0 }, selection: 'only' };
    expect(formatSummary(report, '/p')).toContain('mutants: 1 selected with --only (2 in total');
  });

  test('says how many mutants were not run because of sampling or the time budget', () => {
    const entries = [entry(0, 'Killed'), entry(1, 'Pending'), entry(2, 'Pending'), entry(3, 'Pending')];
    const report: Report = { entries, executed: 1, dryRunFiles: [], scope: 'diff', score: 1, durationMs: 1, notRun: { sampled: 2, budget: 1 } };
    expect(formatSummary(report, '/p')).toContain('not run: 2 sampled out (--mutants-per-line), 1 over the time budget (--time-budget)');
    expect(formatSummary({ ...report, notRun: { sampled: 0, budget: 1 } }, '/p')).toContain('not run: 1 over the time budget (--time-budget)');
    expect(formatSummary({ ...report, notRun: { sampled: 0, budget: 0 } }, '/p')).not.toContain('not run');
  });

  test('with --since, counts and lists only the changed code, and rechecks apart', () => {
    const entries: ReportEntry[] = [
      { ...entry(0, 'Survived'), focus: 'diff' },
      { ...entry(1, 'Killed'), focus: 'diff' },
      { ...entry(2, 'Survived'), source: 'reuse' },
      { ...entry(3, 'NoCoverage'), source: 'reuse' },
      { ...entry(4, 'Survived'), focus: 'recheck' },
      { ...entry(5, 'Killed'), focus: 'recheck' },
    ];
    const report: Report = { entries, executed: 3, dryRunFiles: [], scope: 'diff', score: 0.5, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    const text = formatSummary(report, '/p');
    expect(text).toContain('mutants: 2 in the diff, 2 rechecked (6 in total; executed 3, reused 2)');
    expect(text).toContain('Killed 1 · Survived 1\n');
    const listed = text.split('\n').filter((l) => l.startsWith('  src/'));
    expect(listed).toEqual([expect.stringMatching(/^  src\/a\.ts:1:1 +Survived/), expect.stringMatching(/^  src\/a\.ts:5:1 +Survived/)]);
    expect(text).toMatch(/not detected - tests run it, but none fails:\n  src\/a\.ts:1:1.*\n\nkilled before, undetected now \(their killing test is gone\):\n  src\/a\.ts:5:1/);
  });
});

describe('runtime errors re-run', () => {
  test('the summary says how many were re-run and how many failed the same way again', () => {
    const report: Report = { entries: [entry(0, 'RuntimeError')], executed: 2, dryRunFiles: [], scope: 'all', score: 1, durationMs: 1, notRun: { sampled: 0, budget: 0 }, runtimeErrorRetries: { retried: 3, confirmed: 1 } };
    expect(formatSummary(report, '/p')).toContain('runtime errors re-run to confirm them: 3 (1 failed again)');
  });
});

describe('no coverage at all', () => {
  test('warns that the setup, not the tests, is likely wrong', () => {
    const report: Report = { entries: [entry(0, 'NoCoverage')], executed: 0, dryRunFiles: [], scope: 'all', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 }, noCoverage: true };
    expect(formatSummary(report, '/p')).toContain(`warning: ${NO_COVERAGE_MESSAGE}`);
    expect(NO_COVERAGE_MESSAGE).toContain('the tests ran but reached no mutant');
    expect(formatSummary({ ...report, noCoverage: undefined } as unknown as Report, '/p')).not.toContain('reached no mutant');
  });
});

describe('child processes', () => {
  const report: Report = {
    entries: [entry(0, 'NoCoverage'), entry(1, 'Survived'), entry(2, 'NoCoverage')],
    executed: 1, dryRunFiles: [], scope: 'all', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 },
    childProcessTests: [
      { test: 'test/cli.test.ts#runs', command: 'node src/cli.js', entries: ['src/cli.js'] },
      { test: 'test/cli.test.ts#runs', command: 'node src/cli.js --help', entries: ['src/cli.js'] },
      { test: 'test/cli.test.ts#fails', command: 'node lib/util.js', entries: ['lib/util.js'] },
      { test: 'test/tool.test.ts#tool', command: 'node bin/tool.js', entries: ['bin/tool.js', 'data/a.txt'] },
    ],
    childProcessMutants: ['k0', 'k1'],
  };

  test('warns once per spawning test file with what it runs, and lists their undetected mutants apart', () => {
    const text = formatSummary(report, '/p');
    expect(text).toContain(
      'warning: these tests run code in a child process; mutator cannot observe mutants there:\n  test/cli.test.ts (2 tests)  lib/util.js, src/cli.js\n  test/tool.test.ts (1 test)  bin/tool.js, data/a.txt\n',
    );
    expect(text).toMatch(/\nnot reached - no test runs it:\n  src\/a\.ts:3:1 [^\n]*\n\npossibly reached in a child process - no in-process test detects it:\n  src\/a\.ts:1:1 [^\n]*\n  src\/a\.ts:2:1 /);
    expect(text).not.toMatch(/not detected/);
  });

  test('annotations say a child process may reach the mutant', () => {
    expect(formatAnnotations(report, '/p')).toMatch(/line=2,.*possibly reached in a child process/);
  });
});

describe('changeLine', () => {
  const words = 'alpha || bravo || charlie || delta || echo || foxtrot || golf';

  test('prints short sides in full, on one line', () => {
    expect(changeLine({ original: 'a &&\n    b', replacement: '(a || b)' })).toBe('a && b -> (a || b)');
    expect(changeLine({ original: 'log();', replacement: '' })).toBe('log(); -> ');
  });

  test('cuts a long side at its end when the difference is near the start', () => {
    expect(changeLine({ original: `x < 1 || ${words}`, replacement: `x <= 1 || ${words}` })).toBe(
      'x < 1 || alpha || bravo || charlie || delta || echo || foxt… -> x <= 1 || alpha || bravo || charlie || delta || echo || fox…',
    );
    expect(changeLine({ original: `${words} || hotel`, replacement: 'true' })).toBe('alpha || bravo || charlie || delta || echo || foxtrot || go… -> true');
  });

  test('starts a long side shortly before a later difference', () => {
    expect(changeLine({ original: `${words} || n > 0`, replacement: `${words} || n >= 0` })).toBe('…xtrot || golf || n > 0 -> …xtrot || golf || n >= 0');
    const rest = 'and a tail that is itself too long for the line';
    expect(changeLine({ original: `${words} || n > 0 ${rest}`, replacement: `${words} || n >= 0 ${rest}` })).toBe(
      '…xtrot || golf || n > 0 and a tail that is itself too long … -> …xtrot || golf || n >= 0 and a tail that is itself too long…',
    );
  });

  test('does not split an emoji at either end', () => {
    const line = (before: number, after: number) => changeLine({ original: `'${'a'.repeat(before)}😀${'b'.repeat(after)}' === y`, replacement: `'${'a'.repeat(before)}😀${'b'.repeat(after)}' !== y` });
    for (let i = 0; i < 70; i++) expect(line(i, 70 - i).isWellFormed(), `${i}`).toBe(true);
    expect(line(66, 17)).toBe(`…😀${'b'.repeat(17)}' === y -> …😀${'b'.repeat(17)}' !== y`);
    const end = `${'a'.repeat(51)}😀bbbb"`;
    expect(changeLine({ original: `y === "${end}`, replacement: `y !== "${end}` })).toBe(`y === "${'a'.repeat(51)}… -> y !== "${'a'.repeat(51)}…`);
  });

  test('the parentheses LogicalOperator adds in front are not the difference', () => {
    expect(changeLine({ original: `${words} || hotel`, replacement: `((${words}) && hotel)` })).toBe('…o || foxtrot || golf || hotel -> …o || foxtrot || golf) && hotel)');
    expect(changeLine({ original: `(${words}) && hotel`, replacement: `((${words}) || hotel)` })).toBe('…|| foxtrot || golf) && hotel -> …|| foxtrot || golf) || hotel)');
  });
});

describe('formatAnnotations', () => {
  test('with --since, annotates only survivors in the diff or rechecked', () => {
    const entries: ReportEntry[] = [{ ...entry(0, 'Survived'), focus: 'diff' }, { ...entry(1, 'Survived'), source: 'reuse' }, { ...entry(2, 'Survived'), focus: 'recheck' }];
    const report: Report = { entries, executed: 2, dryRunFiles: [], scope: 'diff', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    expect(formatAnnotations(report, '/p').split('\n').map((l) => /line=(\d+)/.exec(l)?.[1])).toEqual(['1', '3']);
  });

  test('says how to accept the mutant if it is equivalent', () => {
    const report: Report = { entries: [entry(0, 'Survived')], executed: 1, dryRunFiles: [], scope: 'all', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    expect(formatAnnotations(report, '/p')).toMatch(/::ArithmeticOperator: a \+ b -> a - b \(if equivalent: mutator accept k0 --reason \.\.\.\)$/);
  });

  test('titles each annotation with the kind of gap; unreached code only with --since', () => {
    const entries: ReportEntry[] = [entry(0, 'Survived'), { ...entry(1, 'Survived'), reason: 'notInfected' }, entry(2, 'NoCoverage')];
    const report: Report = { entries, executed: 2, dryRunFiles: [], scope: 'all', score: 0, durationMs: 1, notRun: { sampled: 0, budget: 0 } };
    const titles = (r: Report) => formatAnnotations(r, '/p').split('\n').map((l) => /title=([^:]+)::/.exec(l)?.[1]);
    expect(titles(report)).toEqual(['Mutant not detected', 'Mutant not infected']);
    const diff: Report = { ...report, scope: 'diff', entries: entries.map((e) => ({ ...e, focus: 'diff' as const })) };
    expect(titles(diff)).toEqual(['Mutant not detected', 'Mutant not infected', 'Mutant not reached']);
  });
});
