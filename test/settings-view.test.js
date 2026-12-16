const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');
function setup(){
 const nodes=new Map();const node=id=>{if(!nodes.has(id))nodes.set(id,{checked:true,value:'',addEventListener(){},setAttribute(key,value){this[key]=value;},removeAttribute(key){delete this[key];},querySelectorAll:()=>[]});return nodes.get(id);};
 const source=fs.readFileSync(require.resolve('../export.js'),'utf8').replace(/\binit\(\);\s*\}\)\(\);\s*$/,'globalThis.api={initialFileLimit,options,showView,syncDownloadMode,recoveryControls,setRunning(value){running=value;}};})();');
 const context={document:{getElementById:node,querySelectorAll:()=>[]},location:{search:''},URLSearchParams};vm.runInNewContext(source,context);return {...context.api,node};
}
test('history navigation preserves settings and cannot hide stop during export',()=>{const api=setup();api.showView('history');assert.equal(api.node('settings-panel').hidden,true);assert.equal(api.node('recovery-panel').hidden,false);assert.equal(api.node('runbar').hidden,true);api.showView('settings');api.setRunning(true);api.recoveryControls(true);api.showView('history');assert.equal(api.node('runbar').hidden,false);assert.equal(api.node('history-tab').disabled,true);api.setRunning(false);api.recoveryControls(false);assert.equal(api.node('history-tab').disabled,false);});
test('attachment mode writes the existing saved option and updates its warning',()=>{const api=setup();api.node('download-mode').value='links';api.syncDownloadMode();assert.equal(api.node('download-media').checked,false);assert.match(api.node('download-hint').textContent,/перестать работать/);api.node('download-mode').value='files';api.syncDownloadMode();assert.equal(api.node('download-media').checked,true);assert.match(api.node('download-hint').textContent,/без интернета/);});


test('size settings default to 100/250 MB and validate both configured boundaries',()=>{const api=setup();api.node('limit').value='10000';assert.equal(api.options().maxFileMB,100);assert.equal(api.options().maxArchiveMB,250);api.node('max-file-mb').value='2000';api.node('max-archive-mb').value='4000';assert.equal(api.options().maxFileMB,2000);assert.equal(api.options().maxArchiveMB,4000);for(const [id,value] of [['max-file-mb','0'],['max-file-mb','2001'],['max-file-mb','2.5'],['max-archive-mb','4001']]){api.node('max-file-mb').value='25';api.node('max-archive-mb').value='250';api.node(id).value=value;assert.throws(()=>api.options(),/Размер/);}});

test('migrate the old limit once and preserve limits chosen after the update',()=>{
 const {initialFileLimit}=setup();
 assert.equal(initialFileLimit({}),100);
 assert.equal(initialFileLimit({maxFileMB:25}),100);
 assert.equal(initialFileLimit({maxFileMB:'25'}),100);
 for(const maxFileMB of [1,15,100,125,2000]) assert.equal(initialFileLimit({maxFileMB}),maxFileMB);
 assert.equal(initialFileLimit({maxFileMB:25,fileLimitVersion:1}),25);
});
