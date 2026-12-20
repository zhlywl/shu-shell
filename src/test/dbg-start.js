'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
if(process.argv[2]==='set'){
  console.log(await ev("(async()=>{await patchCfg({startPages:['http://127.0.0.1:28124/page.html?a=1','http://127.0.0.1:28124/page.html?a=2']});return JSON.stringify((await window.shu.getSettings()).startPages)})()"));
} else {
  console.log('tabs', await ev('state.tabs.length'), JSON.stringify(await ev('state.tabs.map(t=>t.url)')));
  console.log('active', await ev('(activeTab()||{}).url'));
}
ws.close();process.exit(0)})();
