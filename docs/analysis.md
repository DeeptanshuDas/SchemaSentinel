# Implementation boundaries

The starting repository has one Bun package, strict TypeScript, a generated Prisma 8 User/Post contract and an application database client. No project AGENTS.md, migration history, fixture application, analysis entities, Omega registry, Tirion executable, CI or Sonar configuration was present.

Keep the existing contract, generator and database client intact. Never import the application client in the analyzer. Use isolated SQL fixture histories, immutable Git objects and checksum-verified filesystem artifacts. Target PostgreSQL 17 in disposable memory-only workers. This measures raw SQL on empty databases and leaves Prisma execution, production state and populated workload behavior unverified.

## Components

| Path | Responsibility |
| --- | --- |
| `src/config/analysis.ts`, `src/contracts/` | Strict versioned configuration, domain contracts and canonical SHA-256 identities |
| `src/integrations/{repository,github,git}.ts` | Immutable trees, history comparison, blob verification and offline object reads |
| `src/engines/sql-parser.ts` | PostgreSQL AST adapter, execution policy, statement spans and diagnostics |
| `src/integrations/{sandbox,postgres-worker}.ts` | Private PostgreSQL transport, restricted role, query deadlines and worker lifetime |
| `src/engines/{catalog,diff,references}.ts` | Catalog capture, canonicalization, observed changes, reverse dependencies and source locations |
| `src/engines/risk.ts` | Contextual rules, maximum severity, review decisions and mandatory scenarios |
| `src/services/{analysis,evidence}.ts` | Pipeline, freshness checks, checksummed attempts and cache validation |
| `src/tools/analysis.ts`, `src/scripts/` | Bounded Omega tools, CLI and loopback report API |
| `tests/{fixtures,unit,integration}/` | Isolated Git and SQL fixtures, offline contracts, PostgreSQL and read-only GitHub checks |

## Parser coverage

Node names refer to PostgreSQL 17 raw parse nodes. SUPPORTED means that the listed structural details are extracted. The database decides whether a supported statement is valid for the actual catalog. A restricted nested expression downgrades support to PARTIAL and prevents executing that file. Unrecognized operations are UNSUPPORTED. Either state requires review.

| Node | Covered structure |
| --- | --- |
| CreateStmt, CreateSchemaStmt | Tables, columns, generated expressions, identity, inline keys and ordinary application schemas |
| AlterTableStmt | Separate commands for column additions and removals, type and USING, defaults, nullability, constraint addition, validation and removal |
| Constraint | Ordered primary, unique and foreign keys, targets, referential actions, deferrability, validation and check expressions |
| RenameStmt, DropStmt | Table, column and index renames, table, index, view and type removal, existence and cascade flags |
| IndexStmt | Method, ordered expression keys, included columns, uniqueness, null treatment, predicate and concurrency |
| CreateEnumStmt, AlterEnumStmt, ViewStmt | Values, positioning, renamed labels and view query expressions |
| InsertStmt, UpdateStmt, DeleteStmt, TruncateStmt | Data operation, assignments or source query and available predicate. No affected-row prediction |
| TransactionStmt | Begin, start, commit, rollback, savepoint, release and rollback to savepoint |
| Other statements | Explicit unknown operation or diagnostic. Procedures, arbitrary functions, extensions, COPY, administrative commands and unsupported nested query forms cannot run |

Statement indices and UTF-8 byte offsets start at zero. End bytes are exclusive. Lines start at one. Spans include attached comments. Expressions use canonical deparsed text, AST kind and a subtree fingerprint. The original blob hash and byte range provide the source for exact spelling. On a syntax failure, bounded prefix recovery retains independently parseable statements and the file diagnostic. The suffix remains unknown and the candidate cannot execute.

## Evidence interpretation

The PostgreSQL reader gathers only application catalog objects. Estimated tuples are retained in catalog evidence and excluded from snapshot identity. Object and edge arrays are sorted. Key order, column ordinals, SQL literal fingerprints, type precision, index predicates and constraint validation are significant. Dependencies include parent containment, foreign keys, view rewrite dependencies, column types, indexes and owned sequences. Reverse traversal uses a visited set with a default eight-hop limit. Explicit renames can explain a dependent definition change when old and new edges agree. Drop and addition alone remain uncertain. Unattributed changes produce OBS-001.

TypeScript scanning uses the compiler AST and a bounded, line-based reader for Prisma mappings and SQL references. A direct property reference can still refer to a different model. Scan limits, dynamic code and external consumers constrain the conclusion. Discovery limits include a 32 MiB aggregate history byte budget and the configured file limits. A source scan reads up to 4 MiB per revision and keeps up to 500 references. Repositories with multiple independent migration histories should run one configuration per history.

## Verified libraries

The lockfile preserves the installed Prisma CLI 8.0.0-rc.45 and ORM packages 8.0.0-rc.29. The analyzer uses the following interfaces.

- [Octokit REST](https://github.com/octokit/rest.js) 22.0.1 uses [pull request metadata](https://docs.github.com/en/rest/pulls/pulls), [recursive trees](https://docs.github.com/en/rest/git/trees) and [Git blobs](https://docs.github.com/en/rest/git/blobs). Local discovery uses [git ls-tree](https://git-scm.com/docs/git-ls-tree) and cat-file in a temporary bare repository.
- [libpg-query](https://github.com/constructive-io/libpg-query-node) 17.8.3 and [pgsql-deparser](https://github.com/constructive-io/pgsql-parser) 17.19.1 handle the PostgreSQL 17 grammar.
- [PGlite](https://pglite.dev/docs/api) 0.4.3 and [node-postgres](https://node-postgres.com/features/queries) 8.23.1 provide PostgreSQL 17.5 execution and parameterized catalog reads. See the [PostgreSQL 17 catalogs](https://www.postgresql.org/docs/17/catalogs.html) and [concurrent index restrictions](https://www.postgresql.org/docs/17/sql-createindex.html).
- [Zod](https://zod.dev/api) 4.6.7 and [YAML](https://eemeli.org/yaml/) 2.9.1 validate configuration and contracts. TypeScript 7.1.2 performs strict checks. An npm alias supplies TypeScript 5.9.3 for its [compiler AST API](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API), which the installed version 7 package does not export.
- [Omega SDK](https://docs.futureagi.com/docs/omega/) 1.9.0 supplies the tool factory. [Hono](https://hono.dev/docs/getting-started/bun) 5.0.5 serves recorded summaries and [Vitest](https://vitest.dev/guide/) 5.1.2 runs the test suites.
