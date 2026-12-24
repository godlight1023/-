/** Loopback API and production UI for the isolated paper account. No broker routes. */
import http from 'node:http'
import path from 'node:path'
import fs from 'node:fs/promises'
import { randomBytes, timingSafeEqual, randomUUID, createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { buildPaperReview } from './paper_review.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ORIGINS = new Set(['http://127.0.0.1:5173','http://localhost:5173','http://127.0.0.1:4173','http://localhost:4173'])
const TYPES = {'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml','.png':'image/png','.ico':'image/x-icon','.woff2':'font/woff2'}
const HOSTS = new Set(['127.0.0.1','localhost'])
function json(res, code, value, origin) {
  const headers = {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}
  if (origin) Object.assign(headers, {'Access-Control-Allow-Origin':origin,'Vary':'Origin'})
  res.writeHead(code,headers);res.end(JSON.stringify(value))
}
function validHost(host) {
  try { const u=new URL(`http://${host}`);return HOSTS.has(u.hostname)&&!u.username&&!u.password&&u.pathname==='/' } catch {return false}
}
async function bodyJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type']||'')) throw Object.assign(new Error('JSON content type required'),{httpStatus:415})
  const chunks=[];let length=0
  for await (const chunk of req) {
    length+=chunk.length
    if(length>8*1024*1024) throw Object.assign(new Error('request too large'),{httpStatus:413})
    chunks.push(chunk)
  }
  try {
    const value=JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if(!value||typeof value!=='object'||Array.isArray(value)) throw new Error('object required')
    return value
  } catch { throw Object.assign(new Error('invalid JSON object'),{httpStatus:400}) }
}
function sameSecret(a,b) {
  if(typeof a!=='string')return false
  const x=Buffer.from(a),y=Buffer.from(b)
  return x.length===y.length&&timingSafeEqual(x,y)
}

/** Accepts a runner contract, allowing isolated tests without starting any strategy. */
export function createPaperApiServer({runner,origins=ORIGINS}={}) {
  if(!runner)throw new Error('runner required')
  const token=randomBytes(32).toString('hex')
  return http.createServer(async(req,res)=>{
    const origin=req.headers.origin
    if(!validHost(req.headers.host))return json(res,403,{ok:false,error:'loopback Host required'})
    if(origin&&!origins.has(origin))return json(res,403,{ok:false,error:'Origin rejected'})
    if(req.headers['sec-fetch-site']==='cross-site')return json(res,403,{ok:false,error:'cross-site request rejected'})
    const url=new URL(req.url,'http://127.0.0.1')
    if(url.search)return json(res,400,{ok:false,error:'unexpected query'},origin)
    if(req.method==='OPTIONS') {
      if(!origin)return json(res,403,{ok:false,error:'Origin required'})
      res.writeHead(204,{'Access-Control-Allow-Origin':origin,'Vary':'Origin','Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, X-Paper-Token','Cache-Control':'no-store'});return res.end()
    }
    try {
      if(req.method==='GET'&&url.pathname==='/health')return json(res,200,{ok:true,service:'local-paper-runner',paperOnly:true,pid:process.pid,time:new Date().toISOString()},origin)
      if(req.method==='GET'&&url.pathname==='/paper/session')return json(res,200,{ok:true,token},origin)
      if(req.method==='GET'&&url.pathname==='/paper/state') {
        const state=await runner.readState()
        return json(res,200,{...state,ok:true,authority:'local-paper-runner',heartbeatAt:new Date().toISOString(),review:buildPaperReview(state.account)},origin)
      }
      if(req.method==='GET'&&url.pathname==='/paper/review') {
        const state=await runner.readState()
        return json(res,200,{ok:true,review:buildPaperReview(state.account)},origin)
      }
      if(req.method==='POST'&&['/paper/adopt','/paper/pause'].includes(url.pathname)) {
        if(!origin||!sameSecret(req.headers['x-paper-token'],token))return json(res,403,{ok:false,error:'local Origin and session token required'},origin)
        const value=await bodyJson(req)
        if(url.pathname==='/paper/adopt') {
          if(!Object.hasOwn(value,'account')||!Object.keys(value).every(key=>['account','opening'].includes(key)))return json(res,400,{ok:false,error:'explicit legacy account or null required'},origin)
          const state=await runner.adoptAccount(value.account,value.opening)
          return json(res,200,{ok:true,...state,authority:'local-paper-runner'},origin)
        }
        if(typeof value.paused!=='boolean'||Object.keys(value).length!==1)return json(res,400,{ok:false,error:'paused boolean required'},origin)
        const state=await runner.setPaused(value.paused)
        return json(res,200,{ok:true,...state,authority:'local-paper-runner'},origin)
      }
      return json(res,404,{ok:false,error:'route not found'},origin)
    } catch(error) {
      // Return useful validation failures without leaking stacks, filesystem paths or tokens.
      const isValidation=/迁移|账本|持仓|账户|report|trade|config|account|migration|conflict|paused|quantity|cash/i.test(error.message||'')
      return json(res,error.httpStatus||(isValidation?409:503),{ok:false,error:error.message||'paper service failed'},origin)
    }
  })
}

export function createPaperUiServer({distDir=path.join(ROOT,'dist')}={}) {
  const base=path.resolve(distDir)
  return http.createServer(async(req,res)=>{
    if(!validHost(req.headers.host)) {res.writeHead(403);return res.end('loopback Host required')}
    if(!['GET','HEAD'].includes(req.method)) {res.writeHead(405);return res.end()}
    try {
      const raw=decodeURIComponent(req.url.split('?')[0])
      if(raw.includes('\0')||raw.includes('\\')||raw.split('/').includes('..')) {res.writeHead(400);return res.end()}
      let filename=path.resolve(base,`.${raw==='/'?'/index.html':raw}`)
      if(!filename.startsWith(base+path.sep)) {res.writeHead(403);return res.end()}
      let content
      try{content=await fs.readFile(filename)}catch(error){
        if(error.code!=='ENOENT'||path.extname(raw))throw error
        filename=path.join(base,'index.html');content=await fs.readFile(filename)
      }
      res.writeHead(200,{'Content-Type':TYPES[path.extname(filename)]||'application/octet-stream','Cache-Control':filename.endsWith('index.html')?'no-store':'public, max-age=3600','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' http://127.0.0.1:8765 http://127.0.0.1:8766; frame-ancestors 'none'; base-uri 'self'"})
      res.end(req.method==='HEAD'?undefined:content)
    }catch(error){res.writeHead(error.code==='ENOENT'?404:500);res.end('UI not available')}
  })
}

export function listenLocal(server,port) {
  return new Promise((resolve,reject)=>{
    server.once('error',reject)
    server.listen(port,'127.0.0.1',()=>{server.removeListener('error',reject);resolve(server.address())})
  })
}

/** Disposable review projection. Canonical state remains runner state.json. */
export async function writePaperReview(dataDir, account) {
  const report = buildPaperReview(account)
  await fs.mkdir(dataDir,{recursive:true})
  const target=path.join(dataDir,'review.json'),temp=`${target}.${randomUUID()}.tmp`
  try {
    const handle=await fs.open(temp,'wx',0o600)
    try{await handle.writeFile(JSON.stringify(report,null,2)+'\n','utf8');await handle.sync()}finally{await handle.close()}
    await fs.rename(temp,target)
  }finally{await fs.rm(temp,{force:true})}
  return report
}

/** Retain at most 30 complete canonical snapshots; never auto-restore a backup. */
export async function backupPaperState(dataDir) {
  const text=await fs.readFile(path.join(dataDir,'state.json'),'utf8')
  const snapshot=JSON.parse(text)
  if(!snapshot.account)return null
  buildPaperReview(snapshot.account)
  const accountHash=createHash('sha256').update(JSON.stringify(snapshot.account)).digest('hex').slice(0,16)
  const filename=`${snapshot.account.lastProcessedDate||snapshot.account.startedDate}-${accountHash}.json`
  const dir=path.join(dataDir,'backups'),target=path.join(dir,filename)
  await fs.mkdir(dir,{recursive:true})
  try {await fs.access(target);return filename}catch{}
  const temp=`${target}.${randomUUID()}.tmp`
  try {
    const handle=await fs.open(temp,'wx',0o600)
    try{await handle.writeFile(text,'utf8');await handle.sync()}finally{await handle.close()}
    await fs.rename(temp,target)
  }finally{await fs.rm(temp,{force:true})}
  const names=(await fs.readdir(dir)).filter(name=>/^\d{4}-\d{2}-\d{2}-[a-f0-9]{16}\.json$/.test(name)).sort()
  for(const name of names.slice(0,Math.max(0,names.length-30)))await fs.unlink(path.join(dir,name))
  return filename
}

async function main() {
  const { createPaperRunner, recoverRunnerLock }=await import('./paper_runner.mjs')
  const dataDir=path.join(ROOT,'.paper-runtime')
  let runner
  try {runner=await createPaperRunner({dataDir,adoptionRequired:true})}
  catch(error) {
    if(error.code!=='RUNNER_LOCKED')throw error
    // Recovery verifies same host and dead PID; alive/unknown owners are refused.
    await recoverRunnerLock(dataDir)
    runner=await createPaperRunner({dataDir,adoptionRequired:true})
  }
  const api=createPaperApiServer({runner})
  try {await listenLocal(api,8766)}catch(error){await runner.stop();throw error}
  const ui=createPaperUiServer()
  try{await listenLocal(ui,5173)}catch(error){if(error.code!=='EADDRINUSE'){api.close();await runner.stop();throw error}console.log('[paper-service] existing UI listener retained')}
  await runner.start()
  let reviewBusy=false
  const refreshReview=async()=>{
    if(reviewBusy)return
    reviewBusy=true
    try{const state=await runner.readState();if(state.status.phase!=='fatal'){await writePaperReview(dataDir,state.account);await backupPaperState(dataDir)}}
    catch(error){console.error('[paper-service] review projection failed:',error.message)}
    finally{reviewBusy=false}
  }
  await refreshReview()
  const reviewTimer=setInterval(refreshReview,60_000)
  console.log('[paper-service] loopback API ready on 8766; paper only')
  const shutdown=async()=>{clearInterval(reviewTimer);api.close();ui.close();await runner.stop();process.exit(0)}
  process.once('SIGINT',shutdown);process.once('SIGTERM',shutdown)
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error('[paper-service] startup failed:',error.message);process.exitCode=1})
