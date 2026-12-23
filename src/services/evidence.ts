import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { candidate, canonical, digest, hash, type Candidate } from '../contracts/migration.ts';
import { analysis, type MigrationAnalysis } from '../contracts/analysis.ts';
import type { Discovery } from '../integrations/repository.ts';

export interface Progress {
  put(name: string, value: unknown): Promise<string>;
  event(
    stage: string,
    outcome: string,
    elapsedMs: number,
    evidenceId?: string,
    reason?: string,
  ): Promise<void>;
}
export interface Persistence {
  discovery?(result: Discovery, elapsedMs: number): Promise<void>;
  saveCandidate(c: Candidate): Promise<void>;
  candidate(id: string): Promise<Candidate>;
  load(id: string): Promise<MigrationAnalysis | undefined>;
  commit(id: string, build: (p: Progress) => Promise<MigrationAnalysis>): Promise<MigrationAnalysis>;
}
const filename = z.string().regex(/^[a-z-]+\.jsonl?$/);
const pointer = z.object({ attempt: z.uuid(), checksum: digest });
const manifest = z.object({
  version: z.literal(1),
  analysisId: digest,
  artifacts: z.record(filename, digest),
});
export function redact(text: string) {
  return text
    .replace(/\b(?:postgres(?:ql)?|https?):\/\/[^\s'"@]+@[^\s'"]+/gi, '[redacted-uri]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[\w-]{8,}/gi, '[redacted-token]')
    .replace(/(bearer\s+|(?:password|token|secret|api[_-]?key)\s*[=:]\s*)[^\s'";]+/gi, '$1[redacted]');
}
export function safeArtifact<T>(data: T): T {
  return JSON.parse(
    JSON.stringify(data, (k, v) => {
      if (typeof v !== 'string') return v;
      if (['text', 'default', 'predicate', 'definition'].includes(k)) {
        return redact(
          v.replace(/'(?:''|[^'])*'/g, (value) => "'[literal-" + hash(value).slice(0, 16) + "]'"),
        );
      }
      return v;
    }),
  );
}
async function atomic(path: string, data: string) {
  const tmp = path + '.' + randomUUID();
  await writeFile(tmp, data, { flag: 'wx', mode: 0o600 });
  await rename(tmp, path);
}
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT';
export class FileEvidence implements Persistence {
  readonly root: string;
  constructor(root = 'runs') {
    this.root = root;
  }
  async discovery(result: Discovery, elapsedMs: number) {
    const dir = join(this.root, 'discovery');
    await mkdir(dir, { recursive: true });
    const correlationId = randomUUID(),
      timestamp = new Date().toISOString();
    const event = {
      timestamp,
      correlationId,
      stage: 'discovery',
      outcome: result.complete ? 'COMPLETE' : 'PARTIAL',
      elapsedMs,
      evidenceId: hash(result),
      candidateIds: result.candidates.map((c) => c.id),
      ignored: result.ignored,
      retryReasons: result.retries,
    };
    await atomic(join(dir, correlationId + '.json'), canonical(event));
  }
  async saveCandidate(input: Candidate) {
    const c = candidate.parse(input),
      dir = join(this.root, 'candidates');
    await mkdir(dir, { recursive: true });
    await atomic(join(dir, c.id + '.json'), canonical(c));
  }
  async candidate(id: string) {
    const c = candidate.parse(
      JSON.parse(await readFile(join(this.root, 'candidates', digest.parse(id) + '.json'), 'utf8')),
    );
    if (c.id !== id) throw Error('Incorrect candidate identity');
    return c;
  }
  async load(id: string) {
    const dir = join(this.root, digest.parse(id));
    try {
      const p = pointer.parse(JSON.parse(await readFile(join(dir, 'current.json'), 'utf8')));
      const run = join(dir, p.attempt);
      const raw = await readFile(join(run, 'manifest.json'), 'utf8');
      if (hash(raw) !== p.checksum) return;
      const m = manifest.parse(JSON.parse(raw));
      if (m.analysisId !== id) return;
      let report: MigrationAnalysis | undefined;
      for (const [file, checksum] of Object.entries(m.artifacts)) {
        const data = await readFile(join(run, file), 'utf8');
        if (hash(data) !== checksum) return;
        if (file === 'analysis.json') report = analysis.parse(JSON.parse(data));
      }
      return report?.analysisId === id ? report : undefined;
    } catch (e) {
      if (missing(e) || e instanceof SyntaxError || e instanceof z.ZodError) return;
      throw e;
    }
  }
  async commit(id: string, build: (p: Progress) => Promise<MigrationAnalysis>) {
    const dir = join(this.root, digest.parse(id)),
      attempt = randomUUID(),
      run = join(dir, attempt);
    await mkdir(dir, { recursive: true });
    const lock = join(dir, 'writer.lock');
    const lease = await open(lock, 'wx');
    try {
      await lease.writeFile(canonical({ pid: process.pid, attempt }));
      await mkdir(run);
      const artifacts: Record<string, string> = {};
      const events = await open(join(run, 'events.jsonl'), 'wx', 0o600);
      const progress: Progress = {
        async put(name, value) {
          const data = canonical(value);
          await writeFile(join(run, filename.parse(name)), data, { flag: 'wx', mode: 0o600 });
          return (artifacts[name] = hash(data));
        },
        async event(stage, outcome, elapsedMs, evidenceId, reason) {
          await events.writeFile(
            canonical({
              timestamp: new Date().toISOString(),
              stage,
              outcome,
              elapsedMs,
              evidenceId,
              reason,
              correlationId: id,
            }) + '\n',
          );
        },
      };
      let report: MigrationAnalysis;
      try {
        report = analysis.parse(await build(progress));
        if (report.analysisId !== id) throw Error('Invalid analysis key');
        await progress.put('analysis.json', report);
        await progress.event('analysis', report.status, 0, artifacts['analysis.json']);
      } catch (e) {
        await progress.event('analysis', 'INTERRUPTED', 0);
        throw e;
      } finally {
        await events.close();
      }
      artifacts['events.jsonl'] = hash(await readFile(join(run, 'events.jsonl')));
      const body = canonical(manifest.parse({ version: 1, analysisId: id, artifacts }));
      await atomic(join(run, 'manifest.json'), body);
      await atomic(join(dir, 'current.json'), canonical({ attempt, checksum: hash(body) }));
      return report;
    } finally {
      await lease.close();
      await unlink(lock);
    }
  }
}
