// Capytail v0 write-boundary guard.
// Synchronous on purpose: small path checks, easy to test, no hidden writes.

import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";

function realOrLexical(path: string): string {
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function resolveMaybeMissingUnderProject(
  candidate: string,
  projectLexical: string,
  projectResolved: string,
): string {
  if (existsSync(candidate)) return realpathSync(candidate);
  const rel = relative(projectLexical, candidate);
  return resolve(projectResolved, rel);
}

function assertRouterOwnedTarget(targetPath: string): void {
  const file = basename(targetPath);
  const dir = basename(dirname(targetPath));
  if (dir !== ".capytail" || (file !== "index.json" && file !== "index.tmp")) {
    throw new Error("write target is outside allowed router-owned .capytail index files");
  }
}

export function assertAllowedWrite(
  targetPath: string,
  writableRoots: readonly string[] | undefined,
  projectRoot: string,
): void {
  if (!writableRoots || writableRoots.length === 0) {
    throw new Error("writableRoots is empty; refusing write");
  }

  const projectLexical = resolve(projectRoot);
  const projectResolved = realOrLexical(projectRoot);
  const targetLexical = resolve(targetPath);

  if (!isInside(targetLexical, projectLexical)) {
    throw new Error("write target escapes project root or points outside it");
  }

  const targetParent = dirname(targetLexical);
  const resolvedTargetParent = resolveMaybeMissingUnderProject(
    targetParent,
    projectLexical,
    projectResolved,
  );
  const resolvedTarget = resolve(resolvedTargetParent, basename(targetLexical));

  if (!isInside(resolvedTarget, projectResolved)) {
    throw new Error("write target escapes project root or points outside it");
  }
  assertRouterOwnedTarget(resolvedTarget);

  for (const root of writableRoots) {
    const allowedRootLexical = resolve(projectLexical, root);
    if (!isInside(allowedRootLexical, projectLexical)) {
      throw new Error("writable root escapes project root or resolves outside it");
    }
    const allowedRootResolved = resolveMaybeMissingUnderProject(
      allowedRootLexical,
      projectLexical,
      projectResolved,
    );
    if (!isInside(allowedRootResolved, projectResolved)) {
      throw new Error("writable root escapes project root or resolves outside it");
    }
    if (isInside(resolvedTarget, allowedRootResolved)) return;
  }

  throw new Error("write target is outside allowed writableRoots");
}
