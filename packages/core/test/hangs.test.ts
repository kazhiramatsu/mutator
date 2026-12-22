import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import { describe, expect, test } from 'vitest';
import { instrument } from '../src/instrument.ts';
import { HIT_LIMIT_MESSAGE } from '../src/runtime.ts';

const run = (src: string, skipHangs = true) => {
  const { mutants, skipped } = instrument('a.js', src, skipHangs ? { skipHangs: true } : {});
  const show = (m: { mutator: string; original: string; replacement: string }) => `${m.mutator}: ${m.original.replace(/\s+/g, ' ')} -> ${m.replacement}`;
  return {
    placed: mutants.map(show),
    skipped: skipped.filter((s) => s.category === 'timeout').map((s) => `${show(s)} (${s.rule})`),
  };
};

describe('skipHangs', () => {
  test('off by default', () => {
    expect(run('for (let i = 0; i < n; i++) f(i);', false).skipped).toEqual([]);
  });

  test('reversing a for-loop update is skipped as a likely hang', () => {
    const { placed, skipped } = run('for (let i = 0; i < n; i++) f(i);');
    expect(skipped).toEqual(['UpdateOperator: i++ -> i-- (loop-advance)']);
    expect(placed).not.toContain('UpdateOperator: i++ -> i--');
  });

  test('an assignment update and each update of a sequence count too', () => {
    expect(run('for (let i = 0, j = n; i < j; i += 2, j--) f(i);').skipped).toEqual([
      'AssignmentOperator: i += 2 -> i -= 2 (loop-advance)',
      'UpdateOperator: j-- -> j++ (loop-advance)',
    ]);
  });

  test('an update outside a loop header is kept', () => {
    expect(run('let i = 0; i++; while (i < n) { i++; }').skipped).toEqual(['BlockStatement: { i++; } -> {} (loop-body)']);
  });

  test('emptying a while / do-while body, or a for body without an update, is skipped', () => {
    expect(run('while (a < b) { a++; }').skipped).toEqual(['BlockStatement: { a++; } -> {} (loop-body)']);
    expect(run('do { a++; } while (a < b);').skipped).toEqual(['BlockStatement: { a++; } -> {} (loop-body)']);
    expect(run('for (; a < b; ) { a++; }').skipped).toEqual(['BlockStatement: { a++; } -> {} (loop-body)']);
  });

  test('emptying a for body with an update is kept: the loop still ends', () => {
    expect(run('for (let i = 0; i < n; i++) { f(i); }').placed).toContain('BlockStatement: { f(i); } -> {}');
  });

  test('an update nested anywhere in the for update counts: void i++, void (i += 1)', () => {
    expect(run('for (let i = 0; i < 3; void i++) work();').skipped).toEqual(['UpdateOperator: i++ -> i-- (loop-advance)']);
    expect(run('for (let i = 0; i < 3; void (i += 1)) work();').skipped).toEqual(['AssignmentOperator: i += 1 -> i -= 1 (loop-advance)']);
    // A function inside the update is not the update itself.
    expect(run('for (let i = 0; i < 3; i = next(() => { j++; })) work();').skipped).toEqual([]);
  });
});

describe('computed loop steps', () => {
  const helper = 'function stride(n: number): number { return Math.max(1, Math.floor(n / 10)); }';
  const loop = 'for (let x = 0; x < n; x += step) count++;';
  const source = `${helper}
    export function samples(n: number) {
      const step = stride(n);
      let count = 0;
      ${loop}
      return count;
    }`;
  const steps = (src: string) => instrument('sample.ts', src, { skipHangs: true }).skipped.filter((s) => s.rule === 'loop-step');

  test('only nonpositive constant returns of the step helper are skipped', () => {
    const { skipped, mutants } = instrument('sample.ts', source, { skipHangs: true });
    expect(skipped.map((s) => s.rule)).toEqual(['loop-step', 'loop-step', 'loop-advance']);
    expect(skipped.slice(0, 2).map((s) => s.replacement)).toEqual(['{ return 0; }', '{ return -1; }']);
    expect(mutants.filter((m) => m.mutator === 'FnValue').map((m) => m.replacement)).toEqual(['{ return 1; }']);
    expect(mutants.some((m) => m.mutator === 'MethodExpression' && m.replacement === 'min')).toBe(true);
    expect(instrument('sample.ts', source).mutants.filter((m) => m.mutator === 'FnValue')).toHaveLength(3);
  });

  test('supports a private arrow helper and an inclusive numeric bound', () => {
    const arrow = source.replace(helper, 'const stride = (n: number): number => n + 1;').replace('x < n', 'x <= 5');
    expect(steps(arrow).map((s) => s.replacement)).toEqual(['0', '-1']);
  });

  test.each([
    ['call', 'function tick() { count++; n -= 2; }', 'tick();'],
    ['getter', 'const state = { get tick() { count++; n -= 2; return n; } };', 'state.tick;'],
    ['destructuring', 'const state = { get tick() { count++; n -= 2; return n; } };', '{ const { tick } = state; }'],
  ])('keeps terminating mutants when a %s moves the bound', (_, setup, body) => {
    const src = source.replace('export ', '').replace(loop, `${setup} for (let x = 0; x < n; x += step) ${body}`) + '\nsamples(4);';
    const { code, mutants } = instrument('sample.ts', src, { skipHangs: true });
    const js = stripTypeScriptTypes(code);
    const run = (active: string | null) => vm.runInNewContext(js, { __mutator__: { active, collect: false, hits: 0, hitLimit: 2 } }, { timeout: 300 });
    expect(run(null)).toBe(2);
    expect(run(mutants.find((m) => m.replacement === 'min')!.key)).toBe(2);
    for (const [value, expected] of [[0, 2], [-1, 4]]) {
      const mutant = mutants.find((m) => m.mutator === 'FnValue' && m.replacement === `{ return ${value}; }`);
      expect(mutant).toBeDefined();
      expect(run(mutant!.key)).toBe(expected);
    }
  });

  test.each([
    ['parameter', 'function other(step: number) { return step; }'],
    ['property', 'const options = { step: 1 }; options.step;'],
    ['another initializer', 'function other() { const step = next(); return step; }'],
    ['shadowed helper', 'function other(stride: () => number) { return stride(); }'],
    ['nested binding', 'const other = ({ step }: { step: number }) => step;'],
  ])('ignores an unrelated name (%s)', (_, extra) => {
    expect(steps(source + '\n' + extra).map((s) => s.replacement)).toEqual(['{ return 0; }', '{ return -1; }']);
  });

  test('resolves a captured step to its own block even when declared later', () => {
    const nested = '{ const read = () => step; const step = next(); read(); }';
    expect(steps(source.replace('let count', nested + ' let count'))).toHaveLength(2);
  });

  test('tracks two independent loops with the same step name', () => {
    const other = source.replaceAll('stride', 'otherStride').replace('samples', 'otherSamples');
    expect(steps(source + '\n' + other)).toHaveLength(4);
  });

  test.each([
    ['direct', 'Math.max(1, Math.floor(n / 10))'],
    ['nested', '[n].reduce((_, v) => Math.max(1, Math.floor(v / 10)), 1)'],
  ])('a %s step mutation counts against the hit limit only when it stops progress', (_, expression) => {
    const js = `function stride(n) { return ${expression}; }
      const step = stride(width);
      let count = 0;
      for (let x = 0; x < width; x += step) count++;
      count;`;
    const { code, mutants } = instrument('sample.js', js, { skipHangs: true });
    const min = mutants.find((m) => m.replacement === 'min')!;
    const run = (width: number, active: string | null) => {
      const context = vm.createContext({ width, __mutator__: { active, collect: false, hits: 0, hitLimit: 8 } });
      return vm.runInContext(code, context, { timeout: 300 });
    };
    expect(run(4, null)).toBe(4);
    expect(run(100, min.key)).toBe(100); // Smaller but positive, far above the helper's hit limit.
    expect(run(0, min.key)).toBe(0); // The loop never starts.
    expect(() => run(4, min.key)).toThrow(HIT_LIMIT_MESSAGE);
  });

  test.each([
    ['empty range', 'x < n', 'x < 0'],
    ['self comparison', 'x < n', 'x < x'],
    ['mutable step', 'const step', 'let step'],
    ['descending loop', 'x < n; x += step', 'x > n; x -= step'],
    ['different counter', 'x < n', 'count < n'],
    ['other exit', 'count++;', '{ if (count++ > 5) break; }'],
    ['early return', 'count++;', '{ if (count++ > 5) return count; }'],
    ['progress in body', 'count++;', '{ count++; x++; }'],
    ['moving bound', 'count++;', '{ count++; n -= 2; }'],
    ['redeclared bound', 'count++;', '{ count++; var n = -100; }'],
    ['method call', 'count++;', 'state.tick();'],
    ['guarded step', 'let count', 'if (step <= 0) return 0; let count'],
    ['shorthand property', 'let count', 'const options = { step }; let count'],
    ['computed key', 'let count', 'const options = { [step]: 1 }; let count'],
    ['captured step', 'let count', 'const read = () => step; let count'],
    ['switch guard', 'let count', 'switch (step) { case 0: const step = 9; return step; } let count'],
    ['shared helper', 'return count;', 'return count + stride(1);'],
    ['shared across functions', 'export function samples', 'function other() { return stride(2); } export function samples'],
    ['exported helper', 'function stride', 'export function stride'],
    ['shadowed helper', 'samples(n: number)', 'samples(n: number, stride: (n: number) => number)'],
    ['shadowed step', loop, `{ const step = 1; ${loop} }`],
  ])('keeps the helper mutants (%s)', (_, from, to) => {
    expect(steps(source.replace(from, to))).toEqual([]);
  });
});
