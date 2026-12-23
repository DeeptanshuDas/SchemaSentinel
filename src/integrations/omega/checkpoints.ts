import {z} from 'zod'
import type {AgentWorkflowCheckpoint,AgentWorkflowRunnerOptions} from '@future-agi/omega-core'
import {hash,digest,canonical} from '../../contracts/migration.ts'
import {workflowInput,Permanent} from '../../contracts/workflow.ts'
import type {Journal} from '../../services/journal.ts'
const sdk='1.9.0'
const checkpoint=z.object({id:z.string(),phase:z.enum(['after_superstep','waiting','failed','finished']),superstep:z.int(),createdAt:z.string(),completedNodeIds:z.string().array(),scheduledNodeIds:z.string().array(),matchedEdgeIds:z.string().array(),nextNodeIds:z.string().array(),state:z.record(z.string(),z.json())}).passthrough()
const record=z.strictObject({version:z.literal(1),sdk:z.literal(sdk),registry:z.literal('tools-v1'),graph:digest,original:workflowInput,inputHash:digest,generation:z.int().positive(),omega:z.string(),trace:z.string(),provider:z.string(),model:z.string(),workflow:z.string(),fence:z.int(),checkpoint})
export function decode(raw:string,checksum:string,graph:string,inputHash:string,generation:number):AgentWorkflowCheckpoint{
 if(hash(raw)!==checksum)throw new Permanent('CORRUPT_CHECKPOINT')
 const saved=record.parse(JSON.parse(raw))
 if(saved.graph!==graph||saved.inputHash!==inputHash||hash(saved.original)!==inputHash||saved.generation!==generation)throw new Permanent('INCOMPATIBLE_CHECKPOINT')
 return saved.checkpoint as AgentWorkflowCheckpoint
}
export async function restore(j:Journal,graph:string){
 const c=j.c
 if(c.fingerprint&&graph!==c.fingerprint)throw new Permanent('GRAPH_CHANGED')
 if(!c.generation){
 if(c.attempts>1)throw new Permanent('NO_COMMITTED_CHECKPOINT')
 await j.tx(q=>q.query('UPDATE "WorkflowRun" SET fingerprint=$2 WHERE id=$1',[c.id,graph]))
 return
 }
 const row=await j.store.db.orm.public.WorkflowCheckpoint.where({id:hash([c.id,c.generation])}).first()
 if(!row||row.logical!==c.id||row.generation!==c.generation)throw new Permanent('MISSING_CHECKPOINT')
 return decode(row.record,row.checksum,graph,hash(c.input),c.generation)
}
export function saveCheckpoint(j:Journal,graph:string):NonNullable<AgentWorkflowRunnerOptions['onCheckpoint']>{
 return async(cp,ctx)=>{
 const c=j.c,generation=c.generation+1
 const value={version:1,sdk,registry:'tools-v1',graph,original:c.input,inputHash:hash(c.input),generation,omega:ctx.workflowRunId,trace:ctx.traceId,provider:c.settings.mode,model:c.settings.model,workflow:ctx.workflowId,fence:c.fence,checkpoint:cp}
 const raw=JSON.stringify(value)
 decode(raw,hash(raw),graph,hash(c.input),generation)
 await j.tx(async q=>{
 await q.query(`INSERT INTO "WorkflowCheckpoint"(id,logical,generation,omega,record,checksum,created,fence) VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp(),$7)`,[hash([c.id,generation]),c.id,generation,ctx.workflowRunId,raw,hash(raw),c.fence])
 await j.barrier?.('checkpoint',cp.completedNodeIds.at(-1)??'')
 const ptr=await q.query('UPDATE "WorkflowRun" SET generation=$2 WHERE id=$1 AND generation=$3',[c.id,generation,generation-1])
 if(!ptr.rowCount)throw new Permanent('GENERATION_CONFLICT')
 await j.event('checkpoint.committed',{generation,outcome:cp.phase,node:cp.completedNodeIds.at(-1),evidenceId:hash(raw)},q)
 })
 c.generation=generation
 }
}
