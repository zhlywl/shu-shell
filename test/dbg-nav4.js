'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
async function conn(u){const ws=new WebSocket(u);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};return {ws,raw:m=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:m,awaitPromise:true,returnByValue:true}}))})}}
(async()=>{
const ts=await list(9333);
const g=ts.find(x=>(x.url||'').includes('blank.html'));
const pg=await conn(g.webSocketDebuggerUrl);
console.log(JSON.stringify(await pg.raw('document.title')).slice(0,400));
console.log(JSON.stringify(await pg.raw('document.getElementById("bl")?document.getElementById("bl").getBoundingClientRect().toJSON():"no-el"')).slice(0,400));
pg.ws.close();process.exit(0)})();
