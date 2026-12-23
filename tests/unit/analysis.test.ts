import { expect, it } from 'vitest';
import { rm } from 'node:fs/promises';
import { fixture } from '../support.ts';
import { config, loadConfig } from '../../src/config/analysis.ts';
import { hash, type Ref } from '../../src/contracts/migration.ts';
import type { Entry, Snapshot, Edge } from '../../src/contracts/analysis.ts';
import { diff, dependents } from '../../src/engines/diff.ts';
import { normalize, type RawCatalog } from '../../src/engines/catalog.ts';
import { classify } from '../../src/engines/risk.ts';
import { postgresParser } from '../../src/engines/sql-parser.ts';
import { analysisKey, analyzeMigrationCandidate } from '../../src/services/analysis.ts';
import { redact, safeArtifact } from '../../src/services/evidence.ts';

const c = await loadConfig();
const ref = (name: string, schema = 'public'): Ref => ({ schema, name, kind: 'table' });
function column(name: string, parent = 't', schema = 'public'): Entry {
  return {
    ref: { kind: 'column', schema, name, parent },
    data: {
      kind: 'column',
      ordinal: 1,
      type: 'text',
      precision: null,
      scale: null,
      nullable: true,
      default: null,
      identity: '',
      generated: '',
    },
  };
}
function raw(objects: Entry[]): RawCatalog {
  return {
    context: { role: 'sentinel', serverVersion: '17.5', readOnly: 'on', searchPath: 'public' },
    rows: objects.map((o) => ({ ...o, estimate: null })),
    links: [],
  };
}
const snap = (...objects: Entry[]): Snapshot => normalize(raw(objects));
async function parse(text: string) {
  return (
    await postgresParser.parse({ path: 'm.sql', text, revision: 'b'.repeat(40) }, ['public'])
  ).statements.flatMap((s) => s.operations);
}
it('normalizes unordered objects, excludes estimates and distinguishes ordered keys and schema identities', () => {
  const objects = [column('a'), column('a', 'b'), column('a', 't', 'other')];
  const before = snap(...objects);
  const rows = raw([...objects].reverse());
  rows.rows[1]!.estimate = '9999999999999999999';
  expect(normalize(rows)).toEqual(before);
  const index: Entry = {
    ref: { kind: 'index', name: 'i', parent: 't', schema: 'public' },
    data: {
      kind: 'index',
      unique: false,
      valid: true,
      predicate: null,
      method: 'btree',
      definition: '',
      keys: ['a', 'b'],
      include: [],
      nullsNotDistinct: false,
    },
  };
  const a = snap(index);
  if (index.data.kind === 'index') index.data.keys.reverse();
  expect(snap(index).id).not.toBe(a.id);
  if (index.data.kind === 'index') {
    index.data.method = 'hash';
    index.data.unique = true;
  }
  expect(diff(a, snap(index), [])[0]).toMatchObject({ action: 'CHANGED', operationIds: [] });
});
it('only attributes explicit renames and keeps possible replacements uncertain', async () => {
  const before = snap(column('old')),
    after = snap(column('new'));
  const ops = await parse('alter table t rename column old to new');
  expect(diff(before, after, ops)).toMatchObject([{ action: 'RENAMED', operationIds: [ops[0]!.id] }]);
  expect(diff(before, after, [])).toMatchObject([
    { action: 'REMOVED', uncertainRename: true },
    { action: 'ADDED', uncertainRename: true },
  ]);
});
it('detects changed nullability, default and constraint validation', () => {
  const e = column('k');
  const constraint: Entry = {
    ref: { schema: 'public', parent: 't', name: 'c', kind: 'constraint' },
    data: {
      kind: 'constraint',
      type: 'c',
      definition: 'CHECK',
      columns: ['k'],
      target: null,
      targetColumns: [],
      onDelete: '',
      onUpdate: '',
      deferrable: false,
      deferred: false,
      validated: false,
    },
  };
  const a = snap(e, constraint);
  if (e.data.kind === 'column') {
    e.data.nullable = false;
    e.data.default = "'a b'";
  }
  if (constraint.data.kind === 'constraint') constraint.data.validated = true;
  expect(
    diff(a, snap(e, constraint), [])
      .map((d) => d.action)
      .sort(),
  ).toEqual(['CHANGED', 'VALIDATED']);
});
it('traverses reverse edges deterministically with cycles and bounded depth', () => {
  const edge = (a: string, b: string): Edge => ({
    from: ref(a),
    dependsOn: ref(b),
    via: 'pg_depend',
    evidenceId: hash([a, b]),
  });
  const edges = [edge('b', 'a'), edge('c', 'b'), edge('a', 'c')];
  expect(dependents(edges, [ref('a')])).toEqual([ref('b'), ref('c')]);
  expect(dependents(edges, [ref('a')], 1)).toEqual([ref('b')]);
});
it('separates static severity, human review and mandatory seeded experiments', async () => {
  const sql =
    'alter table t add column a int, add b text not null, alter k set not null, add unique(k), add check(k>0) not valid, drop constraint u;create unique index concurrently ix on t(k);drop index j;update t set k=1;do $$ begin end $$;';
  const { item, options } = await fixture(sql);
  try {
    const operations = await parse(sql);
    const context = {
      operations,
      candidate: item,
      changes: [],
      diagnostics: [],
      failures: [],
      references: [],
      edges: [],
      policy: c.policy,
    };
    const r = classify(context);
    expect(r.riskLevel).toBe('CRITICAL');
    expect(r.findings.map((f) => f.ruleId)).toEqual(
      expect.arrayContaining([
        'DDL-001',
        'DDL-002',
        'DDL-003',
        'CON-001',
        'CON-003',
        'CON-004',
        'DATA-001',
        'IDX-002',
        'IDX-003',
        'TX-001',
        'UNK-001',
      ]),
    );
    expect(r.findings.every((f) => f.evidenceIds.length && f.requiredScenarios.length)).toBe(true);
    expect(r.requiredScenarios.every((s) => s.required && s.seed === 42 && s.checks.length)).toBe(true);
    expect(r.requiredScenarios.map((s) => s.kind)).toContain('PARTIAL_BACKFILL');
    expect(r.humanDecisions.length).toBeGreaterThan(0);
    expect(r).toEqual(classify(context));
    expect(analysisKey(item, c)).not.toBe(
      analysisKey(item, { ...c, policy: { ...c.policy, version: '2' } }),
    );
  } finally {
    await rm(options.store.root, { recursive: true, force: true });
  }
});
it('distinguishes infrastructure failure, retains operations, never serializes errors', async () => {
  const { item, options } = await fixture('ALTER TABLE users ADD nickname text;');
  try {
    const r = await analyzeMigrationCandidate(item, {
      ...options,
      sandbox: {
        async run() {
          throw Error('secret=forbidden');
        },
      },
    });
    expect(r.operations[0]?.kind).toBe('ADD_COLUMN');
    expect(r.status).toBe('BLOCKED');
    expect(r.failures[0]?.category).toBe('INFRASTRUCTURE');
    expect(r.failures[0]?.sqlstate).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain('forbidden');
  } finally {
    await rm(options.store.root, { recursive: true, force: true });
  }
});
it('fails closed on arbitrary URLs, production connections, system schemas and unbounded config', () => {
  for (const input of [
    { ...c, url: 'postgres://invalid' },
    { ...c, policy: { ...c.policy, allowProductionConnections: true } },
    { ...c, analysis: { ...c.analysis, applicationSchemas: ['pg_catalog'] } },
    { ...c, analysis: { ...c.analysis, maxPullRequests: 100000 } },
  ])
    expect(config.safeParse(input).success).toBe(false);
  expect(redact('password=secret postgresql://user:pass@db/secret')).not.toContain('secret');
  expect(safeArtifact({ text: "'secret'" }).text).not.toContain('secret');
});
