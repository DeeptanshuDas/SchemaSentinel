import {fork} from 'node:child_process'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import {readFile,writeFile} from 'node:fs/promises'
import {operations} from '../../src/prisma/operations.ts'
import {loadConfig} from '../../src/config/analysis.ts'
import {enqueue,status,requestResume} from '../../src/services/night.ts'
import {hash} from '../../src/contracts/migration.ts'
import {claim,guard,type Claim} from '../../src/services/journal.ts'
import {decode} from '../../src/integrations/omega/checkpoints.ts'

if(process.argv.includes('--help')){console.log('bun run omega:crash-test [--json] runs three abrupt child terminations against the private test database.');process.exit(0)}
const store=operations()
const config=await loadConfig()
Object.assign(config.omega,{maxConcurrentExperiments:1,leaseTimeoutMs:6000,heartbeatIntervalMs:750,maxInfraAttempts:5})
const timeline:unknown[]=[]
try{
 const id=await enqueue(store,{project:'fixture-safe',mode:'scripted',once:true,occurrence:randomUUID()},config)
 console.log(JSON.stringify({night:id}))
 const current=async()=> (await store.pool.query(`SELECT * FROM "WorkflowRun" WHERE night=$1 AND kind='migration'`,[id])).rows[0]
 const journal=async()=> (await store.pool.query('SELECT * FROM "ActionJournal" WHERE logical=$1 ORDER BY operation',[(await current()).id])).rows
 let first:string|undefined,interrupted:string|undefined,original:Claim|undefined
 for(const mode of ['experiment','committed','checkpoint','finish']){
 const child=fork(new URL('./child.ts',import.meta.url),[id,mode],{env:{...process.env,NODE_ENV:'test'},execArgv:[],stdio:['ignore','ignore','pipe','ipc']})
 let last=''
 child.stderr!.on('data',chunk=>{last=(last+String(chunk)).slice(-2000)})
 const exited=once(child,'exit')
 const timeout=setTimeout(()=>child.kill('SIGKILL'),240000)
 try{
 if(mode==='finish'){
 const [code]=await exited
 assert.equal(code,0,last)
 break
 }
 const barrier=await Promise.race([once(child,'message').then(([v])=>v),exited.then(()=>{throw Error('Exited before '+mode+' '+last)})])
 assert.equal(barrier.point,mode)
 const w=await current()
 assert.equal(w.generation,5)
 const actions=await journal()
 const done=actions.filter(v=>v.operation.startsWith('experiment:')&&v.status==='COMPLETED')
 if(mode==='experiment'){
 assert.equal(done.length,1)
 first=done[0].id;interrupted=barrier.detail;original=w
 assert.equal(actions.find(v=>v.id===interrupted).status,'CLAIMED')
 assert.equal((await store.pool.query(`SELECT count(*)::int AS n FROM "RunEvent" WHERE logical=$1 AND kind='experiment.started' AND details::json->>'operationId'=$2`,[w.id,interrupted])).rows[0].n,1)
 assert.equal(await claim(store,id),undefined)
 await Promise.all([requestResume(store,id),requestResume(store,id)])
 assert.equal((await current()).fence,w.fence)
 }else{
 assert.equal(done.length,6)
 assert.equal(actions.find(v=>v.operation==='campaign').status,'COMPLETED')
 }
 const before=await store.pool.query('SELECT generation FROM "WorkflowCheckpoint" WHERE logical=$1 ORDER BY generation',[w.id])
 assert.equal(before.rowCount,5)
 assert(child.kill('SIGKILL'))
 const [code,signal]=await exited
 assert(signal==='SIGKILL'||process.platform==='win32'&&code!==0)
 const after=await current()
 assert.equal(after.generation,w.generation)
 timeline.push({mode,pid:child.pid,code,signal,utc:new Date().toISOString(),logical:w.id,fence:w.fence,generation:w.generation,completed:done.length})
 console.log(JSON.stringify(timeline.at(-1)))
 }finally{clearTimeout(timeout);if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')}
 }
 const w=await current(),actions=await journal()
 assert.equal(w.id,original!.id)
 assert.equal(w.attempts,4)
 assert.equal(w.status,'COMPLETED')
 assert.equal(actions.find(a=>a.operation==='analyze').attempts,1)
 assert.equal(actions.find(a=>a.operation==='agent:planning').attempts,1)
 assert.equal(actions.find(a=>a.id===first).attempts,1)
 assert.equal(actions.find(a=>a.id===interrupted).attempts,2)
 assert.equal(actions.find(a=>a.operation==='campaign').attempts,2)
 await assert.rejects(store.transaction(q=>guard(q,original!)),/LEASE_LOST/)
 const checkpoints=(await store.pool.query('SELECT * FROM "WorkflowCheckpoint" WHERE logical=$1 ORDER BY generation',[w.id])).rows
 assert.equal(checkpoints.length,w.generation)
 for(const [i,row] of checkpoints.entries())decode(row.record,row.checksum,w.fingerprint,hash(JSON.parse(w.input)),i+1)
 const initial=checkpoints[0]
 for(const args of [[initial.record+'x',initial.checksum,w.fingerprint],[initial.record,initial.checksum,'wrong']])assert.throws(()=>decode(args[0],args[1],args[2],hash(JSON.parse(w.input)),1))
 const events=(await store.pool.query('SELECT kind,details FROM "RunEvent" WHERE logical=$1 ORDER BY created',[w.id])).rows
 const runs=events.filter(r=>r.kind==='workflow.started').map(r=>JSON.parse(r.details).omega)
 assert.equal(new Set(runs).size,4)
 assert.equal(events.filter(r=>r.kind==='workflow.resuming').length,3)
 assert.equal(events.filter(r=>r.kind==='action.reused').length,3)
 const report=JSON.parse(await readFile('runs/'+id+'/report.json','utf8'))
 assert.equal(report.experiments.PASSED,6)
 assert.equal(report.jobs[0].outcome.verdict,'REHEARSAL_PASSED')
 await requestResume(store,id)
 assert.equal(await claim(store,id),undefined)
 assert.equal((await status(store,id))?.status,'COMPLETED')
 const proof={night:id,timeline,logical:w.id,omegaRunIds:runs,generations:w.generation,reuses:report.reused,attempts:actions.map(a=>({operation:a.operation,count:a.attempts,checksum:a.checksum})),verdict:report.jobs[0].outcome.verdict}
 await writeFile('runs/'+id+'/recovery.json',JSON.stringify(proof,null,2),{flag:'wx'})
 console.log(JSON.stringify(proof))
}finally{await store.close()}
