import { z } from 'zod';
import { digest } from '../contracts/migration.ts';
import { analyzeMigrationCandidate, discover, type AnalysisOptions } from '../services/analysis.ts';
import { FileEvidence } from '../services/evidence.ts';

const page = z.strictObject({
  analysisId: digest,
  offset: z.int().min(0).default(0),
  limit: z.int().min(1).max(25).default(10),
});
const summarize = z.strictObject({ candidateId: digest });
const search = z.strictObject({ pr: z.int().positive().optional(), offset: z.int().min(0).default(0) });
function bounded(value: unknown) {
  const data = z.json().parse(JSON.parse(JSON.stringify(value)));
  if (Buffer.byteLength(JSON.stringify(data)) > 32768)
    throw Error('Reduce page size or use the authorized artifact reader');
  return data;
}
export function analysisTools(options: AnalysisOptions) {
  const store = options.store ?? new FileEvidence();
  function define<T extends z.ZodType>(
    schema: T,
    description: string,
    run: (input: z.output<T>) => Promise<unknown>,
  ) {
    return {
      schema,
      description,
      execute: async (value: unknown) => bounded(await run(schema.parse(value))),
    };
  }
  function read(field: 'operations' | 'schemaChanges' | 'findings' | 'requiredScenarios') {
    return define(
      page,
      'Read a verified page of migration ' + field,
      async ({ analysisId, offset, limit }) => {
        const report = await store.load(analysisId);
        if (!report) throw Error('Analysis unavailable or corrupt');
        const rows = report[field].slice(offset, offset + limit).map((row) => {
          if ('support' in row)
            return {
              id: row.id,
              kind: row.kind,
              support: row.support,
              object: row.object,
              source: row.source,
            };
          if ('action' in row)
            return {
              action: row.action,
              before: row.before?.ref,
              after: row.after?.ref,
              operationIds: row.operationIds,
              evidenceIds: row.evidenceIds,
            };
          return row;
        });
        return { analysisId, artifact: field, offset, total: report[field].length, rows };
      },
    );
  }
  return {
    discover_migration_candidates: define(
      search,
      'Discover pinned migrations in the configured repository',
      async ({ pr, offset }) => {
        const r = await discover(options, pr);
        return {
          complete: r.complete,
          ignored: r.ignored.slice(0, 10),
          total: r.candidates.length,
          candidates: r.candidates
            .slice(offset, offset + 10)
            .map(({ id, revision, historyStatus }) => ({ id, revision, historyStatus })),
        };
      },
    ),
    analyze_migration: define(
      summarize,
      'Analyze a discovered immutable candidate',
      async ({ candidateId }) => {
        const r = await analyzeMigrationCandidate(candidateId, options);
        return {
          analysisId: r.analysisId,
          status: r.status,
          freshness: r.freshness,
          riskLevel: r.riskLevel,
          candidateApplyStatus: r.candidateApplyStatus,
          findings: r.findings.length,
          mandatoryExperiments: r.requiredScenarios.length,
          humanDecisions: r.humanDecisions.length,
          evidenceIds: r.evidenceIds,
          limitations: r.limitations.slice(0, 10),
        };
      },
    ),
    get_migration_operations: read('operations'),
    get_schema_diff: read('schemaChanges'),
    get_risk_findings: read('findings'),
    get_required_experiments: read('requiredScenarios'),
  };
}
export async function omegaTools(options: AnalysisOptions) {
  const { tool } = await import('@future-agi/omega-sdk');
  return Object.entries(analysisTools(options)).map(([name, t]) =>
    tool<unknown, ReturnType<typeof bounded>>({
      name,
      description: t.description,
      schema: t.schema,
      execute: t.execute,
    }),
  );
}
