'use strict';
const http=require('node:http');
const fs=require('node:fs');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const send=(m,p)=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:m,params:p||{}}))});
const ev=expr=>send('Runtime.evaluate',{expression:expr,awaitPromise:true,returnByValue:true}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
// 留起始页，加点使用记录
await ev("(async()=>{state.tabs.slice().forEach(t=>{if(!t.url.includes('start.html'))closeTab(t.id)});const s=state.tabs.find(x=>x.url.includes('start.html'));if(s)activate(s.id);return 1})()");
await sleep(900);
let r=await send('Page.captureScreenshot',{format:'png'});
fs.writeFileSync('/home/user/Doubao/chats/38459601546660610/shu-首页常去-v13.png',Buffer.from(r.result.data,'base64'));
// 设置面板：订阅区
await ev("(async()=>{openSettings();await renderSubs();return 1})()");
await sleep(1200);
r=await send('Page.captureScreenshot',{format:'png'});
fs.writeFileSync('/home/user/Doubao/chats/38459601546660610/shu-设置订阅-v13.png',Buffer.from(r.result.data,'base64'));
console.log('ok');
ws.close();process.exit(0)})();
