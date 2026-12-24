import test from 'node:test'
import http from 'node:http'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createPaperApiServer, createPaperUiServer, listenLocal, writePaperReview, backupPaperState } from '../tools/paper_service.mjs'
const ORIGIN='http://127.0.0.1:5173'
const rawStatus=(url,headers)=>new Promise((resolve,reject)=>http.get(url,{headers},res=>{res.resume();resolve(res.statusCode)}).on('error',reject))
async function fixture(t) {
  const calls=[]
  const runner={readState:async()=>({account:null,status:{phase:'migration-pending'}}),adoptAccount:async(a,o)=>{calls.push({a,o});return{account:a,status:{phase:'waiting'}}},setPaused:async p=>({status:{phase:p?'paused':'waiting'}})}
  const server=createPaperApiServer({runner}),addr=await listenLocal(server,0),base=`http://127.0.0.1:${addr.port}`
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}))
  return{server,base,calls}
}
test('paper service exposes a local read-only snapshot and review without making an account',async t=>{
  const {base,calls}=await fixture(t)
  const state=await (await fetch(base+'/paper/state')).json()
  assert.equal(state.authority,'local-paper-runner');assert.equal(state.account,null)
  assert.equal(state.review.state,'awaiting-baseline');assert.equal(calls.length,0)
  const health=await(await fetch(base+'/health')).json();assert.equal(health.paperOnly,true)
})
test('paper service rejects foreign Origin/Host, cross-site reads and untrusted mutations',async t=>{
  const{base,calls}=await fixture(t)
  for(const headers of [{Origin:'https://foreign.invalid'},{Host:'evil.invalid'},{'Sec-Fetch-Site':'cross-site'}]) {
    assert.equal(await rawStatus(base+'/paper/state',headers),403)
  }
  const post=()=>fetch(base+'/paper/adopt',{method:'POST',headers:{Origin:ORIGIN,'Content-Type':'application/json'},body:'{"account":null}'})
  assert.equal((await post()).status,403);assert.equal(calls.length,0)
})
test('paper service requires an explicit account and session token before adopting, and has no trade route',async t=>{
  const {base,calls}=await fixture(t)
  const {token}=await(await fetch(base+'/paper/session',{headers:{Origin:ORIGIN}})).json()
  const send=(route,body)=>fetch(base+route,{method:'POST',headers:{Origin:ORIGIN,'Content-Type':'application/json','X-Paper-Token':token},body:JSON.stringify(body)})
  assert.equal((await send('/paper/adopt',{})).status,400)
  assert.equal((await send('/paper/adopt',{account:null,force:true})).status,400)
  assert.equal((await send('/paper/adopt',{account:null,opening:{source:'fixture'}})).status,200)
  assert.equal(calls.length,1);assert.equal(calls[0].a,null)
  assert.equal((await send('/paper/pause',{paused:true})).status,200)
  assert.equal((await send('/paper/pause',{paused:'false'})).status,400)
  assert.equal((await send('/paper/trade',{side:'buy'})).status,404)
  const read=await fetch(base+'/paper/state',{headers:{Origin:ORIGIN}})
  assert.equal(read.headers.get('access-control-allow-origin'),ORIGIN)
})
test('paper UI serves built local assets and rejects foreign hosts and encoded traversal',async t=>{
  const dir=await mkdtemp(path.join(tmpdir(),'paper-ui-'))
  await writeFile(path.join(dir,'index.html'),'<html>paper-only</html>')
  await writeFile(path.join(dir,'app.js'),'console.log("fixture")')
  const server=createPaperUiServer({distDir:dir}),address=await listenLocal(server,0),base=`http://127.0.0.1:${address.port}`
  t.after(async()=>{await new Promise(r=>{server.close(r);server.closeAllConnections()});await rm(dir,{recursive:true,force:true})})
  const home=await fetch(base+'/');assert.equal(home.status,200);assert.match(home.headers.get('content-security-policy'),/frame-ancestors 'none'/)
  assert.equal((await fetch(base+'/app.js')).status,200)
  assert.equal((await fetch(base+'/missing.js')).status,404)
  assert.equal((await fetch(base+'/%2e%2e%5Cprivate.json')).status,400)
  assert.equal(await rawStatus(base+'/',{Host:'public.invalid'}),403)
})

test('review projection is persisted without fabricating a baseline',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'paper-review-'))
 t.after(()=>rm(dir,{recursive:true,force:true}))
 const report=await writePaperReview(dir,null)
 const saved=JSON.parse(await readFile(path.join(dir,'review.json'),'utf8'))
 assert.deepEqual(saved,report);assert.equal(saved.state,'awaiting-baseline')
})

test('canonical snapshot backup never creates a fictitious account or changes source',async t=>{
 const dir=await mkdtemp(path.join(tmpdir(),'paper-backup-'))
 t.after(()=>rm(dir,{recursive:true,force:true}))
 const text=JSON.stringify({account:null})
 await writeFile(path.join(dir,'state.json'),text)
 assert.equal(await backupPaperState(dir),null)
 assert.equal(await readFile(path.join(dir,'state.json'),'utf8'),text)
})
