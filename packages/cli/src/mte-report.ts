import { killingTests, relativePath as relative } from '@mizchi/mutator-core';
// mutation-testing-elements report (the format StrykerJS writes to reports/mutation/mutation.json).
// Schema: https://github.com/stryker-mutator/mutation-testing-elements/tree/master/packages/report-schema
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import type { Position } from '@mizchi/mutator-core';
import { DEFAULT_THRESHOLDS, type Thresholds } from './config.ts';
import { POSSIBLY_IN_CHILD_PROCESS, childProcessMessage } from './child-process.ts';
import { uncollectedMessage } from './report.ts';
import type { KillMatrixAnalysis } from './kill-matrix.ts';
import type { Report } from './run.ts';
import { isUndetected } from './status.ts';
import { VERSION } from './version.ts';
import { type WorkflowFinding, workflowFindings } from './workflow-findings.ts';
import type { SelectionReason, TestChanges } from './test-impact.ts';

/** mutation-testing-elements release loaded by the HTML report (and the schema version tests validate against). */
export const MTE_VERSION = '3.9.0';

export interface MteMutant {
  id: string;
  mutatorName: string;
  replacement: string;
  /** 1-based line and column; end is exclusive. */
  location: { start: Position; end: Position };
  /** Our statuses (including Pending) are a subset of the schema's. */
  status: string;
  killedBy: string[];
  coveredBy: string[];
  statusReason?: string;
}

export interface MteReport {
  schemaVersion: '2';
  thresholds: { high: number; low: number };
  projectRoot: string;
  framework: { name: string; version: string };
  files: Record<string, { language: string; source: string; mutants: MteMutant[] }>;
  testFiles: Record<string, { tests: { id: string; name: string }[] }>;
  /** mutator extension (the schema allows extra fields): conditions that make the verdicts less trustworthy. */
  warnings?: ({ kind: 'uncollectedTest'; file: string; message: string } | { kind: 'childProcessTest'; test: string; command: string; message: string })[];
  /** mutator extension, with --kill-matrix: tests that kill nothing, are subsumed, or duplicate another. */
  killMatrix?: KillMatrixAnalysis;
  findings: WorkflowFinding[];
  comparison: 'available' | 'unavailable';
  selectionReasons?: SelectionReason[];
  testChanges?: TestChanges;
}

const CRITICAL_REASON = 'critical region: must be killed or accepted';

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);

export function formatMutationTestingJson(report: Report, root: string, thresholds: Thresholds = DEFAULT_THRESHOLDS): MteReport {
  const files: MteReport['files'] = {};
  const tests = new Set<string>();
  const childProcess = new Set(report.childProcessMutants);
  const critical = new Set(report.criticalMutants);
  for (const entry of report.entries) {
    const { mutant, status, coveredBy, reason, accepted, focus } = entry;
    const path = relative(root, mutant.file);
    files[path] ??= {
      language: TS_EXTENSIONS.has(extname(path)) ? 'typescript' : 'javascript',
      source: readFileSync(mutant.file, 'utf8'),
      mutants: [],
    };
    const { start, end } = mutant.location;
    const location = { start: { line: start.line, column: start.column + 1 }, end: { line: end.line, column: end.column + 1 } };
    // Report consumers compute their score from these statuses.
    const scored = report.scope === 'all' || focus === 'diff';
    const record: MteMutant = {
      id: mutant.key, mutatorName: mutant.mutator, replacement: mutant.replacement, location,
      status: scored ? status : 'Pending',
      killedBy: scored ? [...killingTests(entry)] : [],
      coveredBy: scored ? coveredBy : [],
    };
    files[path].mutants.push(record);
    if (!scored && focus !== 'recheck') continue;
    const statusReason =
      accepted !== undefined
        ? `accepted: ${accepted}`
        : childProcess.has(mutant.key)
          ? `${POSSIBLY_IN_CHILD_PROCESS}: a test runs the file in a child process, where mutator cannot observe mutants`
          : reason === 'notInfected'
            ? 'not infected: no covering test reaches it with a value it changes'
            : (reason ?? mutant.ignored);
    // An undetected mutant in a critical region fails the run (accepted ones are Ignored).
    const undetectedCritical = critical.has(mutant.key) && isUndetected(status);
    const reasons = [
      undetectedCritical ? CRITICAL_REASON : undefined,
      scored ? undefined : `Rechecked outside the selection: ${status}`,
      statusReason,
    ].filter(Boolean).join('; ');
    if (reasons) record.statusReason = reasons;
    for (const id of [...record.coveredBy, ...record.killedBy]) tests.add(id);
  }

  // Test ids are `<file>#<full name>`.
  const testFiles: MteReport['testFiles'] = {};
  for (const id of [...tests].sort()) {
    const hashAt = id.indexOf('#');
    const file = hashAt < 0 ? '' : id.slice(0, hashAt);
    (testFiles[file] ??= { tests: [] }).tests.push({ id, name: id.slice(hashAt + 1) });
  }

  const warnings: NonNullable<MteReport['warnings']> = [
    ...(report.uncollectedTests ?? []).map((file) => ({ kind: 'uncollectedTest' as const, file, message: uncollectedMessage(file) })),
    ...(report.childProcessTests ?? []).map(({ test, command }) => ({ kind: 'childProcessTest' as const, test, command, message: childProcessMessage(command) })),
  ];
  return {
    schemaVersion: '2',
    comparison: report.comparison ?? 'unavailable',
    findings: workflowFindings(report),
    ...(report.selectionReasons ? { selectionReasons: report.selectionReasons } : {}),
    ...(report.testChanges ? { testChanges: report.testChanges } : {}),
    thresholds: { high: thresholds.high, low: thresholds.low },
    projectRoot: root,
    framework: { name: 'mutator', version: VERSION },
    files,
    testFiles,
    ...(warnings.length ? { warnings } : {}),
    ...(report.killMatrix ? { killMatrix: report.killMatrix } : {}),
  };
}

/** Self-contained page: the JSON is inlined and the web component comes from a pinned CDN build. */
export function formatHtml(json: MteReport): string {
  // `<` keeps `</script>` inside sources from terminating the inline script.
  const data = JSON.stringify(json).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mutator report</title>
<script src="https://www.unpkg.com/mutation-testing-elements@${MTE_VERSION}/dist/mutation-test-elements.js"></script>
</head>
<body>
<mutation-test-report-app title-postfix="mutator">
  Your browser doesn't support custom elements. Please use a modern browser.
</mutation-test-report-app>
<script>
  const app = document.querySelector('mutation-test-report-app');
  app.report = ${data};
  function updateTheme() { document.body.style.backgroundColor = app.themeBackgroundColor; }
  app.addEventListener('theme-changed', updateTheme);
  updateTheme();
</script>
</body>
</html>
`;
}
