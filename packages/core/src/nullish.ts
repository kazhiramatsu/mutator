import { type Node, unwrap } from './ast.ts';
import { defineMutator, definePlugin } from './plugin.ts';
import type { MutatorDefinition, MutatorPlugin } from './types.ts';

export interface NullishMutationOptions {
  /** Treat a falsy override like a missing value: `value ?? fallback` → `value || fallback`. */
  logicalOr?: boolean;
  /** Ignore an override entirely: `value ?? fallback` → `fallback`. */
  alwaysFallback?: boolean;
  /** Omit OR edits for 0, 0n, false and empty string defaults in single-type domains. */
  skipFalsyDefaults?: boolean;
}

function falsyDefault(node: Node): boolean {
  const n = unwrap(node);
  return n.type === 'Literal' && (n.value === 0 || n.value === 0n || n.value === false || n.value === '');
}

/** Opt-in mutations for nullish defaults. Each rule can be excluded by name. */
export function nullishMutations(options: NullishMutationOptions): MutatorPlugin {
  const mutators: MutatorDefinition[] = [];
  const skipFalsy = options.skipFalsyDefaults ?? false;
  if (options.logicalOr) mutators.push(defineMutator({
    name: 'NullishToOr',
    cacheKey: String(skipFalsy),
    visit(node, ctx) {
      if (node.type !== 'LogicalExpression' || node.operator !== '??') return;
      if (skipFalsy && falsyDefault(node.right)) return;
      // An unparenthesized ?? beside || is invalid, on either side of the edit.
      const operand = (n: Node) => n.type === 'LogicalExpression' ? `(${ctx.text(n)})` : ctx.text(n);
      return [{ replacement: `(${operand(node.left)} || ${operand(node.right)})` }];
    },
  }));
  if (options.alwaysFallback) mutators.push(defineMutator({
    name: 'AlwaysFallback',
    visit(node, ctx) {
      if (node.type !== 'LogicalExpression' || node.operator !== '??') return;
      return [{ replacement: `(${ctx.text(node.right)})` }];
    },
  }));
  return definePlugin({ name: 'nullish', mutators });
}
