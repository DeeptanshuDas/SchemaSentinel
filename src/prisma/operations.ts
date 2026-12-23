import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import postgres from '@prisma/orm-postgres/runtime'
import pg from 'pg'
import {contract} from './contract.ts'

export const local=resolve('runs','.control')
export const port=55438
export function operations(){
 const pool=new pg.Pool({user:'sentinel_control',database:'sentinel_ops',host:'127.0.0.1',port,
 password:readFileSync(resolve(local,'password'),'utf8').trim(),ssl:false,max:8,connectionTimeoutMillis:5000,statement_timeout:10000,options:'-c timezone=UTC'})
 const db=postgres({contract,pg:pool})
 async function transaction<T>(fn:(client:pg.PoolClient)=>Promise<T>){
 const client=await pool.connect()
 try{await client.query('BEGIN');const data=await fn(client);await client.query('COMMIT');return data}
 catch(e){await client.query('ROLLBACK').catch(()=>{});throw e}finally{client.release()}
 }
 return {pool,db,transaction,close:()=>pool.end()}
}
export type Store=ReturnType<typeof operations>
