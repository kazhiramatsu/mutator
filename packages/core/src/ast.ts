import type { Node } from '@mizchi/test-impact/source';

export { type Node, type Frame, walk, isFunction, isDirective, isSuperCall, isSuperConstructor, isTransparent, unwrap, outermost } from '@mizchi/test-impact/source';

/** Names declared by a binding pattern, excluding default values and computed keys. */
export function bindingNames(pattern: Node | null): string[] {
  if (!pattern) return [];
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name];
    case 'ArrayPattern':
      return pattern.elements.flatMap(bindingNames);
    case 'ObjectPattern':
      return pattern.properties.flatMap((p: Node) => bindingNames(p.type === 'RestElement' ? p : p.value));
    case 'RestElement':
      return bindingNames(pattern.argument);
    case 'TSParameterProperty':
      return bindingNames(pattern.parameter);
    case 'AssignmentPattern':
      return bindingNames(pattern.left);
    default:
      return [];
  }
}
