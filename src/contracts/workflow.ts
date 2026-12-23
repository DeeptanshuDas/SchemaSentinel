import {z} from 'zod'
import {digest,sha,candidate,hash} from './migration.ts'
import {analysis} from './analysis.ts'
import {config} from '../config/analysis.ts'
export const version='migration-v1'
export const providerMode=z.enum(['scripted','live'])
export const project=z.enum(['github','fixture-safe','fixture-unsafe','fixture-rename'])
export const settings=z.strictObject({version:z.literal(1),config,mode:providerMode,model:z.string().min(1).max(100),project,once:z.boolean(),fixture:z.object({fixture:z.string(),base:sha,head:sha}).optional()})
export type Settings=z.infer<typeof settings>
export const nightStatus=z.enum(['QUEUED','RUNNING','DRAINING','COMPLETED','INTERRUPTED','FAILED','CANCELLED'])
export const migrationStage=z.enum(['QUEUED','ANALYZING','PLANNING','REHEARSING','INVESTIGATING','REVIEWING','COMPLETE'])
export const input=z.strictObject({schemaVersion:z.literal(1),logicalRunId:digest,nightlyRunId:digest,policyVersion:z.string(),workflowVersion:z.literal(version)})
export const migrationInput=input.extend({migrationJobId:digest,candidateId:digest,baseSha:sha,headSha:sha})
export const workflowInput=z.union([migrationInput,input])
export type Input=z.infer<typeof workflowInput>
export const evidence=z.strictObject({id:digest,sha256:digest,kind:z.string().max(80)})
export const envelope=z.strictObject({operationId:digest,status:z.enum(['SUCCESS','DOMAIN_FAILURE','BLOCKED','INCONCLUSIVE']),data:z.json(),evidence:evidence.array()})
export const requirement=analysis.shape.requiredScenarios.element
export const experiment=z.strictObject({version:z.literal(1),id:digest,candidateId:digest,requirementId:digest,kind:z.string(),status:z.enum(['PASSED','FAILED','INCONCLUSIVE','BLOCKED']),baseline:z.enum(['PASSED','FAILED','NOT_RUN']),checks:z.array(z.object({name:z.string(),state:z.enum(['PASSED','FAILED','NOT_RUN'])})),rows:z.int().optional(),elapsedMs:z.number().nonnegative(),sqlstate:z.string().regex(/^[A-Z0-9]{5}$/).optional(),operationId:digest.optional(),reason:z.string(),fingerprint:digest.optional()})
export type Experiment=z.infer<typeof experiment>
export const verdict=z.enum(['BLOCKED','NEEDS_HUMAN_REVIEW','INCONCLUSIVE','REPAIR_ELIGIBLE','REHEARSAL_PASSED'])
export const repairHandoff=z.strictObject({version:z.literal(1),candidateId:digest,headSha:sha,eligible:z.boolean(),files:z.string().array(),operationIds:digest.array(),evidence:evidence.array(),prohibited:z.string().array(),validation:digest.array(),humanDecisions:z.string().array(),strategy:z.string(),repair:z.literal('NOT_IMPLEMENTED')})
export type RepairHandoff=z.infer<typeof repairHandoff>
export const verificationRequest=z.strictObject({version:z.literal(1),handoff:repairHandoff,proposedSha:sha,patchHash:digest,independentReplay:z.literal(true)})
export type VerificationRequest=z.infer<typeof verificationRequest>
export const releaseGateInput=z.strictObject({version:z.literal(1),request:verificationRequest,replay:evidence.array().min(1),qualityGate:evidence})
export type ReleaseGateInput=z.infer<typeof releaseGateInput>
export const outcome=z.strictObject({version:z.literal(1),migrationJobId:digest,candidateId:digest,analysisId:digest.optional(),experimentIds:digest.array(),findingIds:digest.array(),reviewId:digest.optional(),verdict,humanDecisions:z.string().array(),limitations:z.string().array(),reasons:z.string().array(),evidence:evidence.array(),handoff:repairHandoff.optional(),sonarQube:z.literal('NOT_RUN')})
export type Outcome=z.infer<typeof outcome>
export const ref=(kind:string,id:string,value:unknown)=>({kind,id,sha256:hash(value)})
export const candidateRecord=candidate
export const eventData=z.object({attempt:z.int(),owner:z.string(),omega:z.string().optional(),node:z.string().optional(),agent:z.string().optional(),operationId:digest.optional(),outcome:z.string().optional(),durationMs:z.number().optional(),generation:z.int().optional(),evidenceId:digest.optional(),errorClass:z.string().optional(),candidateId:digest.optional(),headSha:sha.optional(),baseSha:sha.optional()}).strict()
export type EventData=Partial<z.infer<typeof eventData>>
export class Permanent extends Error{}
export class LostLease extends Error{}
export class Retryable extends Error{}
