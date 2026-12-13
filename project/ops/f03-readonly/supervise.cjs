'use strict';
const {channel}=require('./channel.cjs');

// The OS launcher owns isolation, image pins and job lifetime. Never take a path, host or SQL from HTTP.
async function supervise(spawnRole, config, onClosed, guard=()=>false){
  const lab=config.broker.database==='f03_isolated' && config.watch.database==='f03_isolated';
  const protectedNow=()=>lab || guard()===true;
  const children=[];
  let stopped=false, heartbeat, end, running=false, peer;
  const start=performance.now();
  const stop=async unexpected=>{
    if(stopped)return;
    stopped=true;running=false;
    clearInterval(heartbeat); clearTimeout(end);
    const results=await Promise.all(children.map(async child=>{
      if(!child.closed)child.link.call({op:'stop'}).catch(()=>{});
      const watchdog=setTimeout(()=>{if(!child.closed){child.forced=true;child.process.kill();}},3500);
      await child.done;
      clearTimeout(watchdog);
      return {kind:child.kind, pid:child.process.pid, exit:child.process.exitCode,
        forced:child.forced, eof:child.process.stdout.readableEnded && child.process.stderr.readableEnded,
        stderr:child.stderr};
    }));
    const clean=results.length===3 && results.every(r=>r.pid>0 && r.exit===0 && !r.forced && r.eof && !r.stderr);
    onClosed({unexpected,clean,results});
  };
  const fail=()=>void stop(true);
  const observe=async()=>{
    if(stopped || !protectedNow() || await watch.call({op:'pulse',peer})!==true)throw Error('OBSERVATION');
    return true;
  };
  async function startRole(kind, input, handler){
    if(stopped || !protectedNow())throw Error('CLOSED');
    const proc=spawnRole(kind);
    const link=channel(proc.stdout,proc.stdin,fail);
    const item={kind,process:proc,link,closed:false,forced:false,stderr:0};
    item.done=new Promise(resolve=>proc.once('close',()=>{item.closed=true;resolve();fail();}));
    children.push(item);
    proc.once('error',fail);
    proc.stderr.on('data',b=>{item.stderr+=b.length;fail();});
    link.serve(handler);
    const ack=await link.call(input);
    if(ack.kind!==kind || !Number.isSafeInteger(ack.pid) || ack.pid<=0 || (!lab && ack.pid!==proc.pid) || stopped)throw Error('IDENTITY');
    return {link,ack};
  }
  let watch;
  try {
    const reader=await startRole('broker',{op:'init',config:config.broker},msg=>{
      if(msg.op!=='verify')throw Error('BROKER_OPCODE');
      return observe();
    });
    peer=reader.ack.peer;
    const monitor=await startRole('watch',{op:'init',config:config.watch},()=>{throw Error('WATCH_OPCODE');});
    watch=monitor.link;
    if(peer.db!==monitor.ack.peer.db || peer.pid===monitor.ack.peer.pid ||
       config.watch.boot!==config.broker.boot || config.watch.oid!==config.broker.oid)throw Error('DATABASE');
    await observe();
    await reader.link.call({op:'pulse'});
    const http=await startRole('front',{op:'init'},async body=>{
      if(!running || stopped || !protectedNow())throw Error('LEASE');
      const answer=await reader.link.call({op:'request',body});
      if(!running || stopped || !protectedNow())throw Error('LEASE');
      return answer;
    });
    running=true;
    let busy=false;
    heartbeat=setInterval(async()=>{
      if(stopped || busy)return;
      busy=true;
      try{
        await observe();
        await Promise.all([reader.link.call({op:'pulse'}),http.link.call({op:'pulse'})]);
      }catch{fail();}
      finally{busy=false;}
    },750);
    end=setTimeout(()=>stop(false),3600000-(performance.now()-start));
    return ()=>stop(false);
  }catch{await stop(true);throw Error('START_REJECTED');}
}
module.exports={supervise};
