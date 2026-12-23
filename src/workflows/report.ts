import {mkdir,rename,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {z} from 'zod'
import {hash,canonical,digest} from '../contracts/migration.ts'
import {outcome,experiment,Permanent} from '../contracts/workflow.ts'
import type {Journal} from '../services/journal.ts'
import {runGraph} from '../integrations/omega/runtime.ts'
import {schemas} from '../agents/roles.ts'

const metrics=z.object({version:z.literal(1),night:digest,provider:z.enum(['live','scripted']),started:z.string(),asOf:z.string(),elapsedMs:z.number(),activeMs:z.number(),idleMs:z.number(),jobs:z.array(z.object({id:digest,candidateId:digest,supersededBy:digest.nullable(),outcome:outcome.nullable()})),experiments:z.record(z.string(),z.number()),events:z.record(z.string(),z.number()),checkpoints:z.int(),incompleteWorkflows:z.int(),retries:z.int(),recoveries:z.int(),reused:z.int()})
async function aggregate(j:Journal){
 const id=j.c.night,q=j.store.pool
 const n=(await q.query('SELECT *,clock_timestamp() AS now FROM "NightlyRun" WHERE id=$1',[id])).rows[0]
 const jobs=(await q.query('SELECT * FROM "MigrationJob" WHERE night=$1 ORDER BY id',[id])).rows.map(r=>({id:r.id,candidateId:r.candidateId,supersededBy:r.supersededBy,outcome:r.outcome?outcome.parse(JSON.parse(r.outcome)):null}))
 const counts:Record<string,number>={PASSED:0,FAILED:0,INCONCLUSIVE:0,BLOCKED:0,PENDING:0}
 for(const row of (await q.query('SELECT e.* FROM "Experiment" e JOIN "WorkflowRun" w ON e.logical=w.id WHERE w.night=$1',[id])).rows){
 const status=!row.result?'PENDING':hash(row.result)!==row.checksum?'INCONCLUSIVE':experiment.parse(JSON.parse(row.result)).status
 counts[status]=(counts[status]??0)+1
 }
 const events=Object.fromEntries((await q.query('SELECT kind,count(*)::int AS n FROM "RunEvent" WHERE night=$1 GROUP BY kind',[id])).rows.map(v=>[v.kind,v.n]))
 const runs=(await q.query(`SELECT * FROM "WorkflowRun" WHERE night=$1 AND kind<>'report'`,[id])).rows
 return metrics.parse({version:1,night:id,provider:j.c.settings.mode,started:n.start.toISOString(),asOf:n.now.toISOString(),elapsedMs:+n.now-+n.start,activeMs:n.activeMs,idleMs:n.idleMs,jobs,experiments:counts,events,checkpoints:runs.reduce((s,v)=>s+v.generation,0),incompleteWorkflows:runs.filter(v=>v.status!=='COMPLETED'||v.result&&JSON.parse(v.result).complete===false).length,retries:events['action.retry']??0,recoveries:events['workflow.resuming']??0,reused:events['action.reused']??0})
}
export function markdown(m:z.infer<typeof metrics>){
 const lines=['# SchemaSentinel morning report','','Run '+m.night,'','Provider mode **'+m.provider+'**','',m.started+' to '+m.asOf+' (UTC). '+m.elapsedMs+' ms elapsed, '+m.activeMs+' ms active, '+m.idleMs+' ms idle before aggregation.','',m.jobs.length+' candidates, '+m.incompleteWorkflows+' incomplete workflows. '+m.checkpoints+' checkpoints, '+m.recoveries+' resumes, '+m.reused+' completed actions reused, '+m.retries+' infrastructure retries.','',Object.entries(m.experiments).map(([k,v])=>k+' '+v).join(' · '),'']
 for(const job of m.jobs){
 const r=job.outcome
 lines.push('## '+job.candidateId,'',job.supersededBy?'Superseded by '+job.supersededBy:r?.verdict??'PENDING OR INTERRUPTED','',...(r?.reasons??[]).map(v=>'- '+v),...(r?.humanDecisions??[]).map(v=>'- Decision '+v),...(r?.evidence??[]).map(v=>'- '+v.kind+' '+v.id+' SHA256 '+v.sha256),'')
 }
 lines.push('Phase 5 repair is NOT_IMPLEMENTED. Independent replay and SonarQube are NOT_RUN.')
 return lines.join('\n')
}
export async function publish(j:Journal){
 const r=await j.store.db.orm.public.MorningReport.where({id:j.c.night}).first()
 if(!r||hash([r.content,r.markdown])!==r.checksum)throw new Permanent('REPORT_INTEGRITY')
 const dir=join('runs',j.c.night)
 await mkdir(dir,{recursive:true})
 for(const [name,data] of [['report.json',r.content],['morning-report.md',r.markdown]] as const){
 const path=join(dir,name),temp=path+'.'+randomUUID()
 await writeFile(temp,data,{flag:'wx',flush:true,mode:0o600})
 await rename(temp,path)
 }
 return {night:j.c.night,checksum:r.checksum}
}
export async function reporting(j:Journal){
 await runGraph(j,[
 {id:'aggregate_nightly_results',execute:async()=>{
 const m=await j.action('aggregate',j.c.night,metrics,()=>aggregate(j))
 return {id:m.night,candidates:m.jobs.length,experiments:m.experiments,checksum:hash(m)}
 }},
 {id:'morning',evidence:async()=>{
 const m=await j.read('aggregate',metrics)
 const base={...m,jobs:m.jobs.map(v=>({candidate:v.candidateId,verdict:v.outcome?.verdict??'PENDING'}))}
 return {base,expected:{version:1,night:m.night,metricsHash:hash(m),candidates:m.jobs.map(v=>v.candidateId),summary:m.jobs.length+' candidates. '+m.recoveries+' resumes. '+m.incompleteWorkflows+' incomplete workflows.'}}
 }},
 {id:'persist_morning_report',execute:()=>persistReport(j,false)}
 ])
 return publish(j)
}
export async function persistReport(j:Journal,fallback:boolean){
 const m=await j.read('aggregate',metrics)
 const summary=fallback?undefined:await j.read('agent:morning',schemas.morning)
 if(summary&&summary.metricsHash!==hash(m))throw new Permanent('REPORT_MISMATCH')
 const content=canonical({...m,agentSummary:summary?{metricsHash:summary.metricsHash,candidates:summary.candidates}:null,fallback,repair:'NOT_IMPLEMENTED',sonarQube:'NOT_RUN'})
 const md=markdown(m)
 return j.action('report',m.night,z.object({night:digest,checksum:digest}),async()=>({night:m.night,checksum:hash([content,md])}),async(q,result)=>{
 await q.query('INSERT INTO "MorningReport"(id,content,markdown,checksum) VALUES($1,$2,$3,$4)',[m.night,content,md,result.checksum])
 })
}
