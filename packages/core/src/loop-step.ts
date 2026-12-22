import { type Frame, type Node, bindingNames, isFunction, walk } from './ast.ts';
import { isReference } from './facts.ts';

/** The body must have no explicit exit or other way to move the counter or its bound. */
function canExit(body: Node, counter: string, bound: string | undefined): boolean {
  let exits = false;
  walk(body, ({ node }) => {
    if (exits) return false;
    switch (node.type) {
      case 'BreakStatement':
      case 'ReturnStatement':
      case 'ThrowStatement':
      case 'ForInStatement':
      case 'ForOfStatement':
      // Property access, destructuring and spread can invoke getters or iterators.
      case 'MemberExpression':
      case 'ObjectPattern':
      case 'ArrayPattern':
      case 'SpreadElement':
      // A callee can change the bound through a closure or throw. Suspending
      // the loop also lets other code change the bound before the next test.
      case 'CallExpression':
      case 'NewExpression':
      case 'TaggedTemplateExpression':
      case 'AwaitExpression':
      case 'YieldExpression':
        exits = true;
        break;
      case 'VariableDeclaration':
        // A var initializer can reassign a parameter used as the bound.
        exits = node.kind === 'var' && bound !== undefined && node.declarations.some((d: Node) => d.init && bindingNames(d.id).includes(bound));
        break;
      case 'UpdateExpression':
      case 'AssignmentExpression': {
        const target = node.type === 'UpdateExpression' ? node.argument : node.left;
        exits = target.type !== 'Identifier' || target.name === counter || target.name === bound;
        break;
      }
    }
  });
  return exits;
}

/** Recognize only simple forward loops such as `for (let x = 0; x < width; x += step)`. */
function forwardStep({ init, test, update, body }: Node): Node | undefined {
  if (init?.kind !== 'let' || init.declarations.length !== 1) return;
  const { id, init: start } = init.declarations[0];
  if (id.type !== 'Identifier' || start?.type !== 'Literal' || typeof start.value !== 'number') return;
  if (test?.type !== 'BinaryExpression' || !['<', '<='].includes(test.operator) || test.left.name !== id.name) return;
  const bound = test.right;
  if (bound.type === 'Literal' && typeof bound.value === 'number') {
    if (test.operator === '<' ? start.value >= bound.value : start.value > bound.value) return;
  } else if (bound.type !== 'Identifier' || bound.name === id.name) return;
  if (update?.type !== 'AssignmentExpression' || update.operator !== '+=' || update.left.name !== id.name || update.right.type !== 'Identifier') return;
  if (!canExit(body, id.name, bound.name)) return update.right;
}

interface Binding {
  /** The sole reference, null for multiple references, absent if unused. */
  use?: Node | null;
  fn?: Node;
  callee?: Node;
}

function declarationScope(parent: Frame, hoisted = false): Node {
  for (let f = parent; ; f = f.parent) {
    const { node } = f;
    if (!f.parent || node.type === 'StaticBlock' || isFunction(f.parent.node)) return node;
    if (hoisted) continue;
    if (node.type === 'BlockStatement' || node.type === 'SwitchStatement' || node.type.startsWith('For')) return node;
  }
}

/** Private helper → the single read of its result in a forward loop's update. */
export function loopStepHelpers(program: Node): ReadonlyMap<Node, Node> {
  const scopes = new Map<Node, Map<string, Binding>>();
  const references: Frame[] = [];
  const steps = new Map<Node, Binding>();
  function bind(scope: Node, pattern: Node, binding: Binding = {}) {
    let names = scopes.get(scope);
    if (!names) scopes.set(scope, names = new Map());
    // Ambiguous declarations still shadow outer names.
    for (const name of bindingNames(pattern)) names.set(name, names.has(name) ? {} : binding);
  }

  walk(program, (frame) => {
    const { node, parent, key } = frame;
    if (!parent) return;
    if (isFunction(node)) {
      if (node.id) {
        const scope = node.type === 'FunctionDeclaration' ? declarationScope(parent) : node;
        bind(scope, node.id, parent.node === program && !node.async ? { fn: node } : {});
      }
      for (const param of node.params) bind(node, param);
    } else if (node.type === 'CatchClause' && node.param) {
      bind(node, node.param);
    } else if ((node.type === 'ClassDeclaration' || node.type === 'ClassExpression') && node.id) {
      bind(node.type === 'ClassDeclaration' ? declarationScope(parent) : node, node.id);
    } else if (node.type === 'VariableDeclaration') {
      const scope = declarationScope(parent, node.kind === 'var');
      for (const { id, init } of node.declarations as Node[]) {
        const binding: Binding = {};
        if (node.kind === 'const' && id.type === 'Identifier' && init && scope === parent.node) {
          if (scope === program && isFunction(init) && !init.async) binding.fn = init;
          if (init.type === 'CallExpression' && init.callee.type === 'Identifier') binding.callee = init.callee;
        }
        bind(scope, id, binding);
      }
    } else if (node.type === 'ForStatement') {
      const step = forwardStep(node);
      const binding = step && scopes.get(parent.node)?.get(step.name);
      if (step && binding?.callee) steps.set(step, binding);
    } else if (isReference(frame) && !(parent.node.type === 'VariableDeclarator' && key === 'id')) {
      references.push(frame);
    }
  });

  const result = new Map<Node, Node>();
  if (!steps.size) return result;
  // Resolve after collecting declarations so a later local binding also shadows
  // an outer name. A closure that captures the outer binding still counts.
  for (const ref of references) {
    for (let f = ref; f.parent; f = f.parent) {
      // Case declarations only come into scope after evaluating switch(expr).
      if (f.key === 'discriminant') continue;
      const binding = scopes.get(f.parent.node)?.get(ref.node.name);
      if (!binding) continue;
      binding.use = binding.use === undefined ? ref.node : null;
      break;
    }
  }
  for (const [step, { use, callee }] of steps) {
    if (use !== step || !callee) continue;
    const helper = scopes.get(program)?.get(callee.name);
    if (helper?.fn && helper.use === callee) result.set(helper.fn, step);
  }
  return result;
}
