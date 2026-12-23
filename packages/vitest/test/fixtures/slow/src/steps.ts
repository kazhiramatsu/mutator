export function isLast(step: number): boolean {
  return step >= 8;
}

export function countdown(from: number): number {
  let n = 0;
  for (let i = from; i > 0; i--) n++;
  return n;
}
