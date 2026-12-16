'use strict';
const http=require('node:http');
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=e=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:e,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
const run=async(url,name)=>{
  const r1=await ev(`(async()=>{try{await window.shu.subsRemove('${name}')}catch(e){};const a=await window.shu.subsAdd('${url}','${name}');const l=await window.shu.subsList();const it=l.items.find(x=>x.name==='${name}');const s=Date.now();const r=await window.shu.subsUpdate(it.id);const l2=await window.shu.subsList();const it2=l2.items.find(x=>x.name==='${name}');return JSON.stringify({ms:Date.now()-s,nm:r.notModified,count:it2.count,total:l2.total})})()`);
  console.log('首次', name, r1);
  const r2=await ev(`(async()=>{const l=await window.shu.subsList();const it=l.items.find(x=>x.name==='${name}');const s=Date.now();const r=await window.shu.subsUpdate(it.id);return JSON.stringify({ms:Date.now()-s,nm:r.notModified})})()`);
  console.log('第二次', name, r2);
};
await run('https://anti-ad.net/easylist.txt','anti-AD-real');
ws.close();process.exit(0)})();
