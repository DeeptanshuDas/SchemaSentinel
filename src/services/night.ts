import {randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import type pg from 'pg'
import {z} from 'zod'
import {loadConfig,type Config} from '../config/analysis.ts'
import {canonical,hash,sha} from '../contracts/migration.ts'
import {settings,workflowInput,version,project,Permanent,type Settings} from '../contracts/workflow.ts'
import type {Store} from '../prisma/operations.ts'
import type {Kind} from './journal.ts'

export const runRequest=z.strictObject({project,mode:z.enum(['scripted','live']).default('live'),hours:z.number().positive().max(24).optional(),once:z.boolean().default(false),occurrence:z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).optional()})
export type RequestRun=z.input<typeof runRequest>
export function occurrence(p:string,zone:string,now:Date,label?:string){
 const date=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(now)
 return hash(['night-v1',p,label??date])
}
export async function enqueue(store:Store,request:RequestRun,config?:Config){
 const r=runRequest.parse(request),cfg=config??await loadConfig()
 const now=new Date()
 const id=occurrence(r.project,cfg.nightShift.timezone,now,r.occurrence)
 const model=r.mode==='scripted'?'scripted-evidence-v1':process.env.SENTINEL_MODEL
 if(r.mode==='live'&&(!model||!process.env.OPENAI_API_KEY))throw new Permanent('LIVE_PROVIDER_CREDENTIALS_MISSING')
 if(r.project==='github'&&r.mode==='scripted')throw new Permanent('SCRIPTED_FIXTURES_ONLY')
 const existing=await store.db.orm.public.NightlyRun.where({id}).first()
 if(existing)return id
 let fixture
 if(r.project!=='github'){
 const output=await promisify(execFile)(process.execPath,['tests/fixtures/create.ts',r.project.slice(8)],{windowsHide:true,timeout:30000})
 fixture=z.object({fixture:z.string(),base:sha,head:sha}).parse(JSON.parse(output.stdout))
 }
 const s=settings.parse({version:1,config:cfg,project:r.project,once:r.once,mode:r.mode,model,fixture})
 await store.pool.query(`INSERT INTO "NightlyRun"(id,project,status,start,deadline,"nextTick",settings,fence,"activeMs","idleMs")
 VALUES ($1,$2,'QUEUED',$3,$4,$3,$5,0,0,0) ON CONFLICT DO NOTHING`,[id,r.project,now,new Date(now.getTime()+3600000*(r.hours??cfg.nightShift.durationHours)),canonical(s)])
 return id
}
export async function queue(q:pg.PoolClient,kind:Kind,night:string,id:string,s:Settings,extra:Record<string,string>={}){
 const data=workflowInput.parse({schemaVersion:1,nightlyRunId:night,logicalRunId:id,policyVersion:s.config.policy.version,workflowVersion:version,...extra})
 await q.query(`INSERT INTO "WorkflowRun"(id,night,kind,status,input,fingerprint,fence,generation,attempts,"modelCalls","toolCalls")
 VALUES ($1,$2,$3,'QUEUED',$4,'',0,0,0,0,0) ON CONFLICT DO NOTHING`,[id,night,kind,canonical(data)])
}
export async function tick(store:Store,night:string){
 await store.transaction(async q=>{
 const n=(await q.query(`SELECT *,clock_timestamp() AS now FROM "NightlyRun" WHERE id=$1 AND status IN ('QUEUED','RUNNING','DRAINING') FOR UPDATE SKIP LOCKED`,[night])).rows[0]
 if(!n)return
 const s=settings.parse(JSON.parse(n.settings)),cfg=s.config.nightShift
 const list=(await q.query('SELECT kind,status FROM "WorkflowRun" WHERE night=$1',[night])).rows
 if(list.some(r=>r.kind==='report'))return
 const expired=n.now>=n.deadline
 const busy=list.some(r=>!['COMPLETED','FAILED','CANCELLED'].includes(r.status))
 let next=n.nextTick
 if(!expired&&n.now>=next&&(!s.once||!list.length)){
 const interval=Math.max(1000,Math.round(cfg.discoveryIntervalMinutes*60000))
 const slot=Math.floor((+n.now-+n.start)/interval)
 await queue(q,'discovery',night,hash([night,'discovery',slot]),s)
 next=new Date(+n.start+(slot+1)*interval)
 }else if((s.once&&list.length&&!busy)||expired){
 const draining=list.some(r=>['RUNNING','RETRY'].includes(r.status))
 if(!draining||+n.now>=+n.deadline+cfg.drainTimeoutMs){
 await q.query(`UPDATE "WorkflowRun" SET status='CANCELLED',owner=NULL,lease=NULL WHERE night=$1 AND status IN ('RUNNING','RETRY','QUEUED')`,[night])
 await queue(q,'report',night,hash([night,'report']),s)
 }
 }
 await q.query(`UPDATE "NightlyRun" SET status=$2,"nextTick"=$3,owner=$4,fence=fence+1,lease=clock_timestamp() WHERE id=$1`,[night,expired?'DRAINING':'RUNNING',next,randomUUID()])
 })
}
export async function status(store:Store,id:string){
 const n=await store.db.orm.public.NightlyRun.where({id}).first()
 if(!n)return null
 const {settings:raw,owner,lease,...visible}=n
 const s=settings.parse(JSON.parse(raw))
 const jobs=(await store.pool.query(`SELECT id,"candidateId",stage,outcome::json->>'verdict' AS verdict,"supersededBy" FROM "MigrationJob" WHERE night=$1 ORDER BY id`,[id])).rows
 const workflows=(await store.pool.query(`SELECT id,kind,status,attempts,generation,fence,"modelCalls","toolCalls" FROM "WorkflowRun" WHERE night=$1 ORDER BY id`,[id])).rows
 return {...visible,provider:s.mode,jobs,workflows}
}
export async function requestResume(store:Store,id:string){
 await store.pool.query(`UPDATE "NightlyRun" SET status='QUEUED' WHERE id=$1 AND status='INTERRUPTED' AND deadline>clock_timestamp()`,[id])
 return status(store,id)
}
