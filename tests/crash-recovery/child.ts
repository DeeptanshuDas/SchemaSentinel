import {operations} from '../../src/prisma/operations.ts'
import {coordinator} from '../../src/worker/coordinator.ts'
import {digest} from '../../src/contracts/migration.ts'
if(process.env.NODE_ENV!=='test'||!process.send)throw Error('Test child requires IPC')
const store=operations(),night=digest.parse(process.argv[2]),mode=process.argv[3]
let started=0
try{
 const result=await coordinator(store,new AbortController().signal,night,async(point,detail)=>{
 if(point!==mode)return
 if(point==='experiment'&&++started!==2||point==='committed'&&detail!=='campaign'||point==='checkpoint'&&detail!=='execute_campaign')return
 process.send!({point,detail})
 await new Promise<void>(()=>{})
 })
 if(result?.status!=='COMPLETED'||result.jobs[0]?.verdict!=='REHEARSAL_PASSED')throw Error('Unsuccessful recovery')
}finally{await store.close();process.disconnect()}
