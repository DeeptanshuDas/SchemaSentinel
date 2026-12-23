import {z} from 'zod'
import {hash,type Candidate} from '../contracts/migration.ts'
import type {MigrationAnalysis,Requirement} from '../contracts/analysis.ts'
import {experiment,Permanent,type Experiment} from '../contracts/workflow.ts'
import {refs,type RepositoryReader} from '../integrations/repository.ts'
import {ApplyError,memorySandbox,type Query} from '../integrations/sandbox.ts'
import {postgresParser,type Statement} from './sql-parser.ts'
import {Journal,operationKey} from '../services/journal.ts'
import type {Proposal} from '../agents/roles.ts'

const supported=new Set(['BASELINE_VALID','NORMAL','OLD_APP_NEW_SCHEMA','NEW_APP_NEW_SCHEMA','POPULATED','EMPTY','WRITE_COMPATIBILITY','DEFAULT_SEMANTICS','DOWNSTREAM_COMPATIBILITY','DEPENDENCY_REVIEW'])
export function validatePlan(a:MigrationAnalysis,proposal:Proposal,limit:number){
 const mandatory=a.requiredScenarios
 if(proposal.candidateId!==a.candidate.id||proposal.headSha!==a.candidate.revision.headSha||proposal.optional.length||new Set(proposal.required).size!==mandatory.length||proposal.required.length!==mandatory.length||mandatory.some(s=>!proposal.required.includes(s.id)||!s.checks.includes(s.kind)||!s.checks.includes('CAPTURE_EVIDENCE')||s.size<0||s.size>10000)||mandatory.length>limit)throw new Permanent('INVALID_OR_OVER_BUDGET_PLAN')
 return mandatory
}
export const experimentKey=(j:Journal,r:Requirement)=>operationKey(j.c.input,'experiment:'+r.id,r)
export async function loadHistory(reader:RepositoryReader,c:Candidate,schemas:string[]){
 const [base,head]=refs(c.revision)
 const load=async(rev:typeof base,files:Candidate['baseline'])=>{
 const tree=await reader.listMigrationTree(rev)
 const statements:Statement[]=[]
 for(const f of files){
 const blob=tree.files.find(b=>b.path===f.path)
 if(!blob)throw new Permanent('MISSING_IMMUTABLE_BLOB')
 const text=await reader.readRevisionFile(rev.repository,blob)
 if(hash(text)!==f.hash)throw new Permanent('REVISION_CHECKSUM')
 const result=await postgresParser.parse({path:f.path,revision:rev.sha,text},schemas)
 if(result.diagnostics.length||result.statements.some(s=>s.operations.some(o=>o.support!=='SUPPORTED')))throw new Permanent('UNSUPPORTED_SQL')
 statements.push(...result.statements)
 }
 return statements
 }
 return {baseline:await load(base,c.baseline),delta:await load(head,c.files.map(f=>({path:f.path,hash:f.candidateHash!})))}
}
type History=Awaited<ReturnType<typeof loadHistory>>
const count=z.object({total:z.int(),signature:z.string().nullable()})
async function measure(q:Query){
 return count.parse((await q("SELECT count(*)::int total, md5(string_agg(id::text || ':' || coalesce(email,'') || ':' || coalesce(protected_note,''), ',' ORDER BY id)) signature FROM users WHERE id > 0"))[0])
}
async function run(j:Journal,a:MigrationAnalysis,r:Requirement,id:string,history?:History):Promise<Experiment>{
 const started=performance.now()
 let baseline:Experiment['baseline']='NOT_RUN',rows:number|undefined,fingerprint:string|undefined
 const fail=(status:Experiment['status'],reason:string,sqlstate?:string,operationId?:string):Experiment=>({version:1,id,candidateId:a.candidate.id,requirementId:r.id,kind:r.kind,baseline,status,sqlstate,operationId,rows,fingerprint,elapsedMs:performance.now()-started,reason,
 checks:r.checks.map(name=>({name,state:status==='PASSED'||name==='CAPTURE_EVIDENCE'?'PASSED':status==='FAILED'&&name===r.kind?'FAILED':'NOT_RUN'}))})
 if(!history)return fail(a.status==='BLOCKED'?'BLOCKED':'INCONCLUSIVE','PREFLIGHT_UNAVAILABLE')
 const change=a.operations[0]?.details
 if(!supported.has(r.kind)||a.operations.length!==1||!change||change.kind!=='ADD_COLUMN'||!['nickname','status'].includes(change.name)||a.operations[0]!.object?.parent!=='users'||a.operations[0]!.object?.schema!=='public')return fail('INCONCLUSIVE','UNSUPPORTED_FIXTURE_PROFILE')
 const field=change.name==='nickname'?'nickname':'status'
 const oldWriter=['OLD_APP_NEW_SCHEMA','WRITE_COMPATIBILITY','DEFAULT_SEMANTICS'].includes(r.kind)
 let phase='BASELINE'
 try{
 await memorySandbox.run(j.c.settings.config,[...history.baseline,...history.delta],async q=>{
 const measured=await measure(q)
 if(rows!==measured.total||fingerprint!==hash(measured))throw new Permanent('PRESERVATION_MISMATCH')
 const countRows=(await q('SELECT count(*)::int AS n FROM contact_names'))[0]
 if(z.object({n:z.int()}).parse(countRows).n!==r.size+1)throw new Permanent('VIEW_INVARIANT')
 },j.signal,{
 baselineLength:history.baseline.length,
 async populate(q){
 await j.event('experiment.started',{operationId:id,node:r.kind})
 await j.barrier?.('experiment',id)
 await q("INSERT INTO users(id,username,email,protected_note) SELECT i,'user-'||i,'fixture-'||i||'@example.invalid',md5(i::text||$2::text) FROM generate_series(1,$1::int) AS i",[r.size,r.seed])
 const before=await measure(q)
 if(before.total!==r.size)throw new Permanent('BASELINE_COUNT')
 const control=await q("INSERT INTO users(id,username) VALUES (-2,'control') RETURNING username")
 if(control.length!==1)throw new Permanent('BASELINE_WRITE')
 await q('DELETE FROM users WHERE id=-2')
 rows=before.total;fingerprint=hash(before);baseline='PASSED';phase='MIGRATION'
 },
 async verify(q){
 phase='COMPATIBILITY'
 if(oldWriter){
 await q("INSERT INTO users(id,username) VALUES (-1,'old')")
 const row=(await q('SELECT username FROM users WHERE id=-1'))[0]
 if(z.object({username:z.string()}).parse(row).username!=='old')throw new Permanent('OLD_READ')
 }else{
 await q("INSERT INTO users(id,username,"+field+") VALUES (-1,'new','active')")
 const row=(await q('SELECT '+field+' AS value FROM users WHERE id=-1'))[0]
 if(z.object({value:z.string()}).parse(row).value!=='active')throw new Permanent('NEW_READ')
 }
 if(r.kind==='DEFAULT_SEMANTICS')throw new Permanent('BUSINESS_DEFAULT_REQUIRES_REVIEW')
 }
 })
 return fail('PASSED','ROWS_AND_COMPATIBILITY_OBSERVED')
 }catch(e){
 j.signal.throwIfAborted()
 if(phase==='BASELINE'&&e instanceof ApplyError&&e.detail.category==='SQL'){baseline='FAILED';return fail('INCONCLUSIVE','BASELINE_CONTROL',e.detail.sqlstate)}
 if(e instanceof ApplyError&&e.detail.category==='SQL')return fail('FAILED','POSTGRES_MIGRATION',e.detail.sqlstate,e.detail.operationId)
 if(e instanceof Permanent)return fail(e.message==='BUSINESS_DEFAULT_REQUIRES_REVIEW'||phase==='BASELINE'?'INCONCLUSIVE':'FAILED',e.message)
 const code=z.string().regex(/^[0-9A-Z]{5}$/).safeParse((e as {code?:string}).code)
 if(code.success&&/^([24][0-9]|P0)/.test(code.data)){
 if(phase==='BASELINE')baseline='FAILED'
 return fail(phase==='BASELINE'?'INCONCLUSIVE':'FAILED',phase,code.data,a.operations[0]?.id)
 }
 throw e
 }
}
export async function campaign(j:Journal,a:MigrationAnalysis,reader:RepositoryReader){
 await j.stage('REHEARSING')
 const c=j.c.settings.config
 let histories:Promise<History>|undefined
 const pending=[...a.requiredScenarios]
 const results:Experiment[]=[]
 async function worker(){
 while(pending.length){
 const r=pending.shift()!
 const result=await j.action('experiment:'+r.id,r,experiment,async id=>{
 const allowed=a.status==='COMPLETE'&&a.candidateApplyStatus==='PASSED'&&a.candidate.historyStatus==='APPEND_ONLY'&&!!a.operations.length&&!a.findings.some(f=>f.severity==='CRITICAL')
 if(allowed)histories??=loadHistory(reader,a.candidate,c.analysis.applicationSchemas)
 return run(j,a,r,id,await histories)
 },async(q,result,id)=>{
 const data=JSON.stringify(result)
 const write=await q.query(`UPDATE "Experiment" SET status='COMPLETED',result=$2,checksum=$3 WHERE id=$1 AND status='RUNNING'`,[id,data,hash(data)])
 if(!write.rowCount)throw new Permanent('MISSING_EXPERIMENT')
 })
 results.push(result)
 }
 }
 const settled=await Promise.allSettled(Array.from({length:c.omega.maxConcurrentExperiments},worker))
 for(const v of settled)if(v.status==='rejected')throw v.reason
 return results.sort((a,b)=>a.id.localeCompare(b.id))
}
export async function ledger(j:Journal,a:MigrationAnalysis){
 const results:Experiment[]=[]
 for(const req of a.requiredScenarios){
 const id=experimentKey(j,req)
 const row=await j.store.db.orm.public.Experiment.where({id}).first()
 if(!row?.result||row.status!=='COMPLETED'||hash(row.result)!==row.checksum||row.logical!==j.c.id||row.requirement!==req.id)throw new Permanent('EXPERIMENT_INTEGRITY')
 const result=experiment.parse(JSON.parse(row.result))
 if(result.candidateId!==a.candidate.id||result.id!==id||result.requirementId!==req.id||hash(result)!==hash(await j.read('experiment:'+req.id,experiment)))throw new Permanent('EXPERIMENT_IDENTITY')
 results.push(result)
 }
 return results
}
