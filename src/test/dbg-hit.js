'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=e=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:e,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
console.log('stat', await ev("(async()=>JSON.stringify(await window.shu.adStat()))()"));
console.log('tabs', await ev("state.tabs.map(t=>(t.url||'').split('/').pop().slice(0,24)).join(' | ')"));
await ev("(async()=>{addTab('http://127.0.0.1:28124/ad.html?n='+Date.now(),'speed');return 1})()");
await sleep(3000);
console.log('stat2', await ev("(async()=>JSON.stringify(await window.shu.adStat()))()"));
console.log('hits', await ev("(async()=>{const d=await window.shu.adHits();return JSON.stringify((d.hits||[]).slice(0,3))})()"));
ws.close();process.exit(0)})();
