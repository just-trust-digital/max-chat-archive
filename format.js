const ArchiveFormat = (() => {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const safeUrl = value => { try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) ? url.href : ''; } catch { return ''; } };
  const safeName = value => String(value || 'chat').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 100).replace(/[. ]+$/,'') || 'chat';
  const csvCell = value => {
    let cell = String(value ?? '');
    if (/^[=+@\-\t\r]/.test(cell)) cell = `'${cell}`;
    return `"${cell.replace(/"/g, '""')}"`;
  };
  const months = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
  const englishMonths = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
  const iso = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  function dateOf(item) {
    if (item.date && /^\d{4}-\d{2}-\d{2}$/.test(item.date)) return item.date;
    for (const value of [item.time, item.dateLabel]) {
      const label = String(value || '').trim().toLowerCase();
      const standard = label.match(/\b\d{4}-\d{2}-\d{2}(?=\b|t\d{2}:\d{2})/);
      if (standard) return standard[0];
      const dotted = label.match(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/);
      if (dotted) return `${dotted[3]}-${dotted[2].padStart(2, '0')}-${dotted[1].padStart(2, '0')}`;
      if (label === 'сегодня' || label === 'today') return iso(new Date());
      if (label === 'вчера' || label === 'yesterday') { const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1); return iso(yesterday); }
      const english = label.match(/^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})$/) || label.match(/^(\d{1,2})\s+([a-z]+)\s+(\d{4})$/)?.map((value, index, values) => index === 1 ? values[2] : index === 2 ? values[1] : value);
      if (english && englishMonths.includes(english[1])) return `${english[3]}-${String(englishMonths.indexOf(english[1]) + 1).padStart(2, '0')}-${english[2].padStart(2, '0')}`;
      const russian = label.match(/\b(\d{1,2})\s+([а-яё]+)(?:\s+(\d{4}))?/u);
      if (russian && months.includes(russian[2])) {
        const month = months.indexOf(russian[2]);
        const today = new Date();
        let year = russian[3] ? Number(russian[3]) : today.getFullYear();
        if (!russian[3] && new Date(year, month, Number(russian[1])) > today) year--;
        return `${year}-${String(month + 1).padStart(2, '0')}-${russian[1].padStart(2, '0')}`;
      }
    }
    return null;
  }
  function clock(value) {
    const match=String(value || '').match(/(?:T|\b)(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
    if(!match) return '';
    let hour=Number(match[1]);
    if(match[3]) hour=hour%12 + (match[3].toUpperCase()==='PM'?12:0);
    return `${String(hour).padStart(2,'0')}:${match[2]}`;
  }
  function displayDate(item) {const date=dateOf(item);return date?date.split('-').reverse().join('.'):item.dateLabel || '';}
  function category(entry) {
    const kind=String(entry.kind || ''), type=String(entry.mimeType || ''), name=String(entry.name || entry.url || '').toLowerCase();
    if(kind==='voice') return 'voice';
    if(kind==='video-message') return 'videoMessage';
    if(kind==='sticker') return 'sticker';
    if(kind==='gif' || type==='image/gif' || /\.gif(?:$|\?)/.test(name)) return 'gif';
    if(kind==='audio' || type.startsWith('audio/')) return 'audio';
    if(kind==='video' || type.startsWith('video/')) return 'video';
    if(['photo','img','image'].includes(kind) || type.startsWith('image/')) return 'photo';
    return kind==='file-or-link' && !entry.downloadable ? 'link' : 'file';
  }
  function selected(entry,options) {const type=category(entry);return type==='link'?!!options.links:options.media!==false && options.mediaTypes?.[type]!==false;}
  function prepareChat(chat,options) {
    return {...chat, unknownDates:chat.unknownDates ?? (chat.messages || []).filter(item => item && !dateOf(item)).length, contact:options.anonymize ? null : (chat.contact || null), messages:filter(chat.messages || [],options), participants:options.anonymize || options.participants===false ? [] : (chat.participants || []), participantsStatus:options.anonymize?'excluded':chat.participantsStatus};
  }
  function inPeriod(item, {from, to}) {
    if (!from && !to) return true;
    const day = dateOf(item);
    return !!day && (!from || day >= from) && (!to || day <= to);
  }
  function filter(messages, options) {
    return messages.filter(item => item && inPeriod(item, options)).map(item => ({
      ...item,
      date: dateOf(item),
      time: clock(item.time),
      edited: item.edited || /ред\.|edited/i.test(item.time || ''),
      author: options.anonymize ? '' : item.author,
      forwardedFrom: options.anonymize ? '' : item.forwardedFrom,
      replyTo: item.replyTo ? {...item.replyTo, author:options.anonymize?'':item.replyTo.author} : undefined,
      reactions: options.reactions ? item.reactions : [],
      attachments: (item.attachments || []).filter(entry=>selected(entry,options)),
      links: options.links ? (item.attachments || []).filter(entry => entry.kind === 'file-or-link').map(entry => entry.url) : []
    }));
  }
  function mediaPath(value) {const path=String(value || '').replace(/^.*?\/media\//,'media/');return path.startsWith('media/') && !path.split('/').some(part=>part==='..' || part==='.') && !/[\\\x00-\x1f]/.test(path) ? path.split('/').map(encodeURIComponent).join('/') : '';}
  function html(chat) {
    function attachment(entry) {
      const name = escape(entry.name || entry.kind || 'Файл');
      const path = String(entry.localPath || '').replace(/^.*?\/media\//, 'media/');
      const local = path.startsWith('media/') && !path.split('/').some(part => part === '..' || part === '.') && !/[\\\x00-\x1f]/.test(path)
        ? path.split('/').map(encodeURIComponent).join('/') : '';
      const url = local || safeUrl(entry.url);
      if (!url) return `<div class="attachment">${name} — файл недоступен</div>`;
      const href = escape(url);
      const poster=mediaPath(entry.posterPath);
      const type = String(entry.mimeType || '').toLowerCase();
      const extension = path.split('.').pop().toLowerCase();
      let preview = '';
      // Remote URLs remain links: an offline archive never contacts MAX merely
      // because the reader opened its HTML file.
      if (local) {
        if (['photo', 'img', 'image', 'sticker'].includes(entry.kind) || type.startsWith('image/') || /^(jpe?g|png|webp|gif|avif|bmp|svg)$/.test(extension)) preview = `<a class="preview" href="${href}"><img src="${href}" alt="${name}" loading="lazy" decoding="async"></a>`;
        else if (entry.kind !== 'audio' && !type.startsWith('audio/') && (entry.kind === 'video' || type.startsWith('video/') || /^(mp4|webm|mov|m4v)$/.test(extension))) preview = `<video src="${href}#t=0.1" ${poster?`poster="${escape(poster)}" `:''}controls preload="metadata" playsinline aria-label="${name}"></video>`;
        else if (['audio','voice'].includes(entry.kind) || type.startsWith('audio/') || /^(mp3|ogg|opus|wav|m4a|aac|flac)$/.test(extension)) preview = `<audio src="${href}" controls preload="none" aria-label="${name}"></audio>`;
      }
      if(!local && poster) preview=`<a class="preview" href="${href}" rel="noreferrer"><img src="${escape(poster)}" alt="${name}" loading="lazy"></a>`;
      return `<div class="attachment">${preview}<a class="file-link" href="${href}" rel="noreferrer">${name}</a></div>`;
    }
    const contact = chat.contact?.phone ? `<p id="contact">Контакт: ${escape(chat.contact.name || chat.title)} · ${escape(chat.contact.phone)}</p>` : '';
    const participants = chat.participants?.length ? `<details class="participants" id="participants"><summary>Участники: ${chat.participants.length}${chat.participantsStatus==='complete'?'':' · список может быть неполным'}</summary><ul>${chat.participants.map(person=>`<li>${escape(person.name)}${person.role?' · '+escape(person.role):''}</li>`).join('')}</ul></details>` : '';
    let previousDay = null;
    const blocks = chat.messages.map(item => {
      const date = dateOf(item), day = date || item.dateLabel || 'Дата неизвестна';
      const separator = day !== previousDay ? `<h2 class="day-separator">${escape(date ? date.split('-').reverse().join('.') : day)}</h2>` : '';
      previousDay = day;
      return `${separator}<article class="msg ${item.direction === 'out' ? 'out' : ''}"><div class="meta">${escape(item.author || (item.direction === 'out' ? 'Вы' : 'Собеседник'))} · ${escape(displayDate(item))} ${escape(clock(item.time))}</div><div class="body">${item.forwardedFrom ? `<div class="forwarded">Переслано от: ${escape(item.forwardedFrom)}</div>` : ''}${item.replyTo ? `<div class="forwarded">Ответ: ${escape(item.replyTo.author || '')} ${escape(item.replyTo.text || '')}</div>` : ''}${escape(item.text).replace(/\n/g, '<br>')}</div>${(item.attachments || []).map(attachment).join('')}${item.reactions?.length ? `<div class="reactions">${escape(item.reactions.join(' · '))}</div>` : ''}</article>`;
    }).join('');
    return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(chat.title)}</title><style>*{box-sizing:border-box}body{font:15px/1.5 Arial,sans-serif;background:#f2f5fa;color:#17233a;margin:0;padding:24px}h1,#contact,.participants{overflow-wrap:anywhere}#contact:target,.participants:target{outline:2px solid currentColor}a.back{display:inline-block;padding-block:6px}.wrap{max-width:850px;margin:auto;overflow-wrap:anywhere}h1{font-size:25px}.day-separator{font-size:14px;font-weight:600;text-align:center;color:#526178;margin:28px 0 16px}.msg{background:white;border:1px solid #dce3ed;border-radius:13px;margin:12px 15% 12px 0;padding:13px;min-width:0}.msg.out{margin:12px 0 12px 15%;background:#e9f3ff}.meta,.reactions{color:#526178;font-size:12px}.body{white-space:normal;margin-top:7px}.attachment{margin-top:12px;min-width:0}.attachment img,.attachment video{display:block;max-width:100%;max-height:480px;height:auto;border-radius:6px}.attachment audio{display:block;width:100%;max-width:420px}.preview{display:block;width:fit-content;max-width:100%}.file-link{display:inline-block;max-width:100%;padding:6px 0;overflow-wrap:anywhere}a{color:#1563dc}a:focus-visible,audio:focus-visible,video:focus-visible{outline:2px solid #1563dc;outline-offset:4px}@media(max-width:600px){body{padding:12px}.msg{margin-right:5%}.msg.out{margin-left:5%}.attachment img,.attachment video{max-height:360px}}@media(prefers-color-scheme:dark){:root{color-scheme:dark}body{background:#101820;color:#e2eaf2}.msg{background:#1b2835;border-color:#354656}.msg.out{background:#203b50}.meta,.reactions,.day-separator,.forwarded{color:#b5c5d5}a{color:#77b9ff}}.forwarded{font-size:13px;color:inherit;border-left:2px solid #7995b3;padding-left:9px;margin-bottom:8px}</style></head><body><div class="wrap"><a class="back" href="../index.html">К списку чатов</a><h1>${escape(chat.title)}</h1><p>Сообщений: ${chat.messages.length}</p>${contact}${participants}${blocks}</div></body></html>`;
  }
  function txt(chat) { return `${chat.title}\n${chat.messages.length} сообщений\n\n${chat.messages.map(item => `[${displayDate(item)} ${clock(item.time)}] ${item.author || (item.direction === 'out' ? 'Вы' : 'Собеседник')}\n${item.text}${item.attachments.length ? '\n' + item.attachments.map(a => `${a.name || a.kind}: ${a.localPath || a.url || 'ссылка недоступна'}`).join('\n') : ''}`).join('\n\n')}`; }
  function csv(chat) { return '\ufeff' + ['date', 'time', 'author', 'direction', 'text', 'attachments', 'reactions'].map(csvCell).join(',') + '\r\n' + chat.messages.map(item => [displayDate(item), clock(item.time), item.author, item.direction, item.text, item.attachments.map(a => a.localPath || a.url || a.name).join(' | '), item.reactions.join(' | ')].map(csvCell).join(',')).join('\r\n'); }
  function add(zip, path, chat, format) {
    if(chat.contact?.phone) {
      zip.add(`${path}/contact.json`,JSON.stringify(chat.contact,null,2));
      zip.add(`${path}/contact.csv`,'\ufeff'+['Имя','Телефон'].map(csvCell).join(',')+'\r\n'+[chat.contact.name,chat.contact.phone].map(csvCell).join(','));
    }
    if(chat.participants?.length) {
      zip.add(`${path}/participants.json`,JSON.stringify({status:chat.participantsStatus || 'partial',participants:chat.participants},null,2));
      zip.add(`${path}/participants.csv`,'\ufeff'+['Имя','Роль','Ссылка'].map(csvCell).join(',')+'\r\n'+chat.participants.map(item=>[item.name,item.role,item.url].map(csvCell).join(',')).join('\r\n'));
    }
    if (format === 'html-json' || format === 'html') zip.add(`${path}/messages.html`, html(chat));
    if (format === 'html-json' || format === 'json') zip.add(`${path}/messages.json`, JSON.stringify(chat, null, 2));
    if (format === 'csv') zip.add(`${path}/messages.csv`, csv(chat));
    if (format === 'txt') zip.add(`${path}/messages.txt`, txt(chat));
  }
  function localPath(value) {
    const parts = String(value || '').split('/');
    if (parts.some(part => !part || part==='.' || part==='..' || /[\\:\x00-\x1f]/.test(part))) return '';
    return parts.map(encodeURIComponent).join('/');
  }
  function peopleLinks(chat, href) {
    return (chat.hasContact ? ` · <a href="${href}#contact">Контакт</a>` : '') +
      (chat.participants > 0 ? ` · <a href="${href}#participants">Участники</a>` : '');
  }
  function addIndex(archive, chats, format) {
    const file = {html:'messages.html','html-json':'messages.html',json:'messages.json',csv:'messages.csv',txt:'messages.txt'}[format] || 'messages.html';
    const rows = chats.map(chat => {
      const path = localPath(chat.path);
      if (!path) throw new Error('Некорректный путь переписки.');
      const href = path+'/'+file;
      return `<li><a href="${escape(href)}">${escape(chat.title || 'Чат')}</a>${file==='messages.html'?peopleLinks(chat,href):''}<p>Сообщений: ${Number(chat.messages) || 0}${chat.reason==='period_start'?' · с начала периода':chat.complete===false?' · история может быть неполной':''}</p></li>`;
    }).join('');
    archive.add('index.html',`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Переписка MAX</title><style>:root{color-scheme:light dark}*{box-sizing:border-box}body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f4f6fa;color:#17233a}main{max-width:800px;margin:auto;padding:40px 24px}h1{font-size:28px}ul{list-style:none;padding:0}li{padding:20px 0;border-bottom:1px solid #cbd5e1;overflow-wrap:anywhere}a{color:#155ac2}li>a{display:inline-block;max-width:100%;padding:6px 0}li>a:first-child{font-size:19px;font-weight:650}p,footer{color:#526178}li p{margin:6px 0}footer{margin-top:32px;font-size:13px}nav a{display:inline-block;max-width:100%;padding:6px 0}a:focus-visible{outline:3px solid currentColor;outline-offset:4px}@media(prefers-color-scheme:dark){body{background:#101820;color:#e2eaf2}a{color:#8ec3ff}p,footer{color:#b5c5d5}li{border-color:#354656}}</style></head><body><main><h1>Переписка MAX</h1><ul>${rows || '<li>Сохранённых переписок пока нет.</li>'}</ul><footer><a href="report.json">Технический отчёт об экспорте</a></footer></main></body></html>`);
  }
  function historyIssue(reason) {
    return ({history_not_expanded:'MAX не подгрузил более ранние сообщения. Возможно, вся история уже на экране, но подтвердить это не удалось. Откройте чат в MAX, проверьте начало переписки и при необходимости повторите экспорт.',scroll_container_not_found:'Не найдена область прокрутки истории. Откройте чат в MAX, дождитесь сообщений и повторите экспорт.',timeout:'Истекло время загрузки истории. Повторите экспорт этого чата, оставив MAX видимым.',possible_gaps:'При сборе обнаружены возможные пропуски. Повторите экспорт и сравните начало переписки.',scroll_stalled:'Прокрутка не продвинулась. Проверьте историю в MAX и повторите экспорт.',limit:'Достигнут лимит сообщений. Увеличьте его в настройках.',scroll_limit:'Достигнут предел попыток прокрутки. Повторите экспорт этого чата.'})[reason] || 'Полноту истории подтвердить не удалось. Проверьте начало переписки в MAX и повторите экспорт при необходимости.';
  }
  function mediaIssue(item) {
    const reason=String(item.reason || '');
    const code=item.code || (/вне разрешённых/.test(reason)?'blocked_address':/Лимит архива|лимит размера/.test(reason)?'archive_limit':/Файл больше/.test(reason)?'file_limit':/время загрузки/.test(reason)?'timeout':/прямой адрес|голосовое сообщение|фотографию из/.test(reason)?'address_unavailable':/^HTTP/.test(reason)?'http_error':'network_error');
    const labels={blocked_address:'Адрес запрещён',archive_limit:'Лимит архива',file_limit:'Размер файла',timeout:'Таймаут',address_unavailable:'Нет доступного адреса файла',http_error:'Ошибка файлового сервера',network_error:'Ошибка сети или другая причина'};
    return {code,label:labels[code] || 'Другая причина',retryable:!['blocked_address','address_unavailable'].includes(code)};
  }
  function mediaSummary(items) {
    const groups=new Map();
    for(const item of items || []) {const issue=mediaIssue(item);groups.set(issue.label,(groups.get(issue.label)||0)+1);}
    return [...groups].map(([label,count])=>`${label}: ${count}`).join('; ');
  }
  function chatReference(chat) {
    const number=chat.exportNumber || String(chat.path || '').match(/^(\d+)-/)?.[1];
    const parts=[number?`№ ${number}`:'',chat.path?`Архив: ${chat.archiveFile || chat.path}`:'',chat.dateFrom?`Даты: ${chat.dateFrom} … ${chat.dateTo}`:''];
    if(chat.chatId) parts.push(`ID экспорта: ${chat.chatId}`);
    return parts.filter(Boolean).join(' · ');
  }
  function chatLink(chat) {
    try {const url=new URL(chat.sourceUrl);if(url.origin!=='https://web.max.ru' || url.username || url.password || url.pathname==='/') return '';return `<a href="${escape(url.href)}" rel="noreferrer">Открыть в MAX</a> (ссылка может измениться)`;} catch {return '';}
  }
  function dateNotice(count, options = {}) {
    if (!count) return '';
    return options.from || options.to
      ? `Пропущено сообщений без даты: ${Number(count)}.`
      : `Сохранено сообщений с неизвестной датой: ${Number(count)}.`;
  }
  function reportHtml(report, {separate = false} = {}) {
    function links(chat) {
      const path = localPath(chat.path);
      const zip = separate ? localPath(chat.archiveFile) : '';
      const web = chatLink(chat);
      if (!path || (separate && !zip.endsWith('.zip'))) return web;
      const href = (zip ? zip.slice(0,-4)+'/' : '') + path + '/messages.html';
      return `<nav><a href="${href}">Читать переписку</a>${peopleLinks(chat,href)}${zip?` · <a href="${zip}">ZIP</a>`:''}${web?' · '+web:''}</nav>`;
    }
    const chats=report.chats || [], errors=report.errors || [], skipped=report.skippedMedia || [];
    const partial=chats.filter(chat=>chat.complete!==true && chat.reason!=='period_start');
    const unknown = chats.reduce((n,chat)=>n+(Number(chat.unknownDates)||0),0);
    const historyGroups=new Map();
    for(const chat of partial) {const reason=chat.reason || 'unknown';if(!historyGroups.has(reason)) historyGroups.set(reason,[]);historyGroups.get(reason).push(chat);}
    const historyLabels={history_not_expanded:'Более ранние сообщения не появились',scroll_container_not_found:'Не найдена область прокрутки',timeout:'Истекло время загрузки',possible_gaps:'Возможны пропуски',scroll_stalled:'Прокрутка не продвинулась',scroll_limit:'Исчерпаны попытки прокрутки',limit:'Достигнут лимит сообщений'};
    const groups=new Map();
    for(const item of skipped) groups.set(mediaIssue(item).label,(groups.get(mediaIssue(item).label) || 0)+1);
    const list=items=>items.length?'<ul>'+items.join('')+'</ul>':'<p>Нет.</p>';
    return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Итоги экспорта MAX</title><style>:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;font:16px/1.6 system-ui,sans-serif}main{max-width:920px;margin:auto;padding:24px}h1{font-size:28px}h2{font-size:22px;margin-top:32px}li{margin:16px 0;overflow-wrap:anywhere}p{overflow-wrap:anywhere}code{white-space:pre-wrap}small{display:block}details{margin:16px 0}summary{cursor:pointer;padding:8px 0;font-weight:600}nav a{display:inline-block;max-width:100%;padding:6px 0}a:focus-visible{outline:3px solid currentColor}</style></head><body><main><h1>Итоги экспорта MAX</h1>${chats.length?(separate?'<p>Распакуйте каждый ZIP рядом с отчётом в папку с именем архива без .zip.</p>':'<a href="index.html">К списку чатов</a>'):''}<p>${report.stopped?'Экспорт остановлен. Сохранена собранная часть переписки.':'Обработка завершена.'}</p><p>Сохранено чатов: ${chats.length}. Сообщений: ${chats.reduce((sum,chat)=>sum+(Number(chat.messages)||0),0)}. Полнота истории не подтверждена: ${partial.length}. Чатов с ошибками: ${errors.length}. Пропущено вложений: ${skipped.length}.</p>${report.discoveryComplete===false?'<p>Список чатов загружен не полностью. Обновите список в расширении перед следующим экспортом.</p>':''}${unknown?`<p>${dateNotice(unknown,report.options)}</p>`:''}${chats.length?`<h2>Сохранённые чаты</h2>${list(chats.map(chat=>`<li>${escape(chat.title || 'Чат')}. Сообщений: ${Number(chat.messages)||0}.<small>${escape(chatReference(chat))}</small>${links(chat)} ${chat.reason==='period_start'?'Достигнуто начало периода.':chat.complete===true?'Начало истории достигнуто.':'Полнота истории не подтверждена.'}</li>`))}`:''}${partial.length?`<h2>История требует проверки</h2>${[...historyGroups].map(([reason,items])=>`<details><summary>${escape(historyLabels[reason] || 'Полнота не подтверждена')}: ${items.length}</summary><p>${escape(historyIssue(reason))}</p><small>Код причины: ${escape(reason)}</small>${list(items.map(chat=>`<li><strong>${escape(chat.title || 'Чат')}</strong>. Сообщений: ${Number(chat.messages)||0}.<small>${escape(chatReference(chat))}</small>${links(chat)}</li>`))}</details>`).join('') || '<p>Нет.</p>'}`:''}${errors.length?`<h2>Чаты с ошибками</h2>${list(errors.map(item=>`<li>${escape(item.chat || 'Чат')}: ${escape(item.error || 'Неизвестная ошибка')}${chatReference(item)?'<small>'+escape(chatReference(item))+'</small>':''}</li>`))}<p>Откройте эти чаты в MAX и повторите экспорт отдельно.</p>`:''}${skipped.length?`<h2>Пропущенные вложения</h2>${list([...groups].map(([reason,count])=>`<li>${escape(reason)}: ${count}</li>`))}${skipped.length?'<p>Сохранённые сообщения доступны, но перечисленные файлы в архив не попали. Файлы сверх лимита можно получить после увеличения лимита. Для остальных проверьте доступность файла в MAX; повторный экспорт не гарантирует загрузку.</p>':''}<details><summary>Список пропущенных файлов</summary>${list(skipped.map(item=>`<li>${escape(item.chat || 'Чат не указан')}: ${escape(item.name || 'Файл без имени')}<small>${escape(chatReference(item))}${item.messageId?' · Сообщение: '+escape(item.messageId):''}${item.messageDate?' · '+escape(item.messageDate):''}</small>${escape(item.reason || 'Причина не указана')}</li>`))}</details>`:''}<p>Не удаляйте этот экспорт до проверки нового.</p></main></body></html>`;
  }
  return { filter, dateNotice, inPeriod, prepareChat, selected, category, clock, add, addIndex, reportHtml, historyIssue, mediaIssue, mediaSummary, chatReference, safeName, dateOf };
})();
