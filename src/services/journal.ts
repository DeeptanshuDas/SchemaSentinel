import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import type pg from 'pg'
import pino from 'pino'
import {z} from 'zod'
import type {Store} from '../prisma/operations.ts'
import {canonical,hash,digest} from '../contracts/migration.ts'
import {eventData,LostLease,Permanent,settings,workflowInput,type Input,type Settings,type EventData} from '../contracts/workflow.ts'

const logger=pino({base:undefined,level:'info',timestamp:pino.stdTimeFunctions.isoTime},process.stderr)
export const workflowKind=z.enum(['discovery','migration','report'])
export type Kind=z.infer<typeof workflowKind>
export type Claim={id:string,night:string,owner:string,fence:number,attempts:number,generation:number,kind:Kind,input:Input,settings:Settings,deadline:Date,fingerprint:string}
export type Barrier=(point:'experiment'|'committed'|'checkpoint',detail:string)=>Promise<void>
type Client=pg.PoolClient
export function operationKey(input:Input,operation:string,args:unknown){return hash([input,operation,args,'journal-v1'])}
export async function claim(store:Store,night?:string):Promise<Claim|undefined>{
 return store.transaction(async q=>{
 const row=(await q.query(`SELECT w.*,n.settings,n.deadline FROM "WorkflowRun" w JOIN "NightlyRun" n ON n.id=w.night
 WHERE ($1::text IS NULL OR w.night=$1) AND n.status IN ('RUNNING','DRAINING')
 AND w.status IN ('QUEUED','RUNNING','RETRY') AND (w.lease IS NULL OR w.lease < clock_timestamp())
 AND (w.kind='report' OR n.status='RUNNING' OR w.status<>'QUEUED')
 ORDER BY w.kind='migration',w.id LIMIT 1 FOR UPDATE OF w SKIP LOCKED`,[night??null])).rows[0]
 if(!row)return
 const s=settings.parse(JSON.parse(row.settings)),owner=randomUUID()
 const r=(await q.query(`UPDATE "WorkflowRun" SET status='RUNNING',owner=$2,fence=fence+1,attempts=attempts+1,lease=clock_timestamp()+$3*interval '1 millisecond' WHERE id=$1 RETURNING fence,attempts`,[row.id,owner,s.config.omega.leaseTimeoutMs])).rows[0]
 const input=workflowInput.parse(JSON.parse(row.input))
 if(input.logicalRunId!==row.id||input.nightlyRunId!==row.night)throw new Permanent('CORRUPT_INPUT')
 return {id:row.id,night:row.night,owner,...r,input,kind:workflowKind.parse(row.kind),settings:s,deadline:row.deadline,generation:row.generation,fingerprint:row.fingerprint} as Claim
 })
}
export async function guard(q:Client,c:Claim){
 const row=await q.query(`SELECT 1 FROM "WorkflowRun" WHERE id=$1 AND owner=$2 AND fence=$3 AND status='RUNNING' AND lease>clock_timestamp() FOR UPDATE`,[c.id,c.owner,c.fence])
 if(!row.rowCount)throw new LostLease('LEASE_LOST')
}
export async function beat(store:Store,c:Claim){
 const result=await store.pool.query(`UPDATE "WorkflowRun" SET lease=clock_timestamp()+$4*interval '1 millisecond'
 WHERE id=$1 AND owner=$2 AND fence=$3 AND status='RUNNING' AND lease>clock_timestamp()`,[c.id,c.owner,c.fence,c.settings.config.omega.leaseTimeoutMs])
 if(!result.rowCount)throw new LostLease('LEASE_LOST')
}
export type JournalRow={id:string,operation:string,result:string,checksum:string,status:string,attempts:number,fence:number}
export function verified<T>(row:JournalRow|undefined,schema:z.ZodType<T>){
 if(!row||row.status!=='COMPLETED'||!row.result||hash(row.result)!==row.checksum)throw new Permanent('CORRUPT_OR_MISSING_ACTION')
 return schema.parse(JSON.parse(row.result))
}
export class Journal{
 readonly store:Store
 readonly c:Claim
 readonly signal:AbortSignal
 readonly barrier?:Barrier
 omega?:string
 constructor(store:Store,c:Claim,signal:AbortSignal,barrier?:Barrier){
 this.store=store;this.c=c;this.signal=signal;this.barrier=barrier
 }
 async tx<T>(fn:(q:Client)=>Promise<T>){return this.store.transaction(async q=>{await guard(q,this.c);return fn(q)})}
 async event(kind:string,details:EventData={},client?:Client){
 const c=this.c,i=c.input
 const data=eventData.parse({attempt:c.attempts,owner:c.owner,omega:this.omega,...('candidateId'in i?{candidateId:i.candidateId,baseSha:i.baseSha,headSha:i.headSha}:{}),...details})
 const id=randomUUID()
 const save=async(q:Client)=>{await q.query('INSERT INTO "RunEvent" (id,night,logical,created,kind,details) VALUES($1,$2,$3,clock_timestamp(),$4,$5)',[id,c.night,c.id,kind,canonical(data)])}
 if(client)await save(client);else await this.tx(save)
 logger.info({id,night:c.night,logical:c.id,kind,...data})
 }
 async stage(stage:string){
 if(this.c.kind==='migration')await this.tx(q=>q.query('UPDATE "MigrationJob" SET stage=$2 WHERE id=$1',[this.c.id,stage]))
 }
 async spend(model:boolean){
 const cfg=this.c.settings.config.omega
 await this.tx(async q=>{
 const result=await q.query(model?'UPDATE "WorkflowRun" SET "modelCalls"="modelCalls"+1 WHERE id=$1 AND "modelCalls"<$2':'UPDATE "WorkflowRun" SET "toolCalls"="toolCalls"+1 WHERE id=$1 AND "toolCalls"<$2',[this.c.id,model?cfg.maxModelCalls:cfg.maxToolCalls])
 if(!result.rowCount)throw new Permanent('BUDGET_EXHAUSTED')
 })
 }
 async read<T>(operation:string,schema:z.ZodType<T>):Promise<T>{
 const rows=await this.store.pool.query<JournalRow>('SELECT * FROM "ActionJournal" WHERE logical=$1 AND operation=$2 AND status=\'COMPLETED\'',[this.c.id,operation])
 if(rows.rowCount!==1)throw new Permanent('MISSING_ACTION')
 return verified(rows.rows[0],schema)
 }
 async action<T>(operation:string,args:unknown,schema:z.ZodType<T>,work:(id:string)=>Promise<T>,commit?:(q:Client,result:T,id:string)=>Promise<void>):Promise<T>{
 const c=this.c,id=operationKey(c.input,operation,args),max=c.settings.config.omega.maxInfraAttempts
 for(;;){
 this.signal.throwIfAborted()
 const entry=await this.tx(async q=>{
 await q.query(`INSERT INTO "ActionJournal" (id,logical,operation,status,owner,fence,attempts,updated) VALUES ($1,$2,$3,'PENDING',$4,$5,0,clock_timestamp()) ON CONFLICT DO NOTHING`,[id,c.id,operation,c.owner,c.fence])
 const row=(await q.query<JournalRow>('SELECT * FROM "ActionJournal" WHERE id=$1 FOR UPDATE',[id])).rows[0]!
 if(row.status==='COMPLETED')return row
 if(row.status==='FAILED_TERMINAL'||row.attempts>=max)throw new Permanent('ACTION_ATTEMPTS_EXHAUSTED')
 if(row.status==='CLAIMED'){
 if(row.fence>=c.fence)throw new LostLease('DUPLICATE_ACTIVE_OPERATION')
 await this.event('action.reconciled',{operationId:id,node:operation,outcome:'INTERRUPTED'},q)
 }
 await q.query(`UPDATE "ActionJournal" SET owner=$2,fence=$3,status='CLAIMED',attempts=attempts+1,updated=clock_timestamp() WHERE id=$1`,[id,c.owner,c.fence])
 if(operation.startsWith('experiment:'))await q.query(`UPDATE "Experiment" SET status='RUNNING' WHERE id=$1 AND status<>'COMPLETED'`,[id])
 await this.event('action.claimed',{operationId:id,node:operation},q)
 return row
 })
 if(entry.status==='COMPLETED'){
 const result=verified(entry,schema)
 await this.event('action.reused',{operationId:id,node:operation,evidenceId:entry.checksum})
 return result
 }
 const start=performance.now()
 let result:T
 try{
 result=schema.parse(await work(id))
 this.signal.throwIfAborted()
 const data=canonical(result),checksum=hash(data)
 await this.tx(async q=>{
 const updated=await q.query(`UPDATE "ActionJournal" SET status='COMPLETED',result=$2,checksum=$3,updated=clock_timestamp() WHERE id=$1 AND owner=$4 AND fence=$5 AND status='CLAIMED'`,[id,data,checksum,c.owner,c.fence])
 if(!updated.rowCount)throw new LostLease('FENCED_ACTION')
 if(commit)await commit(q,result,id)
 await this.event('action.completed',{operationId:id,node:operation,evidenceId:checksum,durationMs:performance.now()-start},q)
 })
 }catch(error){
 if(this.signal.aborted||error instanceof LostLease)throw error
 const terminal=error instanceof Permanent||error instanceof z.ZodError||entry.attempts+1>=max
 await this.tx(async q=>{
 await q.query(`UPDATE "ActionJournal" SET status=$2 WHERE id=$1 AND status='CLAIMED'`,[id,terminal?'FAILED_TERMINAL':'FAILED_RETRYABLE'])
 await this.event(terminal?'action.failed':'action.retry',{node:operation,operationId:id,errorClass:error instanceof Permanent?error.message:'INFRASTRUCTURE'},q)
 })
 if(terminal)throw new Permanent('ACTION_FAILED')
 await delay(250*2**entry.attempts,undefined,{signal:this.signal});continue
 }
 await this.barrier?.('committed',operation)
 return result
 }
 }
}
