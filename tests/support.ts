import { readFile, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig } from '../src/config/analysis.ts';
import { hash } from '../src/contracts/migration.ts';
import { inspect, type RepositoryReader } from '../src/integrations/repository.ts';
import { FileEvidence } from '../src/services/evidence.ts';

export const baseline = await readFile(new URL('fixtures/baseline.sql', import.meta.url), 'utf8');
export async function fixture(sql: string, changed = false, remote = false) {
  const config = await loadConfig();
  const before = 'prisma/migrations/001/migration.sql',
    after = 'prisma/migrations/002/migration.sql';
  const baseSha = hash(baseline).slice(0, 40),
    headSha = hash([sql, changed]).slice(0, 40);
  const repository = remote ? config.repository.owner + '/' + config.repository.name : 'local/fixture';
  const revision = {
    repository,
    headRepository: repository,
    baseSha,
    headSha,
    mergeBaseSha: baseSha,
    pullRequestNumber: remote ? 1 : undefined,
  };
  const blobs = new Map<string, string>();
  function blob(path: string, s: string) {
    const sha = hash(s).slice(0, 40);
    blobs.set(sha, s);
    return { path, sha, mode: '100644', size: Buffer.byteLength(s) };
  }
  const reader: RepositoryReader = {
    async listMigrationTree(ref) {
      const head = ref.sha === headSha;
      const files = [blob(before, head && changed ? sql : baseline)];
      if (head && !changed) files.push(blob(after, sql));
      return { files, truncated: false };
    },
    async readRevisionFile(_, f) {
      return blobs.get(f.sha)!;
    },
    async discover() {
      return {
        candidates: [await inspect(reader, config, revision)],
        complete: true,
        ignored: [],
        retries: [],
      };
    },
    async current() {
      return true;
    },
  };
  const store = new FileEvidence(await mkdtemp(join(tmpdir(), 'schema-test-')));
  const item = await inspect(reader, config, revision);
  return { item, options: { store, reader, config } };
}
