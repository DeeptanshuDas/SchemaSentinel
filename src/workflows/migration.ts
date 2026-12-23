import {z} from 'zod'
import {FileEvidence} from '../services/evidence.ts'
import {analyzeMigrationCandidate} from '../services/analysis.ts'
import {analysis} from '../contracts/analysis.ts'
import {candidate,hash,digest} from '../contracts/migration.ts'
import {migrationInput,outcome,Permanent,type Settings} from '../contracts/workflow.ts'
import {GitHubReader} from '../integrations/github.ts'
import {LocalReader} from '../integrations/git.ts'
import {runGraph} from '../integrations/omega/runtime.ts'
import {schemas,type Role} from '../agents/roles.ts'
import {facts} from '../agents/evidence.ts'
import {campaign,ledger,validatePlan,experimentKey} from '../engines/rehearsal.ts'
import {decide} from '../services/verdict.ts'
import type {Journal} from '../services/journal.ts'

export function readerFor(s:Settings,signal?:AbortSignal){
 return s.fixture?new LocalReader(s.fixture.fixture,s.fixture.base,s.fixture.head,s.config,signal):new GitHubReader(s.config,signal)
}
const pointer=z.object({analysisId:digest,root:z.string(),checksum:digest})
export async function migration(j:Journal){
 const c=j.c,s=c.settings,i=migrationInput.parse(c.input)
 const record=await j.store.db.orm.public.MigrationCandidate.where({id:i.candidateId}).first()
 if(!record)throw new Permanent('MISSING_CANDIDATE')
 const item=candidate.parse(JSON.parse(record.manifest))
 if(item.id!==i.candidateId||i.migrationJobId!==i.logicalRunId||item.revision.baseSha!==i.baseSha||item.revision.headSha!==i.headSha)throw new Permanent('CANDIDATE_MISMATCH')
 const reader=readerFor(s,j.signal)
 const current=async()=>!item.revision.pullRequestNumber||await reader.current(item.revision).catch(()=>false)
 async function read(){
 const p=await j.read('analyze',pointer)
 const a=await new FileEvidence(p.root).load(p.analysisId)
 if(!a||hash(a)!==p.checksum||a.candidate.id!==item.id)throw new Permanent('ANALYSIS_INTEGRITY')
 return analysis.parse(a)
 }
 const agent=(role:Exclude<Role,'morning'>)=>({id:role,evidence:async()=>{
 const a=await read()
 const before=role==='intelligence'||role==='planning'
 const bundle=facts(role,a,before?[]:await ledger(j,a),before||await current())
 const context=role==='planning'?await j.read('agent:intelligence',schemas.intelligence):role==='remediation'?await j.read('agent:investigation',schemas.investigation):role==='review'?{investigation:await j.read('agent:investigation',schemas.investigation),policy:await j.read('agent:remediation',schemas.remediation)}:undefined
 return {...bundle,base:{...bundle.base,context}}
 }})
 let status:'SUCCESS'|'DOMAIN_FAILURE'|'BLOCKED'|'INCONCLUSIVE'='SUCCESS'
 await runGraph(j,[
 {id:'analyze_migration',execute:async()=>{
 await j.stage('ANALYZING')
 await j.action('analyze',item.id,pointer,async()=>{
 const root='runs/'+c.night+'/analysis/'+c.id+'/'+c.fence
 const report=await analyzeMigrationCandidate(item,{reader,config:s.config,store:new FileEvidence(root),signal:j.signal})
 return {analysisId:report.analysisId,checksum:hash(report),root}
 })
 const a=await read()
 await j.stage('PLANNING')
 status=a.status==='COMPLETE'?'SUCCESS':a.status==='BLOCKED'?'BLOCKED':'INCONCLUSIVE'
 return {candidateId:item.id,analysisId:a.analysisId,risk:a.riskLevel,mandatory:a.requiredScenarios.length}
 },status:()=>status},
 agent('intelligence'),agent('planning'),
 {id:'materialize_experiments',execute:async()=>{
 const a=await read(),proposal=await j.read('agent:planning',schemas.planning)
 const requirements=validatePlan(a,proposal,s.config.omega.maxExperiments)
 return j.action('materialize',requirements,digest.array(),async()=>requirements.map(r=>experimentKey(j,r)),async(q,ids)=>{
 for(const [k,id] of ids.entries())await q.query(`INSERT INTO "Experiment" (id,logical,requirement,status) VALUES($1,$2,$3,'PENDING') ON CONFLICT DO NOTHING`,[id,c.id,requirements[k]!.id])
 })
 }},
 {id:'execute_campaign',execute:async()=>{
 const a=await read()
 await j.action('campaign',a.analysisId,digest.array(),async()=>(await campaign(j,a,reader)).map(r=>r.id))
 const rows=await ledger(j,a)
 status=rows.some(r=>r.status==='FAILED')?'DOMAIN_FAILURE':rows.every(r=>r.status==='PASSED')?'SUCCESS':'INCONCLUSIVE'
 await j.stage('INVESTIGATING')
 return rows.map(r=>({id:r.id,status:r.status,sqlstate:r.sqlstate}))
 },status:()=>status},
 agent('investigation'),agent('remediation'),
 {id:'evaluate_repair_eligibility',execute:async()=>{
 await j.stage('REVIEWING')
 const a=await read(),rows=await ledger(j,a)
 const policy=await j.read('agent:remediation',schemas.remediation)
 return {eligible:policy.eligible&&await current(),experiments:rows.length,analysis:a.analysisId,repair:'NOT_IMPLEMENTED'}
 }},
 agent('review'),
 {id:'compute_preliminary_verdict',execute:async()=>{
 const a=await read(),rows=await ledger(j,a)
 const review=await j.read('agent:review',schemas.review)
 const repair=await j.read('agent:remediation',schemas.remediation)
 return j.action('verdict',a.analysisId,outcome,async()=>decide(c.id,a,rows,review,repair.eligible,await current()),async(q,value)=>{
 await q.query('UPDATE "MigrationJob" SET outcome=$2 WHERE id=$1',[c.id,JSON.stringify(value)])
 })
 }}
 ])
 return j.read('verdict',outcome)
}
