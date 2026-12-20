'use strict';
const http=require('node:http');
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const raw=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>JSON.stringify(r.result).slice(0,500));
console.log('tabs', await raw('state.tabs.length'));
console.log('active url', await raw('(activeTab()||{}).url'));
console.log('isStart type', await raw("typeof isStart"));
console.log('addBookmark type', await raw("typeof addBookmark"));
console.log('call', await raw("(addBookmark(),'ok')"));
ws.close();process.exit(0)})();
