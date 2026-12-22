import { type Frame, type Node, isDirective, isFunction, isSuperCall, isSuperConstructor, outermost, unwrap } from './ast.ts';
import { regexMutations } from './regex.ts';
import { MINIMAL, equivalentUnderBound, isRelational } from './relational.ts';
import type { MutatorName, Range, SkipCategory } from './types.ts';

export interface Candidate {
  mutator: MutatorName;
  range: Range;
  replacement: string;
  /** Node from which the placement search starts. */
  anchor: Frame;
  /** A rule removes this candidate before it becomes a mutant (recorded in `skipped`). */
  skip?: { rule: string; category: SkipCategory; heuristic?: true };
}

export interface MutatorContext {
  source: string;
  slice(node: Node | Range): string;
  /** Relational operators get the subsumption-minimal set (see relational.ts). */
  minimalRelational?: boolean;
  /** Skip mutants that likely hang a loop. */
  skipHangs?: boolean;
  loopStepHelpers?: ReadonlyMap<Node, Node>;
}

const likelyHang = (candidate: Candidate, rule: 'loop-advance' | 'loop-body' | 'loop-step'): Candidate => ({ ...candidate, skip: { rule, category: 'timeout', heuristic: true } });

/** Whether `frame` lies in the update of a `for` header (at any depth, but not inside a function there). */
function inLoopUpdate(frame: Frame): boolean {
  for (let f = frame; f.parent; f = f.parent) {
    const parent = f.parent.node;
    if (parent.type === 'ForStatement') return f.key === 'update';
    if (isFunction(parent) || parent.type.endsWith('Statement') || parent.type.endsWith('Declaration')) return false;
  }
  return false;
}

/** A loop body that is the only place its loop advances: a while / do-while body, or a for without an update. */
const advancingBody = (frame: Frame): boolean => {
  const loop = frame.parent?.node;
  if (frame.key !== 'body' || !loop) return false;
  return loop.type === 'WhileStatement' || loop.type === 'DoWhileStatement' || (loop.type === 'ForStatement' && loop.update == null);
};

/** A replacement of comparison `node` that a syntactic lower bound proves equivalent is skipped. */
const bounded = (candidate: Candidate, node: Node, to: string): Candidate =>
  equivalentUnderBound(node, to) ? { ...candidate, skip: { rule: 'lower-bound', category: 'equivalent', heuristic: true } } : candidate;

const minimalComparison = (node: Node, ctx: MutatorContext): node is Node & { operator: '<' | '<=' | '>' | '>=' } =>
  ctx.minimalRelational === true && node.type === 'BinaryExpression' && isRelational(node.operator);

type Mutator = (frame: Frame, ctx: MutatorContext) => Candidate[];

/** Own-property lookup so names like `toString` never hit Object.prototype. */
const lookup = <T>(table: Record<string, T>, key: string): T | undefined => (Object.hasOwn(table, key) ? table[key] : undefined);

const whole = (frame: Frame, mutator: MutatorName, replacement: string): Candidate => ({
  mutator,
  range: { start: frame.node.start, end: frame.node.end },
  replacement,
  anchor: frame,
});

/**
 * Whether `after` (the code right after `before`) would read as one token with it, or start a
 * comment, when nothing separates them: `o+-1` -> `o--1`, `a` times a regex literal -> `a//x/`,
 * `a>!--b` -> `a<!--b` (an HTML-like comment in scripts).
 */
const joins = (before: string | undefined, after: string) =>
  (before === '+' && after.startsWith('+')) || (before === '-' && after.startsWith('-')) ||
  (before === '/' && (after.startsWith('/') || after.startsWith('*'))) || (before === '<' && after.startsWith('!--'));

/**
 * Replace the operator token between `left` and `right`: the token itself, not a match inside a
 * comment, with a space on a side where the new operator would join the code next to it.
 */
function swapOperator(frame: Frame, ctx: MutatorContext, mutator: MutatorName, from: string, to: string, logical = false): Candidate {
  const { node } = frame;
  // `??` cannot be mixed with `&&` / `||` without parentheses, so logical operands are wrapped.
  const operand = (n: Node) => (logical && n.type === 'LogicalExpression' ? `(${ctx.slice(n)})` : ctx.slice(n));
  const at = nextToken(ctx.source, node.left.end, from);
  const end = at + from.length;
  const gap = at < 0 || end > node.right.start
    ? ctx.slice({ start: node.left.end, end: node.right.start }).replace(from, to)
    : ctx.slice({ start: node.left.end, end: at }) +
      (joins(ctx.source[at - 1], to) ? ' ' : '') + to + (joins(to.at(-1), ctx.source.slice(end, end + 3)) ? ' ' : '') +
      ctx.slice({ start: end, end: node.right.start });
  const text = ctx.slice({ start: node.start, end: node.left.start }) + operand(node.left) + gap + operand(node.right) + ctx.slice({ start: node.right.end, end: node.end });
  return whole(frame, mutator, logical ? `(${text})` : text);
}

const isStringy = (node: Node): boolean => {
  const n = unwrap(node);
  return (n.type === 'Literal' && typeof n.value === 'string') || n.type === 'TemplateLiteral';
};

const ARITHMETIC: Record<string, string> = { '+': '-', '-': '+', '*': '/', '/': '*', '%': '*' };

const arithmeticOperator: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'BinaryExpression') return [];
  const to = lookup(ARITHMETIC, node.operator);
  if (!to) return [];
  if (node.operator === '+') {
    const leftmost = unwrap(node.left).type === 'BinaryExpression' ? unwrap(node.left).right : node.left;
    if (isStringy(node.right) || isStringy(node.left) || isStringy(leftmost)) return [];
  }
  return [swapOperator(frame, ctx, 'ArithmeticOperator', node.operator, to)];
};

const EQUALITY: Record<string, string[]> = {
  '<': ['<=', '>='],
  '<=': ['<', '>'],
  '>': ['>=', '<='],
  '>=': ['>', '<'],
  '==': ['!='],
  '!=': ['=='],
  '===': ['!=='],
  '!==': ['==='],
};

const equalityOperator: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'BinaryExpression') return [];
  if (minimalComparison(node, ctx)) {
    return MINIMAL[node.operator].operators.map((to) => bounded(swapOperator(frame, ctx, 'EqualityOperator', node.operator, to), node, to));
  }
  return (lookup(EQUALITY, node.operator) ?? []).map((to) => swapOperator(frame, ctx, 'EqualityOperator', node.operator, to));
};

const LOGICAL: Record<string, string> = { '&&': '||', '||': '&&', '??': '&&' };

const logicalOperator: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'LogicalExpression') return [];
  const to = lookup(LOGICAL, node.operator);
  return to ? [swapOperator(frame, ctx, 'LogicalOperator', node.operator, to, true)] : [];
};

const LOOPS = new Set(['WhileStatement', 'DoWhileStatement', 'ForStatement']);
const CONDITIONS = new Set(['IfStatement', 'ConditionalExpression']);

/** Index of `token` at or after `from`, skipping only whitespace and comments; -1 if something else comes first. */
function nextToken(source: string, from: number, token: string): number {
  let i = from;
  while (i < source.length) {
    // Comments first: the `/` opening one is not a division token.
    if (/\s/.test(source[i]!)) i++;
    else if (source.startsWith('//', i)) {
      const nl = source.slice(i).search(/[\n\r\u2028\u2029]/);
      if (nl < 0) return -1;
      i += nl;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 2;
    } else return source.startsWith(token, i) ? i : -1;
  }
  return -1;
}

/** `for (init; ; update)` -> `for (init;false ; update)`: insert into the empty test slot. */
function emptyForTest(frame: Frame, ctx: MutatorContext): Candidate[] {
  const { node } = frame;
  let from: number;
  if (node.init) {
    from = node.init.end;
  } else {
    const paren = nextToken(ctx.source, node.start + 'for'.length, '(');
    if (paren < 0) return [];
    from = paren + 1;
  }
  const semi = nextToken(ctx.source, from, ';');
  if (semi < 0) return [];
  return [{ mutator: 'ConditionalExpression', range: { start: semi + 1, end: semi + 1 }, replacement: 'false', anchor: frame }];
}

const conditionalExpression: Mutator = (frame, ctx) => {
  const { node, parent } = frame;
  if (!parent) return [];
  if (node.type === 'ForStatement' && node.test == null) return emptyForTest(frame, ctx);
  const isTest = frame.key === 'test';
  if (isTest && LOOPS.has(parent.node.type)) return [whole(frame, 'ConditionalExpression', 'false')];
  if (isTest && CONDITIONS.has(parent.node.type)) {
    if (minimalComparison(node, ctx)) {
      const constant = MINIMAL[node.operator].constant;
      return [bounded(whole(frame, 'ConditionalExpression', constant), node, constant)];
    }
    return [whole(frame, 'ConditionalExpression', 'true'), whole(frame, 'ConditionalExpression', 'false')];
  }
  const comparison = node.type === 'BinaryExpression' && Object.hasOwn(EQUALITY, node.operator);
  const logical = node.type === 'LogicalExpression' && node.operator !== '??';
  if (!comparison && !logical) return [];
  // Inside a test position the parent statement already produced these.
  const position = outermost(frame);
  const outer = position.parent?.node;
  if (position.key === 'test' && outer && (LOOPS.has(outer.type) || CONDITIONS.has(outer.type))) return [];
  // `a || <x>` with x=true / `a && <x>` with x=false collapse to equivalent-ish mutants of the parent.
  const parentOp = outer?.type === 'LogicalExpression' ? outer.operator : undefined;
  const out: Candidate[] = [];
  if (minimalComparison(node, ctx)) {
    const constant = MINIMAL[node.operator].constant;
    if (constant === 'true' ? parentOp !== '||' : parentOp !== '&&') out.push(bounded(whole(frame, 'ConditionalExpression', constant), node, constant));
    return out;
  }
  if (parentOp !== '||') out.push(whole(frame, 'ConditionalExpression', 'true'));
  if (parentOp !== '&&') out.push(whole(frame, 'ConditionalExpression', 'false'));
  return out;
};

const booleanLiteral: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type === 'Literal' && typeof node.value === 'boolean') {
    return [whole(frame, 'BooleanLiteral', node.value ? 'false' : 'true')];
  }
  if (node.type === 'UnaryExpression' && node.operator === '!') {
    return [whole(frame, 'BooleanLiteral', ctx.slice(node.argument))];
  }
  return [];
};

const unaryOperator: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'UnaryExpression') return [];
  const rest = ctx.slice({ start: node.start + 1, end: node.end });
  if (node.operator === '~') return [whole(frame, 'UnaryOperator', rest)];
  const to = node.operator === '+' ? '-' : node.operator === '-' ? '+' : undefined;
  if (!to) return [];
  const sep = /^[+-]/.test(rest) ? ' ' : '';
  return [whole(frame, 'UnaryOperator', `${to}${sep}${rest}`)];
};

const updateOperator: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'UpdateExpression') return [];
  const to = node.operator === '++' ? '--' : '++';
  const candidate = whole(frame, 'UpdateOperator', ctx.slice(node).replace(node.operator, to));
  return [ctx.skipHangs && inLoopUpdate(frame) ? likelyHang(candidate, 'loop-advance') : candidate];
};

const ASSIGNMENT: Record<string, string> = {
  '+=': '-=',
  '-=': '+=',
  '*=': '/=',
  '/=': '*=',
  '%=': '*=',
  '<<=': '>>=',
  '>>=': '<<=',
  '&=': '|=',
  '|=': '&=',
  '&&=': '||=',
  '||=': '&&=',
  '??=': '&&=',
};

const assignmentOperator: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'AssignmentExpression') return [];
  const to = lookup(ASSIGNMENT, node.operator);
  if (!to) return [];
  const logical = node.operator === '&&=' || node.operator === '||=' || node.operator === '??=';
  if (!logical && isStringy(node.right)) return [];
  const candidate = swapOperator(frame, ctx, 'AssignmentOperator', node.operator, to);
  return [ctx.skipHangs && inLoopUpdate(frame) ? likelyHang(candidate, 'loop-advance') : candidate];
};

const PLACEHOLDER = 'Stryker was here!';

const arrayDeclaration: Mutator = (frame) => {
  const { node } = frame;
  if (node.type === 'ArrayExpression') {
    return [whole(frame, 'ArrayDeclaration', node.elements.length ? '[]' : `["${PLACEHOLDER}"]`)];
  }
  if ((node.type === 'NewExpression' || node.type === 'CallExpression') && node.callee.type === 'Identifier' && node.callee.name === 'Array') {
    const prefix = node.type === 'NewExpression' ? 'new ' : '';
    return [whole(frame, 'ArrayDeclaration', node.arguments.length ? `${prefix}Array()` : `${prefix}Array([])`)];
  }
  return [];
};

const objectLiteral: Mutator = (frame) => {
  const { node } = frame;
  return node.type === 'ObjectExpression' && node.properties.length ? [whole(frame, 'ObjectLiteral', '{}')] : [];
};

/** Literals with more entries are left to ArrayDeclaration / ObjectLiteral: n removals of n entries each. */
const MAX_ENTRIES = 16;

/** ArrayElement / ObjectProperty (opt-in): the literal without one entry, for each entry. */
const entryRemoval: Mutator = (frame, ctx) => {
  const { node } = frame;
  const array = node.type === 'ArrayExpression';
  if (!array && node.type !== 'ObjectExpression') return [];
  const entries: (Node | null)[] = array ? node.elements : node.properties;
  if (entries.length > MAX_ENTRIES || entries.some((e) => e == null)) return [];
  const texts = (entries as Node[]).map((e) => ctx.slice(e));
  return texts.map((_, i) => {
    const rest = texts.filter((__, j) => j !== i);
    const text = array ? `[${rest.join(', ')}]` : rest.length ? `{ ${rest.join(', ')} }` : '{}';
    return whole(frame, array ? 'ArrayElement' : 'ObjectProperty', text);
  });
};

function stringLiteralExcluded(frame: Frame): boolean {
  const parent = frame.parent?.node;
  if (!parent) return true;
  switch (parent.type) {
    case 'ImportDeclaration':
    case 'ExportNamedDeclaration':
    case 'ExportAllDeclaration':
    case 'ImportExpression':
    case 'JSXAttribute':
    case 'ImportAttribute':
      return true;
    case 'Property':
    case 'PropertyDefinition':
    case 'MethodDefinition':
    case 'AccessorProperty':
      return frame.key === 'key' && !parent.computed;
    case 'CallExpression': {
      const callee = parent.callee;
      return callee.type === 'Identifier' && (callee.name === 'require' || callee.name === 'Symbol');
    }
    case 'TaggedTemplateExpression':
      return true;
    default:
      return false;
  }
}

const stringLiteral: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type === 'Literal' && typeof node.value === 'string') {
    if (stringLiteralExcluded(frame)) return [];
    const quote = ctx.source[node.start] === "'" ? "'" : '"';
    return [whole(frame, 'StringLiteral', node.value.length ? `${quote}${quote}` : `${quote}${PLACEHOLDER}${quote}`)];
  }
  if (node.type === 'TemplateLiteral') {
    if (stringLiteralExcluded(frame)) return [];
    const empty = node.expressions.length === 0 && node.quasis.every((q: Node) => q.value.raw === '');
    return [whole(frame, 'StringLiteral', empty ? `\`${PLACEHOLDER}\`` : '``')];
  }
  return [];
};

const blockStatement: Mutator = (frame, ctx) => {
  const { node, parent } = frame;
  if (node.type !== 'BlockStatement' || node.body.length === 0) return [];
  // Constructors calling super(): emptying them breaks derived classes before any test runs.
  if (parent && isFunction(parent.node) && isSuperConstructor(parent, node)) {
    return [];
  }
  const candidate = whole(frame, 'BlockStatement', '{}');
  return [ctx.skipHangs && advancingBody(frame) ? likelyHang(candidate, 'loop-body') : candidate];
};

const arrowFunction: Mutator = (frame) => {
  const { node } = frame;
  if (node.type !== 'ArrowFunctionExpression' || !node.expression) return [];
  const body = unwrap(node.body);
  if (body.type === 'Identifier' && body.name === 'undefined') return [];
  const bodyFrame = { node: node.body, parent: frame, key: 'body', index: undefined };
  return [{ mutator: 'ArrowFunction', range: { start: node.body.start, end: node.body.end }, replacement: 'undefined', anchor: bodyFrame }];
};

const METHOD_REMOVALS = new Set(['charAt', 'filter', 'reverse', 'slice', 'sort', 'substr', 'substring', 'trim']);
const METHOD_SWAPS: Record<string, string> = {
  endsWith: 'startsWith',
  startsWith: 'endsWith',
  every: 'some',
  some: 'every',
  toLocaleLowerCase: 'toLocaleUpperCase',
  toLocaleUpperCase: 'toLocaleLowerCase',
  toLowerCase: 'toUpperCase',
  toUpperCase: 'toLowerCase',
  trimEnd: 'trimStart',
  trimStart: 'trimEnd',
  min: 'max',
  max: 'min',
  padStart: 'padEnd',
  padEnd: 'padStart',
};

const methodExpression: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'CallExpression' || node.callee.type !== 'MemberExpression' || node.callee.computed) return [];
  const { object, property } = node.callee;
  if (property.type !== 'Identifier') return [];
  const name: string = property.name;
  if (METHOD_REMOVALS.has(name)) return [whole(frame, 'MethodExpression', ctx.slice(object))];
  const swap = lookup(METHOD_SWAPS, name);
  if (swap) return [{ mutator: 'MethodExpression', range: { start: property.start, end: property.end }, replacement: swap, anchor: frame }];
  return [];
};

const optionalChaining: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (!node.optional) return [];
  let from: number;
  if (node.type === 'MemberExpression') from = node.object.end;
  else if (node.type === 'CallExpression') from = node.callee.end;
  else return [];
  const token = nextToken(ctx.source, from, '?.');
  if (token < 0) return [];
  const keepDot = node.type === 'MemberExpression' && !node.computed;
  // `1?.x` -> `1 .x`: a dot right after an integer literal would read as its decimal point.
  const afterInteger = keepDot && token === from && node.object.type === 'Literal' && /^\d[\d_]*$/.test(ctx.slice(node.object));
  return [{ mutator: 'OptionalChaining', range: { start: token, end: token + 2 }, replacement: keepDot ? (afterInteger ? ' .' : '.') : '', anchor: frame }];
};

/**
 * `call();` -> `;`. Stryker's "empty expression statement". `throw` statements are deliberately
 * not mutated: removing a throw mostly duplicates the guarding ConditionalExpression mutants.
 * The instrumenter drops these when another mutant lies inside the statement (redundancy filter).
 */
const callExpression: Mutator = (frame) => {
  const { node } = frame;
  if (node.type !== 'ExpressionStatement' || isDirective(node)) return [];
  let expr = unwrap(node.expression);
  if (expr.type === 'ChainExpression') expr = expr.expression;
  if (expr.type !== 'CallExpression' || isSuperCall(expr)) return [];
  return [whole(frame, 'CallExpression', ';')];
};

/**
 * Whether `pattern` can match at most once in a string: anchored at the start or the end, without
 * the `m` flag and without a top-level alternative (`/^-+|-+$/` matches at both ends).
 */
function singleMatch(pattern: string, flags: string): boolean {
  if (flags.includes('m')) return false;
  let depth = 0;
  let inClass = false;
  // Assertions (\b, \B, lookarounds) outside a character class: they can allow an empty match
  // in context that '' alone does not show. Inside a class `[\b]` is a backspace, not an assertion.
  let assertion = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      if (!inClass && (pattern[i + 1] === 'b' || pattern[i + 1] === 'B')) assertion = true;
      i++;
      continue;
    }
    if (inClass) { if (c === ']') inClass = false; continue; }
    if (c === '[') inClass = true;
    else if (c === '(') {
      depth++;
      if (/^\(\?<?[=!]/.test(pattern.slice(i, i + 4))) assertion = true;
    } else if (c === ')') depth--;
    else if (c === '|' && depth === 0) return false;
  }
  // `^` without `m` matches at index 0 only. An end `$` must not be escaped (an odd number of
  // backslashes before it escapes it), and the pattern must not match empty: `/a*$/g` matches
  // the trailing run and then the empty string at the end.
  if (pattern.startsWith('^')) return true;
  const trailing = /(\\*)\$$/.exec(pattern);
  if (trailing === null || trailing[1]!.length % 2 !== 0 || assertion) return false;
  try {
    return !new RegExp(pattern, flags.replace('g', '')).test('');
  } catch {
    return false;
  }
}

/** RegexFlag: a regex literal without one of its flags, when still valid. */
const regexFlag: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'Literal' || !node.regex) return [];
  const raw = ctx.slice(node);
  const slash = raw.lastIndexOf('/');
  const pattern = raw.slice(1, slash);
  const flags = raw.slice(slash + 1);
  return [...flags].flatMap((_, i) => {
    const rest = flags.slice(0, i) + flags.slice(i + 1);
    try {
      new RegExp(pattern, rest);
    } catch {
      return [];
    }
    const candidate = whole(frame, 'RegexFlag', `/${pattern}/${rest}`);
    // Without `g`, replace and split still see the one match there can be.
    return [flags[i] === 'g' && singleMatch(pattern, flags) ? { ...candidate, skip: { rule: 'single-match', category: 'equivalent' as const, heuristic: true as const } } : candidate];
  });
};

const regex: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type === 'Literal' && node.regex) {
    const raw = ctx.slice(node);
    const slash = raw.lastIndexOf('/');
    const flags = raw.slice(slash + 1);
    return regexMutations(raw.slice(1, slash), flags)
      .filter((p) => p !== '')
      .map((p) => whole(frame, 'Regex', `/${p}/${flags}`));
  }
  if ((node.type === 'NewExpression' || node.type === 'CallExpression') && node.callee.type === 'Identifier' && node.callee.name === 'RegExp') {
    const [arg, flagsArg] = node.arguments as Node[];
    if (!arg || arg.type !== 'Literal' || typeof arg.value !== 'string') return [];
    // Unknown flags: keep only patterns valid both with and without unicode mode.
    const flagSets = flagsArg === undefined ? [''] : flagsArg.type === 'Literal' && typeof flagsArg.value === 'string' ? [flagsArg.value] : ['', 'u'];
    const [first = '', ...rest] = flagSets;
    const patterns = regexMutations(arg.value, first).filter((p) => rest.every((f) => regexMutations(arg.value, f).includes(p)));
    const anchor: Frame = { node: arg, parent: frame, key: 'arguments', index: 0 };
    return patterns.map((p) => ({ mutator: 'Regex', range: { start: arg.start, end: arg.end }, replacement: JSON.stringify(p), anchor }));
  }
  return [];
};

// ---- FnValue (cargo-mutants): replace a function body by a value of its declared return type ----

const ARRAY_TYPES = new Set(['Array', 'ReadonlyArray']);

/** JS expressions inhabiting a TS type, derived syntactically. Unknown types yield nothing. */
function typeValues(type: Node, ctx: MutatorContext): string[] {
  switch (type.type) {
    case 'TSParenthesizedType':
      return typeValues(type.typeAnnotation, ctx);
    case 'TSBooleanKeyword':
      return ['true', 'false'];
    case 'TSTypePredicate':
      return type.asserts ? [] : ['true', 'false'];
    case 'TSNumberKeyword':
      return ['0', '1', '-1'];
    case 'TSStringKeyword':
      return ['""', '"xyzzy"'];
    case 'TSBigIntKeyword':
      return ['0n', '1n'];
    case 'TSNullKeyword':
      return ['null'];
    case 'TSUndefinedKeyword':
    case 'TSVoidKeyword':
      return ['undefined'];
    case 'TSArrayType':
      return ['[]'];
    case 'TSTypeOperator':
      return type.operator === 'readonly' && type.typeAnnotation.type === 'TSArrayType' ? ['[]'] : [];
    case 'TSTypeReference':
      return type.typeName.type === 'Identifier' && ARRAY_TYPES.has(type.typeName.name) ? ['[]'] : [];
    case 'TSLiteralType': {
      const lit = type.literal;
      if (lit.type === 'Literal') return [typeof lit.value === 'string' ? JSON.stringify(lit.value) : ctx.slice(lit)];
      if (lit.type === 'UnaryExpression') return [ctx.slice(lit)];
      if (lit.type === 'TemplateLiteral' && lit.expressions.length === 0) return [JSON.stringify(lit.quasis[0]?.value.cooked ?? '')];
      return [];
    }
    case 'TSUnionType':
      return [...new Set((type.types as Node[]).flatMap((t) => typeValues(t, ctx)))];
    default:
      return [];
  }
}

function promiseArgument(type: Node): Node | undefined {
  if (type.type === 'TSParenthesizedType') return promiseArgument(type.typeAnnotation);
  if (type.type !== 'TSTypeReference' || type.typeName.type !== 'Identifier' || type.typeName.name !== 'Promise') return undefined;
  return type.typeArguments?.params?.[0];
}

function sameValue(expr: Node, value: string, ctx: MutatorContext): boolean {
  const n = unwrap(expr);
  if (n.type === 'Literal' && typeof n.value === 'string') return JSON.stringify(n.value) === value;
  return ctx.slice(n).replace(/\s+/g, '') === value.replace(/\s+/g, '');
}

const ACCESSOR_KINDS = new Set(['constructor', 'get', 'set']);

const fnValue: Mutator = (frame, ctx) => {
  const { node, parent } = frame;
  if (!isFunction(node) || !node.returnType || !node.body || node.generator) return [];
  const owner = parent?.node;
  if (owner && (owner.type === 'MethodDefinition' || owner.type === 'Property') && ACCESSOR_KINDS.has(owner.kind)) return [];
  const type: Node = node.returnType.typeAnnotation;
  const promised = promiseArgument(type);
  let values: string[];
  if (node.async) {
    if (!promised) return [];
    values = typeValues(promised, ctx);
  } else if (promised) {
    values = typeValues(promised, ctx).map((v) => `Promise.resolve(${v})`);
  } else {
    values = typeValues(type, ctx);
  }
  const body: Node = node.body;
  const anchor: Frame = { node: body, parent: frame, key: 'body', index: undefined };
  const range = { start: body.start, end: body.end };
  const block = body.type === 'BlockStatement';
  const original = !block ? body : body.body.length === 1 && body.body[0].type === 'ReturnStatement' ? body.body[0].argument : undefined;
  return values
    // `{ return undefined; }` behaves like BlockStatement's `{}`.
    .filter((v) => !(block && v === 'undefined') && !(original && sameValue(original, v, ctx)))
    .map((v) => {
      const candidate: Candidate = { mutator: 'FnValue', range, replacement: block ? `{ return ${v}; }` : v, anchor };
      return (v === '0' || v === '-1') && ctx.loopStepHelpers?.has(node) ? likelyHang(candidate, 'loop-step') : candidate;
    });
};

// ---- MissingAwait (opt-in): `await p` -> `p` ----

/** Whether `frame` (an await) is the value a function returns: `return await p`, `async () => await p`. */
function returned(frame: Frame): Frame | undefined {
  let f = frame;
  while (f.parent && f.parent.node.type === 'ParenthesizedExpression') f = f.parent;
  const parent = f.parent?.node;
  if (parent?.type === 'ReturnStatement' && f.key === 'argument') return f.parent;
  if (parent?.type === 'ArrowFunctionExpression' && f.key === 'body') return f;
  return undefined;
}

/**
 * Whether a `return` there is guarded: inside a `try` block (a rejection after the return would
 * skip the handler), or a `catch` with a `finally` (which would run before the promise settles).
 */
function guarded(frame: Frame): boolean {
  for (let f: Frame | undefined = frame; f?.parent; f = f.parent) {
    if (isFunction(f.node)) return false;
    const parent = f.parent.node;
    if (parent.type === 'TryStatement' && (f.key === 'block' || (f.key === 'handler' && parent.finalizer))) return true;
  }
  return false;
}

const missingAwait: Mutator = (frame, ctx) => {
  const { node } = frame;
  if (node.type !== 'AwaitExpression') return [];
  const candidate = whole(frame, 'MissingAwait', ctx.slice(node.argument));
  // Awaiting any value yields a tick and may call a `then`, so no operand makes the await
  // removable. `return await p` outside a guard only resolves the caller's promise a tick later.
  const at = returned(frame);
  if (at && !guarded(at)) return [{ ...candidate, skip: { rule: 'awaited-by-caller', category: 'equivalent', heuristic: true } }];
  return [candidate];
};

/** Mutators that run only when named in `enabledMutators`. */
export const OPT_IN_MUTATORS: ReadonlySet<MutatorName> = new Set(['ArrayElement', 'ObjectProperty']);

export const mutators: readonly Mutator[] = [
  arithmeticOperator,
  arrayDeclaration,
  arrowFunction,
  assignmentOperator,
  blockStatement,
  booleanLiteral,
  callExpression,
  conditionalExpression,
  equalityOperator,
  logicalOperator,
  methodExpression,
  objectLiteral,
  optionalChaining,
  regex,
  stringLiteral,
  unaryOperator,
  updateOperator,
  missingAwait,
  entryRemoval,
  regexFlag,
  // Last: on an identical edit the established mutator keeps the name.
  fnValue,
];
