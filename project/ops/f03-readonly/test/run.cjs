'use strict';
const {spawn,spawnSync}=require('node:child_process');
const {supervise}=require('../supervise.cjs');
const assert=require('node:assert/strict');
module.exports=async function runIsolated(config){
const {docker,front,db}=config;
assert.equal(config.broker.database,'f03_isolated');
assert.equal(config.watch.database,'f03_isolated');
for (const id of [db,front])assert.match(id,/^[0-9a-f]{64}$/);
const workers={};
const run=(id,cmd)=>[...docker.slice(1),'exec','-i',id,'/usr/bin/env','-i','F03_PROFILE=F03_AUTHENTICATED_READONLY','/usr/local/bin/node',...cmd];
let resolve;
const closed=new Promise(r=>resolve=r);
  let measured=0;
  const stop=await supervise(role=>{
    const id=role==='front'?front:db;
    const proc=spawn(docker[0],run(id,['--require','./test/imports.cjs','worker.cjs',role]),{stdio:'pipe',windowsHide:true});
    workers[role]=proc;
    return proc;
  },config,resolve);
  const client=spawn(docker[0],run(front,['test/http.cjs',...(config.lab?['--changes']:[])]),{stdio:'pipe',windowsHide:true});
  client.stderr.pipe(process.stderr);
  if(!config.lab)client.stdin.end();
  const lines=require('node:readline').createInterface({input:client.stdout});
  lines.on('line',line=>{
    if(/^HTTP_OK [0-9]+$/.test(line)){measured=Number(line.slice(8));client.stdin.end();return;}
    assert.ok(['allow','deny','version'].includes(line));
    const sql=line==='version'?'UPDATE "User" SET "tokenVersion"=2 WHERE id=\'a\';':
      `INSERT INTO "PermissionGrant" VALUES ('t','a','office.tasks.view_all','${line.toUpperCase()}','GLOBAL',now(),null)`;
    assert.match(config.lab,/^[0-9a-f]{64}$/);
    const check=spawnSync(docker[0],[...docker.slice(1),'inspect','--format','{{.HostConfig.NetworkMode}} {{.Image}}',config.lab],{timeout:1500});
    assert.equal(check.stdout.toString().trim(),'none sha256:fd1e8d0274f13f5a03a2673a207b28e14823c2f2efc3ca4bb4197c8a9f841bdc');
    const change=spawnSync(docker[0],[...docker.slice(1),'exec','-i',config.lab,'psql','-X','-w','-U','postgres','-d','f03_isolated',
      '-v','ON_ERROR_STOP=1'],{timeout:1800,input:sql});
    assert.equal(change.status,0);
    client.stdin.write('ok\n');
  });
  const result=await new Promise(r=>client.once('close',r));
  if(config.breakRole)workers[config.breakRole].stdin.end();
  else await stop();
  const terminal=await closed;
  console.log(JSON.stringify({cases:measured,...terminal}));
  assert.equal(measured,config.lab?47:43);
  assert.equal(result,0);
  assert.equal(terminal.unexpected,!!config.breakRole);
  assert.equal(terminal.results.length,3);
  assert.equal(terminal.clean,!config.breakRole);
  for(const r of terminal.results){
    assert.equal(r.stderr,0);assert.equal(r.forced,false);assert.equal(r.eof,true);
    if(!config.breakRole)assert.equal(r.exit,0);
  }
};
