import {hash} from '../contracts/migration.ts'
import type {MigrationAnalysis} from '../contracts/analysis.ts'
import {outcome,ref,repairHandoff,type Experiment,type Outcome} from '../contracts/workflow.ts'
import type {Review} from '../agents/roles.ts'

export function assessment(a:MigrationAnalysis,rows:Experiment[],current=true){
 const missing=a.requiredScenarios.filter(req=>{
 const matches=rows.filter(row=>row.requirementId===req.id&&row.candidateId===a.candidate.id&&row.kind===req.kind)
 const result=matches[0]
 return matches.length!==1||!result||result.baseline!=='PASSED'||result.status==='INCONCLUSIVE'||result.status==='BLOCKED'||req.checks.some(name=>!result.checks.some(c=>c.name===name&&c.state!=='NOT_RUN'))
 }).map(r=>r.id)
 const failures=rows.filter(r=>r.status==='FAILED'||r.checks.some(c=>c.state==='FAILED'))
 const blocked=a.status==='BLOCKED'||a.findings.some(f=>f.severity==='CRITICAL')||rows.some(r=>r.status==='BLOCKED')
 const business=failures.some(f=>f.sqlstate==='23502'||f.sqlstate==='23505'||f.sqlstate==='23503')||rows.some(r=>r.reason==='BUSINESS_DEFAULT_REQUIRES_REVIEW')
 const human=business||a.humanDecisions.length>0
 const stale=!current||!['CURRENT','LOCAL'].includes(a.freshness)
 const incomplete=!!missing.length||!a.requiredScenarios.length||a.status!=='COMPLETE'||a.candidateApplyStatus!=='PASSED'||!a.baselineSnapshotId||!a.candidateSnapshotId||stale||rows.length!==a.requiredScenarios.length
 const eligible=!blocked&&!human&&!incomplete&&failures.length>0&&failures.every(f=>f.sqlstate==='42703'||f.sqlstate==='42P01')
 return {missing,failures,blocked,business,human,stale,incomplete,eligible}
}
export function decide(jobId:string,a:MigrationAnalysis,rows:Experiment[],review:Review,proposed:boolean,current:boolean):Outcome{
 const state=assessment(a,rows,current)
 const concerns=!review.complete||review.missing.length>0||review.concerns.length>0
 const eligible=state.eligible&&proposed&&!concerns
 const reasons=[
 ...(state.blocked?['POLICY_BLOCK']:[]),...(state.human?['HUMAN_APPROVAL']:[]),
 ...(state.stale?['STALE_REVISION']:[]),...(state.incomplete?['INCOMPLETE_EVIDENCE']:[]),...(concerns?['REVIEW_CONCERNS']:[]),
 ...state.missing.map(m=>'MISSING_CHECK:'+m),...state.failures.map(f=>'REPRODUCED:'+f.id+':'+(f.sqlstate??f.reason))]
 const verdict=state.blocked?'BLOCKED':state.stale?'INCONCLUSIVE':state.human?'NEEDS_HUMAN_REVIEW':state.incomplete||concerns?'INCONCLUSIVE':eligible?'REPAIR_ELIGIBLE':state.failures.length?'NEEDS_HUMAN_REVIEW':'REHEARSAL_PASSED'
 const evidence=[ref('analysis',a.analysisId,a),...rows.map(r=>ref('experiment',r.id,r)),ref('review',hash(review),review)]
 const humanDecisions=[...a.humanDecisions,...(state.business?['Approve legacy data mapping and writer behavior']:[])]
 const handoff=repairHandoff.parse({version:1,candidateId:a.candidate.id,headSha:a.candidate.revision.headSha,eligible,files:eligible?a.candidate.files.filter(f=>f.status==='ADDED').map(f=>f.path):[],operationIds:eligible?a.operations.map(o=>o.id):[],evidence,prohibited:['history edits','destructive transformations','production writes','unapproved defaults'],validation:a.requiredScenarios.map(r=>r.id),humanDecisions,strategy:eligible?'Restore old reader compatibility, then independently replay every requirement.':'No authorized repair.',repair:'NOT_IMPLEMENTED'})
 return outcome.parse({version:1,migrationJobId:jobId,candidateId:a.candidate.id,analysisId:a.analysisId,experimentIds:rows.map(r=>r.id),findingIds:a.findings.map(f=>f.id),reviewId:hash(review),verdict,humanDecisions,limitations:a.limitations,reasons,evidence,handoff,sonarQube:'NOT_RUN'})
}
