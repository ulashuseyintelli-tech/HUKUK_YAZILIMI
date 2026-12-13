'use strict';
// HTTP-only process. No database client, secret, generic proxy or application module graph.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const origin = 'http://localhost:3002';
const hosts = ['127.0.0.1','::1'];
const page = name => fs.readFileSync(path.join(__dirname, 'public', name));
const assets = new Map([
  ['/auth/login', ['text/html', page('index.html')]], ['/tasks', ['text/html', page('index.html')]],
  ['/read.js', ['text/javascript', page('read.js')]], ['/style.css', ['text/css', page('style.css')]],
]);
function deny(res, code) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({error:code}));
}
function route(port, call) {
  return async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Content-Security-Policy',"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'self'; style-src 'self'; connect-src http://localhost:8080");
    if (req.headers.host !== 'localhost:'+port || !hosts.includes(req.socket.remoteAddress)) return deny(res,403);
    if (port === 3002) {
      if (req.method !== 'GET') return deny(res,405);
      if (req.url === '/') { res.writeHead(302,{Location:'/auth/login'}); return res.end(); }
      const a = assets.get(req.url);
      if (!a) return deny(res,404);
      res.writeHead(200,{'Content-Type':a[0]+'; charset=utf-8'});
      return res.end(a[1]);
    }
    if (req.headers.origin !== origin || req.headers['transfer-encoding']) return deny(res,403);
    res.setHeader('Access-Control-Allow-Origin',origin);
    const login = req.url === '/api/auth/login', logout = req.url === '/api/auth/logout';
    const list = req.url === '/api/tasks', history = req.url === '/api/tasks/history';
    const lease=req.url==='/api/lease';
    if (!login && !logout && !list && !history && !lease) return deny(res,404);
    const method = login || logout ? 'POST' : 'GET';
    if (req.method === 'OPTIONS') {
      if (req.headers['access-control-request-method'] !== method) return deny(res,405);
      res.writeHead(204,{'Access-Control-Allow-Methods':method,
        'Access-Control-Allow-Headers':'authorization,content-type,x-f03-filter'});
      return res.end();
    }
    if (req.method !== method) return deny(res,405);
    try {
      let frame;
      if (login) {
        const size = Number(req.headers['content-length']);
        if (!(size>0 && size<=4096) || req.headers['content-type']!=='application/json' ||
            req.headers.authorization || req.headers['x-f03-filter']) return deny(res,400);
        let bytes = 0, parts = [];
        for await (const part of req) {
          bytes+=part.length;
          if (bytes>size) return deny(res,413);
          parts.push(part);
        }
        const payload=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(parts)));
        if (!payload || Object.keys(payload).sort().join()!=='email,office,password') return deny(res,400);
        frame={op:'login',...payload};
      } else {
        if (Number(req.headers['content-length']||0)!==0) return deny(res,400);
        const match=/^Bearer ([a-zA-Z0-9_-]{43})$/.exec(req.headers.authorization || '');
        if (!match) return deny(res,401);
        const filter = logout || lease ? {} : JSON.parse(decodeURIComponent(req.headers['x-f03-filter'] || ''));
        if (!filter || Object.keys(filter).sort().join()!==(list?'filter,mine,page,search':history?'page,task':'')) return deny(res,400);
        frame={...filter, op:list?'list':history?'history':lease?'lease':'logout', token:match[1]};
      }
      const answer=await call(frame);
      if (answer.status!==200) return deny(res,answer.status);
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify(answer.body));
    } catch { if (!res.headersSent) deny(res,400); else res.destroy(); }
  };
}
async function listen(call) {
  const servers=[];
  const close=()=>{for(const s of servers){s.close();s.closeAllConnections();}};
  try {
    for (const port of [8080,3002]) for (const host of hosts) {
      const s=http.createServer({requestTimeout:5000,headersTimeout:4000,keepAliveTimeout:2000,
        maxHeaderSize:8192},route(port,call));
      servers.push(s);
      await new Promise((resolve,reject)=>s.once('error',reject).listen({host,port,exclusive:true,ipv6Only:true},resolve));
      if(s.address().address!==host || s.address().port!==port) throw Error('BIND');
    }
    return close;
  } catch(e){ close();throw e; }
}
module.exports={listen,route};
