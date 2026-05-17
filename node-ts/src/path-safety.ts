import { lstat, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export async function canonicalize(rawPath: string): Promise<string> {
  const absolutePath = path.resolve(expandHome(rawPath));
  const parsed = path.parse(absolutePath);
  const relative = path.relative(parsed.root, absolutePath);
  const segments = relative === "" ? [] : relative.split(path.sep).filter(Boolean);

  return resolveSegments(parsed.root, [], segments);
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") {
    return os.homedir();
  }
  if (rawPath.startsWith(`~${path.sep}`) || rawPath.startsWith("~/")) {
    return path.join(os.homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export async function pathInsideRoot(candidate: string, root: string): Promise<boolean> {
  const canonicalCandidate = await canonicalize(candidate);
  const canonicalRoot = await canonicalize(root);
  return canonicalCandidate !== canonicalRoot && isPrefixPath(canonicalCandidate, canonicalRoot);
}

export function workspaceKey(identifier: string | null | undefined): string {
  return (identifier ?? "issue").replace(/[^A-Za-z0-9._-]/g, "_");
}

async function resolveSegments(root: string, resolvedSegments: string[], remainingSegments: string[]): Promise<string> {
  if (remainingSegments.length === 0) {
    return joinPath(root, resolvedSegments);
  }

  const [segment, ...rest] = remainingSegments;
  if (segment === undefined) {
    return joinPath(root, resolvedSegments);
  }
  const candidate = joinPath(root, [...resolvedSegments, segment]);

  try {
    const stat = await lstat(candidate);

    if (stat.isSymbolicLink()) {
      const target = await readlink(candidate);
      const resolvedTarget = path.resolve(joinPath(root, resolvedSegments), target);
      const parsedTarget = path.parse(resolvedTarget);
      const targetRelative = path.relative(parsedTarget.root, resolvedTarget);
      const targetSegments = targetRelative === "" ? [] : targetRelative.split(path.sep).filter(Boolean);
      return resolveSegments(parsedTarget.root, [], [...targetSegments, ...rest]);
    }

    return resolveSegments(root, [...resolvedSegments, segment], rest);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return joinPath(root, [...resolvedSegments, segment, ...rest]);
    }

    throw error;
  }
}

function joinPath(root: string, segments: string[]): string {
  return segments.reduce((current, segment) => path.join(current, segment), root);
}

function isPrefixPath(candidate: string, root: string): boolean {
  const normalizedRoot = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  const normalizedCandidate = candidate.endsWith(path.sep) ? candidate : `${candidate}${path.sep}`;
  return normalizedCandidate.startsWith(normalizedRoot);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}
