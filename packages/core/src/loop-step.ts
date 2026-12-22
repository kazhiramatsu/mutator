import { type Node, isFunction, walk } from './ast.ts';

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
        exits = true;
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

/** Private helper → the single read of its result in a forward loop's update. */
export function loopStepHelpers(program: Node): ReadonlyMap<Node, Node> {
  const helpers = new Map<string, Node>();
  const initializers = new Map<string, { block: Node; helper: string }>();
  const occurrences = new Map<string, number>();
  const steps: Node[] = [];
  walk(program, ({ node, parent }) => {
    // Count declarations too. Extra uses, shadowing and guards like `if (!step)`
    // all disqualify a name without needing to resolve bindings.
    if (node.type === 'Identifier') occurrences.set(node.name, (occurrences.get(node.name) ?? 0) + 1);
    if (node.type === 'FunctionDeclaration' && parent?.node === program && !node.async) helpers.set(node.id.name, node);
    if (node.type === 'VariableDeclaration' && node.kind === 'const' && parent) {
      for (const { id, init } of node.declarations as Node[]) {
        if (id.type !== 'Identifier' || !init) continue;
        if (parent.node === program && isFunction(init) && !init.async) helpers.set(id.name, init);
        if (init.type === 'CallExpression' && init.callee.type === 'Identifier') {
          initializers.set(id.name, { block: parent.node, helper: init.callee.name });
        }
      }
    }
    if (node.type === 'ForStatement' && parent) {
      const step = forwardStep(node);
      if (step && initializers.get(step.name)?.block === parent.node) steps.push(step);
    }
  });
  const result = new Map<Node, Node>();
  for (const step of steps) {
    const { helper } = initializers.get(step.name)!;
    const fn = helpers.get(helper);
    if (fn && occurrences.get(step.name) === 2 && occurrences.get(helper) === 2) result.set(fn, step);
  }
  return result;
}
