// 19 Dec 2026: the app moved to /app – the old cached file name 404'd, which stopped this worker installing at all.
// Now caches the app itself (network first, saved copy when offline) and never fails install over one missing file.
const CACHE='aura-app-shell-v33-1';
const APP='./app';
const JOB='./job.html';
const SUPABASE_CDN='https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
const EXTRA=['./manifest.webmanifest','./icons/icon-192.png','./icons/icon-180.png','./aura-logo.png'];

self.addEventListener('install',event=>{
 event.waitUntil((async()=>{
  const cache=await caches.open(CACHE);
  for(const u of [APP,JOB,SUPABASE_CDN,...EXTRA]){
   try{const r=await fetch(u,{cache:'no-store'});if(r.ok)await cache.put(u,r);}
   catch(_){const prev=await caches.match(u);if(prev)await cache.put(u,prev);}
  }
  await self.skipWaiting();
 })());
});
self.addEventListener('activate',event=>{
 event.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>(k.startsWith('aura-contractor-shell-')||k.startsWith('aura-app-shell-'))&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));
});
const isApp=p=>/\/app(\.html)?$/.test(p)||p.endsWith('/');
self.addEventListener('fetch',event=>{
 const req=event.request;if(req.method!=='GET')return;const url=new URL(req.url);
 if(url.hostname==='cdn.jsdelivr.net'&&url.pathname.includes('/@supabase/supabase-js@2')){event.respondWith(caches.match(SUPABASE_CDN).then(c=>c||fetch(req).then(r=>{const x=r.clone();caches.open(CACHE).then(k=>k.put(SUPABASE_CDN,x));return r;})));return;}
 if(url.origin!==self.location.origin)return;
 if(req.mode==='navigate'&&(isApp(url.pathname)||url.pathname.endsWith('/job.html'))){
  const key=url.pathname.endsWith('/job.html')?JOB:APP;
  event.respondWith(fetch(req).then(r=>{if(r.ok){const x=r.clone();caches.open(CACHE).then(k=>k.put(key,x));}return r;}).catch(()=>caches.match(key,{ignoreSearch:true}).then(c=>c||caches.match(APP,{ignoreSearch:true}))));return;}
 if(/\/(icons\/|aura-logo\.png|manifest\.webmanifest)/.test(url.pathname)){event.respondWith(caches.match(req,{ignoreSearch:true}).then(c=>c||fetch(req)));}
});

/* 7 Nov 2026: phone alerts (telemetry alarms) */
self.addEventListener('push',event=>{let d={};try{d=event.data?event.data.json():{};}catch(_){d={title:'Aura Solutions',body:event.data?event.data.text():''};}
 event.waitUntil(self.registration.showNotification(d.title||'Aura Solutions',{body:d.body||'',tag:d.tag||undefined,renotify:true,icon:'icons/icon-192.png',badge:'icons/icon-192.png',data:{url:d.url||'./app'}}));});
self.addEventListener('notificationclick',event=>{event.notification.close();const url=new URL((event.notification.data&&event.notification.data.url)||'./app',self.registration.scope).href;
 event.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(list=>{const w=list.find(c=>c.url.includes('/app'));if(w){w.focus();try{w.navigate(url);}catch(_){}return;}return self.clients.openWindow(url);}));});
