'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
await ev(`addTab('http://127.0.0.1:28124/blank.html?h=1','speed')`); await sleep(2500);
console.log('hook', await ev("(async()=>{const t=state.tabs.find(x=>x.url.includes('blank.html?h=1'));return await t.view.executeJavaScript('String(window.__shuOpenBound)+\"|\"+String(window.open).slice(0,50)')})()"));
console.log('open', await ev("(async()=>{const t=state.tabs.find(x=>x.url.includes('blank.html?h=1'));return await t.view.executeJavaScript('String(window.open(\"http://127.0.0.1:28124/page.html?from=hook\"))')})()"));
await sleep(2500);
console.log('tabs', await ev("state.tabs.length+' :: '+state.tabs.map(t=>(t.url||'').split('/').pop().slice(0,36)).join(' | ')"));
ws.close();process.exit(0)})();
