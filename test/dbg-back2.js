'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>{if(r.result&&r.result.exceptionDetails)return 'EXC '+JSON.stringify(r.result.exceptionDetails.exception&&r.result.exceptionDetails.exception.description||'');return r.result&&r.result.result?r.result.result.value:JSON.stringify(r)});
// 再造几个被丢弃的
for(let i=0;i<8;i++){await ev(`addTab('http://127.0.0.1:28124/page.html?z=${i}','speed')`);await sleep(700)}
await ev(`(async()=>{await patchCfg({discard:true,maxLiveTabs:5});runDiscard();return 1})()`);
await sleep(3000);
const v=await ev(`(()=>{const t=state.tabs.find(x=>x._discarded&&x.url.includes('z=0'));return t?t.id:null})()`);
console.log('victim',v);
const t0=Date.now();
await ev(`activate(${JSON.stringify(v)})`);
for(let i=0;i<60;i++){
  await sleep(60);
  const txt=await ev(`(async()=>{const t=state.tabs.find(x=>x.id===${JSON.stringify(v)});if(!t||!t.view)return 'NOVIEW';try{return await t.view.executeJavaScript('document.body?document.body.innerText.slice(0,20):""')}catch(e){return 'ERR '+e.message}})()`);
  if(i<4||/page\.html/.test(txt||'')) console.log(i,Date.now()-t0,JSON.stringify(txt));
  if(/page\.html/.test(txt||'')){console.log('OK',Date.now()-t0);break}
}
ws.close();process.exit(0)})();
