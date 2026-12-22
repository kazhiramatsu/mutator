import vm from 'node:vm';
import { describe, expect, test } from 'vitest';
import { applyMutant, instrument, nullishMutations, type NullishMutationOptions } from '../src/index.ts';
import { parseSource } from '../src/parse.ts';

const both = { logicalOr: true, alwaysFallback: true };
const custom = (source: string, options: NullishMutationOptions = both) => {
  const mutators = nullishMutations(options).mutators ?? [];
  const { mutants } = instrument('defaults.ts', source, { mutators });
  return mutants.filter((m) => mutators.some((rule) => rule.name === m.mutator));
};

describe('opt-in nullish mutations', () => {
  const source = 'const cap = options.capMs ?? 5000;';
  test('each replacement can be enabled independently', () => {
    expect(custom(source, {})).toEqual([]);
    expect(custom(source, { logicalOr: true })).toMatchObject([{ mutator: 'NullishToOr', replacement: '(options.capMs || 5000)' }]);
    expect(custom(source, { alwaysFallback: true })).toMatchObject([{ mutator: 'AlwaysFallback', replacement: '(5000)' }]);
    expect(custom('const a = b || c && d;')).toEqual([]);
  });

  test('distinguishes falsy overrides from an ignored override at runtime', () => {
    const src = `function read(value) { return value ?? 'default'; }
      [read(0), read(false), read(''), read('chosen'), read(null), read(undefined)];`;
    const { code, mutants } = instrument('defaults.js', src, { mutators: nullishMutations(both).mutators ?? [] });
    const run = (name: string | null) => {
      const active = name && mutants.find((m) => m.mutator === name)!.key;
      const context = vm.createContext({ __mutator__: { active, collect: false, hits: 0, hitLimit: 100 } });
      return vm.runInContext(code, context);
    };
    expect(run(null)).toEqual([0, false, '', 'chosen', 'default', 'default']);
    expect(run('NullishToOr')).toEqual(['default', 'default', 'default', 'chosen', 'default', 'default']);
    expect(run('AlwaysFallback')).toEqual(Array(6).fill('default'));
  });

  test('keeps chained defaults grouped in standalone mutants and instrumented code', () => {
    const src = 'function f(a, b, c) { return(a) ?? b ?? (c || 2); }';
    const edits = custom(src);
    expect(edits).toHaveLength(4);
    expect(edits.map((m) => m.replacement)).toContain('(((a) ?? b) || (c || 2))');
    for (const edit of edits) {
      expect(edit.ignored).toBeUndefined();
      const mutated = applyMutant(src, edit);
      expect(mutated).toContain('return(');
      expect(parseSource('defaults.ts', mutated).errors).toEqual([]);
    }
  });

  test('can omit likely equivalent OR edits while keeping ignored overrides', () => {
    const src = "const defaults = [n ?? (0), b ?? false, s ?? '', big ?? 0n, x ?? 1];";
    const filtered = custom(src, { ...both, skipFalsyDefaults: true });
    expect(filtered.filter((m) => m.mutator === 'NullishToOr').map((m) => m.original)).toEqual(['x ?? 1']);
    expect(filtered.filter((m) => m.mutator === 'AlwaysFallback')).toHaveLength(5);
    expect(custom(src, { logicalOr: true })).toHaveLength(5);
  });
});
