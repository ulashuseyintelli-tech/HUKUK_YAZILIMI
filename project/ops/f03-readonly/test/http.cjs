'use strict';
const http=require('node:http');
const assert=require('node:assert/strict');
const origin='http://localhost:3002';
let n=0;
function ask(method,url,expected,token,parameters,address='127.0.0.1',port=8080,extra={}){
  const data=method==='POST' && parameters ? JSON.stringify(parameters):'';
  return new Promise((resolve,reject)=>{
    const headers={Host:'localhost:'+port,Origin:origin};
    if(token)headers.Authorization='Bearer '+token;
    if(data){headers['Content-Type']='application/json';headers['Content-Length']=Buffer.byteLength(data);}
    if(method==='GET'&&parameters)headers['X-F03-Filter']=encodeURIComponent(JSON.stringify(parameters));
    const req=http.request({host:address,path:url,method,port,headers:{...headers,...extra},timeout:6500},r=>{
      let value='';
      r.on('data',b=>value+=b);
      r.on('end',()=>{
        if(r.statusCode!==expected)return reject(Error('HTTP '+r.statusCode+' expected '+expected+' case '+(n+1)));
        n++;
        resolve(port===3002?value:JSON.parse(value));
      });
    });
    req.on('timeout',()=>req.destroy(Error('TIMEOUT')));
    req.on('error',reject);req.end(data);
  });
}
async function test(){
  const credentials={office:'alpha',email:'a@example.test',password:'fixture'};
  const page={page:1,filter:'ALL',mine:false,search:''};
  const auth='/api/auth/login', path='/api/tasks', story=path+'/history';
  for(const addr of ['127.0.0.1','::1']){
    assert.match(await ask('GET','/auth/login',200,null,null,addr,3002),/Salt okunur/);
    await ask('GET',path,401,null,page,addr);
  }
  await ask('GET',path,403,null,null,'127.0.0.1',8080,{Origin:'https://not-local.invalid'});
  await ask('GET',path,403,null,null,'127.0.0.1',8080,{Host:'untrusted.invalid'});
  for (const x of [{password:'x'},{office:'closed'},{office:'missing'},{email:'inactive@example.test'}])
    await ask('POST',auth,401,null,{...credentials,...x});
  const session=await ask('POST',auth,200,null,credentials);
  const token=session.token;
  await ask('GET','/api/lease',200,token);
  const list=await ask('GET',path,200,token,page);
  assert.deepEqual([list.all,list.total,list.waiting,list.operational,list.pending,list.progress,list.cancelled],[4,4,1,1,1,1,1]);
  assert.doesNotMatch(JSON.stringify(list),/FOREIGN|OUTSIDE|NO-DISCLOSURE|CROSS-LINK|passwordHash|tenantId|secret/);
  assert.equal(list.items.find(x=>x.id==='one').number,null);
  assert.equal(list.items.find(x=>x.id==='four').number,'D-02');
  for(const [patch,count] of [[{mine:true},1],[{search:'D-01'},1],[{filter:'AWAITING'},1],
      [{filter:'IN_PROGRESS'},1],[{filter:'COMPLETED'},0],[{search:'NO-DISCLOSURE'},0]]){
    const found=await ask('GET',path,200,token,{...page,...patch});assert.equal(found.total,count);
  }
  await ask('GET',path,400,token,{...page,tenantId:'b'});
  for(const id of ['hidden','foreign','bad'])await ask('GET',story,404,token,{page:1,task:id});
  const hist=await ask('GET',story,200,token,{page:1,task:'one'});
  assert.equal(hist.total,3);
  assert.doesNotMatch(JSON.stringify(hist),/FOREIGN|NO-DISCLOSURE|actorUserId/);
  assert.ok(hist.items.some(x=>x.current==='D-01' && x.previous===null));
  for(const method of ['POST','PATCH','DELETE','PUT'])await ask(method,path,405,token);
  for(const action of ['assign','review','cancel','sms','email','uyap','generate'])
    await ask('POST',path+'/'+action,404,token);
  await ask('GET','/api/users',404,token);
  await ask('GET','/api/cases',404,token);
  await ask('POST','/api/auth/logout',200,token);
  await ask('GET',path,401,token,page);
  await ask('GET','/api/lease',401,token);
  const second=await ask('POST',auth,200,null,{...credentials,office:'beta'});
  const only=await ask('GET',path,200,second.token,page);
  assert.deepEqual(only.items.map(i=>i.id),['foreign']);
  await ask('GET',story,404,second.token,{task:'one',page:1});
  if(process.argv.includes('--changes')) {
    const owner=await ask('POST',auth,200,null,credentials);
    for (const [step,expected] of [['allow',5],['deny',4],['version',0]]){
      process.stdout.write(step+'\n');
      await new Promise(resolve=>process.stdin.once('data',resolve));
      const reply=await ask('GET',path,expected?200:401,owner.token,page);
      if(expected)assert.equal(reply.total,expected);
    }
    process.stdin.pause();
  }
  console.log('HTTP_OK '+n);
}
test().catch(e=>{console.error('CASE',n+1,e.name,e.message.startsWith('HTTP ')?e.message:'');process.exitCode=1;});
