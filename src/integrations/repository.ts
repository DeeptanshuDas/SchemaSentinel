import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { z } from 'zod';
import {
  candidate,
  candidateBody,
  hash,
  path,
  revision,
  sha,
  type Candidate,
  type Revision,
} from '../contracts/migration.ts';
import type { Config } from '../config/analysis.ts';

export const file = z.object({ path, sha, size: z.int().nonnegative().optional(), mode: z.string() });
export type File = z.infer<typeof file>;
export type Tree = { files: File[]; truncated: boolean };
export type Discovery = {
  candidates: Candidate[];
  ignored: string[];
  complete: boolean;
  retries: string[];
};
export type RevisionRef = { repository: string; sha: string };
export interface RepositoryReader {
  discover(pr?: number): Promise<Discovery>;
  listMigrationTree(ref: RevisionRef): Promise<Tree>;
  readRevisionFile(repository: string, file: File): Promise<string>;
  current(rev: Revision): Promise<boolean>;
}
export function verifiedText(input: Buffer, f: File, max: number) {
  if (
    !['100644', '100755'].includes(f.mode) ||
    input.length > max ||
    (f.size !== undefined && input.length !== f.size) ||
    input.includes(0)
  )
    throw Error('Invalid or oversized blob');
  const oid = createHash('sha1')
    .update('blob ' + input.length + '\0')
    .update(input)
    .digest('hex');
  if (oid !== f.sha) throw Error('Blob identity mismatch');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
}
export function matches(p: string, patterns: string[]) {
  return patterns.some((pattern) => posix.matchesGlob(p, pattern));
}
export function isMigration(p: string, c: Config) {
  path.parse(p);
  const parts = p.split('/'),
    prisma = c.repository.framework === 'PRISMA';
  return (
    (prisma ? parts.at(-1) === 'migration.sql' && parts.length >= 3 : p.endsWith('.sql')) &&
    matches(parts.slice(0, prisma ? -2 : -1).join('/'), c.repository.migrationRoots)
  );
}
export function refs(r: Revision) {
  return [
    { repository: r.repository, sha: r.baseSha },
    { repository: r.headRepository, sha: r.headSha },
  ] as const;
}
export async function inspect(reader: RepositoryReader, c: Config, input: Revision) {
  const rev = revision.parse(input),
    [base, head] = refs(rev);
  const [b, h] = await Promise.all([reader.listMigrationTree(base), reader.listMigrationTree(head)]);
  let comparison = b;
  const limitations: string[] = [];
  if (rev.mergeBaseSha && rev.mergeBaseSha !== base.sha) {
    comparison = await reader.listMigrationTree({ ...base, sha: rev.mergeBaseSha });
  } else if (!rev.mergeBaseSha) limitations.push('Merge base unavailable');
  if (b.truncated || h.truncated || comparison.truncated) limitations.push('Incomplete revision tree');
  const index = (tree: Tree) => new Map(tree.files.map((f) => [f.path, f]));
  const before = index(b),
    after = index(h),
    diff = index(comparison);
  const changes = (left: Map<string, File>) =>
    [...new Set([...left.keys(), ...after.keys()])]
      .filter((p) => left.get(p)?.sha !== after.get(p)?.sha || left.get(p)?.mode !== after.get(p)?.mode)
      .sort();
  const max = c.analysis.maxFilesPerCandidate;
  const changed = changes(diff),
    deploy = changes(before);
  if (changed.length > max || deploy.length > max) limitations.push('Changed file limit exceeded');
  const schemaFiles = deploy.filter((p) => matches(p, c.repository.schemaPaths)).slice(0, max);
  const migrations = (tree: Tree) =>
    tree.files
      .map((f) => f.path)
      .filter((p) => isMigration(p, c))
      .sort();
  const old = migrations(b),
    next = migrations(h);
  const nextPaths = new Set(next);
  if (Math.max(old.length, next.length) > max) limitations.push('History exceeds file budget');
  const roots = new Set(
    [...old, ...next].map((p) =>
      p
        .split('/')
        .slice(0, c.repository.framework === 'PRISMA' ? -2 : -1)
        .join('/'),
    ),
  );
  if (roots.size > 1) limitations.push('Multiple active migration roots have no shared order');
  const hashes = new Map<string, string>();
  let remaining = 32 * 1024 * 1024;
  for (const [tree, repo, paths] of [
    [before, base.repository, old],
    [after, head.repository, next],
  ] as const) {
    for (const p of [...paths.slice(0, max), ...schemaFiles.filter((p) => tree.has(p))]) {
      const f = tree.get(p)!;
      if (hashes.has(f.sha) && ['100644', '100755'].includes(f.mode)) continue;
      if ((f.size ?? 0) > remaining) {
        limitations.push('History byte budget exceeded');
        break;
      }
      try {
        const text = await reader.readRevisionFile(repo, f);
        remaining -= Buffer.byteLength(text);
        hashes.set(f.sha, hash(text));
      } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') throw e;
        limitations.push('Unreadable repository blob at ' + p);
      }
    }
  }
  const files: Candidate['files'] = [];
  const removed = new Set(old.filter((p) => !nextPaths.has(p)));
  for (const [order, p] of next.slice(0, max).entries()) {
    const f = after.get(p)!,
      prev = before.get(p);
    if (prev?.sha === f.sha && prev.mode === f.mode) continue;
    const previousPath = prev ? undefined : [...removed].find((name) => before.get(name)?.sha === f.sha);
    if (previousPath) removed.delete(previousPath);
    files.push({
      path: p,
      status: prev ? 'MODIFIED' : previousPath ? 'RENAMED' : 'ADDED',
      previousPath,
      order,
      baselineHash: hashes.get(prev?.sha ?? (previousPath ? f.sha : '')),
      candidateHash: hashes.get(f.sha),
    });
  }
  for (const p of [...removed].slice(0, max))
    files.push({
      path: p,
      status: 'DELETED',
      order: old.indexOf(p),
      baselineHash: hashes.get(before.get(p)!.sha),
    });
  const diverged =
    !b.truncated &&
    !h.truncated &&
    (old.some((p, i) => p !== next[i]) || files.some((f) => f.status !== 'ADDED'));
  const schemaHashes = schemaFiles.map((p) => ({
    path: p,
    baselineHash: hashes.get(before.get(p)?.sha ?? ''),
    candidateHash: hashes.get(after.get(p)?.sha ?? ''),
  }));
  const baselineComplete =
    !b.truncated &&
    old.length <= max &&
    old.every(
      (p) => hashes.has(before.get(p)!.sha) && ['100644', '100755'].includes(before.get(p)!.mode),
    ) &&
    new Set(
      old.map((p) =>
        p
          .split('/')
          .slice(0, c.repository.framework === 'PRISMA' ? -2 : -1)
          .join('/'),
      ),
    ).size <= 1;
  const body = candidateBody.parse({
    version: 1,
    baselineComplete,
    revision: rev,
    framework: c.repository.framework,
    files,
    schemaFiles,
    schemaHashes,
    changedPaths: changed.slice(0, max),
    baseline: old.slice(0, max).flatMap((p) => {
      const digest = hashes.get(before.get(p)!.sha);
      return digest ? [{ path: p, hash: digest }] : [];
    }),
    historyStatus: diverged ? 'DIVERGED' : limitations.length ? 'UNKNOWN' : 'APPEND_ONLY',
    limitations,
  });
  return candidate.parse({ ...body, id: hash(body) });
}
export function record(result: Discovery, item: Candidate) {
  if (item.limitations.length) result.complete = false;
  if (item.files.length || item.schemaFiles.length || item.limitations.length)
    result.candidates.push(item);
  else
    result.ignored.push(
      (item.revision.pullRequestNumber ?? item.revision.headSha) + ' no migration or schema changes',
    );
}
