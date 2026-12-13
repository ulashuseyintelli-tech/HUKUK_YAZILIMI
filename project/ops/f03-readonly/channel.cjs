'use strict';
const MAX = 256 * 1024;
function channel(input,output,lost) {
  const buffer = Buffer.alloc(MAX);
  let filled=0, closed=false, incoming=0, sent=0;
  const pending=new Map();
  const fail=()=>{
    if(closed)return;
    closed=true;
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(Error('CLOSED'));
    }
    pending.clear();
    lost();
  };
  const send = frame => {
    const data=JSON.stringify(frame)+'\n';
    if(closed || Buffer.byteLength(data)>MAX || !output.writable) { fail();return; }
    output.write(data);
  };
  function call(body) {
    if(closed || pending.size>=8)return Promise.reject(Error('UNAVAILABLE'));
    return new Promise((resolve,reject)=>{
      const seq=++sent;
      const timer=setTimeout(fail,6000);
      pending.set(seq,{resolve,reject,timer});
      send({seq,body});
    });
  }
  function serve(handle) {
    const consume=async line=>{
      const packet=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line));
      if(Object.hasOwn(packet,'reply')){
        const waiter=pending.get(packet.reply);
        if(!waiter)throw Error('REPLY');
        pending.delete(packet.reply);
        clearTimeout(waiter.timer);
        waiter.resolve(packet.body);
      }else{
        if(packet.seq!==++incoming)throw Error('SEQUENCE');
        const body=await handle(packet.body);
        send({reply:packet.seq,body});
      }
    };
    input.on('data',chunk=>{
      for(let pos=0;pos<chunk.length && !closed;){
        const end=chunk.indexOf(10,pos);
        const n=(end<0?chunk.length:end)-pos;
        if(filled+n>=MAX)return fail();
        chunk.copy(buffer,filled,pos,pos+n);filled+=n;pos+=n;
        if(end>=0){consume(buffer.subarray(0,filled)).catch(fail);filled=0;pos++;}
      }
    });
    input.once('end',fail);input.once('close',fail);input.once('error',fail);
    output.once('error',fail);output.once('close',fail);
  }
  return {call,serve};
}
module.exports={channel};
