import {parseArgs} from 'node:util'
import {randomUUID} from 'node:crypto'
import {operations} from '../prisma/operations.ts'
import {coordinator} from '../worker/coordinator.ts'
import {enqueue,requestResume,status} from '../services/night.ts'
import {digest,hash} from '../contracts/migration.ts'
import {Permanent} from '../contracts/workflow.ts'

const help=`bun run nightshift:start --project github|fixture-safe|fixture-unsafe|fixture-rename [--duration-hours 6] [--occurrence label] [--once] [--scripted]
bun run worker:start [--run <night-id>]
bun run nightshift:status|nightshift:resume|nightshift:report --run <night-id>
bun run omega:smoke [--unsafe] [--live]
All commands support --json. A resume request preserves active leases. Start a worker to process queued work.`
const {values:v,positionals}=parseArgs({allowPositionals:true,options:{project:{type:'string'},'duration-hours':{type:'string'},occurrence:{type:'string'},once:{type:'boolean'},scripted:{type:'boolean'},live:{type:'boolean'},unsafe:{type:'boolean'},run:{type:'string'},json:{type:'boolean'},help:{type:'boolean'}}})
const command=positionals[0]
if(v.help){console.log(help);process.exit(0)}
const signal=new AbortController()
for(const event of ['SIGINT','SIGTERM'] as const)process.once(event,()=>signal.abort())
async function main(){
 const store=operations()
 try{
 if(command==='start'||command==='smoke'){
 const smoke=command==='smoke'
 const id=await enqueue(store,{project:smoke?(v.unsafe?'fixture-unsafe':'fixture-safe'):v.project as 'github',mode:smoke&&!v.live||v.scripted?'scripted':'live',once:smoke||!!v.once,hours:v['duration-hours']?Number(v['duration-hours']):undefined,occurrence:v.occurrence??(smoke?randomUUID():undefined)})
 if(!smoke)return {id}
 const result=await coordinator(store,signal.signal,id)
 if(result?.status!=='COMPLETED'||result.workflows.some(w=>w.status!=='COMPLETED'))process.exitCode=2
 return result
 }
 if(command==='worker')return await coordinator(store,signal.signal,v.run?digest.parse(v.run):undefined)
 const id=digest.parse(v.run)
 if(command==='status')return await status(store,id)
 if(command==='resume')return await requestResume(store,id)
 if(command==='report'){
 const report=await store.db.orm.public.MorningReport.where({id}).first()
 if(!report||hash([report.content,report.markdown])!==report.checksum)throw new Permanent('REPORT_UNAVAILABLE')
 return v.json?JSON.parse(report.content):report.markdown
 }
 throw new Permanent('INVALID_COMMAND')
 }finally{await store.close()}
}
main().then(value=>{if(value!==undefined)console.log(typeof value==='string'?value:JSON.stringify(value,null,v.json?undefined:2))}).catch(error=>{
 console.error(JSON.stringify({error:error instanceof Permanent?error.message:signal.signal.aborted?'INTERRUPTED':'OPERATION_FAILED',code:typeof error.code==='string'&&/^[A-Z0-9_]+$/.test(error.code)?error.code:undefined}))
 process.exitCode=1
})
