import {setTimeout as delay} from 'node:timers/promises'
import type {Store} from '../prisma/operations.ts'
import {claim,beat,Journal,type Barrier,type Claim} from '../services/journal.ts'
import {tick,status} from '../services/night.ts'
import {Permanent,LostLease,outcome} from '../contracts/workflow.ts'
import {discovery} from '../workflows/discovery.ts'
import {migration} from '../workflows/migration.ts'
import {reporting,persistReport,publish} from '../workflows/report.ts'
import {providerSettings} from '../agents/roles.ts'
import {canonical} from '../contracts/migration.ts'
import {memorySandbox} from '../integrations/sandbox.ts'

export async function execute(store:Store,c:Claim,shutdown:AbortSignal,barrier?:Barrier){
 const cfg=c.settings.config
 const stop=new AbortController()
 const remaining=c.kind==='report'?cfg.nightShift.drainTimeoutMs:Math.max(1,+c.deadline+cfg.nightShift.drainTimeoutMs-Date.now())
 const signal=AbortSignal.any([stop.signal,shutdown,AbortSignal.timeout(remaining)])
 const j=new Journal(store,c,signal,barrier)
 const interval=setInterval(()=>beat(store,c).catch(()=>stop.abort()),cfg.omega.heartbeatIntervalMs)
 const started=performance.now()
 let result:unknown,state='COMPLETED'
 try{
 try{
 await j.event('worker.claimed',{generation:c.generation})
 if(c.attempts>cfg.omega.maxInfraAttempts+1)throw new Permanent('RECOVERY_LIMIT')
 providerSettings(c.settings.mode)
 result=await (c.kind==='discovery'?discovery(j):c.kind==='migration'?migration(j):reporting(j))
 }catch(e){
 if(stop.signal.aborted||e instanceof LostLease)return
 const interrupted=shutdown.aborted
 const reason=interrupted?'INTERRUPTED':e instanceof Permanent?e.message:'INFRASTRUCTURE_OR_CHECKPOINT_FAILURE'
 await j.event('workflow.halted',{errorClass:reason})
 state=interrupted||(!(e instanceof Permanent)&&c.attempts<cfg.omega.maxInfraAttempts&&c.generation>0)?'RETRY':'FAILED'
 if(c.kind==='report'&&e instanceof Permanent&&e.message==='WORKFLOW_FAILED'){
 await persistReport(j,true)
 result=await publish(j);state='COMPLETED'
 }
 if(state==='FAILED'&&'candidateId'in c.input){
 result=outcome.parse({version:1,migrationJobId:c.id,candidateId:c.input.candidateId,experimentIds:[],findingIds:[],verdict:'INCONCLUSIVE',humanDecisions:[],limitations:[reason],reasons:[reason],evidence:[],sonarQube:'NOT_RUN'})
 }
 }
 const elapsed=Math.round(performance.now()-started)
 await j.tx(async q=>{
 await j.event('worker.released',{outcome:state,durationMs:elapsed},q)
 await q.query(`UPDATE "WorkflowRun" SET status=$2,result=$3,owner=NULL,lease=CASE WHEN $2='RETRY' THEN clock_timestamp()+interval '1 second' END WHERE id=$1`,[c.id,state,result?canonical(result):null])
 if(c.kind==='migration'&&state!=='RETRY')await q.query(`UPDATE "MigrationJob" SET stage='COMPLETE',outcome=$2 WHERE id=$1`,[c.id,canonical(result)])
 if(c.kind==='report'&&state!=='RETRY')await q.query('UPDATE "NightlyRun" SET status=$2,finished=clock_timestamp() WHERE id=$1',[c.night,state])
 })
 }finally{clearInterval(interval)}
}
export async function coordinator(store:Store,signal:AbortSignal,night?:string,barrier?:Barrier){
 if(Number(process.versions.node.split('.')[0])<22||Number.parseFloat(process.versions.node)===22&&Number(process.versions.node.split('.')[1])<18)throw new Permanent('NODE_VERSION')
 await store.db.orm.public.WorkflowRun.where({id:'health'}).first()
 const checked=new Set<string>()
 while(!signal.aborted){
 const nights=(await store.pool.query(`SELECT id,settings FROM "NightlyRun" WHERE status IN ('QUEUED','RUNNING','DRAINING') AND ($1::text IS NULL OR id=$1) ORDER BY start LIMIT 20`,[night??null])).rows
 if(!nights.length&&night)return status(store,night)
 let worked=false
 for(const row of nights){
 if(signal.aborted)break
 const id:string=row.id
 const {config}=JSON.parse(row.settings)
 if(!checked.has(id)&&config.analysis.allowSchemaPreflight){
 await memorySandbox.run(config,[],async q=>q('SELECT 1'),signal)
 checked.add(id)
 }
 await tick(store,id)
 const jobs:Claim[]=[]
 for(let k=0;k<config.omega.maxConcurrentMigrations&&!signal.aborted;k++){
 const job=await claim(store,id)
 if(!job)break
 jobs.push(job)
 }
 if(jobs.length){
 worked=true
 const start=performance.now()
 const results=await Promise.allSettled(jobs.map(job=>execute(store,job,signal,barrier)))
 await store.pool.query('UPDATE "NightlyRun" SET "activeMs"="activeMs"+$2 WHERE id=$1',[id,Math.round(performance.now()-start)])
 for(const result of results)if(result.status==='rejected'&&!(result.reason instanceof LostLease))throw result.reason
 }
 }
 if(!worked&&!signal.aborted){
 const start=performance.now()
 await delay(500,undefined,{signal}).catch(()=>{})
 for(const row of nights)await store.pool.query('UPDATE "NightlyRun" SET "idleMs"="idleMs"+$2 WHERE id=$1 AND status IN (\'RUNNING\',\'DRAINING\') AND NOT EXISTS (SELECT 1 FROM "WorkflowRun" WHERE night=$1 AND status=\'RUNNING\')',[row.id,Math.round(performance.now()-start)])
 }
 }
}
