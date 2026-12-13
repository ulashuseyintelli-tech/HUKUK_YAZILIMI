'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const {PassThrough}=require('node:stream');
const {channel}=require('../channel.cjs');
const {makeBroker}=require('../broker.cjs');
const sql=require('../queries.cjs');
const bcrypt=require('bcrypt');
const login={op:'login',office:'alpha',email:'a@example.test',password:'fixture'};
const list={op:'list',page:1,mine:false,search:'',filter:'ALL'};
function mock() {
  const state={time:0,ok:true,observer:true,reads:[],user:{id:'a',tenantId:'t',tokenVersion:7,role:'ADMIN',
    passwordHash:bcrypt.hashSync('fixture',4),isActive:true,lifecycle:'ACTIVE'}};
  const query=async(q,params)=>{
    state.reads.push([q,params]);
    if(q===sql.login) return {rows:[state.user]};
    if(q===sql.actor)return {rowCount:state.ok?1:0};
    if(q===sql.list || q===sql.history)return {rowCount:1,rows:[{total:0,items:[]}]};
    assert.ok(['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY','ROLLBACK'].includes(q));
  };
  state.call=makeBroker({query},async()=>{if(!state.observer)throw Error('fail');},()=>state.time);
  return state;
}
test('profile is opt-in, no normal runtime module or schedule imported',()=>{
  for(const role of ['front','watch','broker']){
    const r=spawnSync(process.execPath,[path.join(__dirname,'../worker.cjs'),role],{env:{SystemRoot:process.env.SystemRoot},timeout:2000});
    assert.equal(r.status,64);
  }
  assert.ok(!Object.keys(require.cache).some(p=>/app\.module|@nestjs|scheduler/.test(p)));
});
test('primary startup without an independent platform guard is refused before spawn',async()=>{
  let started=0,terminal;
  const config={broker:{database:'hukuk_db'},watch:{database:'hukuk_db'}};
  await assert.rejects(require('../supervise.cjs').supervise(
    ()=>{started++;},config,x=>{terminal=x;}),/START_REJECTED/);
  assert.equal(started,0);
  assert.deepEqual(terminal,{unexpected:true,clean:false,results:[]});
});
test('invalid account, wrong password and closed office fail identically',async()=>{
  const m=mock();
  assert.equal((await m.call({...login,password:'wrong'})).status,401);
  for(const patch of [{isActive:false},{isActive:true,lifecycle:'CLOSED'},{lifecycle:'ACTIVE',passwordHash:null}]){
    Object.assign(m.user,patch);
    assert.deepEqual(await m.call(login),{status:401,body:{error:401}});
  }
});
test('bound revocation, no normal JWT, strict inputs, parameterized filter',async()=>{
  const m=mock();const {token}= (await m.call(login)).body;
  assert.equal((await m.call({...list,token:'normal.jwt.sig'})).status,401);
  for(const patch of [{tenantId:'b'},{op:'create'},{filter:'INVALID'},{page:-1},{op:'approve'}])
    assert.equal((await m.call({...list,token,...patch})).status,400);
  assert.equal((await m.call({...list,token,search:"x' OR TRUE"})).status,200);
  const [,params]=m.reads.find(([s])=>s===sql.list);
  assert.deepEqual(params,['a','t',false,'ALL',"x' OR TRUE",0]);
  m.ok=false;
  assert.equal((await m.call({...list,token})).status,401);
  m.ok=true;
  assert.equal((await m.call({...list,token})).status,401);
});
test('logout, expiry and login throttle',async()=>{
  const m=mock();
  const {token}= (await m.call(login)).body;
  assert.equal((await m.call({op:'logout',token})).status,200);
  assert.equal((await m.call({...list,token})).status,401);
  const next=(await m.call(login)).body.token;
  m.time=3600001;
  assert.equal((await m.call({...list,token:next})).status,401);
  for(let i=0;i<10;i++)await m.call({...login,password:'x'});
  assert.equal((await m.call(login)).status,429);
  m.time+=300001;
  assert.equal((await m.call(login)).status,200);
});
test('observation loss latches closed',async()=>{
  const m=mock();m.observer=false;
  assert.equal((await m.call(login)).status,503);m.observer=true;
  assert.equal((await m.call(login)).status,503);
  assert.equal(m.reads.length,1);
});
test('fragmented IPC, replay and oversize',async()=>{
  for(const error of ['{"seq":1}\n','x'.repeat(256*1024)]){
    const input=new PassThrough(),output=new PassThrough();
    let lost=0,calls=0;
    channel(input,output,()=>lost++).serve(async()=>{calls++;return true;});
    input.write('{"se');input.write('q":1,"body":{}}\n');
    await new Promise(resolve=>setImmediate(resolve));
    input.write(error); await new Promise(resolve=>setImmediate(resolve));
    assert.equal(calls,1);assert.equal(lost,1);
  }
});
