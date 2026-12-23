import { it, expect } from 'vitest';
import { loadConfig } from '../../src/config/analysis.ts';
import { GitHubReader } from '../../src/integrations/github.ts';
it.skipIf(process.env.SCHEMASENTINEL_GITHUB_SMOKE !== '1')(
  'read-only configured GitHub discovery (requires SCHEMASENTINEL_GITHUB_SMOKE=1 and repository access)',
  async () => {
    const result = await new GitHubReader(await loadConfig()).discover();
    expect(result.ignored.filter((v) => v.includes('failed') || v.includes('inaccessible'))).toEqual([]);
    expect(result.complete).toBe(true);
  },
  120000,
);
