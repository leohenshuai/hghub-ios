import assert from 'node:assert/strict';
import { build } from 'esbuild';
const bundled=await build({entryPoints:['src/plugins/feedQueue.ts'],bundle:true,write:false,format:'esm',platform:'node'});
const {mixSources,appendMixed}=await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const source=x=>x.source;
const rows=(id,n)=>Array.from({length:n},(_,i)=>({source:id,id:id+i}));
let n=0;function test(name,fn){fn();console.log('PASS',name);n++;}
function validate(input,output,previous){
 assert.equal(output.length,input.length);assert.deepEqual(output.map(x=>x.id).sort(),input.map(x=>x.id).sort());
 for(let i=0;i<output.length;i++){
  if(output[i].source===previous)assert.ok(!output.slice(i).some(x=>x.source!==previous),'same source while another unseen source available');
  previous=output[i].source;
 }
}
test('three equal source batches alternate instead of appending in blocks',()=>{const a=[...rows('a',20),...rows('b',20),...rows('c',20)],b=mixSources(a,source);validate(a,b);assert.equal(new Set(b.slice(0,3).map(source)).size,3);});
test('round boundaries cannot introduce repeated source',()=>{for(let i=0;i<100;i++)validate([...rows('a',7),...rows('b',7)],mixSources([...rows('a',7),...rows('b',7)],source));});
test('unbalanced source counts only repeat when all alternatives are exhausted',()=>{const a=[...rows('a',100),...rows('b',3),...rows('c',2)];validate(a,mixSources(a,source,'a'),'a');});
test('single selected source is allowed to repeat, without dropping content',()=>{const a=rows('a',10);assert.equal(mixSources(a,source).length,10);});
test('empty input returns immediately',()=>assert.deepEqual(mixSources([],source),[]));
test('late response remixes unseen tail but preserves current object and history',()=>{const q=rows('a',10),newRows=rows('b',5),out=appendMixed(q,newRows,3,source);assert.deepEqual(out.slice(0,4),q.slice(0,4));assert.equal(out[3],q[3]);assert.equal(out[4].source,'b');validate([...q.slice(4),...newRows],out.slice(4),'a');});
test('new page boundary avoids the source of the last watched video',()=>{const q=rows('a',2),out=appendMixed(q,[...rows('a2',2),...rows('b',2)],1,source);assert.equal(out[1],q[1]);assert.notEqual(out[2].source,'a');});
test('first response chooses one item without a phantom frozen item',()=>{const added=rows('b',5),out=appendMixed([],added,0,source);assert.equal(out.length,5);validate(added,out);});
test('asynchronous arrivals preserve the currently playing card after each response',()=>{let q=rows('a',12),index=2;const current=q[index];q=appendMixed(q,rows('b',6),index,source);assert.equal(q[index],current);index=4;const next=q[index];q=appendMixed(q,rows('c',8),index,source);assert.equal(q[index],next);validate(q.slice(index+1),q.slice(index+1),source(next));});
test('random source ordering differs across seeded runs',()=>{const a=[...rows('a',10),...rows('b',10),...rows('c',10)],seq=new Set();for(let seed=1;seed<10;seed++){let state=seed;const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};seq.add(mixSources(a,source,undefined,random).map(x=>x.id).join(','));}assert.ok(seq.size>1);});
test('500 generated queue shapes keep all items and avoid avoidable adjacency',()=>{let state=9;const random=()=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state/4294967296;};for(let i=0;i<500;i++){const a=Array.from({length:1+Math.floor(random()*8)},(_,j)=>rows('s'+j,Math.floor(random()*30))).flat();const previous='s'+Math.floor(random()*8);validate(a,mixSources(a,source,previous,random),previous);}});
console.log(`${n} feed source mixing tests passed`);
