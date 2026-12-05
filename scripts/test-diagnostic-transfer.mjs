import assert from 'node:assert/strict';
import ts from 'typescript';
import fs from 'node:fs/promises';
const load = async file => {
  // Test fixture only, transformed in memory: no application build or emitted files.
  const source = await fs.readFile(file, 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
};
const { formatDiagnosticReport, diagnosticFilename, limitReportText, redactDiagnosticText } = await load('src/plugins/diagnosticReport.ts');
const { copyDiagnosticText, exportDiagnosticText } = await load('src/plugins/diagnosticTransfer.ts');
let count=0;
async function test(name, fn) { await fn(); console.log('PASS', name); count++; }
const stamp=Date.UTC(2026,10,29,5,29);
const plugins=['a','b'].map(id=>({plugin:id,name:'源'+id,version:'1.0.2',enabled:true,running:true}));
const summary=plugins.map(p=>({plugin:p.plugin,name:p.name,calls:2,errors:0,faults:0,avgMs:30,maxMs:40,lastAt:stamp,codes:{},methods:[{method:'catalog.list',calls:2,errors:0,avgMs:30,maxMs:40}]}));
const report={at:stamp,plugins,summary,events:[{at:stamp,kind:'media',plugin:'a',method:'GET',status:206,ms:20,ok:true,contentType:'video/mp4'},{at:stamp,kind:'event',plugin:'b',level:'warn',message:'真实错误'}]};
const data={report,appVersion:'0.0.4',checks:[{id:'a',name:'源a',version:'1.0.1',state:'ok',ms:100,steps:[{name:'视频流',ok:true,detail:'206'}]}],checkedAt:stamp,logs:{a:[{at:stamp,level:'info',text:'离线日志A'},{at:stamp,level:'warn',text:'dropped',dropped:12}],b:[{at:stamp,level:'error',text:'未展开的源B日志'}]}};
await test('全部源报告包含未展开源的插件日志、体检、成功媒体响应',()=>{
 const text=formatDiagnosticReport(data);for(const word of ['源a','源b','未展开的源B日志','视频流','HTTP 206','已丢弃 12 行'])assert.ok(text.includes(word),word);
 assert.ok(!text.includes('undefined'));
});
await test('单源范围不会带入其它源',()=>{const text=formatDiagnosticReport({...data,focusId:'b'});assert.ok(text.includes('源b'));assert.ok(!text.includes('离线日志A'));assert.ok(!text.includes('源a'));});
await test('读取失败明确区别于空日志',()=>assert.match(formatDiagnosticReport({...data,logErrors:{b:'读取超时'}}),/读取失败.*读取超时/));
await test('旧版本体检不冒充本版通过',()=>assert.match(formatDiagnosticReport(data),/旧插件版本 1.0.1，需重新体检/));
await test('文件名为安全TXT且不含冒号路径分隔符',()=>{const f=diagnosticFilename(stamp,'../../源/abc');assert.match(f,/^HGhub_diagnostics_[A-Za-z0-9_TZ-]+\.txt$/);assert.ok(!f.includes('..'));});
await test('清除常见 URL 签名和明文凭据',()=>{
 const text=redactDiagnosticText('https://u:pass@x/a?token=topsecret&sign=signature\nAuthorization: Bearer abc\n{"password":"pwd","token":"tok"}');
 for(const value of ['pass@','topsecret','signature','Bearer abc','pwd','tok"'])assert.ok(!text.includes(value),text);
});
await test('大报告UTF8安全截断且明确告知',()=>{const text=limitReportText('中文😀'.repeat(500),600);assert.ok(new TextEncoder().encode(text).length<=600);assert.ok(text.includes('已截断'));assert.ok(!text.includes('\uFFFD'));});
await test('不超过上限时不改正文',()=>assert.equal(limitReportText('中文😀'), '中文😀'));
await test('每源插件日志最多200行且带明示',()=>{const text=formatDiagnosticReport({...data,logs:{a:Array.from({length:250},(_,i)=>({at:stamp,level:'info',text:`ROW_${i}_END`}))}});assert.ok(text.includes('ROW_249_END'));assert.ok(!text.includes('ROW_0_END'));assert.ok(text.includes('最近 200 行'));});
await test('空报告可导出说明而非空白',()=>assert.match(formatDiagnosticReport({...data,report:{...report,plugins:[],summary:[],events:[]}}),/没有符合范围的源/));
await test('iOS原生复制优先，不碰网页接口',async()=>{const text=formatDiagnosticReport(data);const result=await copyDiagnosticText(text,{nativeCopy:async t=>assert.equal(t,text),webCopy:async()=>assert.fail('must not use web')});assert.equal(result,'native');});
await test('原生拒绝后网页复制兜底',async()=>assert.equal(await copyDiagnosticText('text',{nativeCopy:async()=>{throw Error('native unavailable');},webCopy:async()=>{}}),'web'));
await test('网页权限拒绝后选取复制兜底',async()=>assert.equal(await copyDiagnosticText('text',{webCopy:async()=>{throw Error('NotAllowedError');},selectionCopy:t=>assert.equal(t,'text')}),'selection'));
await test('三层都失败保留可诊断错误，不谎报成功',async()=>assert.rejects(copyDiagnosticText('text',{nativeCopy:async()=>{throw Error('native failure');},webCopy:async()=>{throw Error('web failure');},selectionCopy:()=>{throw Error('selection failure');}}),/native failure.*web failure.*selection failure/));
await test('空白报告不写剪贴板',async()=>assert.rejects(copyDiagnosticText('  ',{nativeCopy:async()=>assert.fail()}),/报告为空/));
await test('导出原生合同包含相同正文和安全文件名',async()=>{const text=formatDiagnosticReport(data),filename=diagnosticFilename(stamp);assert.equal(await exportDiagnosticText(text,filename,{nativeExport:async(t,f)=>{assert.equal(t,text);assert.equal(f,filename);return 'shared';},download:()=>assert.fail()}),'share-presented');});
await test('原生分享失败不冒充已保存',async()=>assert.rejects(exportDiagnosticText('text','test.txt',{nativeExport:async()=>{throw Error('no presenter');}}),/no presenter/));
await test('未确认打开分享面板不能算成功',async()=>assert.rejects(exportDiagnosticText('text','test.txt',{nativeExport:async()=> 'cancelled'}),/未打开/));
await test('浏览器导出使用下载合同',async()=>assert.equal(await exportDiagnosticText('text','safe.txt',{download:(t,f)=>{assert.equal(t,'text');assert.equal(f,'safe.txt');}}),'download-started'));
console.log(`${count} diagnostics report/transfer cases passed`);
