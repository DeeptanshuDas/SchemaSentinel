import type {MigrationAnalysis} from '../contracts/analysis.ts'
import {key} from '../contracts/migration.ts'
import type {Experiment} from '../contracts/workflow.ts'
import {assessment} from '../services/verdict.ts'
import type {Role} from './roles.ts'

export function facts(role:Exclude<Role,'morning'>,a:MigrationAnalysis,rows:Experiment[],current=true){
 const state=assessment(a,rows,current)
 const evidenceIds=[a.analysisId,...rows.map(r=>r.id)],riskIds=a.findings.map(f=>f.id)
 const common={version:1,candidateId:a.candidate.id,headSha:a.candidate.revision.headSha,evidenceIds}
 const base={...common,severity:a.riskLevel,history:a.candidate.historyStatus,coverage:a.status,impacts:a.impacted.length,consumers:a.references.map(r=>({type:r.type,line:r.source.startLine,blob:r.source.contentSha256})).slice(0,20),changes:a.schemaChanges.map(r=>r.action),operations:a.operations.map(o=>({id:o.id,kind:o.kind,startLine:o.source.startLine,object:o.object?key(o.object):null})),risks:a.findings.map(f=>({rule:f.ruleId,id:f.id,reason:f.rationale,severity:f.severity})),requirements:a.requiredScenarios.map(r=>({id:r.id,kind:r.kind,checks:r.checks,size:r.size,seed:r.seed})),experiments:rows.map(r=>({id:r.id,baseline:r.baseline,kind:r.kind,status:r.status,sqlstate:r.sqlstate,operationId:r.operationId,checks:r.checks}))}
 const groups=new Map<string,Experiment[]>()
 for(const r of state.failures){const group=[r.sqlstate??r.reason,r.operationId].join('/');groups.set(group,[...groups.get(group)??[],r])}
 const expected=()=>{
 switch(role){
 case 'intelligence':return {...common,riskIds,affectedObjects:a.operations.flatMap(o=>o.object?[key(o.object)]:[]),hypotheses:a.findings.slice(0,5).map(f=>f.rationale),unknowns:a.limitations.slice(0,10),priorities:a.operations.map(o=>o.id),summary:a.riskLevel+' risk. '+a.references.length+' source references and '+a.impacted.length+' dependent objects require evaluation.'}
 case 'planning':return {...common,required:a.requiredScenarios.map(r=>r.id),optional:[],limitations:[],summary:'Preserve all '+a.requiredScenarios.length+' immutable requirements, checks, sizes and seeds.'}
 case 'investigation':return {...common,groups:[...groups.values()].map(items=>{
 const first=items[0]!
 return {category:({23502:'NULLABILITY',23505:'UNIQUENESS',23503:'REFERENCE','22P02':'CONVERSION'} as Record<string,string>)[first.sqlstate??'']??'COMPATIBILITY',confirmed:true,operationIds:first.operationId?[first.operationId]:[],evidenceIds:items.map(r=>r.id),strategy:first.sqlstate==='23502'?'Obtain a business-approved backfill before enforcing NOT NULL.':'Reproduce the failed invariant and preserve affected data.',missing:state.missing}
 }),summary:state.failures.length+' measured failures, '+state.missing.length+' requirements with missing checks.'}
 case 'remediation':return {...common,eligible:state.eligible,humanDecisions:a.humanDecisions,operationIds:state.eligible?a.operations.map(o=>o.id):[],strategy:state.eligible?'Preserve the existing application interface and replay regressions.':'No automatic change. Resolve missing evidence or required decisions first.',summary:state.business?'Business approval required for existing data.':'Deterministic policy applies to all proposed work.'}
 case 'review':return {...common,complete:!state.incomplete,findingIds:riskIds,missing:state.missing,concerns:state.incomplete?['Coverage is incomplete or stale.']:[],summary:'Reviewed '+rows.length+' experiment records against '+a.requiredScenarios.length+' requirements.'}
 }
 }
 return {base,expected:expected()}
}
