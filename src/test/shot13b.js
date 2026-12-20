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
const ev=e=>send('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
// 造几条使用记录，让「常去」有内容
await ev("(async()=>{for(const [u,t] of [['https://www.bing.com/','Bing'],['https://www.gov.cn/','中国政府网'],['https://www.stats.gov.cn/','国家统计局']]){await window.shu.usageVisit(u,t);}await window.shu.usageVisit('https://www.gov.cn/','中国政府网');return 1})()");
await ev("(async()=>{state.tabs.slice().forEach(t=>{if(!t.url.includes('start.html'))closeTab(t.id)});const s=state.tabs.find(x=>x.url.includes('start.html'));activate(s.id);return 1})()");
await sleep(1200);
let r=await send('Page.captureScreenshot',{format:'png'});
fs.writeFileSync('/home/user/Doubao/chats/38459601546660610/shu-首页常去-v13.png',Buffer.from(r.result.data,'base64'));
await ev("(async()=>{openSettings();await renderSubs();document.querySelector('#settings .body')&&(document.querySelector('#settings .body').scrollTop=700);return 1})()");
await sleep(1000);
r=await send('Page.captureScreenshot',{format:'png'});
fs.writeFileSync('/home/user/Doubao/chats/38459601546660610/shu-设置订阅-v13.png',Buffer.from(r.result.data,'base64'));
console.log('ok');
ws.close();process.exit(0)})();
