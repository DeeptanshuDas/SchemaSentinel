import { Worker } from 'node:worker_threads';
import { Duplex } from 'node:stream';
import { once } from 'node:events';
import pg from 'pg';
import type { Config } from '../config/analysis.ts';
import { config } from '../config/analysis.ts';
import { postgresParser, type Statement } from '../engines/sql-parser.ts';
import type { Failure } from '../contracts/analysis.ts';

export type Query = (text: string, values?: unknown[]) => Promise<unknown[]>;
export interface RehearsalHooks{
 baselineLength:number
 populate:(q:Query)=>Promise<void>
 verify:(q:Query)=>Promise<void>
}
export interface SandboxProvider {
  run<T>(
    config: Config,
    statements: Statement[],
    read: (query: Query) => Promise<T>,
    signal?: AbortSignal,
    rehearsal?:RehearsalHooks,
  ): Promise<T>;
}
export class ApplyError extends Error {
  readonly detail: Omit<Failure, 'phase'>;
  constructor(detail: Omit<Failure, 'phase'>) {
    super(detail.message);
    this.detail = detail;
  }
}
// node-postgres uses this private stream instead of opening a socket.
class MemoryWire extends Duplex {
  worker: Worker;
  idle = true;
  constructor(worker: Worker) {
    super();
    this.worker = worker;
  }
  setNoDelay() {}
  connect() {
    queueMicrotask(() => this.emit('connect'));
  }
  _read() {}
  _write(data: Buffer, _encoding: string, done: (err?: Error) => void) {
    if (data[0] === 88) {
      done();
      this.push(null);
      this.destroy();
      return;
    }
    this.worker.once('message', (bytes: Uint8Array) => {
      const buffer = Buffer.from(bytes);
      for (let i = 0; i + 5 <= buffer.length;) {
        const len = buffer.readInt32BE(i + 1);
        if (len < 4) break;
        if (buffer[i] === 90) this.idle = buffer[i + 5] === 73;
        i += len + 1;
      }
      this.push(buffer);
      done();
    });
    this.worker.postMessage(data);
  }
}
export const memorySandbox: SandboxProvider = {
  async run<T>(
    input: Config,
    statements: Statement[],
    read: (query: Query) => Promise<T>,
    signal?: AbortSignal,
    rehearsal?:RehearsalHooks,
  ) {
    const { analysis: a } = config.parse(input);
    signal?.throwIfAborted();
    if (
      !a.allowSchemaPreflight ||
      statements.some((s) => !s.operations.length || s.operations.some((o) => o.support !== 'SUPPORTED'))
    )
      throw new ApplyError({
        category: 'POLICY',
        message: 'Unsupported SQL or disabled preflight',
        elapsedMs: 0,
      });
    // Recheck the bytes at the execution boundary, independent of upstream metadata.
    for (const s of statements) {
      const { path, revision } = s.operations[0]!.source;
      const check = await postgresParser.parse({ path, revision, text: s.sql }, a.applicationSchemas);
      if (
        check.diagnostics.length ||
        check.statements.length !== 1 ||
        check.statements[0]!.operations.some((o) => o.support !== 'SUPPORTED')
      )
        throw new ApplyError({ category: 'POLICY', message: 'SQL rejected by sandbox', elapsedMs: 0 });
    }
    signal?.throwIfAborted();
    const worker = new Worker(new URL('./postgres-worker.ts', import.meta.url), {
      env: {},
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    const wire = new MemoryWire(worker);
    const client = new pg.Client({
      stream: () => wire,
      user: 'postgres',
      database: 'postgres',
      host: 'memory.invalid',
      password: 'unused',
      ssl: false,
      connectionTimeoutMillis: a.queryTimeoutMs,
      query_timeout: a.queryTimeoutMs,
    });
    const abort = () => wire.destroy(new Error('Sandbox cancelled'));
    const onError = () => wire.destroy(new Error('Sandbox unavailable'));
    worker.on('error', onError);
    wire.on('error', () => {});
    client.on('error', () => {});
    const deadline = AbortSignal.timeout(Math.min(180000, 30000 + a.queryTimeoutMs * 4));
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    stop.addEventListener('abort', abort, { once: true });
    try {
      await once(worker, 'message', { signal: stop });
      await client.connect();
      const path = a.applicationSchemas.map((n) => '"' + n + '"').join(', ');
      await client.query(
        'CREATE ROLE sentinel NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT; GRANT CREATE ON DATABASE postgres TO sentinel; GRANT CREATE ON SCHEMA public TO sentinel; SET ROLE sentinel; SET search_path TO ' +
          path +
          '; SET statement_timeout = ' +
          a.queryTimeoutMs +
          '; SET lock_timeout = ' +
          Math.min(a.queryTimeoutMs, 3000),
      );
      const query:Query=async(sql,params)=>(await client.query(sql,params)).rows
      for (const [index,s] of statements.entries()) {
        if(rehearsal?.baselineLength===index)await rehearsal.populate(query)
        stop.throwIfAborted();
        const start = performance.now();
        try {
          await client.query(s.sql);
        } catch (e) {
          stop.throwIfAborted();
          if (!(e instanceof pg.DatabaseError) || !e.code) throw e;
          throw new ApplyError({
            category: 'SQL',
            sqlstate: e.code,
            elapsedMs: performance.now() - start,
            operationId: s.operations[0]!.id,
            message: 'PostgreSQL rejected migration statement',
          });
        }
      }
      if (!wire.idle)
        throw new ApplyError({
          category: 'POLICY',
          elapsedMs: 0,
          message: 'Migration left transaction open',
        });
      if(rehearsal)await rehearsal.verify(query)
      await client.query('BEGIN READ ONLY');
      const data = await read(async (sql, values) => (await client.query(sql, values)).rows);
      await client.query('COMMIT');
      stop.throwIfAborted();
      return data;
    } finally {
      stop.removeEventListener('abort', abort);
      wire.destroy();
      await worker.terminate();
    }
  },
};
