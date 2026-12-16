'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
async function conn(u){const ws=new WebSocket(u);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};return {ws,ev:expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined),call:(m,p)=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:m,params:p||{}}))})}}
(async()=>{
const ts=await list(9333);
const sh=await conn(ts.find(x=>(x.url||'').includes('index.html')).webSocketDebuggerUrl);
const g=ts.find(x=>(x.url||'').includes('blank.html'));
console.log('guest found', !!g);
const pg=await conn(g.webSocketDebuggerUrl);
const box=await pg.ev("(()=>{const r=document.getElementById('bl').getBoundingClientRect();return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2})})()");
const {x,y}=JSON.parse(box);
console.log('box',x,y,'before tabs',await sh.ev('state.tabs.length'));
for (const type of ['mousePressed','mouseReleased']) {
  await pg.call('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
  await sleep(80);
}
await sleep(2500);
console.log('after', await sh.ev("state.tabs.length+' :: '+state.tabs.map(t=>(t.url||'').slice(-45)).join(' | ')"));
pg.ws.close();sh.ws.close();process.exit(0)})();
