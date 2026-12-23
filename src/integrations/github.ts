import { Octokit } from '@octokit/rest';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { repository, sha, revision, type Revision } from '../contracts/migration.ts';
import type { Config } from '../config/analysis.ts';
import {
  file,
  inspect,
  record,
  verifiedText,
  type Discovery,
  type File,
  type RepositoryReader,
  type RevisionRef,
  type Tree,
} from './repository.ts';

const pull = z.object({
  number: z.int().positive(),
  draft: z.boolean().default(false),
  state: z.string(),
  head: z.object({ sha, repo: z.object({ full_name: repository }) }),
  base: z.object({ sha, ref: z.string(), repo: z.object({ full_name: repository }) }),
});
type Transport = (
  route: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
) => Promise<unknown>;
export class GitHubReader implements RepositoryReader {
  private config: Config;
  private signal?: AbortSignal;
  private transport: Transport;
  private trees = new Map<string, Tree>();
  private retries: string[] = [];
  constructor(config: Config, signal?: AbortSignal, transport?: Transport) {
    this.config = config;
    this.signal = signal;
    const api = new Octokit({
      auth: process.env.GH_TOKEN,
      log: { debug() {}, info() {}, warn() {}, error() {} },
    });
    this.transport =
      transport ??
      (async (route, params, signal) =>
        (
          await api.request('GET /repos/{owner}/{repo}/' + route, {
            ...params,
            request: { signal, redirect: 'error' },
          })
        ).data);
  }
  get repo() {
    const { owner, name } = this.config.repository;
    return owner + '/' + name;
  }
  private async get(route: string, params: Record<string, unknown>, name = this.repo) {
    const [owner, repo] = repository.parse(name).split('/');
    for (let i = 0; ; i++) {
      this.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(this.config.analysis.queryTimeoutMs);
      try {
        return await this.transport(
          route,
          { owner, repo, ...params },
          this.signal ? AbortSignal.any([timeout, this.signal]) : timeout,
        );
      } catch (error) {
        this.signal?.throwIfAborted();
        const e = error as {
          status?: number;
          code?: string;
          cause?: { code?: string };
          response?: { headers?: Record<string, string> };
        };
        const status = e.status ?? 0,
          h = e.response?.headers ?? {};
        const rate =
          status === 429 ||
          (status === 403 && (h['x-ratelimit-remaining'] === '0' || !!h['retry-after']));
        const temporary =
          rate ||
          [500, 502, 503, 504].includes(status) ||
          timeout.aborted ||
          ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(
            e.code ?? e.cause?.code ?? '',
          );
        const wait = Math.max(
          150 * 2 ** i + Math.floor(Math.random() * 100),
          Number(h['retry-after'] ?? 0) * 1000,
          rate ? Number(h['x-ratelimit-reset'] ?? 0) * 1000 - Date.now() : 0,
        );
        if (!temporary || i >= 2 || !Number.isFinite(wait) || wait > 5000)
          throw Error('GitHub read failed ' + (status || 'transport'));
        this.retries.push(route + ' ' + (status || 'network') + ' retry ' + (i + 1));
        await delay(wait, undefined, { signal: this.signal });
      }
    }
  }
  async listMigrationTree(ref: RevisionRef) {
    const id = repository.parse(ref.repository) + '/' + sha.parse(ref.sha);
    const cached = this.trees.get(id);
    if (cached) return cached;
    const raw = z
      .object({
        truncated: z.boolean(),
        tree: z.array(file.extend({ type: z.enum(['blob', 'tree', 'commit']) })).max(100000),
      })
      .parse(
        await this.get('git/trees/{tree_sha}', { tree_sha: ref.sha, recursive: '1' }, ref.repository),
      );
    const tree = { files: raw.tree.filter((f) => f.type !== 'tree'), truncated: raw.truncated };
    if (this.trees.size >= 6) this.trees.clear();
    this.trees.set(id, tree);
    return tree;
  }
  async readRevisionFile(repo: string, f: File) {
    file.parse(f);
    const max = this.config.analysis.maxSqlFileBytes;
    if ((f.size ?? Infinity) > max || !['100644', '100755'].includes(f.mode))
      throw Error('Invalid migration file');
    const blob = z
      .object({
        encoding: z.literal('base64'),
        sha,
        content: z.string().max(max * 2 + 16),
        size: z.int().max(max),
      })
      .parse(await this.get('git/blobs/{file_sha}', { file_sha: f.sha }, repo));
    if (blob.sha !== f.sha || blob.size !== f.size) throw Error('Blob mismatch');
    return verifiedText(Buffer.from(blob.content, 'base64'), f, max);
  }
  private async metadata(n: number) {
    const p = pull.parse(
      await this.get('pulls/{pull_number}', { pull_number: z.int().positive().parse(n) }),
    );
    if (
      p.number !== n ||
      p.base.repo.full_name.toLowerCase() !== this.repo.toLowerCase() ||
      p.base.ref !== this.config.repository.baseBranch ||
      p.state !== 'open'
    )
      throw Error('Unexpected pull request');
    return p;
  }
  async current(r: Revision) {
    const p = await this.metadata(r.pullRequestNumber!);
    return (
      p.head.sha === r.headSha &&
      p.base.sha === r.baseSha &&
      p.head.repo.full_name === r.headRepository &&
      p.draft === r.draft
    );
  }
  async discover(pr?: number) {
    this.retries = [];
    const result: Discovery = { candidates: [], ignored: [], complete: true, retries: this.retries };
    const numbers: number[] = pr ? [pr] : [];
    const { maxPullRequests, includeDrafts } = this.config.analysis;
    try {
      if (!pr)
        for (let page = 1; ; page++) {
          const rows = z
            .array(z.object({ number: z.int().positive() }))
            .max(100)
            .parse(
              await this.get('pulls', {
                state: 'open',
                base: this.config.repository.baseBranch,
                page,
                per_page: 100,
              }),
            );
          numbers.push(...rows.map((p) => p.number));
          if (new Set(numbers).size !== numbers.length) {
            result.complete = false;
            result.ignored.push('PR page changed during pagination');
            break;
          }
          if (numbers.length > maxPullRequests) {
            result.complete = false;
            result.ignored.push('PR budget reached');
            break;
          }
          if (rows.length < 100) break;
        }
    } catch (e) {
      this.signal?.throwIfAborted();
      result.complete = false;
      result.ignored.push(reason(e));
    }
    for (const n of new Set(numbers.slice(0, maxPullRequests))) {
      try {
        const p = await this.metadata(n);
        if (p.draft && !includeDrafts) {
          result.ignored.push(n + ' draft');
          continue;
        }
        let mergeBaseSha: string | undefined;
        try {
          mergeBaseSha = z
            .object({ merge_base_commit: z.object({ sha }) })
            .parse(
              await this.get('compare/{basehead}', {
                basehead: p.base.sha + '...' + p.head.sha,
                per_page: 1,
              }),
            ).merge_base_commit.sha;
        } catch {
          this.signal?.throwIfAborted();
        }
        const rev = revision.parse({
          repository: this.repo,
          headRepository: p.head.repo.full_name,
          pullRequestNumber: n,
          draft: p.draft,
          baseSha: p.base.sha,
          headSha: p.head.sha,
          mergeBaseSha,
        });
        record(result, await inspect(this, this.config, rev));
      } catch (e) {
        this.signal?.throwIfAborted();
        result.complete = false;
        result.ignored.push(n + ' ' + reason(e));
      }
    }
    this.signal?.throwIfAborted();
    return result;
  }
}
function reason(e: unknown) {
  return e instanceof Error && e.message.startsWith('GitHub read failed')
    ? e.message
    : 'Invalid or inaccessible GitHub data';
}
