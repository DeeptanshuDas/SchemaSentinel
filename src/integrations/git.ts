import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Config } from '../config/analysis.ts';
import { sha } from '../contracts/migration.ts';
import {
  file,
  inspect,
  record,
  verifiedText,
  type Discovery,
  type File,
  type RepositoryReader,
  type RevisionRef,
} from './repository.ts';

const exec = promisify(execFile);
export class LocalReader implements RepositoryReader {
  private root: string;
  private config: Config;
  private signal?: AbortSignal;
  private base: string;
  private head: string;
  constructor(root: string, base: string, head: string, config: Config, signal?: AbortSignal) {
    this.root = resolve(root);
    this.config = config;
    this.base = sha.parse(base);
    this.head = sha.parse(head);
    this.signal = signal;
  }
  private async git(args: string[], maxBuffer = 16 * 1024 * 1024) {
    const objects = join(this.root, '.git', 'objects');
    for (const p of [
      this.root,
      join(this.root, '.git'),
      objects,
      join(objects, 'pack'),
      join(objects, 'info'),
    ]) {
      if ((await lstat(p)).isSymbolicLink() || (await realpath(p)) !== p)
        throw Error('Unsafe fixture path');
    }
    for (const name of ['alternates', 'http-alternates']) {
      if (
        await lstat(join(objects, 'info', name)).then(
          () => true,
          (e: NodeJS.ErrnoException) => e.code !== 'ENOENT',
        )
      )
        throw Error('External object stores prohibited');
    }
    const cwd = await mkdtemp(join(tmpdir(), 'schema-git-'));
    const opts = {
      cwd,
      windowsHide: true,
      shell: false,
      signal: this.signal,
      timeout: this.config.analysis.queryTimeoutMs,
      maxBuffer,
      encoding: 'buffer' as const,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_NO_REPLACE_OBJECTS: '1',
        GIT_ALLOW_PROTOCOL: '',
        GIT_TERMINAL_PROMPT: '0',
      },
    };
    try {
      await exec('git', ['init', '--bare', '--quiet', '--template='], opts);
      return (
        await exec('git', ['--no-pager', '--git-dir=.', ...args], {
          ...opts,
          env: { ...opts.env, GIT_OBJECT_DIRECTORY: objects },
        })
      ).stdout;
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }
  async listMigrationTree(ref: RevisionRef) {
    if (ref.repository !== 'local/fixture') throw Error('Unexpected fixture repository');
    const commit = sha.parse(ref.sha);
    if ((await this.git(['rev-parse', '--verify', commit + '^{commit}'])).toString().trim() !== commit)
      throw Error('Revision mismatch');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      await this.git(['ls-tree', '-rzl', commit]),
    );
    const files = text
      .split('\0')
      .filter(Boolean)
      .map((row) => {
        const sep = row.indexOf('\t'),
          [mode, , oid, size] = row.slice(0, sep).split(/\s+/);
        return file.parse({
          mode,
          sha: oid,
          size: size === '-' ? undefined : Number(size),
          path: row.slice(sep + 1),
        });
      });
    return { files, truncated: false };
  }
  async readRevisionFile(repo: string, f: File) {
    const max = this.config.analysis.maxSqlFileBytes;
    if (
      repo !== 'local/fixture' ||
      (file.parse(f).size ?? Infinity) > max ||
      !['100644', '100755'].includes(f.mode)
    )
      throw Error('Invalid fixture file');
    return verifiedText(await this.git(['cat-file', 'blob', f.sha], max), f, max);
  }
  async current() {
    return true;
  }
  async discover() {
    const result: Discovery = { candidates: [], ignored: [], complete: true, retries: [] };
    const mergeBaseSha = await this.git(['merge-base', this.base, this.head]).then(
      (b) => b.toString().trim(),
      () => undefined,
    );
    record(
      result,
      await inspect(this, this.config, {
        repository: 'local/fixture',
        headRepository: 'local/fixture',
        baseSha: this.base,
        headSha: this.head,
        mergeBaseSha,
      }),
    );
    this.signal?.throwIfAborted();
    return result;
  }
}
