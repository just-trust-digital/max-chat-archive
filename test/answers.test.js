const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {webcrypto} = require('node:crypto');
const vm = require('node:vm');

function setup(fetch) {
  const values = {};
  const context = {TextEncoder, crypto:webcrypto, fetch, AbortSignal, Date,
    chrome:{storage:{local:{get:async()=>values}}, runtime:{getURL:file=>'chrome-extension://example/'+file}}};
  vm.runInNewContext(fs.readFileSync('reporting.js','utf8')+'\n'+fs.readFileSync('answers.js','utf8')+';globalThis.api=ReportAnswers',context);
  return {api:context.api, values};
}

test('legacy receipts match locally, no request includes private values', async()=>{
  const requests=[];
  const id=webcrypto.randomUUID();
  const entry={issue:12,reply:'Спасибо за сообщение.'};
  const data={};
  const {api,values}=setup(async(url,options)=>{
    requests.push({url,options});
    return {ok:true,json:async()=>data};
  });
  const report={state:'sent',report_id:id,created_at:new Date().toISOString(),text:'secretText',contact:'secretMail'};
  values.maxArchiveReports=[report,{...report,state:'draft'},{...report,created_at:'2000-01-01'}];
  data[await api.key(id)]=entry;
  const rows=await api.sent();
  assert.equal(rows.length,1);
  assert.equal(api.match(await api.load(true),rows[0].key).issue,12);
  assert.equal(api.match(data,await api.key(webcrypto.randomUUID())),null);
  assert.equal(requests.length,1);
  assert.equal(requests[0].url,'https://raw.githubusercontent.com/just-trust-digital/max-chat-archive/main/answers.json');
  assert.equal(requests[0].options.credentials,'omit');
  assert.equal(requests[0].options.redirect,'error');
  for(const secret of [id,rows[0].key,report.text,report.contact])assert.ok(!JSON.stringify(requests).includes(secret));
});
test('only numeric repository issue references and bounded plain replies are accepted',async()=>{
  const {api}=setup();
  for(const issue of [0,-5,1.5,'https://example.com','1/../../x'])assert.equal(api.match({test:{issue,reply:'x'}},'test'),null);
  assert.equal(api.match({test:{issue:1,reply:'x'.repeat(801)}},'test'),null);
});

test('packaged answers have only a lookup digest, issue and public reply',async()=>{
  const {api}=setup();
  const data=JSON.parse(fs.readFileSync('answers.json','utf8'));
  for(const [key,value] of Object.entries(data)){
    assert.match(key,/^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(value).sort(),['issue','reply']);
    assert.ok(api.match(data,key));
    assert.doesNotMatch(value.reply,/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|https?:|@/i);
  }
  const id=webcrypto.randomUUID();
  const digest=require('node:child_process').execFileSync(process.execPath,['scripts/answer-key.cjs'],{input:id,encoding:'utf8'}).trim();
  assert.equal(digest,await api.key(id));
});
