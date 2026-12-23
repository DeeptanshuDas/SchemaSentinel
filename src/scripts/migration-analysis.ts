import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadConfig } from '../config/analysis.ts';
import { repository, digest, sha } from '../contracts/migration.ts';
import { LocalReader } from '../integrations/git.ts';
import { GitHubReader } from '../integrations/github.ts';
import { analyzeMigrationCandidate, discover } from '../services/analysis.ts';
import { FileEvidence } from '../services/evidence.ts';

const help = `bun run migration:discover [--repository owner/name] [--pr 12] [--json]
bun run migration:analyze --candidate <id> [--fixture <path>] [--json]
bun run migration:analyze --repository owner/name --pr 12 [--json]
bun run migration:analyze --fixture <git-directory> --base <sha> --head <sha> [--json]`;
const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
async function main() {
  const { values: v, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      help: { type: 'boolean' },
      candidate: { type: 'string' },
      pr: { type: 'string' },
      repository: { type: 'string' },
      fixture: { type: 'string' },
      base: { type: 'string' },
      head: { type: 'string' },
    },
  });
  if (v.help) {
    console.log(help);
    return;
  }
  const command = z.enum(['discover', 'analyze']).parse(positionals[0]);
  if (
    positionals.length !== 1 ||
    (v.candidate && (v.pr || v.base || v.head || command !== 'analyze')) ||
    (v.fixture && (v.repository || v.pr)) ||
    (!v.fixture && (v.base || v.head))
  )
    throw Error('Invalid arguments');
  const config = await loadConfig(),
    store = new FileEvidence(),
    signal = controller.signal;
  const item = v.candidate ? await store.candidate(digest.parse(v.candidate)) : undefined;
  const repo = repository.parse(
    v.repository ??
      (item && !v.fixture
        ? item.revision.repository
        : config.repository.owner + '/' + config.repository.name),
  );
  if (repo === 'local/fixture' && !v.fixture) throw Error('Specify --fixture for this candidate');
  const [owner, name] = repo.split('/');
  config.repository.owner = owner!;
  config.repository.name = name!;
  const reader = v.fixture
    ? new LocalReader(
        v.fixture,
        sha.parse(v.base ?? item?.revision.baseSha),
        sha.parse(v.head ?? item?.revision.headSha),
        config,
        signal,
      )
    : new GitHubReader(config, signal);
  const options = { reader, config, store, signal };
  const pr = v.pr ? z.coerce.number().int().positive().parse(v.pr) : undefined;
  if (command === 'analyze' && !item && !v.fixture && !pr)
    throw Error('Specify a candidate, PR or fixture');
  const result = item ? undefined : await discover(options, pr);
  const print = (data: unknown) => console.log(JSON.stringify(data, null, v.json ? undefined : 2));
  if (command === 'discover') {
    print(result);
    if (!result!.complete) process.exitCode = 2;
    return;
  }
  const selected = item ?? result?.candidates[0];
  if (!selected) {
    print(result);
    process.exitCode = 2;
    return;
  }
  const report = await analyzeMigrationCandidate(selected, options);
  print(report);
  if (report.status !== 'COMPLETE') process.exitCode = 2;
}
main().catch((e) => {
  const message =
    e instanceof Error &&
    /^(Specify |Invalid arguments|Candidate does not match|Repository mismatch)/.test(e.message)
      ? e.message
      : controller.signal.aborted
        ? 'Cancelled'
        : e instanceof z.ZodError
          ? 'Invalid input at ' + e.issues.map((issue) => issue.path.join('.')).join(', ')
          : 'Analysis unavailable. Check pinned revisions, artifact integrity and writer lock.';
  console.error(JSON.stringify({ error: message }));
  process.exitCode = 1;
});
