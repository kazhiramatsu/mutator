// Emission: wraps placed nodes in mutant switches with coverage and weak-mutation probes.
import type MagicString from 'magic-string';
import { type Frame, type Node, isDirective, isFunction, outermost, walk } from './ast.ts';
import type { Placement } from './placement.ts';
import { RUNTIME_ACTIVE, RUNTIME_COLLECT, RUNTIME_COV, RUNTIME_HIT, RUNTIME_WEAK } from './runtime.ts';
import type { Mutant } from './types.ts';

/**
 * A mutant in the helper runs once, even when its result stalls a loop. Count
 * nonpositive updates toward that mutant's hit limit. A smaller positive step
 * can legitimately require many more iterations than the original.
 */
export function emitStepGuards(s: MagicString, source: string, helpers: ReadonlyMap<Node, Node>, mutants: readonly Mutant[]): void {
  const guards = new Map<Node, string[]>();
  const byScope = new Map<number, string[]>();
  for (const [fn, step] of helpers) {
    const active: string[] = [];
    guards.set(step, active);
    // A callback computing the step has its own scope. Helpers are disjoint
    // module-level functions, so each scope contributes to at most one guard.
    walk(fn, ({ node }) => {
      if (isFunction(node)) byScope.set(node.start, active);
    });
  }
  for (const m of mutants) {
    if (!m.ignored) byScope.get(m.scope.range.start)?.push(`${RUNTIME_ACTIVE} === ${JSON.stringify(m.key)}`);
  }
  for (const [step, active] of guards) {
    if (!active.length) continue;
    // The update is exactly `x += step` and step is a const identifier. A comma
    // expression here also runs on continue, without evaluating the helper twice.
    const name = source.slice(step.start, step.end);
    s.prependLeft(step.end, `, typeof ${name} === "number" && ${name} <= 0 && (${active.join(' || ')}) && ${RUNTIME_HIT}()`);
  }
}

export function emitPlacement(s: MagicString, source: string, { frame, kind, mutants }: Placement, placements: ReadonlyMap<Node, Placement>, indexOf: ReadonlyMap<string, number>, weakProbes: boolean): void {
  const node = frame.node;
  const mutated = (m: Mutant) => source.slice(node.start, m.range.start) + m.replacement + source.slice(m.range.end, node.end);
  const act = (m: Mutant) => `${RUNTIME_ACTIVE} === ${JSON.stringify(m.key)} && ${RUNTIME_HIT}()`;
  const weak = weakProbes && kind === 'expression' ? weakChecks(frame, source, mutants, mutated, indexOf) : [];
  const cov = `${RUNTIME_COLLECT} && (${[`${RUNTIME_COV}(${mutants.map((m) => indexOf.get(m.key)).join(', ')})`, ...weak].join(', ')})`;
  let prefix: string;
  let suffix: string;
  switch (kind) {
    case 'expression':
      prefix = `(${mutants.map((m) => `${act(m)} ? (${keepRegexOffParen(mutated(m), addedParens(m, source, node))}) : `).join('')}(${cov}, (${HTML_COMMENT_REGEX.test(source.slice(node.start, node.end)) ? '0, ' : ''}`;
      suffix = ')))';
      if (needsAsiGuard(frame, placements)) prefix = `;${prefix}`;
      break;
    case 'statement':
      prefix = `{${mutants.map((m, i) => `${i ? 'else ' : ''}if (${act(m)}) {${mutated(m)}} `).join('')}else {${cov}; `;
      suffix = '}}';
      break;
    case 'body': {
      // A directive may end without `;`; the next one, or the first `if`, must not continue it.
      const directives = node.body
        .filter(isDirective)
        .map((st: Node) => source.slice(st.start, st.end).replace(/;?$/, ';'))
        .join(' ');
      prefix = `{${directives}${mutants.map((m, i) => `${i ? 'else ' : ''}if (${act(m)}) ${mutated(m)} `).join('')}else {${cov}; `;
      suffix = '}}';
      break;
    }
  }
  s.appendRight(node.start, prefix);
  s.prependLeft(node.end, suffix);
}

/**
 * oxc < 0.159 (used by Vite <= 8.3 through Rolldown 1.2) misreads a regex literal right after a `(` in an
 * ES module as an HTML comment when its body opens with `<!--`, optionally after `=` and whitespace: the
 * arrow lookahead lexes the regex as `/` or `/=` and skips the rest as trivia (oxc-project/oxc#28158).
 * A `0, ` in front of the regex keeps it off the `(` without changing the value. Drop this once those
 * versions are no longer supported.
 */
const HTML_COMMENT_REGEX = /^\/=?\s*<!--/;
const leadingParens = (code: string) => code.length - code.replace(/^\(+/, '').length;

/**
 * Parentheses a mutator put in front of the source. Only LogicalOperator does: it wraps its replacement
 * and logical operands. They enclose whole logical expressions, so a `0, ` inside them cannot change a
 * `this` binding, unlike inside parentheses from the source: `(/re/.test)(s)`. A mutant that only drops
 * a prefix (`!(/re/.test)(s)` -> `(/re/.test)(s)`) starts with source parentheses, which do not count.
 */
function addedParens(m: Pick<Mutant, 'mutator' | 'range' | 'replacement'>, source: string, node: Node): number {
  if (m.mutator !== 'LogicalOperator' || m.range.start !== node.start) return 0;
  return Math.max(0, leadingParens(m.replacement) - leadingParens(source.slice(m.range.start, m.range.end)));
}

/**
 * A mutant of an expression placement whose mutated code starts with source parentheses followed by a
 * `<!--` regex, where the source does not: `!(/<!--/.test)(s)` -> `(/<!--/.test)(s)`. The old parser
 * rejects the wrapper around it, and a `0, ` inside source parentheses can drop a receiver, so there is
 * no way to emit it. A source that starts this way itself is left alone: plain Vitest fails on it too.
 * Comments between the parentheses and the regex do not change that.
 */
export function startsWithSourceParenRegex(source: string, node: Node, m: Pick<Mutant, 'mutator' | 'range' | 'replacement'>): boolean {
  const afterParens = (code: string) => (/^\(/.test(code) ? HTML_COMMENT_REGEX.test(code.replace(/^(?:[(\s]|\/\*[^]*?\*\/|\/\/[^\n\r\u2028\u2029]*)+/, '')) : false);
  const mutated = source.slice(node.start, m.range.start) + m.replacement + source.slice(m.range.end, node.end);
  return afterParens(mutated.slice(addedParens(m, source, node))) && !afterParens(source.slice(node.start, node.end));
}

/** Inserts `0, ` after the first `skip` characters of `code` when a `<!--` regex follows them. */
function keepRegexOffParen(code: string, skip: number): string {
  return HTML_COMMENT_REGEX.test(code.slice(skip)) ? `${code.slice(0, skip)}0, ${code.slice(skip)}` : code;
}

const WEAK_MUTATORS = new Set(['EqualityOperator', 'ArithmeticOperator', 'ConditionalExpression']);
const WEAK_OPERATORS = new Set(['<', '<=', '>', '>=', '==', '!=', '===', '!==', '+', '-', '*', '/', '%']);

/** Expressions that can be evaluated again without any observable effect. */
function isPure(node: Node): boolean {
  switch (node.type) {
    case 'Identifier':
    case 'ThisExpression':
      return true;
    case 'Literal':
      return !node.regex; // a regex literal is a new object on every evaluation
    case 'ParenthesizedExpression':
      return isPure(node.expression);
    case 'UnaryExpression':
      return ['-', '+', '!', '~', 'typeof'].includes(node.operator) && isPure(node.argument);
    case 'TemplateLiteral':
      return node.expressions.length === 0;
    case 'MemberExpression':
      // `.length` of a binding: strings and arrays, no getters in practice.
      return !node.computed && node.property.name === 'length' && node.object.type === 'Identifier';
    default:
      return false;
  }
}

/**
 * Weak-mutation probes for mutants that replace the whole placed expression and
 * whose original and mutated forms can both be re-evaluated without side effects.
 * Only runs in dry runs (behind the collect flag). Both forms are evaluated in
 * place: being side-effect free, the only possible exception (TDZ, `.length` of
 * null) is the one the original expression throws right after anyway.
 */
function weakChecks(frame: Frame, source: string, mutants: readonly Mutant[], mutated: (m: Mutant) => string, indexOf: ReadonlyMap<string, number>): string[] {
  const node = frame.node;
  const inner = unwrapParens(node);
  const pure = (inner.type === 'BinaryExpression' && WEAK_OPERATORS.has(inner.operator) && isPure(inner.left) && isPure(inner.right)) || isPure(inner);
  if (!pure) return [];
  const testPosition = isTestPosition(frame);
  const wrap = (code: string) => (testPosition ? `!!(${code})` : `(${code})`);
  const original = source.slice(node.start, node.end);
  const args: string[] = [];
  for (const m of mutants) {
    if (!WEAK_MUTATORS.has(m.mutator) || m.range.start !== node.start || m.range.end !== node.end) continue;
    // `a * b` -> `a / b` can throw where the original does not (BigInt division by zero);
    // every other swap keeps the operand types, so it throws only when the original does.
    if (m.mutator === 'ArithmeticOperator' && inner.type === 'BinaryExpression' && inner.operator === '*') continue;
    m.weak = true;
    args.push(`${indexOf.get(m.key)}, ${wrap(mutated(m))}`);
  }
  // One call per evaluation: the original value, then (mutant index, mutated value) pairs.
  return args.length ? [`${RUNTIME_WEAK}(${wrap(original)}, ${args.join(', ')})`] : [];
}

// Parentheses only, like isPure: a probe re-evaluates the source text, and TS wrappers are not proven pure here.
function unwrapParens(node: Node): Node {
  return node.type === 'ParenthesizedExpression' ? unwrapParens(node.expression) : node;
}

/** The value is only used for its truthiness (if / loop / ternary test). */
function isTestPosition(frame: Frame): boolean {
  const f = outermost(frame);
  const parent = f.parent?.node;
  return f.key === 'test' && parent !== undefined && ['IfStatement', 'WhileStatement', 'DoWhileStatement', 'ForStatement', 'ConditionalExpression'].includes(parent.type);
}

/** An expression statement in a statement list that would now start with `(` (outermost placement only). */
function needsAsiGuard(frame: Frame, placements: ReadonlyMap<Node, Placement>): boolean {
  const start = frame.node.start;
  for (let f = frame.parent; f && f.node.start === start; f = f.parent) {
    if (placements.has(f.node)) return false;
    if (f.node.type === 'ExpressionStatement') return f.index !== undefined;
    if (f.node.type.endsWith('Statement') || f.node.type.endsWith('Declaration')) return false;
  }
  return false;
}

export function headerInsertion(program: Node, runtimeHeader: string): { at: number; text: string } {
  const directives = (program.body as Node[]).filter(isDirective);
  const last = directives.at(-1);
  if (last) return { at: last.end, text: `\n${runtimeHeader}` };
  if (program.hashbang) return { at: program.hashbang.end, text: `\n${runtimeHeader}` };
  return { at: 0, text: `${runtimeHeader}\n` };
}
