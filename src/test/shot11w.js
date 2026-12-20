'use strict';
const http=require('node:http'),fs=require('node:fs');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const OUT=process.argv[2], OPEN=process.argv[3]==='settings';
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9341);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const send=(m,p)=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:m,params:p||{}}))});
if(OPEN){await send('Runtime.evaluate',{expression:"openSettings()"});await sleep(1200);}
const s=await send('Page.captureScreenshot',{format:'png'});
if(!s.result||!s.result.data){console.log('shot fail');process.exit(1)}
fs.writeFileSync(OUT,Buffer.from(s.result.data,'base64'));
console.log('ok',fs.statSync(OUT).size);
process.exit(0)})();

