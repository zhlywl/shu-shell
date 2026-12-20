'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
await ev(`addTab('http://127.0.0.1:28124/blank.html','speed')`); await sleep(2000);
console.log('before', await ev("state.tabs.length+' :: '+state.tabs.map(t=>(t.url||'∅').split('/').pop()).join(' | ')"));
// 真实鼠标点：直接对 https:// 页面坐标 8..120, y≈8
const g=(await list(9333)).find(x=>(x.url||'').includes('blank.html'));
const gs=new WebSocket(g.webSocketDebuggerUrl);await new Promise((r,j)=>{gs.onopen=r;gs.onerror=j});
let gid=0;const gw=new Map();gs.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&gw.has(m.id)){gw.get(m.id)(m);gw.delete(m.id)}};
const call=(m,p)=>new Promise(res=>{const mid=++gid;gw.set(mid,res);gs.send(JSON.stringify({id:mid,method:m,params:p||{}}))});
const r=await call('Runtime.evaluate',{expression:"(()=>{const b=document.querySelector('#bl').getBoundingClientRect();return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2})})()",returnByValue:true});
console.log('pos', r.result.result.value);
const pos=JSON.parse(r.result.result.value);
await call('Input.dispatchMouseEvent',{type:'mousePressed',x:pos.x,y:pos.y,button:'left',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:pos.x,y:pos.y,button:'left',clickCount:1});
await sleep(3000);
console.log('after', await ev("state.tabs.length+' :: '+state.tabs.map(t=>(t.url||'∅').split('/').pop()).join(' | ')"));
gs.close();ws.close();process.exit(0)})();
