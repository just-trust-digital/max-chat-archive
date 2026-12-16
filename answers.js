const ReportAnswers = (() => {
  const url = 'https://raw.githubusercontent.com/just-trust-digital/max-chat-archive/main/answers.json';
  async function key(id) {
    const bytes = new TextEncoder().encode('maxexport/answer/v1/' + id.toLowerCase());
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
    return Array.from(digest,byte=>byte.toString(16).padStart(2,'0')).join('');
  }
  async function sent() {
    const items = (await MaxReportStore.list()).filter(item=>item.state==='sent' &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(item.report_id));
    return Promise.all(items.reverse().map(async item=>({
      key:await key(item.report_id), id:item.report_id, created:item.created_at, text:item.text
    })));
  }
  async function load(remote) {
    const response = await fetch(remote ? url : chrome.runtime.getURL('answers.json'), {
      cache:'no-store', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(6000)
    });
    if(!response.ok) throw Error('unavailable');
    const data=await response.json();
    if(!data || typeof data!=='object' || Array.isArray(data)) throw Error('format');
    return data;
  }
  function match(data,token) {
    const item=data?.[token];
    if(!item || !Number.isSafeInteger(item.issue) || item.issue<1 ||
      typeof item.reply!=='string' || !item.reply.trim() || item.reply.length>800) return null;
    return item;
  }
  return {key,sent,load,match};
})();

if (typeof document !== 'undefined') {
  const link=document.getElementById('answers-link');
  const list=document.getElementById('answers-list');
  const status=document.getElementById('answers-status');
  const refresh=document.getElementById('answers-refresh');
  function add(parent,tag,text) {
    const node=document.createElement(tag);
    node.textContent=text;
    parent.append(node);
    return node;
  }
  function render(rows, bundled, current) {
    list.replaceChildren();
    for(const row of rows) {
      const item=add(list,'article','');
      item.className='card answer-card';
      const reply=ReportAnswers.match(current,row.key) || ReportAnswers.match(bundled,row.key);
      const date=new Date(row.created).toLocaleDateString('ru-RU');
      add(item,'h2',date+' · № '+row.id.slice(0,8));
      const original=add(item,'details','');
      add(original,'summary','Моё сообщение');
      add(original,'p',row.text || 'Сообщение об ошибке');
      add(original,'small','Номер обращения: '+row.id);
      if(!reply) {
        add(item,'p',current?'Ответа пока нет.':'В сохранённой копии ответа пока нет.');
        continue;
      }
      add(item,'p',reply.reply);
      const issue=add(item,'a','Открыть задачу на GitHub');
      issue.href='https://github.com/just-trust-digital/max-chat-archive/issues/'+reply.issue;
      issue.target='_blank';
      issue.rel='noopener noreferrer';
    }
  }
  async function show() {
    if(refresh) refresh.disabled=true;
    try {
      const rows=await ReportAnswers.sent();
      if(link) {
        link.hidden=!rows.length;
        if(!rows.length) return;
        const data=await ReportAnswers.load(false).catch(()=>null);
        link.textContent=rows.some(row=>ReportAnswers.match(data,row.key))?'Есть ответ на обращение':'Мои обращения';
        return;
      }
      if(!list) return;
      if(!rows.length) {
        list.replaceChildren();
        status.textContent='За последние 14 дней в этом профиле нет отправленных обращений.';
        return;
      }
      status.textContent='Проверяем ответы…';
      const bundled=await ReportAnswers.load(false).catch(()=>null);
      render(rows,bundled,null);
      const current=await ReportAnswers.load(true).catch(()=>null);
      render(rows,bundled,current);
      status.textContent=current?'Обращения хранятся до 14 дней. Сохраните ссылку на задачу, чтобы следить за ней дольше.':
        'Не удалось обновить ответы. Показаны данные из расширения.';
    } catch {
      if(status) status.textContent='Не удалось прочитать обращения. Попробуйте ещё раз.';
    } finally { if(refresh) refresh.disabled=false; }
  }
  refresh?.addEventListener('click',show);
  if(link || list) void show();
}
