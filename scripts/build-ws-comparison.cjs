'use strict';
const fs = require('node:fs');
const path = require('node:path');
const [chatId,title] = process.argv.slice(2);
if (!/^-?[1-9]\d*$/.test(chatId) || !Number.isSafeInteger(Number(chatId)) || !title) {
  throw Error('Expected a numeric chat ID and the exact title');
}
const scope = {chatId,title,expires:Date.now()+30*60*1000};
const dest = path.resolve(__dirname,'../output/ws-check');
const read = file => fs.readFileSync(path.resolve(__dirname,'..',file),'utf8');
const source = read('content.js').replace('typeof MessageChannel', 'typeof undefined');
const cut = source.indexOf('  chrome.runtime.onConnect.addListener(');
if (cut < 1) throw Error('Content entry missing');
const code = [
  '(() => {',
  'const chrome = {runtime:{}};',
  read('format.js'),read('scripts/ws-wire.js'),read('scripts/ws-history.js'),
  read('scripts/ws-compare-page.js'),source.slice(0,cut),
  'compareOpenChat('+JSON.stringify(scope)+',exportOpen,openedTitle);',
  '})();})();'
].join('\n');
new (require('node:vm').Script)(code);
fs.mkdirSync(dest,{recursive:true});
fs.writeFileSync(path.join(dest,'compare.js'),code);
fs.writeFileSync(path.join(dest,'manifest.json'),JSON.stringify({
  manifest_version:3, name:'MAX History Local Check',version:'0.0.1',incognito:'not_allowed',
  content_scripts:[{matches:['https://web.max.ru/'+chatId],run_at:'document_start',
    js:['compare.js'],world:'MAIN'}]
},null,2));
console.log(dest);
