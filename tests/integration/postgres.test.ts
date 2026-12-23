import { expect, it, vi, afterEach } from 'vitest';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from '../support.ts';
import { analyzeMigrationCandidate } from '../../src/services/analysis.ts';
import { memorySandbox } from '../../src/integrations/sandbox.ts';
import { analysisTools } from '../../src/tools/analysis.ts';
import { postgresParser } from '../../src/engines/sql-parser.ts';
import { loadConfig } from '../../src/config/analysis.ts';

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function run(sql: string, changed = false, remote = false) {
  const { item, options } = await fixture(sql, changed, remote);
  dirs.push(options.store.root);
  const result = await analyzeMigrationCandidate(item, options);
  return { item, options, result };
}
it('captures nullable addition and reuses only intact completed artifacts', async () => {
  const { result, options, item } = await run(
    'alter table users add column nickname text;',
    false,
    true,
  );
  expect(result.status).toBe('COMPLETE');
  expect(result.riskLevel).toBe('LOW');
  expect(result.schemaChanges).toMatchObject([
    { action: 'ADDED', after: { ref: { name: 'nickname' }, data: { nullable: true } } },
  ]);
  const provision = vi.spyOn(memorySandbox, 'run');
  try {
    const cached = await analyzeMigrationCandidate(item.id, options);
    expect(cached.analysisId).toBe(result.analysisId);
    expect(provision).not.toHaveBeenCalled();
    const tools = analysisTools(options);
    expect(await tools.get_schema_diff.execute({ analysisId: result.analysisId })).toMatchObject({
      total: 1,
    });
    await expect(
      tools.analyze_migration.execute({ candidateId: item.id, url: 'postgres://invalid' }),
    ).rejects.toThrow();
    const dir = join(options.store.root, result.analysisId);
    const pointer = JSON.parse(await readFile(join(dir, 'current.json'), 'utf8'));
    const stale = vi.spyOn(options.reader, 'current').mockResolvedValue(false);
    const updated = await analyzeMigrationCandidate(item, options);
    expect(updated.freshness).toBe('STALE');
    expect(updated.status).toBe('PARTIAL');
    expect(
      JSON.parse(await readFile(join(dir, pointer.attempt, 'analysis.json'), 'utf8')).freshness,
    ).toBe('CURRENT');
    stale.mockRestore();
    const latest = JSON.parse(await readFile(join(dir, 'current.json'), 'utf8'));
    await writeFile(join(dir, latest.attempt, 'analysis.json'), '{}');
    expect(await options.store.load(result.analysisId)).toBeUndefined();
  } finally {
    provision.mockRestore();
  }
}, 120000);
it('measures required column, unique, rename, type conversion, FK, drop and index changes on empty tables', async () => {
  const { result: r } = await run(`
 ALTER TABLE orders ADD status text NOT NULL;
 ALTER TABLE users ADD CONSTRAINT uq UNIQUE(email);
 ALTER TABLE users RENAME COLUMN username TO display_name;
 ALTER TABLE users ALTER COLUMN phone TYPE bigint USING phone::bigint;
 ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY(user_id) REFERENCES users(id) NOT VALID;
 ALTER TABLE users DROP COLUMN protected_note;
 CREATE INDEX cost ON orders(amount);
 CREATE INDEX CONCURRENTLY owners ON orders(user_id);`);
  expect(r.failures).toEqual([]);
  expect(r.candidateApplyStatus).toBe('PASSED');
  expect(
    r.schemaChanges.some((c) => c.action === 'RENAMED' && c.after?.ref.name === 'display_name'),
  ).toBe(true);
  expect(r.impacted.some((ref) => ref.name === 'contact_names')).toBe(true);
  expect(r.findings.map((f) => f.ruleId)).toEqual(
    expect.arrayContaining([
      'DDL-002',
      'DDL-004',
      'DDL-005',
      'DDL-006',
      'CON-001',
      'CON-002',
      'IDX-001',
      'IDX-002',
      'TX-001',
      'DEP-001',
    ]),
  );
  expect(r.requiredScenarios.map((s) => s.kind)).toEqual(
    expect.arrayContaining([
      'POPULATED',
      'DUPLICATE_VALUES',
      'LEGACY_ORPHAN_VALUES',
      'INFORMATION_PRESERVATION',
      'PROTECTED_DATA_PRESERVATION',
      'LOCK_THRESHOLDS',
      'OLD_APP_NEW_SCHEMA',
    ]),
  );
  expect(r.riskLevel).toBe('CRITICAL');
  expect(r.humanDecisions.length).toBeGreaterThan(0);
}, 120000);
it('retains data operations and equal canonical hashes across two fresh databases', async () => {
  const { result: r } = await run(
    "UPDATE users SET username = 'private fixture' WHERE username IS NULL;",
  );
  expect(r.candidateApplyStatus).toBe('PASSED');
  expect(r.baselineSnapshotId).toBe(r.candidateSnapshotId);
  expect(r.schemaChanges).toEqual([]);
  expect(r.findings.some((f) => f.ruleId === 'DATA-001')).toBe(true);
  expect(JSON.stringify(r)).not.toContain('private fixture');
}, 120000);
it('captures actual constraint error SQLSTATE without comparing failed after-state', async () => {
  const { result: r } = await run('insert into users(id) values (1),(1);');
  expect(r.failures[0]).toMatchObject({ category: 'SQL', sqlstate: '23505' });
  expect(r.baselineSnapshotId).toBeTruthy();
  expect(r.candidateSnapshotId).toBeUndefined();
  expect(r.candidateApplyStatus).toBe('FAILED');
  expect(r.findings.find((f) => f.ruleId === 'EXEC-001')?.observation).toBe('EXECUTION_ERROR');
  expect(r.schemaChanges).toEqual([]);
}, 120000);
it.each([
  ['invalid SQL', false, 'UNSUPPORTED'],
  ['ALTER TABLE users DROP COLUMN email', true, 'NOT_RUN'],
  ['CREATE EXTENSION postgres_fdw', false, 'UNSUPPORTED'],
] as const)(
  'keeps baseline but suppresses %s',
  async (sql, changed, status) => {
    const { result: r } = await run(sql, changed);
    expect(r.baselineSnapshotId).toBeTruthy();
    expect(r.candidateApplyStatus).toBe(status);
    expect(r.status).not.toBe('COMPLETE');
    if (changed) expect(r.riskLevel).toBe('CRITICAL');
    else expect(r.findings.some((f) => f.ruleId === 'UNK-001')).toBe(true);
  },
  120000,
);
it('rejects forged SQL manifests and cancellation terminates the owned worker', async () => {
  const c = await loadConfig();
  const p = await postgresParser.parse(
    { text: 'create table t(i int)', revision: 'a'.repeat(40), path: 'test.sql' },
    ['public'],
  );
  await expect(
    memorySandbox.run(c, [{ ...p.statements[0]!, sql: 'CREATE EXTENSION file_fdw' }], async () => null),
  ).rejects.toThrow('rejected');
  const abort = new AbortController();
  const run = memorySandbox.run(c, [], async () => null, abort.signal);
  setTimeout(() => abort.abort(), 50);
  await expect(run).rejects.toThrow();
}, 60000);
it('preserves explicit transaction boundaries around concurrent indexes', async () => {
  const c = await loadConfig();
  const sql = 'CREATE TABLE t(i int); BEGIN; CREATE INDEX CONCURRENTLY idx ON t(i); COMMIT;';
  const parsed = await postgresParser.parse({ text: sql, revision: 'd'.repeat(40), path: 'test.sql' }, [
    'public',
  ]);
  await expect(memorySandbox.run(c, parsed.statements, async () => null)).rejects.toMatchObject({
    detail: { category: 'SQL', sqlstate: '25001', operationId: parsed.statements[2]!.operations[0]!.id },
  });
}, 60000);
