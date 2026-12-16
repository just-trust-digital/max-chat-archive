const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

for (const split of ['by-chat','combined']) test('one download with an internal index and report: '+split, async () => {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', style: {}, checked: false, addEventListener() {}, querySelectorAll: () => [], replaceChildren() {}, append() {}, removeAttribute() {} });
    return nodes.get(id);
  };
  Object.assign(node('limit'), { value: '10000' });
  node('split').value = split;
  const files=[];
  node('format').value = 'html-json';
  const events = [];
  const downloads = [];
  let receive;
  const port = {
    onMessage: { addListener(fn) { receive = fn; } }, onDisconnect: { addListener() {} },
    postMessage(message) {
      events.push(message.type);
      queueMicrotask(() => receive({ id: message.id, type: 'result', value: { title: 'Чат', messages: [], complete: true } }));
    }
  };
  const source = fs.readFileSync(require.resolve('../export.js'), 'utf8').replace('  init();', '  globalThis.runTest = () => { connect(); return run(); };');
  const context = {
    document: { getElementById: node, createElement: () => node(Symbol()), querySelector: () => ({ value: 'current' }), querySelectorAll: () => [] },
    location: { search: '?tab=7&mode=advanced' }, URLSearchParams, Blob,
    URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} },
    setTimeout(fn) { fn(); }, clearTimeout() {},
    chrome: {
      tabs: { connect: () => port, getCurrent: async () => ({ id: 10 }), update: async id => { events.push(`active:${id}`); } },
      storage: { local: { set: async () => {} } }, runtime: { getManifest: () => ({ version: 'test' }) },
      downloads: { download: async options => { downloads.push(options.filename); events.push('saved'); return 7; } }
    },
    ArchiveFormat: { filter: messages => messages, safeName: value => value, add() {}, addIndex(zip) {zip.add('index.html','');}, reportHtml: report => { assert.equal(report.stopped, false); return '<h1>Итоги экспорта MAX</h1>'; } },
    ZipArchive: class { add(name) {files.push(name);} blob() { return new Blob(['archive']); } }
  };
  vm.runInNewContext(source, context);
  await context.runTest();
  assert.ok(events.indexOf('active:7') >= 0, 'MAX must be activated');
  assert.ok(events.indexOf('active:7') < events.indexOf('export'), 'activate MAX before starting content work');
  assert.ok(events.indexOf('active:10') > events.indexOf('saved'), 'return after saving');
  assert.equal(node('progress-text').textContent, 'Экспорт завершён');
  assert.equal(downloads.length,1);
  assert.match(downloads[0],/\.zip$/);
  assert.deepEqual(files.sort(),['index.html','report.html','report.json']);
});

test('disconnected MAX tab consumes lastError and reconnects on the next request',async()=>{
 const node={style:{},addEventListener(){},setAttribute(){}};
 let disconnect,receive,reads=0,connections=0;
 const source=fs.readFileSync('export.js','utf8').replace('  init();','  globalThis.call=call;');
 const ctx={document:{getElementById:()=>node, querySelectorAll:()=>[]},URLSearchParams,location:{search:'?tab=7'},
  chrome:{runtime:{get lastError(){reads++;return {message:'Receiving end does not exist.'};}},tabs:{connect(){
   connections++;
   return {onDisconnect:{addListener(fn){disconnect=fn;}},onMessage:{addListener(fn){receive=fn;}},
    postMessage({id}){if(connections===1) disconnect();else receive({id,type:'result',value:'ok'});}};
  }}}};
 vm.runInNewContext(source,ctx);
 await assert.rejects(ctx.call('current'), /Обновите вкладку MAX/);
 assert.equal(reads,1);
 assert.equal(await ctx.call('discover'),'ok');
 assert.equal(connections,2);
});
