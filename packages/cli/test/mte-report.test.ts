import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Mutant, MutantStatus } from '@mizchi/mutator-core';
import { Ajv } from 'ajv';
import { schema } from 'mutation-testing-report-schema';
import { describe, expect, test } from 'vitest';
import { MTE_VERSION, formatHtml, formatMutationTestingJson } from '../src/mte-report.ts';
import type { Report, ReportEntry } from '../src/run.ts';
import { VERSION } from '../src/version.ts';

const root = mkdtempSync(join(tmpdir(), 'mutator-mte-'));
const source = 'export function add(a, b) {\n  return a + b;\n}\n';
writeFileSync(join(root, 'add.ts'), source);
writeFileSync(join(root, 'util.js'), 'export const x = 1;\n');

function entry(file: string, key: string, status: MutantStatus, extra: Partial<ReportEntry> = {}, mutant: Partial<Mutant> = {}): ReportEntry {
  return {
    mutant: {
      key,
      file: join(root, file),
      mutator: 'ArithmeticOperator',
      range: { start: 38, end: 43 },
      location: { start: { line: 2, column: 9 }, end: { line: 2, column: 14 } },
      original: 'a + b',
      replacement: 'a - b',
      scope: { id: 'add', hash: 'h', range: { start: 0, end: 46 }, location: { start: { line: 1, column: 0 }, end: { line: 3, column: 1 } } },
      ...mutant,
    },
    status,
    source: 'run',
    killedBy: [],
    coveredBy: [],
    ...extra,
  };
}

const report: Report = {
  entries: [
    entry('add.ts', 'k1', 'Killed', { killedBy: ['add.test.ts#add > sums'], coveredBy: ['add.test.ts#add > sums', 'add.test.ts#add > zero'] }),
    entry('add.ts', 'k2', 'Survived', { coveredBy: ['add.test.ts#add > zero'] }),
    entry('add.ts', 'k3', 'Ignored', { source: 'static' }, { ignored: 'disabled by comment' }),
    entry('add.ts', 'k4', 'Pending', { source: 'skipped' }),
    entry('add.ts', 'k6', 'Survived', { source: 'static', reason: 'notInfected', coveredBy: ['add.test.ts#add > zero'] }),
    entry('util.js', 'k5', 'NoCoverage', { source: 'static' }, { location: { start: { line: 1, column: 17 }, end: { line: 1, column: 18 } } }),
  ],
  executed: 2,
  dryRunFiles: [],
  scope: 'all',
  score: 0.5,
  durationMs: 10,
  notRun: { sampled: 0, budget: 0 },
};

describe('formatMutationTestingJson', () => {
  const json = formatMutationTestingJson(report, root);

  test('only named tests can appear as test IDs in an MTE report', () => {
    const attribution = { tests: ['add.test.ts#sums'], files: ['add.test.ts#other.ts'], loadErrors: ['broken.ts'] };
    const entries = [
      entry('add.ts', 'mixed', 'Killed', { attribution, killedBy: [...attribution.tests, ...attribution.files, ...attribution.loadErrors] }),
      entry('add.ts', 'error', 'RuntimeError', { killedBy: ['broken.ts'] }),
    ];
    const mixed = formatMutationTestingJson({ ...report, entries }, root);
    expect(mixed.files['add.ts']!.mutants.map(m => m.killedBy)).toEqual([attribution.tests, []]);
    expect(Object.keys(mixed.testFiles)).toEqual(['add.test.ts']);
  });

  test('validates against the published mutation-testing-report-schema', () => {
    const ajv = new Ajv({ strict: false, validateFormats: false });
    const validate = ajv.compile(schema);
    expect(validate(json), JSON.stringify(validate.errors)).toBe(true);
  });

  test('top-level metadata', () => {
    expect(json).toMatchObject({
      schemaVersion: '2',
      thresholds: { high: 80, low: 60 },
      projectRoot: root,
      framework: { name: 'mutator', version: VERSION },
    });
  });

  test('files keyed by relative path with language and source', () => {
    expect(Object.keys(json.files).sort()).toEqual(['add.ts', 'util.js']);
    expect(json.files['add.ts']).toMatchObject({ language: 'typescript', source });
    expect(json.files['util.js']?.language).toBe('javascript');
  });

  test('mutants use 1-based columns and map statuses', () => {
    const [killed, survived, ignored, pending] = json.files['add.ts']!.mutants;
    expect(killed).toEqual({
      id: 'k1',
      mutatorName: 'ArithmeticOperator',
      replacement: 'a - b',
      location: { start: { line: 2, column: 10 }, end: { line: 2, column: 15 } },
      status: 'Killed',
      killedBy: ['add.test.ts#add > sums'],
      coveredBy: ['add.test.ts#add > sums', 'add.test.ts#add > zero'],
    });
    expect(survived?.status).toBe('Survived');
    expect(ignored).toMatchObject({ status: 'Ignored', statusReason: 'disabled by comment' });
    expect(pending?.status).toBe('Pending');
    expect(json.files['add.ts']!.mutants[4]).toMatchObject({ status: 'Survived', statusReason: 'not infected: no covering test reaches it with a value it changes' });
    expect(json.files['util.js']!.mutants[0]).toMatchObject({ status: 'NoCoverage', location: { start: { line: 1, column: 18 } } });
  });

  test('accepted mutants carry their reason', () => {
    const accepted = formatMutationTestingJson({ ...report, entries: [entry('add.ts', 'k9', 'Ignored', { accepted: 'equivalent' })] }, root);
    expect(accepted.files['add.ts']!.mutants[0]).toMatchObject({ status: 'Ignored', statusReason: 'accepted: equivalent' });
  });

  test('counts only the selected mutants and keeps out-of-diff rechecks visible as findings', () => {
    const entries = [
      entry('add.ts', 'selected', 'Killed', { focus: 'diff', killedBy: ['test.ts#selected'] }),
      entry('add.ts', 'cached', 'Killed', { source: 'reuse', killedBy: ['test.ts#cached'], coveredBy: ['test.ts#cached'] }),
      entry('util.js', 'uncovered', 'NoCoverage', { source: 'static' }),
      entry('util.js', 'accepted', 'Ignored', { accepted: 'equivalent' }),
      entry('util.js', 'rechecked', 'Survived', { focus: 'recheck' }),
    ];
    const scoped = formatMutationTestingJson({ ...report, scope: 'diff', entries }, root);
    const mutants = Object.values(scoped.files).flatMap((file) => file.mutants);
    expect(mutants.map((m) => m.status)).toEqual(['Killed', 'Pending', 'Pending', 'Pending', 'Pending']);
    expect(mutants.slice(1).every((m) => !m.coveredBy.length && !m.killedBy.length)).toBe(true);
    expect(mutants[3]?.statusReason).toBeUndefined();
    expect(mutants[4]?.statusReason).toContain('Survived');
    expect(scoped.testFiles['test.ts']?.tests.map((t) => t.name)).toEqual(['selected']);
    expect(scoped.findings).toMatchObject([{ kind: 'mutationGap', key: 'rechecked' }]);
  });

  test('rechecks keep the critical gap or acceptance reason without affecting the report score', () => {
    const entries = [
      entry('add.ts', 'gap', 'Survived', { focus: 'recheck', reason: 'notInfected' }),
      entry('add.ts', 'waived', 'Ignored', { focus: 'recheck', accepted: 'equivalent for valid inputs' }),
    ];
    const json = formatMutationTestingJson({ ...report, scope: 'diff', criticalMutants: ['gap', 'waived'], entries }, root);
    const [gap, waived] = json.files['add.ts']!.mutants;
    expect(gap?.status).toBe('Pending');
    expect(gap?.statusReason).toMatch(/^critical region:.*Survived.*not infected/);
    expect(waived).toMatchObject({ status: 'Pending', statusReason: expect.stringContaining('accepted: equivalent for valid inputs') });
    expect(json.findings).toMatchObject([{ kind: 'criticalGap', key: 'gap' }]);
  });

  test('mutants proven equivalent by types carry the proof', () => {
    const proven = formatMutationTestingJson({ ...report, entries: [entry('add.ts', 'k9', 'Ignored', { reason: 'equivalent: a is never nullish' })] }, root);
    expect(proven.files['add.ts']!.mutants[0]).toMatchObject({ status: 'Ignored', statusReason: 'equivalent: a is never nullish' });
  });

  test('lists changed test files the runner did not collect as warnings', () => {
    expect(json.warnings).toBeUndefined();
    const warned = formatMutationTestingJson({ ...report, uncollectedTests: ['x.test.ts'] }, root);
    expect(warned.warnings).toEqual([{ kind: 'uncollectedTest', file: 'x.test.ts', message: expect.stringContaining('does not collect') }]);
  });

  test('mutants possibly reached in a child process say so, and the spawning tests are warnings', () => {
    const spawned = formatMutationTestingJson({ ...report, childProcessTests: [{ test: 'cli.test.ts#runs', command: 'node util.js', entries: ['util.js'] }], childProcessMutants: ['k5'] }, root);
    expect(spawned.files['util.js']!.mutants[0]).toMatchObject({ status: 'NoCoverage', statusReason: expect.stringContaining('possibly reached in a child process') });
    expect(spawned.warnings).toEqual([{ kind: 'childProcessTest', test: 'cli.test.ts#runs', command: 'node util.js', message: expect.stringContaining('child process') }]);
  });

  test('testFiles lists every referenced test once', () => {
    expect(json.testFiles).toEqual({
      'add.test.ts': {
        tests: [
          { id: 'add.test.ts#add > sums', name: 'add > sums' },
          { id: 'add.test.ts#add > zero', name: 'add > zero' },
        ],
      },
    });
  });
});

describe('formatHtml', () => {
  test('embeds the report and loads mutation-testing-elements from a pinned CDN url', () => {
    const json = formatMutationTestingJson(report, root);
    const html = formatHtml(json);
    expect(html).toContain(`https://www.unpkg.com/mutation-testing-elements@${MTE_VERSION}/dist/mutation-test-elements.js`);
    expect(html).toContain('<mutation-test-report-app');
    expect(html).toContain('"schemaVersion":"2"');
  });

  test('escapes `<` so sources cannot close the script tag', () => {
    const json = formatMutationTestingJson(report, root);
    json.files['add.ts']!.source = '</script><script>alert(1)</script>';
    const html = formatHtml(json);
    expect(html).not.toContain('</script><script>alert(1)');
    expect(html).toContain('\\u003c/script>');
  });
});
