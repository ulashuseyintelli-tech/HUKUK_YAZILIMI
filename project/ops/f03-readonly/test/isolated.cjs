'use strict';
// Own all three ephemeral namespaces. Never accept a DB address, a container ID or a role from the caller.
const {randomBytes}=require('node:crypto');
const {spawnSync}=require('node:child_process');
const {readFileSync}=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const run=require('./run.cjs');
const docker=process.platform==='win32'?
  ['C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe','--host','npipe:////./pipe/dockerDesktopLinuxEngine']:
  ['/usr/bin/docker','--host','unix:///var/run/docker.sock'];
const pg='sha256:fd1e8d0274f13f5a03a2673a207b28e14823c2f2efc3ca4bb4197c8a9f841bdc';
const node='sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d';
const root=path.resolve(__dirname,'..');
const owned=[];
const secret=()=>randomBytes(24).toString('hex');
function invoke(args,input='',denial=false){
  const r=spawnSync(docker[0],[...docker.slice(1),...args],{
    cwd:root,windowsHide:true,encoding:'utf8',input,timeout:18000,maxBuffer:65536});
  if(denial){
    assert.ok(r.status===3 && /42501|25006/.test(r.stderr));
    return;
  }
  assert.equal(r.status,0,'LAB_COMMAND');
  return r.stdout.trim();
}
function start(image,network,user,options){
  const id=invoke(['run','--pull=never','--rm','--detach','--network',network,'--read-only',
    '--log-driver','none','--user',user,'--cap-drop','ALL','--security-opt','no-new-privileges',
    '--pids-limit','80','--memory','512m','--memory-swap','512m',...options,image,
    ...(image===node?['-e','setTimeout(()=>process.exit(0),165000)']:['-ec',
      'umask 077; for i in $(seq 1 100); do test ! -f /tmp/go || break; sleep 0.1; done; '+
      'initdb --encoding=UTF8 --locale=en_US.utf8 --auth-host=scram-sha-256 --auth-local=trust --pwfile=/tmp/pw -U postgres --no-sync >/dev/null; '+
      'exec postgres -c listen_addresses=127.0.0.1 -c log_statement=none -c log_min_error_statement=panic'])]);
  assert.match(id,/^[0-9a-f]{64}$/);owned.push(id);
  const s=JSON.parse(invoke(['inspect','--format','{{json .}}',id]));
  assert.ok(s.Id===id && s.Image===image && s.HostConfig.NetworkMode===network &&
    s.HostConfig.ReadonlyRootfs && s.HostConfig.AutoRemove && !Object.keys(s.HostConfig.PortBindings||{}).length);
  if(image===pg)assert.ok(s.Mounts.every(m=>m.Type==='tmpfs'));
  else assert.ok(s.Mounts.length===1 && !s.Mounts[0].RW);
  return id;
}
async function main(){
  const tmp=['/var/lib/postgresql/data','/tmp','/var/run/postgresql'].flatMap(
    p=>['--tmpfs',p+':rw,nosuid,nodev,noexec,uid=70,gid=70,mode=0700,size=224m']);
  const lab=start(pg,'none','70:70',[...tmp,'--entrypoint','/bin/sh']);
  invoke(['exec','-i',lab,'/bin/sh','-ec','umask 077; cat >/tmp/pw; touch /tmp/go; '+
    'for i in $(seq 1 100); do if pg_isready -q -U postgres; then exec createdb -U postgres f03_isolated; fi; sleep 0.1; done; exit 1'],secret()+'\n');
  const sql=(q,role='postgres',reject=false)=>invoke(['exec','-i',lab,'psql','-qAtX','-w','-U',role,'-d','f03_isolated',
    '-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate'],q,reject);
  for(const file of ['test/fixture.sql','policy.sql'])sql(readFileSync(path.join(root,file),'utf8'));
  const hash=require('bcrypt').hashSync('fixture',10);
  sql(`UPDATE "User" SET "passwordHash"='${hash}'`);
  const config={docker};
  for(const [role,user] of [['broker','f03_ro_reader'],['watch','f03_ro_watch']]){
    const password=secret();
    sql(`ALTER ROLE ${user} PASSWORD '${password}'`);
    const binding=sql(`SELECT json_build_object('oid',oid::text,'role','${user}'::regrole::oid::text,
      'boot',(extract(epoch FROM pg_postmaster_start_time())*1000000)::bigint::text)
      FROM pg_database WHERE datname=current_database()`);
    config[role]={database:'f03_isolated',port:5432,password,...JSON.parse(binding)};
  }
  for(const q of ['SELECT secret FROM "User"','SELECT * FROM f03_ro_guard.peer()',
    'SET default_transaction_read_only=off; UPDATE "Task" SET title=NULL'])sql(q,'f03_ro_reader',true);
  for(const q of ['SELECT id FROM "Task"','SET ROLE f03_ro_reader'])sql(q,'f03_ro_watch',true);
  const client=ns=>start(node,ns,'1000:1000',['--mount','type=bind,source='+root+',target=/app,readonly',
    '-w','/app','--entrypoint','/usr/local/bin/node']);
  config.front=client('none');
  config.db=client('container:'+lab);
  for(const breakRole of [null,'watch','broker']){
    await run({...config,breakRole,lab:breakRole?undefined:lab});
    assert.equal(sql("SELECT count(*) FROM pg_stat_activity WHERE usename IN ('f03_ro_reader','f03_ro_watch')"),'0');
  }
}
main().catch(e=>{
  console.error('LAB_REJECTED',e.name,e.stack?.split('\n').filter(s=>s.includes('isolated.cjs')).slice(-2));
  process.exitCode=1;
}).finally(()=>{
  for(const id of owned.reverse()){
    try{
      invoke(['stop','-t','3',id]);
      assert.equal(invoke(['ps','-a','--filter','id='+id,'--format','{{.ID}}']),'');
    }catch{process.exitCode=1;console.error('LAB_CLOSE');}
  }
  if(!process.exitCode)console.log('LAB_CLOSED');
});
