'use strict';
// One role per OS process. Only the two DB processes receive a login on their own private pipes.
const kind=process.argv[2];
if(process.env.F03_PROFILE!=='F03_AUTHENTICATED_READONLY' || process.argv.length!==3 ||
   !['front','broker','watch'].includes(kind) || process.stdin.isTTY || process.stdout.isTTY)process.exit(64);
const images={front:'web',broker:'api',watch:'observer'};
if(process.platform==='win32' && process.execPath.toLowerCase()!==
  ('C:/Ops/hukuk/F03-Guard-02/'+images[kind]+'/node.exe').replaceAll('/','\\').toLowerCase()) process.exit(64);
let stopFront, database, ready=false, stopping=false, expected=false;
async function stop(){
  if(stopping)return;
  stopping=true;
  clearInterval(deadman);
  stopFront?.();
  setTimeout(()=>process.exit(72),3000).unref();
  try{await database?.db.end();process.exit(expected?0:71);}catch{process.exit(73);}
}
const {channel}=require('./channel.cjs');
const link=channel(process.stdin,process.stdout,stop);
let last=performance.now();
const deadman=setInterval(()=>{if(performance.now()-last>4000)void stop();},250);
process.on('uncaughtException',stop);
process.on('unhandledRejection',stop);
let started=false, handle;
link.serve(async msg=>{
  if(msg.op==='stop'){expected=true;setImmediate(stop);return true;}
  if(!started && msg.op==='init'){
    started=true;
    if(kind==='front'){
      if(Object.keys(msg).length!==1)throw Error('FRONT_CONFIG');
      stopFront=await require('./front.cjs').listen(async frame=>{
        if(!ready || stopping || performance.now()-last>2500)throw Error('LEASE');
        const result=await link.call(frame);
        if(stopping || performance.now()-last>2500)throw Error('LOST');
        return result;
      });
    }else{
      if(msg.config.database!=='f03_isolated' && process.platform!=='win32')throw Error('PLATFORM');
      database=await require('./db.cjs').open(kind,msg.config,stop);
      if(kind==='broker'){
        handle=require('./broker.cjs').makeBroker(database.db,async()=>{
          if(await link.call({op:'verify'})!==true)throw Error('OBSERVER');
        });
      }
    }
    last=performance.now();ready=true;
    return {kind, pid:process.pid, peer:database?.peer};
  }
  if(!ready||stopping)throw Error('STATE');
  if(msg.op==='pulse'){
    if(kind==='watch')await database.observe(msg.peer);
    last=performance.now();
    return true;
  }
  if(kind==='broker' && msg.op==='request'){
    const result=await handle(msg.body);
    if(result.status===503)throw Error('LOST');
    return result;
  }
  throw Error('OPCODE');
});
