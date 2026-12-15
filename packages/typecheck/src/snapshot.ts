// The snapshot API of TypeScript >= 7.1 (`typescript/sync`), which tsrs implements too (`tsrs/sync`):
// a mutant is a one-file layer over the project's snapshot, so nothing has to be swapped back.
import { readFileSync } from 'node:fs';
import { normalize } from 'node:path';
import type * as Sync from 'typescript71/sync';
import type { serverFS } from 'typescript71/fs';
import type { Node } from 'typescript71/ast';
import { checkEach } from './diff.ts';
import { type AstNode, provenEquivalent } from './equivalent.ts';
import type { CheckerOptions, TypeChecker } from './types.ts';
import { compilerPath } from './paths.ts';

export interface SnapshotAPI {
  sync: typeof Sync;
  /** From `<package>/fs`: the callbacks must return these exact sentinels. */
  serverFS: typeof serverFS;
}

export function createSnapshotChecker({ sync, serverFS }: SnapshotAPI, { root, tsconfig }: CheckerOptions, version: string): TypeChecker {
  tsconfig = compilerPath(tsconfig);
  const files = new Set<string>([normalize(tsconfig)]);
  const directories = new Set<string>();
  const directoryChecks = new Set<string>();
  // The server's own file system answers every query; the callbacks only record what it consulted.
  const consulted = (path: string): typeof serverFS.useOS => { files.add(normalize(path)); return serverFS.useOS; };
  const api = new sync.API({ cwd: root, fs: {
    readFile: consulted,
    fileExists: consulted,
    realpath: consulted,
    stat: consulted,
    directoryExists: (directory) => { directoryChecks.add(normalize(directory)); return serverFS.useOS; },
    getAccessibleEntries: (directory) => { directories.add(normalize(directory)); return serverFS.useOS; },
    // A check never writes, and must not reach the project's files if the compiler tried.
    writeFile: serverFS.noop,
    removeFile: serverFS.noop,
  } });
  const base = api.createSnapshot({ openProjects: [tsconfig] });
  const project = (snapshot: Sync.Snapshot) => {
    const p = snapshot.getConfiguredProject(tsconfig);
    if (!p) throw new Error(`TypeScript could not load ${tsconfig}`);
    return p;
  };
  const diagnostics = (snapshot: Sync.Snapshot, file: string) => {
    const { program } = project(snapshot);
    return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map((d) => `${d.code} ${d.text}`);
  };
  project(base);
  // The base snapshot never changes.
  const original = new Map<string, string[]>();

  return {
    version,
    get inputs() { return { files: [...files], directories: [...directories], directoryChecks: [...directoryChecks], searches: [] }; },
    check(mutants) {
      return checkEach(
        mutants,
        (file) => readFileSync(file, 'utf8'),
        (file, text) => {
          file = compilerPath(file);
          if (text === undefined) return original.get(file) ?? original.set(file, diagnostics(base, file)).get(file)!;
          let found: string[] = [];
          api.runWithTemporaryFileUpdate(base, file, text, (mutated) => { found = diagnostics(mutated, file); });
          return found;
        },
      );
    },
    async checkAsync(mutants) {
      return this.check(mutants);
    },
    equivalent(mutants) {
      const { program, checker } = project(base);
      return provenEquivalent(mutants, (file) => readFileSync(file, 'utf8'), {
        honest: () => program.getCompilerOptions().noUncheckedIndexedAccess === true && !checker.isTypeAssignableTo(checker.getUndefinedType(), checker.getStringType()),
        sourceFile: (file) => program.getSourceFile(compilerPath(file)) as unknown as AstNode | undefined,
        typesAt: (nodes) => (nodes.length ? checker.getTypeAtLocation(nodes as unknown as readonly Node[]) : []),
        members: (type) => (type as Sync.UnionOrIntersectionType).getTypes(),
        flags: sync.TypeFlags,
      });
    },
    close() {
      base.dispose();
      api.close();
    },
  };
}
