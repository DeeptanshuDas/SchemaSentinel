import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {local,port,operations} from '../prisma/operations.ts'
import pg from 'pg'
import {z} from 'zod'

const action=process.argv[2]
if(action==='--help'){console.log('node src/scripts/operations.ts start|stop');process.exit(0)}
const platform=process.platform==='win32'?'windows':process.platform
const {initdb,pg_ctl}=z.object({initdb:z.string(),pg_ctl:z.string()}).parse(await import('@embedded-postgres/'+platform+'-'+process.arch))
const dir=join(local,'data'),key=join(local,'password')
function ctl(...args:string[]){execFileSync(pg_ctl,['-D',dir,'-w','-t','30',...args],{windowsHide:true,timeout:35000,stdio:'ignore'})}
if(action==='stop'){if(existsSync(join(dir,'postmaster.pid')))ctl('stop','-m','fast')}
else if(action==='start'){
 mkdirSync(local,{recursive:true,mode:0o700})
 if(!existsSync(key))writeFileSync(key,randomBytes(32).toString('hex')+'\n',{mode:0o600,flag:'wx'})
 if(!existsSync(join(dir,'PG_VERSION')))execFileSync(initdb,['-D',dir,'--auth=scram-sha-256','--pwfile='+key,'--username=sentinel_control','--encoding=UTF8','--locale=C'],{windowsHide:true,timeout:60000})
 if(!existsSync(join(dir,'postmaster.pid')))ctl('start','-l',join(local,'postgres.log'),'-o','-h 127.0.0.1 -p '+port+' -c timezone=UTC -c log_statement=none')
 const password=readFileSync(key,'utf8').trim()
 const server=new pg.Client({host:'127.0.0.1',port,password,user:'sentinel_control',database:'postgres',ssl:false,connectionTimeoutMillis:5000})
 await server.connect()
 try{
 const {rows}=await server.query("SELECT current_setting('data_directory') AS dir,version()")
 if(rows[0].dir.replaceAll('\\','/')!==dir.replaceAll('\\','/'))throw Error('Unexpected control server')
 if(!(await server.query("SELECT 1 FROM pg_database WHERE datname='sentinel_ops'")).rowCount)await server.query('CREATE DATABASE sentinel_ops')
 }finally{await server.end()}
 const store=operations()
 try{
 const connection='postgresql://sentinel_control:'+password+'@127.0.0.1:'+port+'/sentinel_ops'
 try{execFileSync(process.execPath,['node_modules/prisma/dist/prisma.js','db','init','--no-advance-ref','--yes'],{env:{...process.env,DATABASE_URL:connection},windowsHide:true,timeout:90000})}
 catch(error){throw Error(String((error as {stderr?:Buffer}).stderr).replaceAll(password,'[removed]').slice(0,700))}
 await store.pool.query(readFileSync(new URL('../prisma/operational.sql',import.meta.url),'utf8'))
 await store.db.orm.public.NightlyRun.where({id:'health'}).first()
 console.log(JSON.stringify({operational:true,version:(await store.pool.query('SELECT version()')).rows[0].version,port}))
 }finally{await store.close()}
}else throw Error('Expected start or stop')
