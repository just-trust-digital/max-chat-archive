// Project only fields used by the archive. Keep wire objects, account data
// and file access tokens inside the page, out of checkpoints and reports.
function socketContactName(contact) {
  const entries = contact.names || [];
  const name = ['CUSTOM','ONEME','FULL_NAME'].map(type=>entries.find(n=>n.type===type))
    .filter(Boolean).map(n=>[n.firstName,n.lastName].filter(Boolean).join(' ').trim() || n.name)
    .find(Boolean);
  return name || ['FIRST_NAME','LAST_NAME'].map(t=>entries.find(n=>n.type===t)?.name).filter(Boolean).join(' ');
}
async function socketMembers(request,chatId,self,guard) {
  const people=new Map(), seen=new Set();
  let marker=0, complete=true;
  while(seen.size<200 && !seen.has(String(marker))) {
    guard();
    seen.add(String(marker));
    const page=await request(59,{chatId,type:'MEMBER',marker,count:50});
    if(!Array.isArray(page.members)) break;
    for(const member of page.members) {
      const contact=member.contact;
      const name=contact && socketContactName(contact);
      if(!name || !contact.id) {complete=false;continue;}
      people.set(String(contact.id),{name,role:String(member.role || ''),self:String(contact.id)===String(self)});
    }
    marker=page.marker;
    if(!marker || marker==='0') return {participants:[...people.values()],
      participantsStatus:!people.size?'unavailable':complete?'complete':'partial'};
  }
  return {participants:[...people.values()],participantsStatus:people.size?'partial':'unavailable'};
}
async function socketMessages(rows, request, chatId, self, options, guard, names=new Map()) {
  const ids = new Set();
  const include = id => { if (id != null && /^\d+$/.test(String(id))) ids.add(String(id)); };
  for (const row of rows) {
    include(row.sender);
    include(row.link?.message?.sender);
    for (const a of row.attaches || []) if (a._type === 'CONTROL') {
      for (const id of a.userIds || []) include(id);
    }
  }
  const list = [...ids].filter(id=>!names.has(id));
  if (!options.anonymize) for (let i=0;i<list.length;i+=100) {
    guard();
    const result = await request(32,{contactIds:list.slice(i,i+100)});
    for (const contact of result.contacts || []) {
      const name=socketContactName(contact);
      if (name && ids.has(String(contact.id))) names.set(String(contact.id),String(name));
    }
  }
  const author = id => options.anonymize ? '' : names.get(String(id)) || '';
  const timePart = n=>String(n).padStart(2,'0');
  const messages = [];
  for (const row of rows) {
    guard();
    const stamp = new Date(row.time);
    const date = [stamp.getFullYear(),timePart(stamp.getMonth()+1),timePart(stamp.getDate())].join('-');
    const time = timePart(stamp.getHours())+':'+timePart(stamp.getMinutes());
    const source = row.link?.message;
    const forward = row.link?.type === 'FORWARD';
    const reply = row.link?.type === 'REPLY';
    const text = String(row.text || (forward && source?.text) || '');
    const message = {
      date,dateLabel:date,time,text,author:author(row.sender),
      direction:self != null && String(row.sender)===String(self) ? 'out' : 'in',
      edited:!!row.editTime || row.status==='EDITED',
      forwardedFrom:forward && !options.anonymize ? author(source?.sender) || String(row.link.chatName || '') : '',
      replyTo:reply && source ? {author:author(source.sender),text:String(source.text || '')} : undefined,
      reactions:options.reactions ? (row.reactionInfo?.counters || []).map(c=>String(c.reaction)+' '+c.count) : [],
      attachments:[]
    };
    const attached = row.attaches?.length ? row.attaches : forward ? source?.attaches || [] : [];
    for (const a of attached) {
      if (a._type === 'CONTROL') {
        const event = {ADD:'Добавление участников',REMOVE:'Удаление участников',JOIN:'Вступление в чат',
          LEAVE:'Выход из чата',CREATE:'Создание чата',TITLE:'Изменение названия чата',
          ICON:'Изменение фотографии чата',PIN:'Закрепление сообщения',UNPIN:'Открепление сообщения'}[a.event];
        const people = (a.userIds || []).map(author).filter(Boolean).join(', ');
        if (!message.text) message.text = [event || 'Событие чата',people,
          options.anonymize ? '' : a.title].filter(Boolean).join(' · ');
        continue;
      }
      if (a._type === 'POLL') {
        const choices=(Array.isArray(a.answers)?a.answers:[]).map(answer=>answer?.text).filter(Boolean);
        const question=a.title || 'Опрос';
        const poll=[question,...choices.map(choice=>'• '+choice)].join('\n');
        message.text=[message.text===question?'':message.text,poll].filter(Boolean).join('\n');
        continue;
      }
      if (a._type === 'SHARE') {
        if (options.links && /^https?:\/\//i.test(a.url)) message.attachments.push({kind:'file-or-link',url:String(a.url),name:String(a.title || a.url),downloadable:false});
        continue;
      }
      if (!options.media) continue;
      const kind = {PHOTO:'photo',AUDIO:'voice',VIDEO:a.videoType==='CIRCLE'?'video-message':'video',
        FILE:'file',STICKER:'sticker'}[a._type];
      const category = kind==='video-message'?'videoMessage':kind==='file' &&
        /\.gif$/i.test(a.name||'')?'gif':kind==='file' && /\.(mp3|wav|m4a|ogg|flac)$/i.test(a.name||'')?'audio':kind;
      if (options.mediaTypes?.[category]===false) continue;
      const fallbackName=String(a.name || a.fileName || a.title || 'Вложение');
      try {
        let url = a.baseUrl || a.url || a.photo?.baseUrl;
        if (!kind) throw Error('unsupported_attachment');
        const messageId = String(row.id);
        if (kind==='file' && a.fileId!=null) {
          url = (await request(88,{chatId,messageId,fileId:String(a.fileId)})).url;
        } else if (a._type==='VIDEO' && a.videoId!=null) {
          const video = await request(83,{chatId,messageId,videoId:String(a.videoId),token:a.token || ''});
          const key = Object.keys(video).filter(k=>/^MP4_\d+$/i.test(k)).sort((a,b)=>+b.slice(4)- +a.slice(4))[0];
          url = video[key] || video.dynamicUrl;
        }
        if (typeof url!=='string' || !/^https:\/\//i.test(url)) throw Error('media_url');
        const parsed = new URL(url);
        if (parsed.username || parsed.password || parsed.port ||
            !/^(?:([\w-]+\.)*max\.ru|(?:i|fd|a)\.oneme\.ru|(?:iv|maxvd\d+)\.okcdn\.ru)$/.test(parsed.hostname)) {
          throw Error('media_url');
        }
        const ext = {photo:'jpg',voice:'ogg',video:'mp4','video-message':'mp4',sticker:'webp'}[kind];
        const name = a.name || a.fileName || kind+'-'+(message.attachments.length+1)+(ext?'.'+ext:'');
        message.attachments.push({kind,url,name:String(name),downloadable:true});
      } catch(error) {
        guard();
        const resolutionError=!kind?'unsupported_attachment':error.message==='media_url'?'media_url':'lookup_failed';
        message.attachments.push({kind:kind || 'file',name:fallbackName,source:'socket-unavailable',
          downloadable:false,url:null,resolutionError});
      }
    }
    if (options.links) {
      const urls = [...text.matchAll(/https?:\/\/[^\s<>"']+/giu)].map(m=>m[0].replace(/[.,!?;]+$/,''));
      for (const item of row.markup || []) if (/^https?:\/\//i.test(item.url)) urls.push(String(item.url));
      for (const url of new Set(urls)) if (!message.attachments.some(a=>a.url===url)) {
        message.attachments.push({kind:'file-or-link',url,name:url,downloadable:false});
      }
    }
    messages.push(message);
  }
  return messages;
}
if (typeof module!=='undefined') module.exports=socketMessages;
