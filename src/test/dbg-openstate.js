'use strict';
const http=require('node:http');
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const g=ts.filter(x=>(x.url||'').includes('blank.html')).map(x=>x.webSocketDebuggerUrl);
for(const u of g.slice(0,2)){
 const ws=new WebSocket(u);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
 let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
 const ev=x=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:x,returnByValue:true}}))}).then(r=>JSON.stringify(r.result).slice(0,200));
 console.log(await ev("String(window.__shuOpenBound)+' | '+String(typeof window.__shuOpen)"));
 ws.close();
}
process.exit(0)})();
