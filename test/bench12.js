'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
// 8 个慢源标签（每页 400ms 延迟 + 3 个子资源）
for(let i=0;i<8;i++){await ev(`addTab('http://127.0.0.1:28124/page.html?i=${i}','speed')`);await sleep(1200);}
console.log('loads', await ev("state.tabs.map(t=>t._loadMs).filter(x=>x!=null).join(',')"));
// 切回第 2 个标签，测 switch→可交互
for(const idx of [1,4,7,2]){
  const ms = await ev(`(async()=>{const t=state.tabs[${idx}];const t0=performance.now();activate(t.id);await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));return Math.round(performance.now()-t0)})()`);
  console.log('switch tab'+idx, ms+'ms');
}
console.log('metrics', await ev("(async()=>JSON.stringify(await window.shu.metrics()))()"));
ws.close();process.exit(0)})();
