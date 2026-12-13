'use strict';
const byId = id => document.getElementById(id);
const labels = {
  ALL:'Tümü', PENDING:'Bekleyen', IN_PROGRESS:'Devam eden', AWAITING:'Kontrolde',
  OPERATIONAL:'Açık operasyonel', COMPLETED:'Tamamlanan', CANCELLED:'İptal',
  URGENT:'Acil', HIGH:'Yüksek', MEDIUM:'Orta', LOW:'Düşük', APPROVED:'Onaylandı',
  REJECTED:'Reddedildi', REVISION_REQUESTED:'Revizyon istendi',
  CREATED:'Oluşturuldu', ASSIGNEE_CHANGED:'Atama değişti', STATUS_CHANGED:'Durum değişti',
  REOPENED:'Yeniden açıldı', PRIORITY_CHANGED:'Öncelik değişti', DUE_DATE_CHANGED:'Son tarih değişti',
  CASE_LINK_CHANGED:'Dosya bağlantısı değişti', REVIEW_SUBMITTED:'Kontrole gönderildi',
  REVIEW_APPROVED:'Kontrol onaylandı', REVIEW_REJECTED:'Kontrol reddedildi',
  REVIEW_REVISION_REQUESTED:'Revizyon istendi', REVIEW_REQUIREMENT_SET:'İlk kontrol gerekli',
  REVIEW_REQUIREMENT_REMOVED:'İlk kontrol kaldırıldı'
};
const label = k => Object.hasOwn(labels,k) ? labels[k] : k;
const date = v => new Date(v).toLocaleDateString('tr-TR',{timeZone:'Europe/Istanbul'});
let token='', pending=false, page=1, filter='ALL', task='', historyPage=1, expire, lease;
function element(tag,text) {
  const e=document.createElement(tag); e.textContent=text; return e;
}
function clearSession(message='') {
  clearTimeout(expire); clearInterval(lease);
  token=''; task=''; filter='ALL'; page=1;
  byId('details').close();
  for (const name of ['events','rows','heading','tabs','page','historyPage']) byId(name).replaceChildren();
  byId('filters').reset(); byId('sign').reset();
  byId('tasks').hidden=byId('logout').hidden=true; byId('login').hidden=false;
  history.replaceState(null,'','/auth/login');
  byId('message').textContent=message;
}
async function request(path,params,method='GET'){
  const headers={};
  if(token) headers.Authorization='Bearer '+token;
  if(method==='GET' && params) headers['X-F03-Filter']=encodeURIComponent(JSON.stringify(params));
  if(params && method==='POST') headers['Content-Type']='application/json';
  const response=await fetch('http://localhost:8080/api/'+path,{
    method,headers,body:method==='POST'?JSON.stringify(params):undefined,
    signal:AbortSignal.timeout(path==='lease'?2200:8000),credentials:'omit',cache:'no-store',redirect:'error'
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
async function run(fn){
  if(pending)return;
  pending=true; byId('message').textContent='';
  try { await fn(); }
  catch(err){
    clearSession(err.message==='401'?'Giriş bilgileri geçersiz veya oturum sona erdi.':
      err.message==='429'?'Deneme sınırına ulaşıldı. Lütfen bekleyin.':'Güvenli erişim doğrulanamadı. Oturum kapatıldı.');
  } finally {pending=false;}
}
function pager(prefix,current,total,prev,next) {
  byId(prefix).textContent=total+' kayıt · '+current+' / '+Math.max(1,Math.ceil(total/25));
  byId(prev).disabled=current<=1;
  byId(next).disabled=current*25>=total || (prefix==='historyPage' && current>=80);
}
async function showHistory(){
  const id=token;
  byId('events').replaceChildren();
  const data=await request('tasks/history',{task,page:historyPage});
  if(id!==token)return;
  if(!data.items.length)byId('events').textContent='Kayıtlı geçmiş bulunamadı.';
  for (const row of data.items){
    const event=element('article','');
    event.append(element('time',new Date(row.at).toLocaleString('tr-TR',{timeZone:'Europe/Istanbul'})),
      element('strong',label(row.kind)),element('small',row.actor || 'Aktör bilgisi yok'));
    if(row.previous || row.current)event.append(element('div',[row.previous,row.current].map(v=>v?label(v):'—').join(' → ')));
    byId('events').append(event);
  }
  pager('historyPage',historyPage,data.total,'prevEvents','nextEvents');
  if(!byId('details').open)byId('details').showModal();
}
async function refresh(){
  const id=token;
  byId('rows').replaceChildren();
  const data=await request('tasks',{filter,page,mine:byId('mine').checked,search:byId('search').value.trim()});
  if(id!==token)return;
  byId('tabs').replaceChildren();
  for(const [k,v] of Object.entries({ALL:data.all,PENDING:data.pending,IN_PROGRESS:data.progress,AWAITING:data.waiting,
    OPERATIONAL:data.operational,COMPLETED:data.completed,CANCELLED:data.cancelled})){
    const btn=element('button',label(k)+' · '+v);
    btn.setAttribute('aria-pressed',String(filter===k));btn.onclick=()=>run(()=>{filter=k;page=1;return refresh();});
    byId('tabs').append(btn);
  }
  if(!data.items.length)byId('rows').textContent='Bu kapsamda görev bulunamadı.';
  for(const item of data.items){
    const row=element('article',''),info=element('div',''),btn=element('button','Geçmiş');
    info.append(element('strong',item.title),element('small',[item.number,label(item.status),label(item.priority),
      item.reviewStatus && label(item.reviewStatus),item.dueDate && date(item.dueDate)].filter(Boolean).join(' · ')));
    btn.onclick=()=>run(()=>{task=item.id;historyPage=1;byId('heading').textContent=item.title;return showHistory();});
    row.append(info,btn);byId('rows').append(row);
  }
  pager('page',page,data.total,'back','next');
}
byId('sign').onsubmit=e=>{
  e.preventDefault();
  run(async()=>{
    const answer=request('auth/login',{office:byId('office').value.trim(), email:byId('email').value.trim(),
      password:byId('password').value},'POST');
    byId('password').value='';
    const data=await answer;
    if(data.profile!=='F03_AUTHENTICATED_READONLY'||!data.token)throw Error();
    token=data.token;
    const current=token;
    // A liveness check only. No user, file or task lookup.
    lease=setInterval(async()=>{
      try{
        const answer=await request('lease');
        if(answer.alive!==true)throw Error();
      }catch{if(current===token)clearSession('Gözetim sona erdi. Oturum kapatıldı.');}
    },3000);
    expire=setTimeout(()=>clearSession('Oturum süresi doldu.'),3600000);
    byId('login').hidden=true; byId('tasks').hidden=byId('logout').hidden=false;
    history.replaceState(null,'','/tasks');
    await refresh();
  });
};
byId('filters').onsubmit=e=>{e.preventDefault();run(()=>{page=1;return refresh();});};
byId('logout').onclick=()=>{const end=request('auth/logout',undefined,'POST');clearSession();end.catch(()=>{});};
for(const [btn,delta] of [['back',-1],['next',1],['prevEvents',-1],['nextEvents',1]]){
  byId(btn).onclick=()=>run(()=>{
    if(btn.endsWith('Events')){historyPage+=delta;return showHistory();}
    page+=delta;return refresh();
  });
}
window.addEventListener('pagehide',()=>clearSession());
clearSession();
