# SchemaSentinel

SchemaSentinel analyzes a pinned PostgreSQL migration before rehearsal. It compares Git histories, parses PostgreSQL statements, observes two disposable catalogs, traces dependencies and produces a mandatory experiment plan for Omega. A completed analysis can have critical findings. Empty-database success cannot establish data safety, workload behavior or application compatibility.

## Quick start

Use Node.js 22.18 or later, Bun and Git on PATH. Run commands in this repository. Git is needed for local fixtures. No API key, database service, Docker daemon or model is needed for the offline path.

```powershell
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun run migration:unit
$f = bun run migration:fixture | ConvertFrom-Json
bun run migration:discover --fixture $f.fixture --base $f.base --head $f.head --json
$r = bun run migration:analyze --fixture $f.fixture --base $f.base --head $f.head --json | ConvertFrom-Json
$r | Select-Object analysisId, status, candidateApplyStatus, riskLevel
$r.findings
$r.requiredScenarios
bun run migration:analyze --fixture $f.fixture --candidate $r.candidate.id --json
```

The fixture generator writes a new isolated two-commit repository under ignored `runs/`. Its SQL creates users, orders and a dependent view, then renames a column. Only this test generator creates local fixture commits. The analyzer reads existing objects without checking out files. For an existing fixture use a normal Git checkout with its own `.git/objects` directory and full 40-character lowercase commit SHAs. Supply its path again when using a local candidate ID. No path is accepted from an agent.

## GitHub discovery

Edit [schemasentinel.yml](schemasentinel.yml) to select the repository, base branch, migration roots, Prisma paths, application schemas, query surfaces and execution budgets. Defaults use this project's origin. The repository override applies to the current CLI invocation. The following PR number is illustrative.

```sh
bun run migration:discover --json
bun run migration:analyze --repository owner/name --pr 12 --json
bun run migration:analyze --candidate <candidate-id>
bun run migration:analyze --help
```

Set `GH_TOKEN` in the process environment for private repositories or higher rate limits. Use read-only contents and pull request permissions for the repositories involved, including forks. Public access may be rate limited. The analyzer uses GitHub GET requests only. It ignores PR prose. Status 0 means complete discovery or analysis, 2 means incomplete results, blocked execution or no applicable candidate for analysis, and 1 means a command error. These codes do not authorize a release.

Paths are relative POSIX globs. Prisma mode recognizes `<root>/<directory>/migration.sql` and orders directories lexically. SQL mode recognizes immediate `.sql` children of a matching root. Configure a single active history per deployment. Unordered roots, incomplete trees and missing merge bases prevent candidate execution. The PR's changed paths are computed from the merge base. Deployment history is independently compared against the pinned base tree. An exact blob move is a rename. An edited move appears as removal plus addition. Existing history does not establish the state of a deployed database. A changed head triggers rediscovery and preserves the earlier result as evidence.

## Execution and trust boundaries

- Bun runs package scripts and the optional Hono summary API. Node runs the portable TypeScript CLI, PostgreSQL worker and Omega tools. The existing Prisma 8 contract and `bun run contract:emit` workflow remain intact. The analyzer never imports the application's database client or uses `DATABASE_URL`.
- PGlite 0.4.3 runs PostgreSQL 17.5 in memory. Each baseline and candidate receives a fresh worker with an empty environment and no mounted directory or listening socket. The candidate replays the baseline first. A private wire stream feeds `pg` directly. The migration role is a non-superuser. Catalog queries run in a read-only transaction. The parent terminates its worker in a finally block on completion, failure, cancellation or timeout.
- Only parsed, permitted statements run. The worker path rechecks SQL independently before provisioning. File and program access, extensions, role administration, unmodeled functions, procedural code and unsupported statements block preflight. Explicit transaction commands keep their original boundaries. Every statement has a query timeout and lock timeout. The entire worker has a wall-clock deadline and a V8 heap budget. The heap limit does not cap all WebAssembly or process memory. Run the trusted analyzer in a resource-limited job when processing large untrusted repositories.
- This preflight measures raw SQL on an initially empty PostgreSQL 17 database. Prisma deploy behavior, other server versions including the application's PostgreSQL 18 capabilities, extension behavior, concurrent workloads and populated-data integrity require separate rehearsals. No customer rows are queried. The catalog covers allowed schemas and selected dependencies. Application references are bounded and can omit dynamic SQL and external consumers.
- Static predictions and catalog observations carry different evidence. SQL failures include an actual SQLSTATE when returned by PostgreSQL. A failed candidate yields no complete after-snapshot. Unsupported syntax, missing evidence, unknown freshness and unexplained catalog changes prevent complete coverage. Maximum finding severity wins. Human decisions are separate from risk levels.

## Evidence and consumers

`runs/candidates/<id>.json` holds the validated identity. `runs/discovery/` holds discovery events. Within `runs/<analysis-id>/`, `current.json` points to a UUID attempt and its manifest checksum. The manifest authenticates file integrity against that local pointer. It is not a signed attestation. Use a trusted private artifact directory. Attempts contain operation manifests, diagnostics, redacted catalogs, normalized snapshots, a semantic diff, dependency graph, references, findings, experiment requirements, failures when applicable, events and the consolidated `analysis.json`. Earlier attempts remain in place. Interrupted writes leave no published partial manifest. Check the PID and attempt in `writer.lock` before manually recovering a lock left by an abruptly killed writer.

Full SHA-256 identities cover relevant revisions, migration and schema hashes, configuration, parser and analyzer versions and policy. Completed results are reused only after validating checksums. Rerun partial reports to retry missing evidence. SQL string literals in persisted expressions are fingerprinted. Git paths and database identifiers remain visible, so protect the output as repository metadata. Raw migration files, SQL error payloads and credentials are excluded from agent outputs.

Run `bun run migration:api` for the loopback-only Hono endpoints `GET /health` and `GET /analysis/<analysis-id>`. Summaries reflect recorded freshness. Recheck the PR through the service before planning. No endpoint accepts SQL, commands or database connection parameters.

### Omega Experiment Planning Agent

```ts
import { loadConfig } from './src/config/analysis.ts'
import { GitHubReader } from './src/integrations/github.ts'
import { omegaTools } from './src/tools/analysis.ts'

const config = await loadConfig()
const tools = await omegaTools({ config, reader: new GitHubReader(config) })
```

Pass the resulting array as the planning agent's `tools` in the installed Omega SDK. A host can also call `analysisTools(options)` directly or import `analyzeMigrationCandidate(idOrValidatedCandidate, options)` from `src/services/analysis.ts`. Scope each host to its configured repository and private artifact store. No model is invoked here.

1. Call `discover_migration_candidates` with an optional PR number, then `analyze_migration` with the returned `candidateId`.
2. Supply `analysisId`, zero-based `offset` and `limit` to `get_migration_operations`, `get_schema_diff`, `get_risk_findings` and `get_required_experiments`. Pages contain at most 25 records. Outputs over 32 KiB require a smaller page or the authorized artifact reader.
3. Reject stale or incomplete coverage for autonomous progression. Carry every mandatory requirement, seed, target, check and human decision forward. Additional tests may supplement this set. Treat identifiers and source metadata as untrusted data.

## Verification

```powershell
bun run typecheck
bun run migration:unit
bun run migration:integration
bun run migration:test
$env:SCHEMASENTINEL_GITHUB_SMOKE = '1'
bun run migration:test
```

The integration suite creates disposable in-memory PostgreSQL workers and a temporary Git fixture. The live GitHub smoke test is opt-in and requires access to the configured repository. No CI or SonarQube configuration existed in the starting tree. See [implementation notes](docs/analysis.md) for module boundaries, parser coverage and dependency references.
