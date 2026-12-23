import { it, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { rm, mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { LocalReader } from '../../src/integrations/git.ts';
import { analyzeMigrationCandidate, discover } from '../../src/services/analysis.ts';
import { loadConfig } from '../../src/config/analysis.ts';
import { FileEvidence } from '../../src/services/evidence.ts';
import { omegaTools } from '../../src/tools/analysis.ts';

const execute = promisify(execFile);
it('uses real immutable Git blobs and detects consumers through a Prisma mapping on both revisions', async () => {
  const output = await execute(process.execPath, ['tests/fixtures/create.ts']);
  const { fixture, base, head } = JSON.parse(output.stdout);
  expect(resolve(fixture).startsWith(resolve('runs', 'fixture-'))).toBe(true);
  const store = new FileEvidence(await mkdtemp(join(tmpdir(), 'schema-git-test-')));
  try {
    const config = await loadConfig();
    config.analysis.allowSchemaPreflight = false;
    const options = { config, store, reader: new LocalReader(fixture, base, head, config) };
    const result = await discover(options);
    const item = result.candidates[0]!;
    expect(item.schemaHashes[0]?.baselineHash).toHaveLength(64);
    expect(item.schemaHashes[0]?.candidateHash).not.toEqual(item.schemaHashes[0]?.baselineHash);
    expect(item.revision).toMatchObject({ baseSha: base, headSha: head, mergeBaseSha: base });
    const analysis = await analyzeMigrationCandidate(item.id, options);
    expect(analysis.status).toBe('PARTIAL');
    expect(analysis.candidateApplyStatus).toBe('NOT_RUN');
    for (const revision of [base, head])
      expect(analysis.references).toContainEqual(
        expect.objectContaining({
          source: expect.objectContaining({ revision, path: 'src/consumer.ts' }),
          type: 'TYPESCRIPT',
          confidence: 'DIRECT',
        }),
      );
    const tools = await omegaTools(options);
    expect(tools.map((t) => t.name)).toEqual([
      'discover_migration_candidates',
      'analyze_migration',
      'get_migration_operations',
      'get_schema_diff',
      'get_risk_findings',
      'get_required_experiments',
    ]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
    await rm(store.root, { recursive: true, force: true });
  }
}, 120000);
