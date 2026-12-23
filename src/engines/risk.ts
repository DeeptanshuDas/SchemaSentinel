import {
  levels,
  type Finding,
  type Requirement,
  type Change,
  type Reference,
  type Snapshot,
  type Failure,
  type Edge,
} from '../contracts/analysis.ts';
import {
  compare,
  hash,
  key,
  type Candidate,
  type Diagnostic,
  type Operation,
  type Ref,
} from '../contracts/migration.ts';
import type { Config } from '../config/analysis.ts';
import { dependents, matchesObject } from './diff.ts';

type Context = {
  candidate: Candidate;
  operations: Operation[];
  baseline?: Snapshot;
  changes: Change[];
  diagnostics: Diagnostic[];
  failures: Failure[];
  references: Reference[];
  edges: Edge[];
  policy: Config['policy'];
};
type Severity = Finding['severity'];
type Dimension = Finding['dimension'];
type Emit = (
  rule: string,
  severity: Severity,
  dimension: Dimension,
  reason: string,
  scenarios: string,
  review?: boolean,
  observation?: Finding['observation'],
  evidence?: string[],
  targets?: Ref[],
) => void;
export type Rule = (operation: Operation, context: Context, emit: Emit) => void;
const integrity = 'DATA_INTEGRITY',
  compatibility = 'COMPATIBILITY',
  availability = 'AVAILABILITY';
function table(r: Ref): Ref {
  return { kind: 'table', schema: r.schema, name: r.parent ?? r.name };
}
function permitsOrphans(o: Operation, c: Context) {
  const d = o.details;
  if (d.kind !== 'ADD_FOREIGN_KEY' || !o.object || !c.baseline) return false;
  const t = table(o.object);
  const columns = c.baseline.objects.filter(
    (e) => e.ref.kind === 'column' && e.ref.parent === t.name && e.ref.schema === t.schema,
  );
  if (!d.columns.every((col) => columns.some((e) => e.ref.name === col))) return false;
  return !c.baseline.objects.some(
    ({ ref, data }) =>
      data.kind === 'constraint' &&
      data.type === 'f' &&
      data.validated &&
      ref.schema === t.schema &&
      ref.parent === t.name &&
      hash(data.target) === hash(d.target) &&
      hash(data.columns) === hash(d.columns) &&
      (!d.targetColumns?.length || hash(data.targetColumns) === hash(d.targetColumns)),
  );
}
const ddl: Rule = ({ details: d, object: r }, c, emit) => {
  if ((r && 'cascade' in d && d.cascade) || ['DROP_COLUMN', 'DROP_TABLE', 'DROP_TYPE'].includes(d.kind))
    emit(
      'DDL-005',
      'CRITICAL',
      integrity,
      'Removal may destroy protected values or dependent objects.',
      'PROTECTED_DATA_PRESERVATION OLD_APP_NEW_SCHEMA NEW_APP_NEW_SCHEMA HUMAN_APPROVAL',
      true,
    );
  switch (d.kind) {
    case 'ADD_COLUMN':
      if (d.nullable)
        emit(
          'DDL-001',
          'LOW',
          compatibility,
          'Check existing readers and writers with a nullable field.',
          'BASELINE_VALID NORMAL OLD_APP_NEW_SCHEMA NEW_APP_NEW_SCHEMA',
        );
      else {
        const defaulted =
          (!!d.default && !/^NULL$/i.test(d.default.text)) || !!d.generated || !!d.identity;
        emit(
          'DDL-002',
          defaulted ? 'MEDIUM' : 'HIGH',
          integrity,
          defaulted
            ? 'Verify default semantics and old writers.'
            : 'Existing rows and old writers may lack a required value.',
          'EMPTY POPULATED OLD_APP_NEW_SCHEMA WRITE_COMPATIBILITY DEFAULT_SEMANTICS',
        );
      }
      break;
    case 'SET_NOT_NULL': {
      const existing = c.baseline?.objects.find((e) => r && matchesObject(r, e.ref));
      const nullable = existing?.data.kind !== 'column' || existing.data.nullable;
      emit(
        'DDL-003',
        nullable ? 'HIGH' : 'MEDIUM',
        integrity,
        'Verify legacy nulls and backfill completeness.',
        (nullable ? 'EXISTING_NULLS ' : '') + 'NORMAL PARTIAL_BACKFILL WRITE_COMPATIBILITY',
      );
      break;
    }
    case 'RENAME_TABLE':
    case 'RENAME_COLUMN':
      emit(
        'DDL-004',
        'HIGH',
        compatibility,
        'Names may still be used by deployed consumers.',
        'OLD_APP_NEW_SCHEMA NEW_APP_NEW_SCHEMA',
      );
      break;
    case 'ALTER_COLUMN_TYPE':
      emit(
        'DDL-006',
        'HIGH',
        integrity,
        'Conversion may reject values, lose precision or change representation.',
        'VALID INVALID_CONVERSION BOUNDARY INFORMATION_PRESERVATION',
      );
      break;
    case 'SET_DEFAULT':
    case 'DROP_DEFAULT':
    case 'ALTER_ENUM':
    case 'DROP_VIEW':
    case 'RENAME_INDEX':
      emit(
        'DDL-007',
        d.kind === 'DROP_VIEW' ? 'HIGH' : 'MEDIUM',
        compatibility,
        'Existing consumers may rely on the prior definition.',
        'OLD_APP_NEW_SCHEMA NEW_APP_NEW_SCHEMA WRITE_COMPATIBILITY',
        d.kind.startsWith('DROP'),
      );
      break;
    case 'CREATE_TABLE':
    case 'CREATE_SCHEMA':
    case 'CREATE_ENUM':
    case 'CREATE_VIEW':
      emit(
        'DDL-008',
        'LOW',
        compatibility,
        'Check introduction of new database objects.',
        'EMPTY NORMAL NEW_APP_NEW_SCHEMA',
      );
  }
};
const constraints: Rule = (o, c, emit) => {
  const d = o.details;
  if (d.kind === 'ADD_PRIMARY_KEY' || d.kind === 'ADD_UNIQUE' || (d.kind === 'CREATE_INDEX' && d.unique))
    emit(
      'CON-001',
      'HIGH',
      integrity,
      'Evaluate duplicates and null semantics over the full key, expressions and predicate.',
      'NORMAL DUPLICATE_VALUES NULL_SEMANTICS CONCURRENT_WRITES',
    );
  if (d.kind === 'ADD_FOREIGN_KEY')
    emit(
      'CON-002',
      'HIGH',
      integrity,
      d.notValid
        ? 'Existing references need later validation. New writes are checked.'
        : 'Existing references and parent or child writes may violate the new key.',
      'BASELINE_VALID PARENT_CHILD_WRITES VALIDATE_EXISTING ' +
        (permitsOrphans(o, c) ? 'LEGACY_ORPHAN_VALUES' : 'CHECK_ORPHAN_FEASIBILITY'),
    );
  if (d.kind === 'ADD_CHECK' || d.kind === 'VALIDATE_CONSTRAINT')
    emit(
      'CON-003',
      d.kind === 'ADD_CHECK' && d.notValid ? 'MEDIUM' : 'HIGH',
      integrity,
      d.kind === 'ADD_CHECK' && d.notValid
        ? 'Validation deferred for existing rows only.'
        : 'Existing rows may fail validation.',
      'EXISTING_VIOLATIONS BOUNDARY WRITE_COMPATIBILITY VALIDATE_EXISTING',
    );
  const uniqueIndex =
    d.kind === 'DROP_INDEX' &&
    c.baseline?.objects.some(
      (e) => o.object && matchesObject(o.object, e.ref) && e.data.kind === 'index' && e.data.unique,
    );
  if (d.kind === 'DROP_CONSTRAINT' || d.kind === 'DROP_NOT_NULL' || uniqueIndex)
    emit(
      'CON-004',
      'HIGH',
      integrity,
      'Removing enforcement can permit invalid writes.',
      'BUSINESS_INVARIANTS INVALID_WRITES',
      true,
    );
};
const workload: Rule = (o, c, emit) => {
  const d = o.details;
  if (d.kind === 'CREATE_INDEX') {
    const existing =
      !c.baseline || c.baseline.objects.some((e) => o.object && matchesObject(table(o.object), e.ref));
    emit(
      d.concurrently ? 'IDX-002' : 'IDX-001',
      d.concurrently || !existing ? 'LOW' : 'MEDIUM',
      availability,
      'Measure write interference, lock latency and index validity.',
      'CONCURRENT_READS CONCURRENT_WRITES LOCK_THRESHOLDS INDEX_VALIDITY',
    );
  }
  if (d.kind === 'DROP_INDEX')
    emit(
      'IDX-003',
      'MEDIUM',
      availability,
      'Query plans and dependencies may rely on this index.',
      'QUERY_PERFORMANCE DEPENDENCY_REVIEW',
      true,
    );
  if ('concurrently' in d && d.concurrently)
    emit(
      'TX-001',
      'HIGH',
      availability,
      'Concurrent index commands require framework transaction checks.',
      'FRAMEWORK_PARITY TRANSACTION_BOUNDARIES',
    );
  if (
    d.kind === 'TRUNCATE_TABLE' ||
    d.kind === 'DELETE_DATA' ||
    d.kind === 'UPDATE_DATA' ||
    d.kind === 'INSERT_DATA'
  ) {
    const critical =
      d.kind === 'TRUNCATE_TABLE' ||
      (d.kind !== 'INSERT_DATA' && 'unconditional' in d && d.unconditional);
    emit(
      'DATA-001',
      critical ? 'CRITICAL' : 'HIGH',
      integrity,
      'Data changes require an approved mapping and measured preservation checks. Row counts are unknown.',
      'PROTECTED_DATA_PRESERVATION RECORD_COUNTS FINGERPRINTS MAPPING_APPROVAL RERUN BUSINESS_INVARIANTS',
      true,
    );
  }
};
const coverage: Rule = (o, c, emit) => {
  if (o.support !== 'SUPPORTED')
    emit(
      'UNK-001',
      'HIGH',
      'UNKNOWN',
      'Unsupported or restricted PostgreSQL semantics.',
      'MANUAL_REVIEW TARGETED_PROPOSAL',
      true,
    );
  if (!o.object) return;
  const r = o.object;
  const roots = [
    r,
    ...c.changes
      .filter((ch) => ch.operationIds.includes(o.id))
      .flatMap((ch) => [ch.before?.ref, ch.after?.ref].filter((v): v is Ref => !!v)),
  ];
  const deps = dependents(c.edges, [r]);
  const refs = c.references.filter((ref) => roots.some((t) => matchesObject(ref.object, t)));
  if (refs.length || deps.length) {
    const edges = c.edges.filter((e) => deps.some((dep) => matchesObject(dep, e.from)));
    emit(
      'DEP-001',
      o.kind === 'ADD_COLUMN' ? 'LOW' : 'MEDIUM',
      compatibility,
      'References or dependencies warrant targeted integration checks.',
      'DOWNSTREAM_COMPATIBILITY DEPENDENCY_REVIEW',
      false,
      'STATIC_PREDICTION',
      [...refs.map((ref) => ref.source.contentSha256), ...edges.map((e) => e.evidenceId)],
      [r, ...deps],
    );
  }
};
export const rules: readonly Rule[] = [ddl, constraints, workload, coverage];
export function classify(c: Context, registry = rules) {
  const findings = new Map<string, Finding>();
  const bind =
    (op?: Operation): Emit =>
    (
      ruleId,
      severity,
      dimension,
      rationale,
      scenarios,
      requiresHumanReview = false,
      observation = 'STATIC_PREDICTION',
      evidence = [],
      targets = op?.object ? [op.object] : [],
    ) => {
      const operationIds = op ? [op.id] : [];
      const evidenceIds = [...new Set([op?.source.contentSha256 ?? c.candidate.id, ...evidence])];
      const id = hash([ruleId, targets, operationIds, op ? null : evidenceIds]);
      findings.set(id, {
        id,
        ruleId,
        severity,
        dimension,
        observation,
        operationIds,
        evidenceIds,
        rationale,
        targets,
        requiredScenarios: scenarios.trim().split(/ +/),
        requiresHumanReview,
      });
    };
  const emit = bind(),
    m = c.candidate;
  if (m.historyStatus === 'DIVERGED' && m.files.some((f) => f.status !== 'ADDED'))
    emit(
      'HIST-001',
      'CRITICAL',
      'HISTORY',
      'A migration present at the pinned baseline changed or disappeared. Deployment state is unknown.',
      'HISTORY_VALIDATION HUMAN_APPROVAL',
      true,
    );
  if (m.historyStatus !== 'APPEND_ONLY' || !m.files.length)
    emit(
      'HIST-002',
      'HIGH',
      'HISTORY',
      'Validate history, schema consistency and rebase requirements before planning.',
      'SCHEMA_CONSISTENCY BASELINE_VALID HISTORY_VALIDATION',
      true,
    );
  if (m.files.length && !m.schemaFiles.length && m.framework === 'PRISMA')
    emit(
      'HIST-003',
      'LOW',
      'HISTORY',
      'Check migration intent against unchanged Prisma sources.',
      'SCHEMA_CONSISTENCY',
      true,
    );
  for (const o of c.operations) for (const rule of registry) rule(o, c, bind(o));
  for (const d of c.diagnostics)
    emit(
      'UNK-001',
      'HIGH',
      'UNKNOWN',
      'Incomplete PostgreSQL syntax coverage.',
      'MANUAL_REVIEW TARGETED_PROPOSAL',
      true,
      'UNKNOWN',
      [d.source.contentSha256],
    );
  for (const f of c.failures) {
    const sql = f.category === 'SQL';
    bind(c.operations.find((o) => o.id === f.operationId))(
      sql ? 'EXEC-001' : f.category === 'POLICY' ? 'UNK-001' : 'INFRA-001',
      'HIGH',
      sql ? 'DATA_INTEGRITY' : 'UNKNOWN',
      f.phase + ' ' + f.message + (f.sqlstate ? ' SQLSTATE ' + f.sqlstate : ''),
      sql
        ? 'REPRODUCE_FAILURE POPULATED'
        : f.category === 'POLICY'
          ? 'MANUAL_REVIEW TARGETED_PROPOSAL'
          : 'RESTORE_SANDBOX',
      true,
      sql ? 'EXECUTION_ERROR' : 'UNKNOWN',
      [hash(f)],
    );
  }
  for (const ch of c.changes)
    if (!ch.operationIds.length)
      emit(
        'OBS-001',
        'HIGH',
        'UNKNOWN',
        'Catalog delta lacks a supported attribution.',
        'MANUAL_REVIEW TARGETED_PROPOSAL',
        true,
        'CATALOG_OBSERVED',
        ch.evidenceIds,
        [(ch.after ?? ch.before)!.ref],
      );
  const result = [...findings.values()].sort((a, b) => compare(a.id, b.id));
  const riskLevel: Severity | 'UNKNOWN' =
    levels[Math.max(-1, ...result.map((f) => levels.indexOf(f.severity)))] ?? 'UNKNOWN';
  return {
    findings: result,
    riskLevel,
    humanDecisions: result.filter((f) => f.requiresHumanReview).map((f) => f.id),
    requiredScenarios: plan(result, c.policy),
  };
}
export function plan(findings: Finding[], policy: Config['policy']): Requirement[] {
  const groups = new Map<string, Requirement>();
  for (const f of findings)
    for (const kind of f.requiredScenarios) {
      const id = hash([kind, f.targets, policy]);
      const existing = groups.get(id);
      if (existing) {
        if (!existing.ruleIds.includes(f.ruleId)) existing.ruleIds.push(f.ruleId);
        existing.ruleIds.sort();
        continue;
      }
      const checks = [kind, 'CAPTURE_EVIDENCE'];
      if (kind.includes('PRESERVATION')) checks.push('COMPARE_ROW_COUNTS', 'COMPARE_FINGERPRINTS');
      if (kind.includes('APP_') || kind.includes('COMPATIBILITY'))
        checks.push('VERIFY_READS', 'VERIFY_WRITES', policy.deploymentOrder);
      if (kind === 'LOCK_THRESHOLDS') checks.push('MEASURE_LOCK_WAIT', 'MEASURE_LATENCY');
      groups.set(id, {
        id,
        kind,
        required: true,
        policyVersion: policy.version,
        ruleIds: [f.ruleId],
        targets: f.targets,
        fixtureProfile: kind,
        seed: policy.seed,
        size: kind === 'EMPTY' ? 0 : policy.datasetSize,
        checks,
        reason: f.rationale,
      });
    }
  return [...groups.values()].sort((a, b) => compare(a.id, b.id));
}
