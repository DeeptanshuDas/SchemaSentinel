import { z } from 'zod';
import { candidate, diagnostic, digest, objectRef, operation, source } from './migration.ts';
const strings = z.string().array();
const optionalText = z.string().nullable();
const catalog = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['schema', 'table', 'view', 'sequence']), definition: optionalText }),
  z.object({
    kind: z.literal('column'),
    ordinal: z.int(),
    type: z.string(),
    precision: optionalText,
    scale: optionalText,
    nullable: z.boolean(),
    default: optionalText,
    identity: z.string(),
    generated: z.string(),
  }),
  z.object({
    kind: z.literal('constraint'),
    type: z.string(),
    definition: z.string(),
    columns: strings,
    target: objectRef.nullable(),
    targetColumns: strings,
    onDelete: z.string(),
    onUpdate: z.string(),
    deferrable: z.boolean(),
    deferred: z.boolean(),
    validated: z.boolean(),
  }),
  z.object({
    kind: z.literal('index'),
    definition: z.string(),
    unique: z.boolean(),
    valid: z.boolean(),
    method: z.string(),
    keys: strings,
    include: strings,
    predicate: optionalText,
    nullsNotDistinct: z.boolean(),
  }),
  z.object({ kind: z.literal('type'), category: z.string(), values: strings }),
]);
export const entry = z.object({ ref: objectRef, data: catalog });
export type Entry = z.infer<typeof entry>;
export const edge = z.object({
  from: objectRef,
  dependsOn: objectRef,
  via: z.enum(['parent', 'column', 'foreign-key', 'type', 'view', 'pg_depend']),
  evidenceId: digest,
});
export type Edge = z.infer<typeof edge>;
export const snapshot = z.object({
  version: z.literal(1),
  id: digest,
  serverVersion: z.string(),
  searchPath: z.string(),
  objects: entry.array(),
  edges: edge.array(),
});
export type Snapshot = z.infer<typeof snapshot>;
export const change = z.object({
  action: z.enum(['ADDED', 'REMOVED', 'CHANGED', 'RENAMED', 'VALIDATED', 'UNVALIDATED', 'DEPENDENCIES']),
  before: entry.nullable(),
  after: entry.nullable(),
  operationIds: digest.array(),
  evidenceIds: digest.array(),
  observation: z.literal('CATALOG_OBSERVED'),
  uncertainRename: z.boolean(),
});
export type Change = z.infer<typeof change>;
export const reference = z.object({
  object: objectRef,
  source,
  type: z.enum(['PRISMA_MAPPING', 'PRISMA_MODEL', 'TYPESCRIPT', 'RAW_SQL']),
  confidence: z.enum(['DIRECT', 'HEURISTIC']),
});
export type Reference = z.infer<typeof reference>;
export const levels = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] as const;
const finding = z.object({
  id: digest,
  ruleId: z.string(),
  severity: z.enum(levels),
  dimension: z.enum([
    'DATA_INTEGRITY',
    'COMPATIBILITY',
    'AVAILABILITY',
    'HISTORY',
    'SECURITY',
    'UNKNOWN',
  ]),
  observation: z.enum(['STATIC_PREDICTION', 'CATALOG_OBSERVED', 'EXECUTION_ERROR', 'UNKNOWN']),
  operationIds: digest.array(),
  targets: objectRef.array(),
  evidenceIds: digest.array().min(1),
  rationale: z.string(),
  requiredScenarios: strings,
  requiresHumanReview: z.boolean(),
});
export type Finding = z.infer<typeof finding>;
const requirement = z.object({
  id: digest,
  kind: z.string(),
  required: z.literal(true),
  policyVersion: z.string(),
  ruleIds: strings,
  targets: objectRef.array(),
  fixtureProfile: z.string(),
  seed: z.int(),
  size: z.int(),
  checks: strings,
  reason: z.string(),
});
export type Requirement = z.infer<typeof requirement>;
export const failure = z.object({
  phase: z.enum(['baseline', 'candidate']),
  category: z.enum(['SQL', 'INFRASTRUCTURE', 'POLICY']),
  sqlstate: z
    .string()
    .regex(/^[A-Z0-9]{5}$/)
    .optional(),
  message: z.string(),
  elapsedMs: z.number(),
  operationId: digest.optional(),
});
export type Failure = z.infer<typeof failure>;
export const analysis = z.strictObject({
  version: z.literal(1),
  analysisId: digest,
  candidate,
  status: z.enum(['COMPLETE', 'PARTIAL', 'BLOCKED']),
  freshness: z.enum(['CURRENT', 'STALE', 'UNKNOWN', 'LOCAL']),
  baselineSnapshotId: digest.optional(),
  candidateSnapshotId: digest.optional(),
  candidateApplyStatus: z.enum(['NOT_RUN', 'PASSED', 'FAILED', 'UNSUPPORTED']),
  execution: z.literal('EMPTY_RAW_SQL'),
  operations: operation.array(),
  diagnostics: diagnostic.array(),
  schemaChanges: change.array(),
  references: reference.array(),
  impacted: objectRef.array(),
  findings: finding.array(),
  requiredScenarios: requirement.array(),
  humanDecisions: strings,
  riskLevel: z.enum([...levels, 'UNKNOWN']),
  evidenceIds: digest.array(),
  limitations: strings,
  failures: failure.array(),
  analyzerVersion: z.string(),
  policyVersion: z.string(),
});
export type MigrationAnalysis = z.infer<typeof analysis>;
