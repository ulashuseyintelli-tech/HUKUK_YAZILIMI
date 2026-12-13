'use strict';
// Lab only. Check the actual worker module graph, including the node-postgres and bcrypt subtrees.
const {isBuiltin,registerHooks}=require('node:module');
const assert=require('node:assert/strict');
const kind=process.argv[2];
const seen=new Set();
registerHooks({load(url,context,nextLoad){
  if(!isBuiltin(url)){
    const allowed=['worker.cjs','channel.cjs',kind==='front'?'front.cjs':'db.cjs'];
    if(kind==='broker')allowed.push('broker.cjs','queries.cjs');
    assert.ok(allowed.some(x=>url==='file:///app/'+x) ||
      (kind!=='front' && url.startsWith('file:///app/node_modules/') && !/@nestjs|schedule|cron|prisma|dotenv/i.test(url)));
    seen.add(url);
  }
  return nextLoad(url,context);
}});
process.on('exit',()=>{
  assert.ok(seen.has('file:///app/worker.cjs'));
  assert.ok(seen.has('file:///app/'+(kind==='front'?'front':'db')+'.cjs'));
});
