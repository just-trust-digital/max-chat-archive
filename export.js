(() => {
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const tabId = Number(params.get('tab'));
  const quick = params.get('mode') === 'quick';
  const status = $('status');
  const list = $('chat-list');
  const start = $('start');
  const cancel = $('cancel');
  const log = $('log');
  const stageProgress = $('stage-progress');
  let port, sequence = 0, pending = new Map(), chats = [], discoveryComplete = false, running = false, stopped = false, currentAbort = null;
  const durable = typeof CheckpointStore === 'undefined' ? null : CheckpointStore;
  let recoveryBusy=false, retryingId=null, historyView=false;
  function showView(view) {
    if(running || recoveryBusy) return;
    const history=view==='history';historyView=history;status.hidden=history && status.getAttribute?.('data-error')!=='true';
    if($('settings-panel')) $('settings-panel').hidden=history;
    if($('recovery-panel')) $('recovery-panel').hidden=!history;
    if($('runbar')) $('runbar').hidden=history;
    if($('page-heading')) $('page-heading').textContent=history?'История экспорта':'Настройки экспорта';
    if($('page-description')) $('page-description').textContent=history?'Сообщения и файлы, сохранённые в этом браузере.':'Выберите чаты и содержимое архива.';
    for(const name of ['settings','history']) {
      const tab=$(name+'-tab');
      if(name===view) tab?.setAttribute?.('aria-current','page');
      else tab?.removeAttribute?.('aria-current');
    }
  }
  class ArchiveBudget {
    constructor(writer,limit,zip=true) {this.writer=writer;this.limit=limit;this.zip=zip;this.size=zip?22:0;this.files=new Map();}
    add(name,data) {
      const bytes=new Blob([data]).size;
      const next=this.size+bytes+(this.zip?76+2*new Blob([name]).size:-(this.files.get(name)||0));
      if(next>this.limit) {const error=new Error('Превышен максимальный размер архива (папки). Увеличьте лимит в настройках.');error.code='ARCHIVE_LIMIT';throw error;}
      const result=this.writer.add(name,data);this.size=next;this.files.set(name,bytes);return result;
    }
    get remaining(){return Math.max(0,this.limit-this.size);}
    get name(){return this.writer.name;}
    blob(){return this.writer.blob();}
    flush(){return this.writer.flush();}
  }
  const defaults = { format: 'html-json', split: 'by-chat', destination:'zip', maxFileMB:25, maxArchiveMB:250, media: true, downloadMedia: true, links: true, reactions: true, limit: 10000 };

  function note(message, error = false) { status.hidden=historyView && !error;status.textContent = message; status.style.color = '';status.setAttribute?.('data-error',String(error)); }
  let pendingReportId = null;
  let seriousReported = false;
  function showReportPrompt(id) {
    pendingReportId = id;
    if ($('report-prompt')) $('report-prompt').hidden = false;
  }
  $('report-pending')?.addEventListener('click', () => {
    if (pendingReportId) chrome.tabs.create({ url: chrome.runtime.getURL('report.html?draft=' + encodeURIComponent(pendingReportId)) });
  });
  globalThis.MaxReportStore?.list().then(items => {
    const pending = items.filter(item => item.kind === 'crash' && item.state === 'draft').at(-1);
    if (pending) showReportPrompt(pending.report_id);
  }).catch(() => {});
  async function queueUnexpected(error) {
    if (!globalThis.MaxReportStore || stopped || seriousReported || MaxReportStore.expected.has(error?.code)) return;
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!/^https:\/\/web\.max\.ru\//.test(tab?.url || '') || tab.status === 'loading') return;
      const draft = await MaxReportStore.recordSerious(error, 'export');
      if (draft) { seriousReported = true; showReportPrompt(draft.report_id); }
    } catch { /* Reporting must not interrupt export. */ }
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('error', event => { if (running) void queueUnexpected(event.error); });
    window.addEventListener('unhandledrejection', event => { if (running) void queueUnexpected(event.reason); });
  }
  function stage(message, completed = null, total = null) {
    $('progress-text').textContent = message;
    stageProgress.hidden = false;
    if (total && completed != null) { stageProgress.max = total; stageProgress.value = completed; }
    else stageProgress.removeAttribute('value');
  }
  function connectionError() {
    return Object.assign(new Error('Обновите вкладку MAX, затем нажмите «Обновить» в списке чатов.'), {code:'TAB_DISCONNECTED'});
  }
  function call(type, data = {}, onProgress = () => {}, onCheckpoint = async () => {}) {
    return new Promise((resolve, reject) => {
      if (!port) connect();
      const id = ++sequence;
      pending.set(id, { resolve, reject, onProgress, onCheckpoint, chunks: [] });
      try { port.postMessage({ type, id, ...data }); }
      catch { pending.delete(id); port = null; reject(connectionError()); }
    });
  }
  function connect() {
    if (!Number.isInteger(tabId) || tabId < 1) throw new Error('Вкладка MAX не выбрана. Откройте экспорт через значок расширения.');
    try { port = chrome.tabs.connect(tabId, { name: 'max-export' }); }
    catch { throw connectionError(); }
    const channel = port;
    const acknowledge = value => {
      if(port === channel) { try { channel.postMessage(value); } catch { /* disconnect rejects the request */ } }
    };
    port.onMessage.addListener(message => {
      const job = pending.get(message.id);
      if (!job) return;
      if (message.type === 'checkpoint-start') {job.checkpoint={token:message.token,value:message.value,chunks:[]};return;}
      if (message.type === 'checkpoint-chunk') {if(job.checkpoint?.token===message.token) job.checkpoint.chunks.push(message.messages);return;}
      if (message.type === 'checkpoint-end') {
        const copy=job.checkpoint;job.checkpoint=null;
        if(copy?.token!==message.token) return;
        Promise.resolve().then(()=>job.onCheckpoint({...copy.value,messages:copy.chunks.flat()})).then(
          ()=>acknowledge({type:'checkpoint-ack',token:message.token}),
          error=>acknowledge({type:'checkpoint-ack',token:message.token,error:`Не удалось сохранить копию: ${error.message}`}));
        return;
      }
      if (message.type === 'progress') return job.onProgress(message.value);
      if (message.type === 'chunk') { job.chunks.push(message.messages); return; }
      pending.delete(message.id);
      if (message.type === 'error') { const error = new Error(message.error); error.code = message.code; job.reject(error); }
      else job.resolve(message.value?.messages ? { ...message.value, messages: job.chunks.flat() } : message.value);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (port !== channel) return;
      const error = connectionError();
      for (const job of pending.values()) job.reject(error);
      pending.clear(); port = null; note(error.message, true);
    });
  }
  async function showMax() {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (chrome.windows?.update && tab?.windowId != null) {
      try { await chrome.windows.update(tab.windowId, { focused: true }); } catch {}
    }
  }
  function visibilityPrompt(show) {
    const alert=$('visibility-alert');
    if(!alert) return;
    const wasHidden=alert.hidden;alert.hidden=!show;
    if(show && wasHidden) alert.scrollIntoView?.({block:'center',behavior:'instant'});
  }
  function updatePrivacy() {if($('participants')) $('participants').disabled=!!$('anonymize')?.checked;}
  function updateDestination() {
    const folder=$('destination')?.value==='folder';
    start.textContent=folder?'Сохранить в папку':'Скачать ZIP';
    $('split').disabled=folder;
    if($('destination-hint')) $('destination-hint').textContent=folder?'В Загрузках создаётся отдельная папка с index.html, переписками и файлами. Распаковка не нужна.':$('split').value==='by-chat' && $('format').value.includes('html')?'Рядом с ZIP сохранится HTML с текстом переписки. Вложения останутся в архиве.':'Для просмотра распакуйте ZIP.';
    if ($('open-result')) $('open-result').textContent = folder ? 'Откройте index.html в папке экспорта.' :
      $('split').value==='by-chat' && $('format').value.includes('html') ? 'Для просмотра откройте max-archive-summary.html.' : 'После распаковки откройте index.html.';
    if($('download-hint')) $('download-hint').textContent=$('download-media').checked===false?'Внешние ссылки требуют интернета и могут перестать работать.':'Для оффлайн доступа.';
  }
  function recoveryControls(disabled) {$('recovery-list')?.querySelectorAll('button').forEach(button=>{button.disabled=disabled;});for(const id of ['settings-tab','history-tab']) if($(id)) $(id).disabled=disabled;}
  function scope() { return document.querySelector('input[name="scope"]:checked').value; }
  function syncDownloadMode() {
    const mode=$('download-mode')?.value;
    if(mode==='files' || mode==='links') $('download-media').checked=mode==='files';
    updateDestination();
  }
  function options() {
    syncDownloadMode();
    const value = {
      format: $('format').value,
      split: $('split').value,
      destination: $('destination')?.value || 'zip',
      from: $('from').value, to: $('to').value,
      media: $('media').checked, mediaTypes:Object.fromEntries(['photo','video','voice','videoMessage','audio','sticker','gif','file'].map(key=>[key,$('type-'+key)?.checked ?? true])),
      anonymize:!!$('anonymize')?.checked, participants:!!$('participants')?.checked && !$('anonymize')?.checked,
      downloadMedia: $('download-media').checked,
      links: $('links').checked, reactions: $('reactions').checked,
      maxFileMB:Number($('max-file-mb')?.value || defaults.maxFileMB),
      maxArchiveMB:Number($('max-archive-mb')?.value || defaults.maxArchiveMB),
      limit: Number($('limit').value)
    };
    if($('type-photo')) value.media=Object.values(value.mediaTypes).some(Boolean);
    for(const [key,max,label] of [['maxFileMB',2000,'файла'],['maxArchiveMB',4000,'архива (папки)']]) if(!Number.isInteger(value[key]) || value[key]<1 || value[key]>max) throw new Error(`Размер ${label}: укажите целое число от 1 до ${max} МБ.`);
    if (!Number.isInteger(value.limit) || value.limit < 1 || value.limit > 100000) throw new Error('Укажите максимум от 1 до 100 000 сообщений.');
    if (value.from && value.to && value.from > value.to) throw new Error('Начальная дата позже конечной.');
    return value;
  }
  function selection() {
    if (scope() === 'current') return [null];
    if (scope() === 'all') return chats;
    const keys = new Set([...list.querySelectorAll('input:checked')].map(input => input.value));
    return chats.filter(chat => keys.has(chat.key));
  }
  function updateSelection() {
    const count = selection().length;
    const selectedScope = scope() === 'selected';
    start.disabled=running || recoveryBusy || !count;
    $('selection-count').textContent = scope() === 'current' ? 'Открытый чат' : selectedScope ? `${count} из ${chats.length} чатов` : `${count} чатов`;
    $('bulk-actions').hidden = !selectedScope;
    $('select-all').disabled = running || !selectedScope || !chats.length;
    $('select-none').disabled = running || !selectedScope || !chats.length;
    list.querySelectorAll('input').forEach(input => { input.disabled = !selectedScope || running; });
  }
  function setChatSelection(checked) {
    if (running || scope() !== 'selected') return;
    list.querySelectorAll('input').forEach(input => { input.checked = checked; });
    updateSelection();
  }
  function renderChats() {
    list.replaceChildren();
    if (!chats.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = 'Чаты пока не найдены'; list.append(empty); }
    chats.forEach(chat => {
      const label = document.createElement('label'); label.className = 'chat-row';
      const input = document.createElement('input'); input.type = 'checkbox'; input.value = chat.key; input.checked = true;
      input.addEventListener('change', updateSelection);
      const title = document.createElement('span'); title.textContent = chat.title;
      label.append(input, title); list.append(label);
    });
    updateSelection();
  }
  async function refresh() {
    if (running) return;
    $('refresh').disabled = true;
    note('Ищем чаты MAX…');
    try { const result = await call('discover'); chats = result.chats; discoveryComplete = result.complete; renderChats(); note(`Найдено чатов: ${chats.length}.${discoveryComplete ? '' : ' Список загружен не полностью.'}`); }
    catch (error) { note(error.message, true); }
    finally { $('refresh').disabled = false; }
  }
  function filename(index, chat) { return `${String(index + 1).padStart(3, '0')}-${ArchiveFormat.safeName(chat.title)}`; }
  async function readLimited(response, controller, limit, code = 'file_limit') {
    if (!response.body) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > limit) throw Object.assign(new Error(code==='archive_limit'?'Лимит архива':`Файл больше ${Math.round(limit/1024/1024)} МБ`),{code});
      return bytes;
    }
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { controller.abort(); throw Object.assign(new Error(code==='archive_limit'?'Лимит архива':`Файл больше ${Math.round(limit/1024/1024)} МБ`),{code}); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return bytes;
  }
  const jpegOptions = { type:'image/jpeg', quality:0.92, background:'#ffffff', frame:'first' };
  async function webpToJpeg(bytes) {
    let bitmap;
    const work=(async()=>{
      bitmap=await createImageBitmap(new Blob([bytes],{type:'image/webp'}),{imageOrientation:'from-image'});
      try {
        if(!bitmap.width || !bitmap.height || bitmap.width*bitmap.height>40000000) throw new Error('Изображение больше 40 мегапикселей');
        const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
        const context=canvas.getContext('2d',{alpha:false});
        if(!context) throw new Error('Недоступен обработчик изображений');
        context.fillStyle=jpegOptions.background;context.fillRect(0,0,canvas.width,canvas.height);
        context.drawImage(bitmap,0,0);
        const blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error('Не удалось создать JPG')),jpegOptions.type,jpegOptions.quality));
        const output=new Uint8Array(await blob.arrayBuffer());
        if(blob.type!==jpegOptions.type || output[0]!==255 || output[1]!==216 || output[2]!==255) throw new Error('Браузер не создал JPEG');
        return {bytes:output,conversion:{...jpegOptions,width:canvas.width,height:canvas.height}};
      } finally {bitmap.close();}
    })();
    let timer;
    try {return await Promise.race([work,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Превышено время преобразования JPG')),15000);})]);}
    finally {clearTimeout(timer);}
  }
  async function downloadMedia(zip, chat, path, report, initialBytes, onProgress, checkpointId = null, byteLimit = 250 * 1024 * 1024, fileLimit = 25 * 1024 * 1024, cachedFiles = [], namePrefix = '') {
    let total = initialBytes;
    const failure=(attachment,reason,extra={})=>{const message=chat.messages.find(item=>item.attachments.includes(attachment));return {chatId:chat.chatId || null,chat:chat.title,path,url:attachment.url,name:attachment.name,messageId:message?.id || null,messageDate:message?.date || null,messageTime:message?.time || null,reason,...extra};};
    const used = new Map(cachedFiles.map(file=>[file.url,file.localPath])), imageDetails = new Map(cachedFiles.map(file=>[file.url,Object.fromEntries(['mimeType','sourceMimeType','originalLocalPath','imageConversion','imageConversionError'].filter(key=>file[key]!==undefined).map(key=>[key,file[key]]))]));
    const media=chat.messages.flatMap(message=>message.attachments);
    const candidates=media.filter(attachment=>attachment.downloadable && attachment.url);
    const posters=candidates.filter(attachment=>attachment.posterUrl).map(attachment=>({kind:'photo',name:'Обложка видео',url:attachment.posterUrl,downloadable:true}));
    const entries=[...new Map([...candidates,...posters].map(attachment=>[attachment.url,attachment])).values()].filter(attachment=>!used.has(attachment.url));
    let completed = 0;
    onProgress(completed, entries.length);
    for (const attachment of entries) {
      if (stopped) break;
      if (!attachment.downloadable || !attachment.url || used.has(attachment.url)) continue;
      let timer;
      try {
        const url = new URL(attachment.inlineData || attachment.url);
        const mediaHost = url.hostname === 'max.ru' || url.hostname.endsWith('.max.ru') || ['i.oneme.ru', 'fd.oneme.ru', 'a.oneme.ru', 'iv.okcdn.ru'].includes(url.hostname) || /^maxvd\d+\.okcdn\.ru$/.test(url.hostname);
        const inlineAudio = attachment.kind==='voice' && /^data:audio\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(attachment.inlineData || '') && attachment.inlineData.length<=Math.ceil(fileLimit*4/3)+1024;
        if (!inlineAudio && (url.protocol !== 'https:' || !mediaHost || url.port || url.username || url.password)) throw new Error('Адрес вне разрешённых доменов медиа');
        if (total >= byteLimit) throw Object.assign(new Error('Лимит архива'),{code:'archive_limit'});
        const controller = new AbortController(); currentAbort = controller;
        const video = attachment.kind === 'video' || attachment.mimeType?.startsWith('video/') || /^maxvd\d+\.okcdn\.ru$/.test(url.hostname);
        timer = setTimeout(() => controller.abort(), video ? 120000 : 30000);
        // Validate before any request; automatic redirects could leave the media allowlist.
        const response = await fetch(url.href, { credentials: 'include', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const size = Number(response.headers.get('content-length'));
        if (size > fileLimit) throw Object.assign(new Error(`Файл больше ${fileLimit/1024/1024} МБ`),{code:'file_limit'});
        let bytes = await readLimited(response, controller, Math.min(fileLimit,byteLimit-total,zip.remaining ?? Infinity),fileLimit<=Math.min(byteLimit-total,zip.remaining ?? Infinity)?'file_limit':'archive_limit');
        attachment.mimeType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (bytes.length > fileLimit || total + bytes.length > byteLimit) throw new Error('Превышен лимит размера');
        let name = ArchiveFormat.safeName(attachment.name || decodeURIComponent(url.pathname.split('/').pop()) || attachment.kind);
        if (!/\.[A-Za-z0-9]{1,6}$/.test(name)) {
          const type = response.headers.get('content-type') || '';
          const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'image/avif': '.avif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/ogg': '.ogg', 'audio/opus': '.opus', 'audio/webm': '.webm', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'application/pdf': '.pdf' }[type.split(';')[0].trim().toLowerCase()] || '';
          name += ext;
        }
        const prefix=namePrefix+String(used.size+1).padStart(4,'0');
        let localPath=`media/${prefix}-${name}`, originalBytes=null, details={};
        if(attachment.mimeType==='image/webp') {
          try {
            const converted=await webpToJpeg(bytes);
            // Retain the exact source; the JPEG is a viewing/interchange derivative.
            if(converted.bytes.length>fileLimit || total+bytes.length+converted.bytes.length>byteLimit || bytes.length+converted.bytes.length>(zip.remaining ?? Infinity)) throw new Error('JPG и оригинал превышают лимит размера');
            originalBytes=bytes;bytes=converted.bytes;
            const jpgName=name.replace(/\.[A-Za-z0-9]{1,6}$/,'')+'.jpg';
            localPath=`media/${prefix}-${jpgName}`;
            details={sourceMimeType:'image/webp',originalLocalPath:`media/originals/${prefix}-${name}`,imageConversion:converted.conversion};
          } catch(error) {
            details={imageConversionError:`Не удалось преобразовать WebP в JPG: ${error.message}`};
            (report.conversionErrors ??=[]).push({url:attachment.url,localPath,reason:details.imageConversionError,originalPreserved:true});
          }
        }
        const mimeType=originalBytes?'image/jpeg':attachment.mimeType;
        if(durable && checkpointId) {
          try {await durable.file(checkpointId,attachment.url,{localPath,bytes,mimeType,...details,...(originalBytes?{originalBytes}:{})});}
          catch(error) {error.code='CHECKPOINT_WRITE';throw error;}
        }
        if(originalBytes) await zip.add(`${path}/${details.originalLocalPath}`,originalBytes);
        await zip.add(`${path}/${localPath}`, bytes);
        used.set(attachment.url, localPath);
        imageDetails.set(attachment.url,{mimeType,...details});
        total += bytes.length+(originalBytes?.length || 0);
        if(originalBytes) (report.convertedImages ??=[]).push({localPath,...details});
      } catch (error) { if(error.code==='DIRECTORY_WRITE') throw error;if(error.code==='CHECKPOINT_WRITE') {error.message=`Не удалось сохранить копию файла: ${error.message}`;throw error;} report.skippedMedia.push(failure(attachment,error.name === 'AbortError' ? 'Превышено время загрузки' : error.message,{code:error.code})); }
      finally { clearTimeout(timer); currentAbort = null; completed++; onProgress(completed, entries.length); }
    }
    for (const message of chat.messages) for (const attachment of message.attachments) {
      if (used.has(attachment.url)) {attachment.localPath = used.get(attachment.url);Object.assign(attachment,imageDetails.get(attachment.url));delete attachment.inlineData;}
      if (attachment.posterUrl && used.has(attachment.posterUrl)) attachment.posterPath=used.get(attachment.posterUrl);
    }
    for (const message of chat.messages) for (const attachment of message.attachments) {
      if (attachment.source === 'socket-unavailable') report.skippedMedia.push(failure(attachment,'MAX не предоставил адрес вложения',{code:'address_unavailable',detail:attachment.resolutionError}));
      if (attachment.source === 'download-button') report.skippedMedia.push(failure(attachment,'Веб-версия не показывает прямой адрес файла',{code:'address_unavailable'}));
      if (attachment.source === 'voice-tile') report.skippedMedia.push(failure(attachment,'Не удалось получить голосовое сообщение',{code:'address_unavailable',detail:attachment.resolutionError || 'message_not_revisited'}));
      if (attachment.source === 'photo-tile') report.skippedMedia.push(failure(attachment,'Не удалось получить фотографию из просмотрщика MAX',{code:'address_unavailable',detail:attachment.resolutionError || 'message_not_revisited',diagnostics:attachment.resolutionDiagnostics}));
    }
    return total;
  }
  let exportDownloadFolder = null;
  async function saveBlob(blob, filename, overwrite = false) {
    if(exportDownloadFolder && !filename.startsWith(exportDownloadFolder+'/')) filename=exportDownloadFolder+'/'+filename;
    const url = URL.createObjectURL(blob);
    try {
      const id=await chrome.downloads.download({ url, filename, saveAs: false, ...(overwrite?{conflictAction:'overwrite'}:{}) });
      if(!Number.isInteger(id)) throw new Error('Браузер не подтвердил запуск скачивания. Проверьте список загрузок.');
      if(chrome.downloads.onChanged && chrome.downloads.search) await new Promise((resolve,reject)=>{
        const finish=(error)=>{clearTimeout(timer);chrome.downloads.onChanged.removeListener(changed);error?reject(error):resolve();};
        const changed=delta=>{if(delta.id!==id) return;if(delta.state?.current==='complete') finish();if(delta.error || delta.state?.current==='interrupted') finish(new Error(`Загрузка прервана браузером: ${delta.error?.current || 'interrupted'}`));};
        const timer=setTimeout(()=>finish(new Error('Браузер не подтвердил завершение скачивания. Проверьте список загрузок.')),120000);
        chrome.downloads.onChanged.addListener(changed);
        chrome.downloads.search({id}).then(items=>{const item=items[0];if(item?.state==='complete') finish();else if(item?.state==='interrupted') finish(new Error(`Загрузка прервана: ${item.error || 'interrupted'}`));},finish);
      });
    }
    finally { if(overwrite) URL.revokeObjectURL(url);else setTimeout(() => URL.revokeObjectURL(url), 60000); }
  }
  async function saveZip(zip, filename) { await saveBlob(zip.blob(), filename); }
  async function run() {
    if (running || recoveryBusy) return;
    let reportTabId = null;
    let runToken = null;
    let heartbeat = null;
    try {
      const selected = selection(), settings = options();
      if (!selected.length) throw new Error('Выберите хотя бы один чат.');
      const folder=settings.destination==='folder';
      const perChat = !folder && settings.split === 'by-chat';
      running = true; stopped = false; seriousReported = false; recoveryControls(true); start.disabled = true; cancel.hidden = false;
      runToken = globalThis.MaxReportStore ? await MaxReportStore.beginRun().catch(() => null) : null;
      if (runToken) heartbeat = setInterval(() => { void MaxReportStore.beatRun(runToken).catch(() => {}); }, 10000);
      const folderName=`max-archive-${new Date().toISOString().slice(0,19).replace(/[T:]/g,'-')}-${typeof crypto!=='undefined' && crypto.randomUUID?crypto.randomUUID().slice(0,8):Math.random().toString(36).slice(2,10)}`;
      exportDownloadFolder=folder?null:folderName;
      const archiveLimit=settings.maxArchiveMB*1024*1024;
      const directory=folder?new ArchiveBudget(new DirectoryArchive((blob,name)=>saveBlob(blob,name,true),folderName),archiveLimit,false):null;
      $('progress-panel').hidden = false; log.replaceChildren(); updateSelection();
      $('progress').max = selected.length; $('progress').value = 0;
      $('overall-text').textContent = `Обработано 0 из ${selected.length} чатов`;
      stage('Подготовка экспорта…');
      const rows = selected.map(info => {
        const item = document.createElement('li');
        item.textContent = `${info?.title || 'Открытый чат'} — в очереди`;
        log.append(item);
        return item;
      });
      await chrome.storage.local.set({ settings });
      reportTabId = (await chrome.tabs.getCurrent())?.id ?? null;
      // MAX needs an active tab: background timer throttling can consume the
      // history deadline before even one screenful has been traversed.
      await showMax();
      const combinedZip = directory || (perChat ? null : new ArchiveBudget(new ZipArchive(),archiveLimit));
      const report = { exportedAt: new Date().toISOString(), extensionVersion: chrome.runtime.getManifest().version, source: 'web.max.ru', options: settings, discoveryComplete: scope() === 'current' ? null : discoveryComplete, chats: [], skippedMedia: [], errors: [], mediaBytes: 0 };
      if(directory) {ArchiveFormat.addIndex(directory,[],settings.format);directory.add('report.json',JSON.stringify(report,null,2));await directory.flush();}
      const runId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
      for (let index = 0; index < selected.length; index++) {
        if (stopped) break;
        const info = selected[index];
        const checkpointId=`${runId}:${index}`;
        const identity={chatId:checkpointId,exportNumber:index+1,sourceKey:settings.anonymize?null:(info?.key || null)};
        const saveCopy = async (chat,state) => {if(durable) {try {await durable.put({id:checkpointId,jobId:runId,chat:{...(ArchiveFormat.prepareChat?ArchiveFormat.prepareChat(chat,settings):chat),...identity},settings,path:filename(index,chat),state,extensionVersion:report.extensionVersion});} catch(error){error.code='CHECKPOINT_WRITE';throw error;}$('checkpoint-text').textContent=`Копия сохранена · сообщений: ${chat.messages.length} · ${new Date().toLocaleTimeString('ru-RU')}`;}};
        note(`Чат ${index + 1} из ${selected.length}: ${info?.title || 'открытый чат'}`);
        rows[index].textContent = `${info?.title || 'Открытый чат'} — чтение истории`;
        stage(`Чат ${index + 1} из ${selected.length}: чтение истории…`);
        try {
          const result = await call('export', { showStatus:true, chat: info, options: settings }, value => {
            visibilityPrompt(value.stage === 'visibility');
            const phase = value.stage === 'visibility' ? 'Ожидание показа MAX — откройте вкладку MAX' : value.stage === 'participants' ? `Чтение списка участников: ${value.memberCount || 0}` : value.stage === 'opening' ? 'Открытие чата' : value.stage === 'waiting' ? 'MAX подготавливает историю' : value.stage === 'history-ready' ? 'История прочитана' : value.stage === 'resolving' ? 'Получение адресов файлов' : 'Загрузка истории';
            const files = value.stage === 'resolving' ? `; получение адресов: ${value.fileCount || 0} из ${value.fileTotal || 0}${value.fileName ? `; ${value.fileName}, ${value.fileElapsed || 0} с` : ''}` : '';
            stage(`Чат ${index + 1} из ${selected.length}: ${phase}, найдено ${value.count} сообщений${files}`, value.stage === 'resolving' ? value.fileCount : null, value.fileTotal);
            rows[index].textContent = `${value.title} — ${phase[0].toLowerCase() + phase.slice(1)}, ${value.count} сообщений`;
          }, chat => saveCopy(chat,'history'));
          stage(`Чат ${index + 1} из ${selected.length}: подготовка сообщений…`);
          if(ArchiveFormat.prepareChat) Object.assign(result,ArchiveFormat.prepareChat(result,settings));
          const unknownDates = result.unknownDates ?? result.messages.filter(message => !ArchiveFormat.dateOf(message)).length;
          Object.assign(result,identity);
          result.messages = ArchiveFormat.filter(result.messages, settings);
          await saveCopy(result,'media');
          const path = filename(index, result);
          const zip = perChat ? new ArchiveBudget(new ZipArchive(),archiveLimit) : combinedZip;
          const skippedBefore = report.skippedMedia.length, convertedBefore=report.convertedImages?.length || 0, conversionErrorsBefore=report.conversionErrors?.length || 0;
          let chatMediaBytes = 0;
          if (settings.media && settings.downloadMedia && !stopped) {
            rows[index].textContent = `${result.title} — загрузка вложений`;
            const total = await downloadMedia(zip, result, path, report, perChat ? 0 : report.mediaBytes, (done, count) => {
              stage(`Чат ${index + 1} из ${selected.length}: скачивание файлов ${done} из ${count}`, done, count);
            },checkpointId,archiveLimit,settings.maxFileMB*1024*1024);
            chatMediaBytes = perChat ? total : total - report.mediaBytes;
            report.mediaBytes += chatMediaBytes;
          }
          await saveCopy(result,'ready');
          stage(`Чат ${index + 1} из ${selected.length}: ${folder?'запись в папку':'создание ZIP'}…`);
          ArchiveFormat.add(zip, path, result, settings.format);
          const dates=result.messages.map(item=>ArchiveFormat.dateOf?.(item)).filter(Boolean).sort();
          const summary = { ...identity, sourceUrl:result.sourceUrl || null, dateFrom:dates[0] || null,dateTo:dates.at(-1) || null,archiveFile:perChat?`max-archive-${path}.zip`:path, title: result.title, path, messages: result.messages.length, complete: result.complete, reason: result.reason, gaps: result.gaps, unknownDates, hasContact:!!result.contact?.phone, participants:result.participants?.length || 0,participantsStatus:result.participantsStatus || 'unavailable', history: result.history };
          if (perChat) {
            ArchiveFormat.addIndex(zip,[summary],settings.format);
            zip.add('report.json', JSON.stringify({ ...report, chats: [summary], skippedMedia: report.skippedMedia.slice(skippedBefore), convertedImages:(report.convertedImages || []).slice(convertedBefore), conversionErrors:(report.conversionErrors || []).slice(conversionErrorsBefore), mediaBytes: chatMediaBytes }, null, 2));
            await saveZip(zip, summary.archiveFile);
            if (settings.format.includes('html') && ArchiveFormat.previewHtml) {
              const name = `max-archive-${path}.html`;
              try {
                await saveBlob(new Blob([ArchiveFormat.previewHtml(result)], {type:'text/html;charset=utf-8'}), name);
                summary.previewFile = name;
              } catch {
                report.errors.push({...identity, chat:result.title, error:'HTML для просмотра не сохранён. Распакуйте ZIP и откройте index.html.'});
              }
            }
          }
          report.chats.push(summary);
          if(directory) {ArchiveFormat.addIndex(directory,report.chats,settings.format);directory.add('report.json',JSON.stringify(report,null,2));await directory.flush();}
          rows[index].textContent = `${result.title} — ${result.messages.length} сообщений${result.complete || result.reason==='period_start' ? ', готово' : ', полнота истории не подтверждена'}`;
        } catch (error) {
          await queueUnexpected(error);
          report.errors.push({ ...identity, chat: info?.title || 'Открытый чат', error: error.message });
          rows[index].textContent = `${info?.title || 'Открытый чат'} — ошибка: ${error.message}`;
          if (['TAB_DISCONNECTED','MAX_HIDDEN','CHECKPOINT_WRITE','EXPORT_BUSY','DIRECTORY_WRITE','ARCHIVE_LIMIT'].includes(error.code)) stopped = true;
        }
        $('progress').value = index + 1;
        $('overall-text').textContent = `Обработано ${index + 1} из ${selected.length} чатов`;
      }
      if(directory) {ArchiveFormat.addIndex(directory,report.chats,settings.format);directory.add('report.json',JSON.stringify(report,null,2));await directory.flush();}
      report.stopped = stopped;
      if (report.chats.length || report.errors.length) {
        stage('Сохранение отчёта…');
        if(directory) {
          if(settings.format.includes('html')) {directory.add('report.html',ArchiveFormat.reportHtml(report));await directory.flush();}
          stage('Папка сохранена');
        } else if (perChat) {
          if(settings.format.includes('html')) await saveBlob(new Blob([ArchiveFormat.reportHtml(report,{separate:true})],{type:'text/html;charset=utf-8'}),'max-archive-summary.html');
          if (selected.length > 1 || report.errors.length) await saveBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }), 'max-archive-summary.json');
        } else {
          ArchiveFormat.addIndex(combinedZip,report.chats,settings.format);
          if(settings.format.includes('html')) combinedZip.add('report.html',ArchiveFormat.reportHtml(report));
          combinedZip.add('report.json', JSON.stringify(report, null, 2));
          await saveZip(combinedZip, `max-archive-${new Date().toISOString().slice(0, 10)}.zip`);
        }
        const unknown = report.chats.reduce((n,chat)=>n+(chat.unknownDates || 0),0);
        const dateNotice = unknown ? ' ' + ArchiveFormat.dateNotice(unknown, settings) : '';
        note(`${directory?`Папка ${directory.name} сохранена. Откройте index.html.`:'ZIP сохранён.'} Чатов: ${report.chats.length}; ошибок: ${report.errors.length}; пропущенных файлов: ${report.skippedMedia.length}${ArchiveFormat.mediaSummary && report.skippedMedia.length?' ('+ArchiveFormat.mediaSummary(report.skippedMedia)+')':''}; ошибок JPG: ${report.conversionErrors?.length || 0}.${dateNotice}`);
        stage(stopped ? 'Экспорт остановлен' : 'Экспорт завершён');
      } else note(report.errors[0]?.error || 'Нет данных для архива.', true);
    } catch (error) { await queueUnexpected(error); note(error.message,true); }
    finally {
      try { port?.postMessage({type:'end-run'}); } catch { /* tab closed */ }
      if (heartbeat) clearInterval(heartbeat);
      if (runToken) await MaxReportStore.finishRun(runToken).catch(() => {});
      visibilityPrompt(false);
      running = false; start.disabled = false; cancel.hidden = true; stageProgress.hidden = true; recoveryControls(false); updateSelection();
      await renderRecovery();
      if (reportTabId != null) {
        try { await chrome.tabs.update(reportTabId, { active: true }); } catch { /* The report tab may have been closed. */ }
      }
    }
  }
  async function recoverCopy(id,feedback=null,button=null) {
    const show=(text,error=false)=>{if(feedback){feedback.textContent=text;feedback.className=`recovery-feedback${error?' error':''}`;}note(text,error);};
    if(running || recoveryBusy) {show('Дождитесь завершения текущего экспорта или скачивания копии.');return false;}
    recoveryBusy=true;start.disabled=true;recoveryControls(true);
    if(button) button.textContent='Создаём ZIP…';
    show('Чтение сохранённой копии…');
    try {
      await new Promise(resolve=>setTimeout(resolve,0));
      const saved=await durable.get(id);
      if(!saved?.chat?.messages) throw new Error('Сохранённая копия не найдена или повреждена.');
      const files=await durable.files(id), zip=new ZipArchive();
      const chat=ArchiveFormat.prepareChat?ArchiveFormat.prepareChat(saved.chat,saved.settings):saved.chat;
      const byUrl=new Map(files.map(file=>[file.url,file]));
      const voiceLimit=(saved.settings.maxFileMB || 25)*1024*1024;
      let recoveredVoices=0;
      chat.messages=ArchiveFormat.filter(chat.messages,saved.settings);
      for(const message of chat.messages) for(const attachment of message.attachments) {
        delete attachment.localPath;delete attachment.posterPath;
        if(!byUrl.has(attachment.url) && attachment.kind==='voice' && /^data:audio\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+$/i.test(attachment.inlineData || '') && attachment.inlineData.length<=Math.ceil(voiceLimit*4/3)+1024) {
          const binary=atob(attachment.inlineData.split(',')[1]);
          if(binary.length<=voiceLimit) {
            const mimeType=attachment.inlineData.slice(5).split(';')[0];
            const ext={'audio/ogg':'.ogg','audio/mpeg':'.mp3','audio/wav':'.wav','audio/webm':'.webm','audio/mp4':'.m4a','audio/aac':'.aac','audio/opus':'.opus'}[mimeType] || '.audio';
            const value={url:attachment.url,localPath:`media/recovered-voice-${++recoveredVoices}${ext}`,mimeType,bytes:Uint8Array.from(binary,char=>char.charCodeAt(0))};
            files.push(value);byUrl.set(attachment.url,value);
          }
        }
        const file=byUrl.get(attachment.url);
        if(file) {attachment.localPath=file.localPath;attachment.mimeType=file.mimeType;for(const key of ['sourceMimeType','originalLocalPath','imageConversion','imageConversionError']) if(file[key]!==undefined) attachment[key]=file[key];delete attachment.inlineData;}
        if(attachment.posterUrl && byUrl.has(attachment.posterUrl)) attachment.posterPath=byUrl.get(attachment.posterUrl).localPath;
      }
      const referenced=new Set(chat.messages.flatMap(message=>message.attachments).flatMap(item=>[item.url,item.posterUrl].filter(Boolean)));
      let count=0;
      for(const file of files) if(referenced.has(file.url)) {
        show(`Создание ZIP: файлов ${++count} из ${files.length}…`);
        await new Promise(resolve=>setTimeout(resolve,0));
        const bytes=file.bytes instanceof Uint8Array?file.bytes : file.bytes?.arrayBuffer?new Uint8Array(await file.bytes.arrayBuffer()):ArrayBuffer.isView(file.bytes)?new Uint8Array(file.bytes.buffer,file.bytes.byteOffset,file.bytes.byteLength):file.bytes instanceof ArrayBuffer?new Uint8Array(file.bytes):Array.isArray(file.bytes)?new Uint8Array(file.bytes):null;
        if(!bytes) throw new Error('В сохранённой копии повреждены данные вложения. Сообщения остаются в хранилище.');
        if(file.originalBytes) zip.add(`${saved.path}/${file.originalLocalPath}`,file.originalBytes);
        zip.add(`${saved.path}/${file.localPath}`,bytes);
      }
      ArchiveFormat.add(zip,saved.path,chat,saved.settings.format);
      ArchiveFormat.addIndex(zip,[{title:chat.title,path:saved.path,hasContact:!!chat.contact?.phone,participants:chat.participants?.length || 0,reason:chat.reason,messages:chat.messages.length,complete:chat.complete}],saved.settings.format);
      const missing=chat.messages.flatMap(message=>message.attachments).filter(item=>!item.localPath && item.kind!=='file-or-link');
      const recoveryReport={recovered:true,retryReport:saved.retryReport,checkpointAt:saved.updatedAt,extensionVersion:saved.extensionVersion,options:saved.settings,chats:[{chatId:chat.chatId || saved.id,sourceKey:chat.sourceKey,path:saved.path,sourceUrl:chat.sourceUrl,title:chat.title,messages:chat.messages.length,complete:chat.complete,reason:chat.reason,unknownDates:chat.unknownDates,hasContact:!!chat.contact?.phone,history:chat.history,participants:chat.participants?.length || 0,participantsStatus:chat.participantsStatus || 'unavailable'}],skippedMedia:saved.retryReport?.skippedMedia || missing.map(item=>({chat:chat.title,chatId:chat.chatId || saved.id,path:saved.path,name:item.name,reason:'Файл отсутствует в сохранённой копии'})),missingFiles:missing.length,convertedImages:files.filter(file=>referenced.has(file.url) && file.imageConversion).map(file=>({localPath:file.localPath,originalLocalPath:file.originalLocalPath,sourceMimeType:file.sourceMimeType,imageConversion:file.imageConversion})),conversionErrors:files.filter(file=>referenced.has(file.url) && file.imageConversionError).map(file=>({localPath:file.localPath,reason:file.imageConversionError,originalPreserved:true}))};
      zip.add('report.json',JSON.stringify(recoveryReport,null,2));
      if(saved.settings.format.includes('html') && ArchiveFormat.reportHtml) zip.add('report.html',ArchiveFormat.reportHtml(recoveryReport));
      show('Скачивание восстановленного ZIP…');
      await saveZip(zip,`max-recovered-${saved.path}.zip`);
      show(`Копия скачана. Сообщений: ${chat.messages.length}; файлов без локальной копии: ${missing.length}.`);
      return true;
    } catch(error) {show(`Не удалось скачать копию: ${error.message}`,true);return false;}
    finally {recoveryBusy=false;start.disabled=running;recoveryControls(running);if(button) button.textContent='Скачать сохранённое';}
  }
  async function retryCopy(id, feedback, button) {
    if(retryingId===id) {stopped=true;currentAbort?.abort();feedback.textContent='Останавливаем докачку…';return false;}
    if(running || recoveryBusy) {feedback.textContent='Дождитесь завершения текущего экспорта или скачивания копии.';return false;}
    recoveryBusy=true;retryingId=id;stopped=false;start.disabled=true;recoveryControls(true);
    if(button) {button.textContent='Остановить докачку';button.disabled=false;}
    const show=text=>{feedback.textContent=text;};
    try {
      const saved=await durable.get(id);
      if(!saved?.chat?.messages) throw new Error('Сохранённая копия не найдена.');
      const maxFileMB=Number($('max-file-mb')?.value || defaults.maxFileMB),maxArchiveMB=Number($('max-archive-mb')?.value || defaults.maxArchiveMB);
      if(!Number.isInteger(maxFileMB) || maxFileMB<1 || maxFileMB>2000 || !Number.isInteger(maxArchiveMB) || maxArchiveMB<1 || maxArchiveMB>4000) throw new Error('Проверьте лимиты размера в настройках экспорта.');
      const files=await durable.files(id);
      const initialFileCount=files.length;
      const bytes=files.reduce((sum,file)=>sum+file.bytes.length+(file.originalBytes?.length || 0),0);
      const report={chats:[],errors:[],skippedMedia:[],mediaBytes:bytes};
      // Existing bytes stay in IndexedDB. Only missing URLs are requested and
      // new file paths cannot collide with earlier attempts.
      await downloadMedia({add(){}},saved.chat,saved.path,report,bytes,(done,total)=>show(`Докачка файлов: ${done} из ${total}.`),id,maxArchiveMB*1024*1024,maxFileMB*1024*1024,files,`retry-${Date.now()}-`);
      saved.settings={...saved.settings,maxFileMB,maxArchiveMB};
      saved.retryReport={...report,stopped,at:new Date().toISOString(),downloadedFiles:(await durable.files(id)).length-initialFileCount};
      await durable.put({...saved,state:'ready'});
      show(`${stopped?'Докачка остановлена. ':''}Докачано файлов: ${saved.retryReport.downloadedFiles}. Не загружено: ${report.skippedMedia.length}${report.skippedMedia.length?' ('+ArchiveFormat.mediaSummary(report.skippedMedia)+')':''}. Нажмите «Скачать сохранённое», чтобы получить новый ZIP.`);
      return true;
    } catch(error) {show(`Докачка не завершена: ${error.message}. Уже сохранённые файлы доступны в копии.`);return false;}
    finally {recoveryBusy=false;retryingId=null;start.disabled=running;recoveryControls(running);if(button) button.textContent='Докачать файлы';}
  }
  async function renderRecovery() {
    if(!durable) {if($('recovery-empty')) {$('recovery-empty').textContent='Хранилище копий недоступно в этом браузере.';$('recovery-empty').hidden=false;}return;}
    try {
      const saved=await durable.list(), container=$('recovery-list');
      const jobs=durable.group?durable.group(saved):saved.map(copy=>({id:copy.id,copies:[copy],messages:copy.messages,updatedAt:copy.updatedAt}));
      container.replaceChildren();if($('history-count')) $('history-count').textContent=String(jobs.length);if($('recovery-empty')) $('recovery-empty').hidden=!!saved.length;
      for(const job of jobs) {
        const task=document.createElement('details');task.className='history-job';
        const heading=document.createElement('summary');heading.textContent=`Экспорт ${new Date(job.updatedAt).toLocaleString('ru-RU')} · чатов: ${job.copies.length} · сообщений: ${job.messages}`;
        const jobId=document.createElement('small');jobId.textContent=`ID задачи: ${job.id}`;task.append(heading,jobId);container.append(task);
        for(const copy of job.copies) {
        const row=document.createElement('div');row.className='recovery-row';
        const info=document.createElement('div');info.className='recovery-info';
        const title=document.createElement('strong');title.textContent=copy.title;
        const detail=document.createElement('small');
        const state={history:'Чтение истории',media:'Обработка вложений',ready:'Подготовлено к сохранению'}[copy.state] || 'Копия';
        detail.textContent=`${copy.path?'Архив: '+copy.path+' · ':'ID копии: '+copy.id+' · '}Сообщений: ${copy.messages} · ${new Date(copy.updatedAt).toLocaleString('ru-RU')} · Последний сохранённый этап: ${state}`;
        info.append(title,detail);
        const actions=document.createElement('div');actions.className='actions';
        const download=document.createElement('button');download.className='secondary';download.textContent='Скачать сохранённое';download.disabled=running;
        const feedback=document.createElement('div');feedback.className='recovery-feedback';feedback.setAttribute('role','status');
        download.addEventListener('click',()=>recoverCopy(copy.id,feedback,download));
        const retry=document.createElement('button');retry.className='secondary';retry.textContent='Докачать файлы';retry.disabled=running;
        retry.addEventListener('click',()=>retryCopy(copy.id,feedback,retry));
        const remove=document.createElement('button');remove.className='text-button';remove.textContent='Удалить копию';remove.disabled=running;
        remove.addEventListener('click',async()=>{if(running || recoveryBusy) return;try{await durable.remove(copy.id);await renderRecovery();}catch(error){note(error.message,true);}});
        actions.append(download,retry,remove);row.append(info,actions,feedback);task.append(row);
      }
      }
    } catch(error) {if($('recovery-empty')) $('recovery-empty').hidden=true;note(`Сохранённые копии недоступны: ${error.message}`,true);}
  }
  async function init() {
    await renderRecovery();
    try {
      const saved = (await chrome.storage.local.get('settings')).settings || defaults;
      for (const key of ['format', 'split', 'destination', 'from', 'to', 'limit', 'maxFileMB', 'maxArchiveMB']) if (saved[key] != null && $(key)) $(key).value = saved[key];
      if($('max-file-mb')) $('max-file-mb').value=saved.maxFileMB ?? defaults.maxFileMB;
      if($('max-archive-mb')) $('max-archive-mb').value=saved.maxArchiveMB ?? defaults.maxArchiveMB;
      updateSizeControls();
      for (const [key, id] of [['anonymize','anonymize'],['participants','participants'],['media', 'media'], ['downloadMedia', 'download-media'], ['links', 'links'], ['reactions', 'reactions']]) if($(id)) $(id).checked = saved[key] ?? (key==='participants'?true:defaults[key]);
      for(const key of ['photo','video','voice','videoMessage','audio','sticker','gif','file']) if($('type-'+key)) $('type-'+key).checked=saved.mediaTypes?.[key] ?? (saved.media!==false);
      if($('download-mode')) $('download-mode').value=$('download-media').checked?'files':'links';
      globalThis.ArchiveCalendar?.refresh();updatePrivacy();updateDestination();
      connect();
      const current = await call('current');
      note(current.title ? `Открыт чат: ${current.title}` : 'Выберите чат в MAX.');
      if (quick) run(); else refresh();
    } catch (error) { note(error.message, true); start.disabled = true; }
  }
  document.querySelectorAll('input[name="scope"]').forEach(input => input.addEventListener('change', updateSelection));
  $('refresh').addEventListener('click', refresh);
  $('select-all').addEventListener('click', () => setChatSelection(true));
  $('select-none').addEventListener('click', () => setChatSelection(false));
  start.addEventListener('click', run);
  function updateSizeControls() {
    for(const name of ['file','archive']) if($('max-'+name+'-range') && $('max-'+name+'-mb')) $('max-'+name+'-range').value=$('max-'+name+'-mb').value;
  }
  for(const name of ['file','archive']) {
    $('max-'+name+'-range')?.addEventListener('input',()=>{$('max-'+name+'-mb').value=$('max-'+name+'-range').value;});
    $('max-'+name+'-mb')?.addEventListener('input',updateSizeControls);
  }
  $('split')?.addEventListener('change', updateDestination);
  $('format')?.addEventListener('change', updateDestination);
  $('destination')?.addEventListener('change',updateDestination);
  $('download-mode')?.addEventListener('change',syncDownloadMode);
  $('settings-tab')?.addEventListener('click',()=>showView('settings'));
  $('repair-history')?.addEventListener('click',async()=>{if(running || recoveryBusy)return;try{if(!durable)throw Error('Хранилище недоступно');await durable.repairCatalog();await renderRecovery();}catch(error){note(`Не удалось проверить копии: ${error.message}`,true);}});
  $('history-tab')?.addEventListener('click',()=>showView('history'));
  function stopExport() { stopped = true; currentAbort?.abort(); if(running) port?.postMessage({ type: 'cancel' }); note('Останавливаем после текущего шага…'); visibilityPrompt(false); }
  $('anonymize')?.addEventListener('change',updatePrivacy);
  cancel.addEventListener('click', stopExport);
  init();
})();
