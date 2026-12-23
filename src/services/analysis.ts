import { config, type Config } from '../config/analysis.ts';
import {
  candidate,
  hash,
  key,
  type Candidate,
  type Diagnostic,
  type Ref,
} from '../contracts/migration.ts';
import type { MigrationAnalysis, Failure, Snapshot } from '../contracts/analysis.ts';
import { inspect, refs as revisionRefs, type RepositoryReader } from '../integrations/repository.ts';
import { memorySandbox, ApplyError, type SandboxProvider } from '../integrations/sandbox.ts';
import { catalogReader, normalize, type SnapshotReader } from '../engines/catalog.ts';
import { postgresParser, type Statement, type SqlParser } from '../engines/sql-parser.ts';
import { diff, graph, dependents } from '../engines/diff.ts';
import { scan } from '../engines/references.ts';
import { classify } from '../engines/risk.ts';
import { FileEvidence, safeArtifact, type Persistence, type Progress } from './evidence.ts';

export const analyzerVersion = '1.1.0-pg17.5-parser17.8.3';
export type AnalysisOptions = {
  config: Config;
  reader: RepositoryReader;
  store?: Persistence;
  sandbox?: SandboxProvider;
  parser?: SqlParser;
  catalog?: SnapshotReader;
  signal?: AbortSignal;
};
export const analysisKey = (item: Candidate, c: Config) =>
  hash({
    id: item.id,
    config: c,
    analyzerVersion,
    dialect: 'postgresql-17.5',
    policy: c.policy.version,
  });
export async function discover(options: AnalysisOptions, pr?: number) {
  const start = performance.now();
  const result = await options.reader.discover(pr);
  const store = options.store ?? new FileEvidence();
  await store.discovery?.(result, performance.now() - start);
  for (const item of result.candidates) await store.saveCandidate(item);
  return result;
}
async function freshness(
  item: Candidate,
  options: AnalysisOptions,
): Promise<MigrationAnalysis['freshness']> {
  if (!item.revision.pullRequestNumber) return 'LOCAL';
  try {
    if (await options.reader.current(item.revision)) return 'CURRENT';
    await discover(options, item.revision.pullRequestNumber).catch(() =>
      options.signal?.throwIfAborted(),
    );
    return 'STALE';
  } catch {
    options.signal?.throwIfAborted();
    return 'UNKNOWN';
  }
}
export async function analyzeMigrationCandidate(
  input: string | Candidate,
  options: AnalysisOptions,
): Promise<MigrationAnalysis> {
  const { reader, signal, store = new FileEvidence() } = options,
    c = config.parse(options.config);
  signal?.throwIfAborted();
  const item = typeof input === 'string' ? await store.candidate(input) : candidate.parse(input);
  const rev = item.revision;
  if (
    rev.repository !== 'local/fixture' &&
    rev.repository !== c.repository.owner + '/' + c.repository.name
  )
    throw Error('Repository mismatch');
  const id = analysisKey(item, c);
  const cached = await store.load(id);
  if (cached?.status === 'COMPLETE') {
    const state = await freshness(item, options);
    if (state === cached.freshness) return cached;
    return store.commit(id, async (p) => {
      await p.put('prior-analysis.json', cached);
      await p.event('freshness', state, 0);
      return {
        ...cached,
        status: 'PARTIAL',
        freshness: state,
        limitations: [...cached.limitations, 'Pinned pull request is stale or could not be rechecked'],
      };
    });
  }
  const start = performance.now();
  const verified = await inspect(reader, c, rev);
  signal?.throwIfAborted();
  if (verified.id !== item.id)
    throw Error('Candidate does not match immutable source or current discovery configuration');
  await store.saveCandidate(item);
  return store.commit(id, async (p) => {
    await p.event(
      'discovery',
      item.historyStatus,
      performance.now() - start,
      await p.put('discovery.json', item),
    );
    return build(item, id, c, options, p);
  });
}
async function build(
  item: Candidate,
  id: string,
  c: Config,
  options: AnalysisOptions,
  p: Progress,
): Promise<MigrationAnalysis> {
  const {
    signal,
    reader,
    sandbox = memorySandbox,
    catalog = catalogReader,
    parser = postgresParser,
  } = options;
  const a = c.analysis,
    rev = item.revision;
  const evidenceIds = [item.id],
    limitations = [...item.limitations],
    failures: Failure[] = [],
    diagnostics: Diagnostic[] = [];
  const save = async (name: string, value: unknown) => {
    const checksum = await p.put(name, value);
    evidenceIds.push(checksum);
    return checksum;
  };
  const [base, head] = revisionRefs(rev);
  async function load(ref: typeof base, files: Candidate['baseline']) {
    const started = performance.now(),
      statements: Statement[] = [];
    const tree = await reader.listMigrationTree(ref);
    const byPath = new Map(tree.files.map((f) => [f.path, f]));
    let supported = true;
    for (const f of files) {
      signal?.throwIfAborted();
      let text: string;
      try {
        text = await reader.readRevisionFile(ref.repository, byPath.get(f.path)!);
        if (hash(text) !== f.hash) throw Error('Migration checksum mismatch');
      } catch {
        signal?.throwIfAborted();
        diagnostics.push({
          message: 'Could not verify immutable migration bytes',
          source: {
            path: f.path,
            revision: ref.sha,
            startLine: null,
            endLine: null,
            contentSha256: f.hash,
          },
        });
        supported = false;
        continue;
      }
      const result = await parser.parse({ text, path: f.path, revision: ref.sha }, a.applicationSchemas);
      diagnostics.push(...result.diagnostics);
      if (
        result.diagnostics.length ||
        result.statements.some((s) => s.operations.some((o) => o.support !== 'SUPPORTED'))
      )
        supported = false;
      statements.push(...result.statements);
    }
    await p.event(
      ref === base ? 'parse-baseline' : 'parse-candidate',
      supported ? 'PARSED' : 'INCOMPLETE',
      performance.now() - started,
    );
    return { statements, supported };
  }
  const previous = await load(base, item.baseline);
  const next = await load(
    head,
    item.files.flatMap((f) => (f.candidateHash ? [{ path: f.path, hash: f.candidateHash }] : [])),
  );
  const operations = next.statements.flatMap((s) => s.operations);
  await save('baseline-operations.json', safeArtifact(previous.statements.flatMap((s) => s.operations)));
  await save('operations.json', safeArtifact(operations));
  await save('diagnostics.json', diagnostics);
  if (!previous.supported || !next.supported) limitations.push('Unsupported SQL or incomplete parse');
  if (!previous.supported)
    failures.push({
      category: 'POLICY',
      phase: 'baseline',
      elapsedMs: 0,
      message: 'Baseline contains unsupported SQL',
    });
  if (!a.allowSchemaPreflight) limitations.push('Preflight disabled');
  if (item.historyStatus !== 'APPEND_ONLY')
    limitations.push('Reconcile pinned migration history before execution');
  if (!operations.length) limitations.push('No executable candidate operations');
  async function observe(phase: Failure['phase'], statements: Statement[]) {
    const start = performance.now();
    try {
      const result = await sandbox.run(
        c,
        statements,
        async (query) => {
          const raw = safeArtifact(await catalog.capture(query, a.applicationSchemas));
          const snapshot = normalize(raw);
          await save(phase + '-catalog.json', raw);
          await save(phase + '-schema.json', snapshot);
          return snapshot;
        },
        signal,
      );
      await p.event(phase, 'OBSERVED', performance.now() - start, result.id);
      return result;
    } catch (e) {
      signal?.throwIfAborted();
      const f: Failure =
        e instanceof ApplyError
          ? { phase, ...e.detail }
          : {
              phase,
              category: 'INFRASTRUCTURE',
              message: 'Sandbox provision, timeout or catalog failure',
              elapsedMs: performance.now() - start,
            };
      failures.push(f);
      limitations.push(phase + ' preflight incomplete');
      const evidence = await save(phase + '-failure.json', f);
      await p.event(phase, f.category, performance.now() - start, evidence, f.sqlstate);
    }
  }
  let baseline: Snapshot | undefined, after: Snapshot | undefined;
  let candidateApplyStatus: MigrationAnalysis['candidateApplyStatus'] = 'NOT_RUN';
  if (!next.supported || !previous.supported) candidateApplyStatus = 'UNSUPPORTED';
  if (a.allowSchemaPreflight && previous.supported && item.baselineComplete) {
    baseline = await observe('baseline', previous.statements);
    if (
      baseline &&
      next.supported &&
      operations.length &&
      item.historyStatus === 'APPEND_ONLY' &&
      !item.limitations.length
    ) {
      after = await observe('candidate', [...previous.statements, ...next.statements]);
      candidateApplyStatus = after
        ? 'PASSED'
        : failures.some((f) => f.category === 'SQL')
          ? 'FAILED'
          : failures.some((f) => f.category === 'POLICY')
            ? 'UNSUPPORTED'
            : 'NOT_RUN';
    }
  }
  signal?.throwIfAborted();
  const start = performance.now();
  const schemaChanges = baseline && after ? diff(baseline, after, operations) : [];
  const dependencies = graph(...[baseline, after].filter((v): v is Snapshot => !!v));
  const refs = new Map<string, Ref>();
  for (const o of operations)
    if (o.object) {
      refs.set(key(o.object), o.object);
      if ('newName' in o.details) {
        const next = { ...o.object, name: o.details.newName };
        refs.set(key(next), next);
      }
    }
  const direct = [...refs.values()];
  for (const ch of schemaChanges)
    for (const o of [ch.before, ch.after]) if (o) refs.set(key(o.ref), o.ref);
  const targets = [...refs.values()];
  const impacted = dependents(dependencies.edges, direct);
  const result = await scan(reader, c, rev, [...targets, ...impacted], signal).catch(() => {
    signal?.throwIfAborted();
    return { references: [], limitations: ['Source scan unavailable'] };
  });
  limitations.push(...result.limitations);
  await save('schema-diff.json', schemaChanges);
  await save('dependency-graph.json', dependencies);
  await save('references.json', result.references);
  await p.event('impact', 'ANALYZED', performance.now() - start);
  const classifyStart = performance.now();
  const risk = classify({
    candidate: item,
    operations,
    baseline,
    changes: schemaChanges,
    failures,
    diagnostics,
    references: result.references,
    edges: dependencies.edges,
    policy: c.policy,
  });
  if (risk.findings.some((f) => f.ruleId === 'OBS-001')) limitations.push('Unexplained catalog change');
  await save('risk-findings.json', risk.findings);
  await save('experiment-requirements.json', risk.requiredScenarios);
  await p.event('policy', risk.riskLevel, performance.now() - classifyStart);
  const state = await freshness(item, options);
  signal?.throwIfAborted();
  if (state === 'STALE' || state === 'UNKNOWN')
    limitations.push('Pinned pull request is stale or could not be rechecked');
  const status =
    item.historyStatus === 'DIVERGED' || failures.some((f) => f.phase === 'baseline')
      ? 'BLOCKED'
      : limitations.length || !after
        ? 'PARTIAL'
        : 'COMPLETE';
  limitations.push(
    'Empty database raw SQL only. Populated data, production state, Prisma execution and workload safety are unverified.',
    'Dynamic queries and external consumers may be missing.',
  );
  return {
    version: 1,
    analysisId: id,
    candidate: item,
    status,
    freshness: state,
    baselineSnapshotId: baseline?.id,
    candidateSnapshotId: after?.id,
    candidateApplyStatus,
    execution: 'EMPTY_RAW_SQL',
    operations: safeArtifact(operations),
    diagnostics,
    schemaChanges,
    references: result.references,
    impacted,
    ...risk,
    evidenceIds,
    limitations,
    failures,
    analyzerVersion,
    policyVersion: c.policy.version,
  };
}
