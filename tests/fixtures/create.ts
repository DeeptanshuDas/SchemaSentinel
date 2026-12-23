import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const root = resolve('runs');
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, 'fixture-'));
const stamp = '2024-01-01T00:00:00Z';
function git(...args: string[]) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_DATE: stamp,
      GIT_COMMITTER_DATE: stamp,
    },
  }).trim();
}
function commit(label: string) {
  git('add', '--', 'prisma', 'src');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-q',
    '-m',
    label,
  );
  return git('rev-parse', 'HEAD');
}
function migration(order: string, name: string) {
  const path = join(dir, 'prisma', 'migrations', order);
  mkdirSync(path, { recursive: true });
  writeFileSync(
    join(path, 'migration.sql'),
    readFileSync(new URL(name + '.sql', import.meta.url), 'utf8').replaceAll('\r\n', '\n'),
  );
}
function model(field: string) {
  const addition=field==='nickname'?' nickname String?\n':field==='status'?' status String\n':''
  writeFileSync(
    join(dir, 'prisma', 'schema.prisma'),
    'model User {\n id Int @id\n'+addition+' display String? @map("' +
      (addition?'username':field) +
      '")\n email String?\n phone String?\n note String? @map("protected_note")\n @@map("users")\n}\n',
  );
}
git('init', '--quiet', '--template=', '--initial-branch=main');
mkdirSync(join(dir, 'src'));
migration('001_init', 'baseline');
model('username');
writeFileSync(
  join(dir, 'src', 'consumer.ts'),
  'export function label(user: {display: string}) { return user.display }\n',
);
const base = commit('baseline');
const kind=process.argv[2]??'rename'
if(!['safe','unsafe','rename'].includes(kind))throw Error('Unknown fixture')
migration('002_'+kind,kind==='rename'?'candidate':kind);
model(kind==='safe'?'nickname':kind==='unsafe'?'status':'display_name');
const head = commit(kind);
console.log(JSON.stringify({ fixture: dir, base, head }));
