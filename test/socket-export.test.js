const test=require('node:test');
const assert=require('node:assert/strict');
const collect=require('../scripts/ws-history');
const convert=require('../socket-messages');
const opts={chatId:'-42',start:100,end:500,size:3,verifyStart:true};
const row=(id,time)=>({id,time,chatId:-42,text:'так же 🙂',sender:12});

test('history keeps repeated text with different IDs and includes both date boundaries',async()=>{
  const pages=[[row(5,500),row(4,200),row(3,200)],[row(3,200),row(2,100),row(1,99)]];
  const result=await collect(async(op,p)=>{
    assert.equal(op,49);
    assert.equal(p.chatId,'-42');
    return {messages:pages.shift()};
  },opts);
  assert.equal(result.reason,'crossed_start');
  assert.deepEqual(result.messages.map(x=>x.id),[2,3,4,5]);
});

test('history verifies earliest singleton, a repeated page alone cannot establish completeness',async()=>{
  for (const earlier of [true,false]) {
    const result=await collect(async(_,p)=>({messages:p.from===199 ? earlier?[row(1,101)]:[] : [row(2,200)]}),opts);
    assert.equal(result.reason,earlier?'stalled':'top');
  }
  const repeated=await collect(async()=>({messages:[row(4,200),row(3,200)]}),opts);
  assert.equal(repeated.reason,'stalled');
  await assert.rejects(collect(async()=>({messages:[{...row(5,200),chatId:23}]}),opts));
});

test('most recent messages respect the limit and out-of-scope records are rejected',async()=>{
  const result=await collect(async()=>({messages:[row(4,400),row(3,300),row(2,200)]}),{...opts,limit:2});
  assert.equal(result.reason,'message_limit');
  assert.deepEqual(result.messages.map(x=>x.id),[3,4]);
  await assert.rejects(collect(async()=>({messages:[row(2,600)]}),opts));
});

test('projection preserves emoji, reactions, edited replies, media and meaningful service events',async()=>{
  const stamp=new Date(2026,11,15,12,34).getTime();
  const rows=[{...row(42,stamp),editTime:stamp,link:{type:'REPLY',message:{sender:13,text:'Вопрос'}},
    attaches:[{_type:'PHOTO',baseUrl:'https://i.oneme.ru/a'},{_type:'AUDIO',url:'https://a.oneme.ru/b'}],
    reactionInfo:{counters:[{reaction:'👍',count:2}]}},
    {...row(43,stamp),text:'',attaches:[{_type:'CONTROL',event:'ADD',userIds:[13]}]}];
  const projected=await convert(rows,async(op,p)=>{
    assert.equal(op,32);
    return {contacts:p.contactIds.map(id=>({id,names:[{type:'ONEME',name:'Имя '+id}]}))};
  },'-42','12',{media:true,reactions:true},()=>{});
  const [m,service]=projected;
  assert.equal(m.text,'так же 🙂');
  assert.equal(m.date,'2026-12-15');
  assert.equal(m.time,'12:34');
  assert.equal(m.direction,'out');
  assert.equal(m.edited,true);
  assert.deepEqual(m.reactions,['👍 2']);
  assert.deepEqual(m.replyTo,{author:'Имя 13',text:'Вопрос'});
  assert.deepEqual(m.attachments.map(x=>x.kind),['photo','voice']);
  assert.match(service.text,/Имя 13/);
});

test('media lookups are scoped and the archive excludes video tokens and disabled author data',async()=>{
  const rows=[{...row(88,200),attaches:[{_type:'VIDEO',videoId:17,token:'private'},
    {_type:'FILE',name:'document.pdf',fileId:18}]}];
  const items=await convert(rows,async(op,p)=>{
    assert.equal(p.chatId,'-42');
    assert.equal(p.messageId,'88');
    if(op===83) return {MP4_360:'https://iv.okcdn.ru/360',MP4_720:'https://iv.okcdn.ru/720'};
    assert.equal(op,88);
    return {url:'https://fd.oneme.ru/file'};
  },'-42',12,{media:true,anonymize:true},()=>{});
  assert.equal(items[0].author,'');
  assert.equal(items[0].attachments[0].url,'https://iv.okcdn.ru/720');
  assert.equal(items[0].attachments[1].name,'document.pdf');
  assert.ok(!JSON.stringify(items).includes('private'));
  const partial=await convert(rows,async()=>({}),'-42',12,{media:true,anonymize:true},()=>{});
  assert.deepEqual(partial[0].attachments.map(a=>a.resolutionError),['media_url','media_url']);
});

test('one inaccessible file, new attachment type or unsafe URL cannot force a history rescan',async()=>{
  const rows=[{...row(7,300),attaches:[
    {_type:'FILE',fileId:1},{_type:'UNKNOWN'},{_type:'PHOTO',baseUrl:'https://example.org/a'},
    {_type:'PHOTO',baseUrl:'https://i.oneme.ru/image'}]}, row(8,400)];
  const items=await convert(rows,async()=>{throw Error('private')},'-42',12,{media:true,anonymize:true},()=>{});
  assert.equal(items.length,2);
  assert.deepEqual(items[0].attachments.map(a=>a.resolutionError),['lookup_failed','unsupported_attachment','media_url',undefined]);
  assert.equal(items[0].attachments[3].downloadable,true);
  assert.doesNotMatch(JSON.stringify(items),/private|example.org/);
});

test('poll question and choices survive without downloading files or exposing voter data',async()=>{
  const rows=[{...row(7,300),text:'',attaches:[{_type:'POLL',title:'Когда?',answers:[{text:'Сегодня'},{text:'Завтра'}],
    state:{voterPreviewIds:[7654321]}}]}];
  const [message]=await convert(rows,async()=>assert.fail('poll does not require file access'),'-42',12,{media:false,anonymize:true},()=>{});
  assert.equal(message.text,'Когда?\n• Сегодня\n• Завтра');
  assert.deepEqual(message.attachments,[]);
  assert.doesNotMatch(JSON.stringify(message),/7654321/);
});
