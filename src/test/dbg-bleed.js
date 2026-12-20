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
// 开三页：透明底的 page.html、dl.html、ad.html，然后来回切
for (const u of ['http://127.0.0.1:28124/page.html','http://127.0.0.1:28124/dl.html','http://127.0.0.1:28124/ad.html']) {
  await ev(`addTab(${JSON.stringify(u)},'speed')`); await sleep(900);
}
for (const u of ['page.html','dl.html','page.html']) {
  await ev(`(async()=>{const t=state.tabs.find(x=>x.url.includes('${u}'));activate(t.id);return 1})()`);
  await sleep(700);
  const r=await send('Page.captureScreenshot',{format:'png'});
  fs.writeFileSync('/home/user/Doubao/chats/38459601546660610/shu-切换-'+u.replace('.html','')+'.png',Buffer.from(r.result.data,'base64'));
}
console.log('ok', await ev("state.tabs.map(t=>(t.url||'').split('/').pop()).join(',')"));
ws.close();process.exit(0)})();
