import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config/analysis.ts';
import { GitHubReader } from '../../src/integrations/github.ts';
import { isMigration, verifiedText } from '../../src/integrations/repository.ts';
import { sha } from '../../src/contracts/migration.ts';

const c = await loadConfig();
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  repo = c.repository.owner + '/' + c.repository.name;
function mock(paths: string[], truncated = false) {
  const contents = new Map<string, string>();
  const tree = (list: string[]) =>
    list.map((name) => {
      const sql = '-- ' + name.replace('moved', 'first');
      const oid = createHash('sha1')
        .update('blob ' + sql.length + '\0' + sql)
        .digest('hex');
      contents.set(oid, sql);
      return {
        type: 'blob',
        path: 'prisma/migrations/' + name + '/migration.sql',
        mode: '100644',
        sha: oid,
        size: sql.length,
      };
    });
  let retry = true;
  const calls: string[] = [];
  const reader = new GitHubReader(
    { ...c, analysis: { ...c.analysis, maxPullRequests: 100, includeDrafts: false } },
    undefined,
    async (route, p) => {
      calls.push(route);
      if (route === 'pulls') {
        if (retry) {
          retry = false;
          throw { status: 429 };
        }
        return p.page === 1 ? Array.from({ length: 100 }, (_, i) => ({ number: i + 1 })) : [];
      }
      if (route.startsWith('pulls/'))
        return {
          number: p.pull_number,
          state: 'open',
          draft: p.pull_number !== 1,
          head: { sha: head, repo: { full_name: 'fork/repo' } },
          base: { sha: base, ref: 'main', repo: { full_name: repo } },
        };
      if (route.startsWith('compare')) return { merge_base_commit: { sha: base } };
      if (route.startsWith('git/trees')) {
        if (p.tree_sha === head) expect(p.owner).toBe('fork');
        return { tree: tree(p.tree_sha === base ? ['first'] : paths), truncated };
      }
      const s = contents.get(String(p.file_sha))!;
      return {
        encoding: 'base64',
        size: s.length,
        sha: p.file_sha,
        content: Buffer.from(s).toString('base64'),
      };
    },
  );
  return { reader, calls };
}
it('bounds paths and requires immutable commit identifiers', () => {
  expect(isMigration('other/prisma/migrations/01/migration.sql', c)).toBe(false);
  expect(isMigration('prisma/migrations-copy/01/migration.sql', c)).toBe(false);
  expect(() => isMigration('../01/migration.sql', c)).toThrow();
  expect(() => sha.parse('main')).toThrow();
});
it('rejects symlinks, oversized blobs, binary data and invalid UTF-8 even with a valid object ID', () => {
  for (const [input, mode, max] of [
    [Buffer.from('x'), '120000', 10],
    [Buffer.from([0]), '100644', 10],
    [Buffer.from([255]), '100644', 10],
    [Buffer.from('too big'), '100644', 4],
  ] as const) {
    const oid = createHash('sha1')
      .update('blob ' + input.length + '\0')
      .update(input)
      .digest('hex');
    expect(() =>
      verifiedText(input, { path: 'file', mode, sha: oid, size: input.length }, max),
    ).toThrow();
  }
  expect(() =>
    verifiedText(Buffer.from('sql'), { path: 'file', mode: '100644', sha: base, size: 3 }, 10),
  ).toThrow('identity');
});
it('does not invent a safe append order for earlier migration directories', async () => {
  const result = await mock(['first', 'earlier']).reader.discover(1);
  expect(result.candidates[0]).toMatchObject({
    historyStatus: 'DIVERGED',
    files: [{ order: 0, status: 'ADDED' }],
  });
});
it('paginates PRs, pins forks, retries throttling and orders tree paths', async () => {
  const { reader, calls } = mock(['third', 'first', 'second']);
  const r = await reader.discover();
  expect(calls.filter((s) => s === 'pulls')).toHaveLength(3);
  expect(r.complete).toBe(true);
  expect(r.ignored).toHaveLength(99);
  expect(r.candidates[0]?.files.map((f) => f.order)).toEqual([1, 2]);
  expect(r.candidates[0]?.revision.headRepository).toBe('fork/repo');
});
it.each([
  ['moved', 'RENAMED'],
  ['other', 'ADDED'],
])('detects history loss %s', async (name, status) => {
  const r = await mock([name]).reader.discover(1);
  expect(r.candidates[0]?.historyStatus).toBe('DIVERGED');
  expect(r.candidates[0]?.files[0]?.status).toBe(status);
  if (status === 'ADDED') expect(r.candidates[0]?.files[1]?.status).toBe('DELETED');
});
it('marks truncated trees partial and denies permanent access errors without retries', async () => {
  expect((await mock(['first'], true).reader.discover(1)).complete).toBe(false);
  let count = 0;
  const r = await new GitHubReader(c, undefined, async () => {
    count++;
    throw { status: 401 };
  }).discover();
  expect(count).toBe(1);
  expect(r.ignored[0]).toContain('401');
});
