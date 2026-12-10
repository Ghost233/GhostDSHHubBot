/**
 * Path guards (双轴审查 P2: extracted from tasks.js — a path utility is not lifecycle domain).
 */

import { isAbsolute, relative, sep } from 'node:path'

/** Compare absolute workspace paths after resolving their path segments. */
export function isWithinCwd(root, candidate) {
  if (typeof root !== 'string' || typeof candidate !== 'string' || !isAbsolute(root) || !isAbsolute(candidate)) return false
  const fromRoot = relative(root, candidate)
  return fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot)
}

/** Workspace owners may target their workspace root and only the explicitly bound repository trees. */
export function isWithinOwner(owner, candidate) {
  if (owner?.kind !== 'workspace') return isWithinCwd(owner?.cwd, candidate)
  return (isWithinCwd(owner.cwd, candidate) && isWithinCwd(candidate, owner.cwd))
    || (owner.repositories ?? []).some(repo => isWithinCwd(repo.cwd, candidate))
}
