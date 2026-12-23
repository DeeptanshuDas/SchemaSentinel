import { createHash } from 'node:crypto';
import { z } from 'zod';

export const canonical = (data: unknown) =>
  JSON.stringify(data, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
export const hash = (v: unknown) =>
  createHash('sha256')
    .update(typeof v === 'string' || Buffer.isBuffer(v) ? v : canonical(v))
    .digest('hex');
export const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const slug = z
  .string()
  .regex(/^[\w.-]{1,100}$/)
  .refine((s) => s !== '.' && s !== '..');
export const repository = z
  .string()
  .refine(
    (s) => s.split('/').length === 2 && s.split('/').every((part) => slug.safeParse(part).success),
  );
export const path = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (s) =>
      !/[\\:\x00-\x1f]/.test(s) &&
      s
        .split('/')
        .every((part) => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
  );
export const revision = z.strictObject({
  repository,
  headRepository: repository,
  baseSha: sha,
  headSha: sha,
  mergeBaseSha: sha.optional(),
  pullRequestNumber: z.int().positive().optional(),
  draft: z.boolean().optional(),
});
export type Revision = z.infer<typeof revision>;
const migrationFile = z.strictObject({
  path,
  status: z.enum(['ADDED', 'MODIFIED', 'DELETED', 'RENAMED']),
  previousPath: path.optional(),
  baselineHash: digest.optional(),
  candidateHash: digest.optional(),
  order: z.int().nonnegative(),
});
export const candidateBody = z.strictObject({
  version: z.literal(1),
  revision,
  framework: z.enum(['PRISMA', 'SQL']),
  files: migrationFile.array(),
  schemaFiles: path.array(),
  schemaHashes: z.array(
    z.object({ path, baselineHash: digest.optional(), candidateHash: digest.optional() }),
  ),
  historyStatus: z.enum(['APPEND_ONLY', 'DIVERGED', 'UNKNOWN']),
  baselineComplete: z.boolean(),
  baseline: z.array(z.object({ path, hash: digest })),
  changedPaths: path.array(),
  limitations: z.string().array(),
});
export const candidate = candidateBody
  .extend({ id: digest })
  .refine(({ id, ...body }) => id === hash(body));
export type Candidate = z.infer<typeof candidate>;
export const objectRef = z.strictObject({
  schema: z.string(),
  kind: z.enum(['schema', 'table', 'column', 'constraint', 'index', 'view', 'type', 'sequence']),
  name: z.string(),
  parent: z.string().optional(),
});
export type Ref = z.infer<typeof objectRef>;
export const key = (ref: Ref) => canonical(ref);
export const source = z.strictObject({
  path,
  revision: sha,
  startLine: z.int().positive().nullable(),
  endLine: z.int().positive().nullable(),
  startByte: z.int().nonnegative().optional(),
  endByte: z.int().nonnegative().optional(),
  statementIndex: z.int().nonnegative().optional(),
  contentSha256: digest,
});
export type Source = z.infer<typeof source>;
export const diagnostic = z.object({ source, message: z.string(), position: z.int().optional() });
export type Diagnostic = z.infer<typeof diagnostic>;
const expression = z.object({ text: z.string(), node: z.string(), astHash: digest });
const names = z.string().array();
const flags = {
  ifExists: z.boolean().optional(),
  ifNotExists: z.boolean().optional(),
  cascade: z.boolean().optional(),
  concurrently: z.boolean().optional(),
};
const column = z.object({
  name: z.string(),
  type: z.string(),
  nullable: z.boolean(),
  default: expression.optional(),
  generated: expression.optional(),
  identity: z.string().optional(),
});
export type Column = z.infer<typeof column>;
const simple = z.object({
  kind: z.enum([
    'DROP_TABLE',
    'DROP_COLUMN',
    'DROP_CONSTRAINT',
    'VALIDATE_CONSTRAINT',
    'DROP_DEFAULT',
    'SET_NOT_NULL',
    'DROP_NOT_NULL',
    'DROP_INDEX',
    'DROP_TYPE',
    'DROP_VIEW',
    'TRUNCATE_TABLE',
    'CREATE_SCHEMA',
  ]),
  ...flags,
});
export const details = z.discriminatedUnion('kind', [
  simple,
  z.object({ kind: z.literal('CREATE_TABLE'), columns: column.array(), ...flags }),
  column.extend({ kind: z.literal('ADD_COLUMN'), ...flags }),
  z.object({
    kind: z.enum(['RENAME_TABLE', 'RENAME_COLUMN', 'RENAME_INDEX']),
    newName: z.string(),
    ...flags,
  }),
  z.object({
    kind: z.literal('ALTER_COLUMN_TYPE'),
    type: z.string(),
    using: expression.optional(),
    ...flags,
  }),
  z.object({ kind: z.literal('SET_DEFAULT'), default: expression, ...flags }),
  z.object({
    kind: z.enum(['ADD_UNIQUE', 'ADD_PRIMARY_KEY', 'ADD_CHECK', 'ADD_FOREIGN_KEY']),
    columns: names,
    check: expression.optional(),
    target: objectRef.optional(),
    targetColumns: names.optional(),
    onDelete: z.string().optional(),
    onUpdate: z.string().optional(),
    deferrable: z.boolean(),
    initiallyDeferred: z.boolean(),
    notValid: z.boolean(),
    nullsNotDistinct: z.boolean(),
    ...flags,
  }),
  z.object({
    kind: z.literal('CREATE_INDEX'),
    keys: expression.array(),
    include: names,
    method: z.string(),
    unique: z.boolean(),
    nullsNotDistinct: z.boolean(),
    predicate: expression.optional(),
    ...flags,
  }),
  z.object({
    kind: z.enum(['ALTER_ENUM', 'CREATE_ENUM']),
    values: names,
    oldValue: z.string().optional(),
    neighbor: z.string().optional(),
    after: z.boolean().optional(),
    ...flags,
  }),
  z.object({
    kind: z.enum(['INSERT_DATA', 'UPDATE_DATA', 'DELETE_DATA']),
    unconditional: z.boolean(),
    predicate: expression.optional(),
    assignments: expression.array(),
    ...flags,
  }),
  z.object({ kind: z.literal('CREATE_VIEW'), query: expression, ...flags }),
  z.object({ kind: z.literal('TRANSACTION_CONTROL'), action: z.string() }),
  z.object({ kind: z.literal('UNKNOWN'), node: z.string() }),
]);
export type Details = z.infer<typeof details>;
export const operation = z
  .strictObject({
    id: digest,
    kind: z.custom<Details['kind']>((v) => typeof v === 'string'),
    object: objectRef.nullable(),
    details,
    source,
    support: z.enum(['SUPPORTED', 'PARTIAL', 'UNSUPPORTED']),
  })
  .refine((o) => o.kind === o.details.kind);
export type Operation = z.infer<typeof operation>;
