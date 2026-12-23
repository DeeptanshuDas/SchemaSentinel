import {z} from 'zod'
import {hash,canonical,digest} from '../contracts/migration.ts'
import {Permanent} from '../contracts/workflow.ts'
import {discover} from '../services/analysis.ts'
import {queue} from '../services/night.ts'
import {runGraph} from '../integrations/omega/runtime.ts'
import type {Journal} from '../services/journal.ts'
import {readerFor} from './migration.ts'
export async function discovery(j:Journal){
 const c=j.c,s=c.settings
 const reader=readerFor(s,j.signal)
 const schema=z.object({jobIds:digest.array(),complete:z.boolean(),ignored:z.int()})
 await runGraph(j,[{id:'discover_migration_candidates',execute:async()=>{
 let found:Awaited<ReturnType<typeof discover>>
 return j.action('discover',c.input,schema,async()=>{
 found=await discover({config:s.config,reader,signal:j.signal})
 if(!found.complete&&!found.candidates.length)throw Error('DISCOVERY_FAILED')
 return {jobIds:found.candidates.map(v=>hash([c.night,v.id])),complete:found.complete,ignored:found.ignored.length}
 },async(q,result)=>{
 for(const [index,item] of found.candidates.entries()){
 const job=result.jobIds[index]!,rev=item.revision
 if(rev.pullRequestNumber&&!await reader.current(rev))throw new Permanent('STALE_DISCOVERY')
 const source=canonical([rev.repository,rev.pullRequestNumber??item.id])
 await q.query('INSERT INTO "MigrationCandidate"(id,manifest,source) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[item.id,canonical(item),source])
 await q.query(`UPDATE "MigrationJob" SET "supersededBy"=$2 WHERE night=$1 AND id<>$2 AND "supersededBy" IS NULL AND "candidateId" IN (SELECT id FROM "MigrationCandidate" WHERE source=$3)`,[c.night,job,source])
 await q.query(`INSERT INTO "MigrationJob"(id,night,"candidateId",head,stage) VALUES($1,$2,$3,$4,'QUEUED') ON CONFLICT DO NOTHING`,[job,c.night,item.id,rev.headSha])
 await queue(q,'migration',c.night,job,s,{migrationJobId:job,candidateId:item.id,baseSha:rev.baseSha,headSha:rev.headSha})
 }
 })
 }}])
 return j.read('discover',schema)
}
