import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';
import { z } from 'zod';
import { slug, path } from '../contracts/migration.ts';
const limit = (max: number, def: number) => z.int().positive().max(max).default(def);
export const schemaName = z
  .string()
  .regex(/^[a-z_][a-z0-9_]{0,62}$/)
  .refine((n) => !n.startsWith('pg_') && n !== 'information_schema');
export const config = z.strictObject({
  version: z.literal(1),
  omega: z.strictObject({
    workflowVersion: z.literal('migration-v1'),
    maxConcurrentMigrations: z.int().min(1).max(4),
    maxConcurrentExperiments: z.int().min(1).max(4),
    maxAgentTurns: z.int().min(1).max(8),
    maxAgentOutputBytes: z.int().min(1024).max(32768),
    maxInfraAttempts: z.int().min(1).max(6),
    maxInvalidOutputAttempts: z.int().min(1).max(3),
    maxModelCalls: z.int().min(5).max(40),
    maxOutputTokens: z.int().min(256).max(8192),
    modelTimeoutMs: z.int().min(1000).max(120000),
    maxToolCalls: z.int().min(8).max(100),
    maxExperiments: z.int().min(1).max(100),
    leaseTimeoutMs: z.int().min(2000).max(300000),
    heartbeatIntervalMs: z.int().min(250).max(60000)
  }).refine(v=>v.heartbeatIntervalMs*2<v.leaseTimeoutMs),
  nightShift: z.strictObject({
    durationHours:z.number().positive().max(24),
    discoveryIntervalMinutes:z.number().positive().max(1440),
    timezone:z.string().refine(zone=>{try{new Intl.DateTimeFormat('en',{timeZone:zone});return true}catch{return false}}),
    drainTimeoutMs:z.int().min(1000).max(900000)
  }),
  repository: z.strictObject({
    owner: slug,
    name: slug,
    baseBranch: path,
    migrationRoots: path.array().min(1).max(20),
    schemaPaths: path.array().max(20),
    querySurfaces: path.array().max(20).default(['src/**/*.ts', 'src/**/*.tsx']),
    framework: z.enum(['PRISMA', 'SQL']).default('PRISMA'),
  }),
  analysis: z.strictObject({
    includeDrafts: z.boolean().default(true),
    maxPullRequests: limit(100, 30),
    maxFilesPerCandidate: limit(3000, 250),
    maxSqlFileBytes: limit(4194304, 1048576),
    maxSourceFiles: limit(500, 80),
    postgresMajorVersion: z.literal(17),
    applicationSchemas: schemaName.array().min(1).max(16),
    queryTimeoutMs: limit(60000, 15000),
    allowSchemaPreflight: z.boolean().default(true),
  }),
  policy: z.strictObject({
    version: z.string().min(1).max(64),
    deploymentOrder: z.enum(['database-first', 'application-first']),
    requireHumanApprovalForDestructiveChanges: z.literal(true),
    allowProductionConnections: z.literal(false),
    seed: z.int().nonnegative(),
    datasetSize: limit(1000000, 1000),
  }),
});
export type Config = z.infer<typeof config>;
export async function loadConfig() {
  return config.parse(parse(await readFile('schemasentinel.yml', 'utf8'), { maxAliasCount: 0 }));
}
