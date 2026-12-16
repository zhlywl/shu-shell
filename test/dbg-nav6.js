'use strict';
const http=require('node:http');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function list(p){return new Promise((res,rej)=>{http.get({host:'127.0.0.1',port:p,path:'/json/list'},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>res(JSON.parse(b)))}).on('error',rej)})}
(async()=>{
const ts=await list(9333);const t=ts.find(x=>(x.url||'').includes('index.html'));
const ws=new WebSocket(t.webSocketDebuggerUrl);await new Promise((r,j)=>{ws.onopen=r;ws.onerror=j});
let id=0;const w=new Map();ws.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&w.has(m.id)){w.get(m.id)(m);w.delete(m.id)}};
const ev=expr=>new Promise(res=>{const mid=++id;w.set(mid,res);ws.send(JSON.stringify({id:mid,method:'Runtime.evaluate',params:{expression:expr,awaitPromise:true,returnByValue:true}}))}).then(r=>r.result&&r.result.result?r.result.result.value:undefined);
const U='http://127.0.0.1:28124/blank.html?x='+Date.now();
await ev(`addTab(${JSON.stringify(U)},'speed')`); await sleep(2500);
await ev("(async()=>{const t=state.tabs.find(x=>x.url.includes('blank.html?x='));activate(t.id);return 1})()"); await sleep(600);
console.log('before', await ev("state.tabs.length"));
const g=(await list(9333)).find(x=>(x.url||'').includes('blank.html?x='));
console.log('guest', g && g.url);
const gs=new WebSocket(g.webSocketDebuggerUrl);await new Promise((r,j)=>{gs.onopen=r;gs.onerror=j});
let gid=0;const gw=new Map();gs.onmessage=e=>{const m=JSON.parse(e.data);if(m.id&&gw.has(m.id)){gw.get(m.id)(m);gw.delete(m.id)}};
const call=(m,p)=>new Promise(res=>{const mid=++gid;gw.set(mid,res);gs.send(JSON.stringify({id:mid,method:m,params:p||{}}))});
console.log('rect', JSON.stringify((await call('Runtime.evaluate',{expression:"JSON.stringify(document.querySelector('#bl').getBoundingClientRect())",returnByValue:true})).result.result.value));
const pos=JSON.parse((await call('Runtime.evaluate',{expression:"(()=>{const b=document.querySelector('#bl').getBoundingClientRect();return JSON.stringify({x:b.x+b.width/2,y:b.y+b.height/2})})()",returnByValue:true})).result.result.value);
console.log('pos',pos);
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:pos.x,y:pos.y});
await call('Input.dispatchMouseEvent',{type:'mousePressed',x:pos.x,y:pos.y,button:'left',clickCount:1});
await sleep(60);
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:pos.x,y:pos.y,button:'left',clickCount:1});
await sleep(3000);
console.log('after', await ev("state.tabs.length+' :: '+state.tabs.map(t=>(t.url||'').split('/').pop().slice(0,32)).join(' | ')"));
gs.close();ws.close();process.exit(0)})();
