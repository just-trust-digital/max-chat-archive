(() => {
  const CHAT_ROWS = '.aside .wrapper--withActions:has(.cell .title)';
  const MESSAGE_ROWS = '.openedChat .messageWrapper';
  const PHOTO_TILES = '[aria-label="Прикрепленные фото"] button.tile';
  const wait = ms => chrome.runtime.sendMessage ? chrome.runtime.sendMessage({type: 'max-archive-wait', ms}).then(result => { if (!result?.ok) throw new Error('Timer unavailable'); }).catch(() => new Promise(resolve => setTimeout(resolve, ms))) : new Promise(resolve => setTimeout(resolve, ms));
  let cancelled = false;
  const captureCancellations = new Set();

  async function waitForVisible(progress, title, count) {
    if (document.visibilityState !== 'hidden') return 0;
    const started = Date.now();
    progress({title, count, stage:'visibility'});
    try { await chrome.runtime.sendMessage?.({type:'max-archive-show'}); } catch { /* Embedded browsers may not implement activation. */ }
    for (let attempt=0; document.visibilityState === 'hidden' && attempt<480 && Date.now()-started<120000; attempt++) {
      if (cancelled) throw new Error('Остановлено пользователем.');
      await wait(250);
    }
    if (document.visibilityState === 'hidden') {
      const error = new Error('MAX остаётся скрытым. Покажите вкладку MAX в окне браузера и повторите экспорт.');
      error.code='MAX_HIDDEN'; throw error;
    }
    if (cancelled) throw new Error('Остановлено пользователем.');
    return Date.now()-started;
  }

  function titleOf(row) {
    return (row.querySelector('.title, [class*="title"]')?.textContent || row.getAttribute('aria-label') || row.innerText?.split('\n')[0] || '').trim();
  }
  function rowKey(row) {
    const route = row.querySelector('a[href]')?.getAttribute('href');
    return route || [titleOf(row), row.innerText?.trim().slice(0, 160)].join('|');
  }
  function scrollParent(element) {
    for (let current = element; current && current !== document.body; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (/(auto|scroll)/.test(style.overflowY) && current.scrollHeight > current.clientHeight + 2) return current;
    }
    return null;
  }
  function visibleRows() {
    return [...document.querySelectorAll(CHAT_ROWS)].filter(row => row.getClientRects().length);
  }
  function chatInfo(row) {
    return { key: rowKey(row), title: titleOf(row) || 'Чат без названия' };
  }
  async function showChatList() {
    if (visibleRows().length) return;
    const back = document.querySelector('.openedChat')?.querySelector('button[aria-label="Go back"], button[aria-label="Назад"]');
    if (!back) {
      if (document.querySelector('.openedChat')) throw new Error('Список чатов скрыт. Вернитесь к списку в MAX и повторите поиск.');
      return;
    }
    back.click();
    for (let attempt = 0; attempt < 120; attempt++) {
      if (cancelled) throw new Error('Остановлено пользователем.');
      await wait(100);
      if (visibleRows().length) return;
    }
    throw new Error('Список чатов не появился в MAX. Откройте раздел «Чаты» и повторите поиск.');
  }
  async function discover() {
    const previousTitle = !visibleRows().length && document.querySelector('.openedChat') ? openedTitle() : null;
    await showChatList();
    const list = document.querySelector('.aside');
    if (!list) throw new Error('Список чатов не найден. Откройте раздел «Чаты» в MAX.');
    const scroller = scrollParent(visibleRows()[0] || list) || list;
    const original = scroller.scrollTop;
    const found = new Map();
    let stable = 0, complete = false;
    const started = Date.now();
    try {
      scroller.scrollTop = 0;
      await wait(350);
      for (let round = 0; round < 2000 && Date.now() - started < 3 * 60 * 1000; round++) {
        if (cancelled) throw new Error('Остановлено пользователем.');
        const before = found.size;
        visibleRows().forEach(row => { const info = chatInfo(row); found.set(info.key, info); });
        const previousTop = scroller.scrollTop;
        scroller.scrollTop = Math.min(scroller.scrollHeight, previousTop + Math.max(300, scroller.clientHeight * 0.8));
        await wait(300);
        if (found.size === before && Math.abs(scroller.scrollTop - previousTop) < 2) stable++;
        else stable = 0;
        if (stable >= 4) { complete = true; break; }
      }
    } finally { scroller.scrollTop = original; }
    const chats = [...found.values()];
    if (previousTitle) {
      const matches = chats.filter(chat => comparableTitle(chat.title) === comparableTitle(previousTitle));
      if (matches.length !== 1) throw new Error('Поиск завершён. Откройте исходный чат в MAX перед экспортом открытой переписки.');
      await openChat(matches[0]);
    }
    return { chats, complete };
  }
  function openedTitle() {
    const root = document.querySelector('.openedChat');
    if (!root) return null;
    const title = root.querySelector('.header .title') || root.querySelector('header .title') || root.querySelector('.header [class*="title"]:not([class*="subtitle"]), header [class*="title"]:not([class*="subtitle"])');
    const raw = title?.textContent?.trim() || document.title.replace(/\s*[|—-]\s*MAX.*$/i, '').trim() || 'Открытый чат';
    return raw.replace(/\s+\d+\s+из\s+\d+\s+в\s+сети\s*$/i, '').trim();
  }
  function comparableTitle(title) {
    return (title || '').replace(/\s+\d+\s+из\s+\d+\s+в\s+сети\s*$/i, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
  }
  function selectedChatMatches(info, originalRow) {
    const rows = [...document.querySelectorAll(CHAT_ROWS)];
    // MAX unmounts the sidebar in its compact chat view.
    if (!rows.length) return true;
    const selected = rows.find(row => row.querySelector('.cell--selected'));
    return selected === originalRow || !!selected && comparableTitle(titleOf(selected)) === comparableTitle(info.title);
  }
  function activeChatGuard(info, originalRow) {
    const route = location.pathname;
    const expectedTitle = comparableTitle(info.title);
    return () => {
      if (!selectedChatMatches(info, originalRow) || comparableTitle(openedTitle()) !== expectedTitle || location.pathname !== route) {
        throw new Error(`Выбранный чат «${info.title}» больше не открыт в MAX. Экспорт остановлен без сохранения чужой переписки.`);
      }
    };
  }
  function currentChatGuard() {
    const title = openedTitle();
    const route = location.pathname;
    const selected = [...document.querySelectorAll(CHAT_ROWS)].find(row => row.querySelector('.cell--selected'));
    const selectedTitle = selected && comparableTitle(titleOf(selected));
    return () => {
      const rows = [...document.querySelectorAll(CHAT_ROWS)];
      const currentSelected = rows.find(row => row.querySelector('.cell--selected'));
      if (comparableTitle(openedTitle()) !== comparableTitle(title) || location.pathname !== route || (selected && (rows.length || !/^\/-?\d+$/.test(route)) && (!currentSelected || comparableTitle(titleOf(currentSelected)) !== selectedTitle))) {
        throw new Error('Открытый чат изменился во время экспорта. Экспорт остановлен без сохранения чужой переписки.');
      }
    };
  }
  function photoTiles(row) {
    return [...row.querySelectorAll(PHOTO_TILES)].filter(tile => !tile.querySelector('video, audio, source'));
  }
  function attachmentsOf(row) {
    const items = [];
    for (const element of row.querySelectorAll('a[href],img[src],video[src],audio[src],source[src],button[aria-label="Скачать"],button[aria-label="Download"]')) {
      if (element.closest?.('[class*="emoji"], [class*="Emoji"], [class*="reaction"], [class*="avatar"]')) continue;
      if (element.tagName.toLowerCase() === 'img' && element.closest?.(PHOTO_TILES)) continue;
      if (element.tagName.toLowerCase() === 'button') {
        const name = element.querySelector?.('.title, [class*="title"]')?.textContent?.trim() || element.textContent?.trim().slice(0, 100) || 'Вложение';
        items.push({ kind: 'file', url: null, downloadable: false, source: 'download-button', name });
        continue;
      }
      const raw = element.getAttribute('href') || element.getAttribute('src');
      if (!raw || raw.startsWith('data:') || raw.startsWith('blob:')) continue;
      let url;
      try { url = new URL(raw, location.href).href; } catch { continue; }
      const tag = element.tagName.toLowerCase();
      let kind = tag === 'a' ? 'file-or-link' : tag === 'source' ? element.closest?.('audio, video')?.tagName.toLowerCase() || tag : tag;
      if(element.closest?.('[class*="sticker"], [class*="Sticker"]')?.matches?.('[class*="sticker"], [class*="Sticker"]')) kind='sticker';
      if(element.closest?.('[class*="videoMessage"], [class*="VideoMessage"], [class*="videoNote"]')?.matches?.('[class*="videoMessage"], [class*="VideoMessage"], [class*="videoNote"]')) kind='video-message';
      const poster=element.getAttribute('poster') || element.closest?.('video')?.getAttribute?.('poster');
      let posterUrl;try {if(poster && /^https?:/.test(new URL(poster,location.href).href)) posterUrl=new URL(poster,location.href).href;} catch {}
      items.push({ kind, url, posterUrl, mimeType: element.getAttribute('type') || undefined, downloadable: tag !== 'a' || element.hasAttribute('download'), name: element.getAttribute('download') || element.getAttribute('alt') || element.textContent?.trim().slice(0, 100) || '' });
    }
    [...row.querySelectorAll('.attachAudio')].filter(element=>element.matches?.('.attachAudio')).forEach((_voice,index)=>items.push({kind:'voice',url:null,downloadable:false,source:'voice-tile',name:`Голосовое сообщение ${index+1}`}));
    photoTiles(row).forEach((_tile, index) => items.push({ kind: 'photo', url: null, downloadable: false, source: 'photo-tile', name: `photo-${index + 1}` }));
    return [...new Map(items.map((item, index) => [item.url || `button:${index}:${item.name}`, item])).values()];
  }
  function extract(row, dateLabel) {
    const message = row.querySelector('.message') || row;
    const textNode = message.querySelector('.bubbleContent') || message;
    const textParts = [...(textNode.querySelectorAll?.('.text') || [])].filter(element => !element.closest?.('.header, .meta, time, .reactions, .link, [class*="forward"]')).map(element => element.innerText?.trim() || element.textContent?.trim() || '').filter(Boolean);
    let body = textParts.join('\n');
    if (!body && textNode.cloneNode) {
      const copy = textNode.cloneNode(true);
      copy.querySelectorAll('.header, .meta, time, .reactions, .link, [class*="forward"], .attachAudio, [class*="emoji"], [class*="media"], button[aria-label="Скачать"]').forEach(element => element.remove());
      body = copy.innerText?.trim() || copy.textContent?.trim() || '';
    }
    if (!body && !textNode.cloneNode) body = textNode.innerText?.trim() || textNode.textContent?.trim() || '';
    const time = message.querySelector('time')?.getAttribute('datetime') || message.querySelector('time, .meta--text, .bubbleContent > .meta')?.textContent?.trim() || message.querySelector('[class*="meta"]')?.textContent?.trim() || '';
    const authorElement = row.querySelector('.bubbleContent > .header .name') || row.querySelector('.bubbleContent > .header > button.header') || row.querySelector('button.header, .bubbleContent .header, [class*="sender"], [class*="author"]');
    const authorName = authorElement?.querySelector?.('.name') || authorElement;
    const author = authorName?.innerText?.trim() || authorName?.textContent?.trim() || '';
    const reactions = [...row.querySelectorAll('[class*="reactions"] [class*="reaction"]')].map(el => el.textContent.trim()).filter(Boolean);
    const attachments = attachmentsOf(row);
    const mark=row.querySelector('.link .mark');
    const isForwarded=mark && /Переслано|Forwarded/i.test(mark.querySelector('.label')?.textContent || '');
    const forwarded = row.querySelector('[class*="forward"]') || (isForwarded ? mark : null);
    const forwardedFrom = forwarded?.querySelector('.name, .author')?.textContent?.trim() || '';
    const reply = !isForwarded ? mark : null;
    const replyTo = reply ? {author:reply.querySelector('.author .name')?.textContent?.trim() || '',text:reply.querySelector(':scope > .text')?.textContent?.trim() || ''} : undefined;
    return { dateLabel, time, author, forwardedFrom, replyTo, direction: row.classList.contains('messageWrapper--isOut') ? 'out' : 'in', text: body, reactions, attachments };
  }
  function historyReader(root) {
    if (typeof MutationObserver === 'undefined') return { read: snapshot, close() {} };
    const cache = new WeakMap();
    const invalidate = records => {
      for (const record of records) {
        const node = record.target;
        const row = (node.parentElement && node.nodeType !== 1 ? node.parentElement : node).closest?.('.messageWrapper');
        if (row) cache.delete(row);
        // Detached rows can be recycled with different contents.
        for (const removed of record.removedNodes) {
          cache.delete(removed);
          for (const child of removed.querySelectorAll?.('.messageWrapper') || []) cache.delete(child);
        }
      }
    };
    const observer = new MutationObserver(invalidate);
    observer.observe(root, { subtree:true, attributes:true, characterData:true, childList:true });
    return {
      read() {
        invalidate(observer.takeRecords());
        return snapshot(root === document.querySelector('.openedChat') ? cache : null);
      },
      close() { observer.disconnect(); }
    };
  }
  function snapshot(cache) {
    // Read separators in DOM order even when MAX puts them outside the row's .item.
    const nodes = document.querySelectorAll(`${MESSAGE_ROWS}, .openedChat .capsuleSeparator, .openedChat .dateSeparator`);
    const rows = [];
    let dateLabel = '', lastAuthor = '', lastDirection = '';
    for (const row of nodes) {
      if (row.classList.contains('capsuleSeparator') || row.classList.contains('dateSeparator')) {
        if (row.closest('.messageWrapper, .stickyDateOverlay')) continue;
        const label = (row.querySelector?.('.capsule, .date') || row).textContent.trim();
        if (ArchiveFormat.dateOf({dateLabel: label})) dateLabel = label;
        continue;
      }
      let raw = cache?.get(row);
      if (!raw) {
        raw = extract(row, dateLabel);
        cache?.set(row, raw);
      }
      // Separator and author context can change when a page is prepended.
      const value = cache ? { ...raw, dateLabel } : raw;
      const exact = ArchiveFormat.dateOf({time: value.time});
      if (exact) {
        if (ArchiveFormat.dateOf({dateLabel}) !== exact) dateLabel = exact;
        value.dateLabel = dateLabel;
      }
      if(row.classList.contains('messageWrapper--control') || value.direction!==lastDirection || row.classList.contains('messageWrapper--first')) lastAuthor='';
      if(value.author) lastAuthor=value.author;
      else if(value.direction==='in') value.author=lastAuthor;
      lastDirection=value.direction;
      rows.push(value);
    }
    return rows;
  }
  function signature(item) {
    return JSON.stringify([item.time, item.direction, item.text?.replace(/\s+/g, ' ').trim(), item.attachments.map(a => [a.kind, a.source?.startsWith('download-button') ? 'download-button' : a.name])]);
  }
  function captureButton(button, mode = 'file', maxFileMB = 100) {
    return new Promise(resolve => {
      const marker = 'max-archive-download-capture';
      const nonce = crypto.randomUUID();
      let ready = false, settled = false;
      const cancelCapture = () => finish(null);
      captureCancellations.add(cancelCapture);
      const timer = setTimeout(() => finish(null), 15000);
      const readyTimer = setTimeout(() => { if (!ready) finish(null); }, 800);
      function finish(value) {
        if (settled) return;
        settled = true;
        captureCancellations.delete(cancelCapture);
        clearTimeout(timer); clearTimeout(readyTimer);
        window.removeEventListener('message', onMessage);
        window.postMessage({ marker, type: 'cancel', nonce }, location.origin);
        resolve(value);
      }
      function onMessage(event) {
        if (event.source !== window || event.origin !== location.origin || event.data?.marker !== marker || event.data.nonce !== nonce) return;
        if (event.data.type === 'ready') {
          ready = true;
          try { button.click(); } catch { finish(null); }
        }
        if (event.data.type === 'captured') {
          const inline=mode==='voice' && /^data:audio\//i.test(event.data.href || '');
          finish({url:inline?`inline-voice:${nonce}`:event.data.href,inlineData:inline?event.data.href:undefined,name:event.data.name});
        }
      }
      window.addEventListener('message', onMessage);
      window.postMessage({ marker, type: 'arm', nonce, mode, maxBytes:maxFileMB*1024*1024 }, location.origin);
    });
  }
  async function capturePhoto(tile, assertActive, progress = () => {}) {
    if (document.querySelector('dialog[open]')) return {error: 'viewer_already_open'};
    let viewer = null;
    try {
      assertActive();
      await waitForVisible(progress, openedTitle(), 0);
      tile.scrollIntoView?.({block: 'center', inline: 'nearest', behavior: 'instant'});
      await wait(250); if (cancelled) return null; assertActive();
      tile.click();
      for (let attempt = 0; attempt < 120; attempt++) {
        if (cancelled) return null;
        if (document.visibilityState === 'hidden') await waitForVisible(progress, 'MAX', 0);
        await wait(100); assertActive();
        viewer = document.querySelector('dialog[open]');
        const video = viewer?.querySelector('video');
        const videoUrl = video?.currentSrc || video?.getAttribute?.('src') || video?.querySelector?.('source[src]')?.getAttribute('src');
        if (videoUrl && /^https?:\/\//i.test(videoUrl)) return {kind: 'video', url: videoUrl, posterUrl:video.getAttribute?.('poster') || undefined, quality: 'viewer'};
        const candidates = viewer ? [...viewer.querySelectorAll('img[src]')].filter(img => !img.closest('[class*="avatar"]')).map(image => ({image, url: [image.currentSrc, image.getAttribute?.('src')].find(url => /^https?:\/\//i.test(url || ''))})).filter(item => item.url) : [];
        const candidate = candidates.sort((a,b) => (b.image.naturalWidth || 0) - (a.image.naturalWidth || 0))[0];
        if (!candidate) continue;
        const image = candidate.image;
        return { url: candidate.url, quality: 'viewer', width: image.naturalWidth || null, height: image.naturalHeight || null };
      }
      const images = viewer ? [...viewer.querySelectorAll('img[src]')] : [];
      return {error: viewer ? 'viewer_image_unavailable' : 'viewer_not_opened', diagnostics:{imageCount:images.length, sources:images.map(image => ({srcScheme:(image.getAttribute?.('src') || '').split(':')[0], currentScheme:(image.currentSrc || '').split(':')[0], avatar:!!image.closest('[class*="avatar"]')}))}};
    } finally {
      const close = viewer?.querySelector('button[aria-label="Close"], button[aria-label="Закрыть"]');
      if (close) { close.click(); await wait(50); }
    }
  }
  async function captureVisibleUrls(items, options, cache, progress, title, assertActive = () => {}, onRow = async () => {}) {
    if (!options.downloadMedia || !options.media || typeof window === 'undefined') return items;
    cache.rowIds ||= new WeakMap();
    cache.nextRowId ||= 0;
    async function resolveFile(key, name, capture) {
      const started = Date.now();
      const update = () => progress({ title, count: items.length, stage: document.visibilityState === 'hidden' ? 'visibility' : 'resolving', fileCount: cache.size, fileName: name, fileElapsed: Math.floor((Date.now() - started) / 1000) });
      update();
      const timer = setInterval(update, 1000);
      try { cache.set(key, await capture()); }
      finally { clearInterval(timer); update(); }
    }
    const rows = [...document.querySelectorAll(MESSAGE_ROWS)];
    for (let index = 0; index < rows.length; index++) {
      if (!items[index]?.attachments.length) continue;
      await waitForVisible(progress, title, items.length);
      rows[index].scrollIntoView?.({block: 'center', inline: 'nearest', behavior: 'instant'});
      await wait(300); assertActive();
      // MAX can replace a placeholder tile with video/source only after it is
      // visible. Refresh the media inventory before capturing its addresses.
      const hydrated = attachmentsOf(rows[index]);
      if (hydrated.length) items[index].attachments = hydrated.filter(item=>typeof ArchiveFormat==='undefined' || ArchiveFormat.selected(item,options));
      const buttons = [...rows[index].querySelectorAll('button[aria-label="Скачать"], button[aria-label="Download"]')];
      const files = items[index]?.attachments.filter(attachment => attachment.source === 'download-button') || [];
      if (!cache.rowIds.has(rows[index])) cache.rowIds.set(rows[index], ++cache.nextRowId);
      const messageKey = items[index]._captureKey || `row:${cache.rowIds.get(rows[index])}`;
      for (let fileIndex = 0; fileIndex < Math.min(buttons.length, files.length); fileIndex++) {
        if (cancelled) return items;
        const key = `${messageKey}:${fileIndex}`;
        if (!cache.has(key)) {
          await resolveFile(key, files[fileIndex].name, () => captureButton(buttons[fileIndex]));
        }
        const captured = cache.get(key);
        if (captured?.url && /^https:\/\//i.test(captured.url)) {
          files[fileIndex].url = captured.url;
          files[fileIndex].downloadable = true;
          files[fileIndex].source = 'download-button-url';
          if (captured.name) files[fileIndex].name = captured.name;
        }
      }
      const tiles = photoTiles(rows[index]);
      const photos = items[index]?.attachments.filter(attachment => attachment.source === 'photo-tile') || [];
      for (let photoIndex = 0; photoIndex < Math.min(tiles.length, photos.length); photoIndex++) {
        if (cancelled) return items;
        assertActive();
        const key = `${messageKey}:photo:${photoIndex}`;
        if (!cache.has(key)) {
          await resolveFile(key, photos[photoIndex].name, () => capturePhoto(tiles[photoIndex], assertActive, progress));
        }
        const captured = cache.get(key);
        if (captured?.url) Object.assign(photos[photoIndex], captured, { downloadable: true, source: 'photo-viewer', name: captured.name || photos[photoIndex].name });
        else { photos[photoIndex].resolutionError = captured?.error || 'photo_url_unavailable'; if(captured?.diagnostics) photos[photoIndex].resolutionDiagnostics=captured.diagnostics; }
      }
      const voiceButtons=[...rows[index].querySelectorAll('.attachAudio .buttonWrapper button')];
      const voices=items[index].attachments.filter(item=>item.source==='voice-tile');
      for(let voiceIndex=0;voiceIndex<Math.min(voices.length,voiceButtons.length);voiceIndex++) {
        assertActive(); const key=`${messageKey}:voice:${voiceIndex}`;
        if(!cache.has(key)) await resolveFile(key,voices[voiceIndex].name,()=>captureButton(voiceButtons[voiceIndex],'voice',options.maxFileMB ?? 100));
        const captured=cache.get(key);
        if(captured?.url) Object.assign(voices[voiceIndex],{url:captured.url,inlineData:captured.inlineData,downloadable:true,source:'voice-url'});
        else voices[voiceIndex].resolutionError='voice_url_unavailable';
      }
      await onRow(index,items[index]);
    }
    return items;
  }
  function carryDates(items) {
    let date = '';
    for (const item of items) {
      if (item.dateLabel) date = item.dateLabel;
      else item.dateLabel = date;
    }
    return items;
  }
  function mergeOlder(current, older) {
    if (!current.length) return { items: older, gap: false };
    if (!older.length) return { items: current, gap: false };
    const a = older.map(signature), b = current.slice(0, older.length).map(signature);
    // Each equal pair contributes to exactly one candidate alignment.
    const positions = new Map();
    for (let j = 0; j < b.length; j++) {
      if (!positions.has(b[j])) positions.set(b[j], []);
      positions.get(b[j]).push(j);
    }
    const counts = new Uint32Array(a.length);
    for (let i = 0; i < a.length; i++) {
      const indices = positions.get(a[i]);
      if (!indices) continue;
      for (const j of indices) {
        if (j > i) break;
        counts[i - j]++;
      }
    }
    let best = null;
    for (let offset = 0; offset > -older.length; offset--) {
      const first = -offset;
      const overlap = Math.min(older.length - first, current.length);
      if (overlap < Math.min(3, older.length, current.length)) continue;
      const matches = counts[first];
      if (matches / overlap < 0.7 || matches < Math.min(3, overlap)) continue;
      if (!best || matches > best.matches || matches === best.matches && overlap > best.overlap) best = { offset, overlap, matches };
    }
    if (!best) return { items: current, gap: true };
    const prefix = older.slice(0, -best.offset);
    for (let index = -best.offset; index < older.length; index++) {
      const existing = current[index + best.offset];
      if (existing && !existing.dateLabel && older[index].dateLabel) existing.dateLabel = older[index].dateLabel;
      if (existing && !existing.author && older[index].author) existing.author=older[index].author;
    }
    return { items: carryDates(prefix.concat(current)), gap: false };
  }
  function historyScroller() {
    const first = document.querySelector('.openedChat')?.querySelector('.messageWrapper');
    return first && scrollParent(first);
  }
  function historyLoading() {
    const root = document.querySelector('.openedChat');
    return [...(root?.querySelectorAll?.('.loader, [role="progressbar"]') || [])].some(element => !element.closest?.('.messageWrapper, dialog') && element.getClientRects?.().length && getComputedStyle(element).display !== 'none');
  }
  function scrollHistoryUp(scroller) {
    const distance = Math.max(300, scroller.clientHeight * 0.75);
    // Cross MAX's loading edge immediately, like Home, rather than spending
    // dozens of timer ticks traversing already mounted messages.
    if (scroller.scrollTop > 0) scroller.scrollTop = 0;
    else scroller.scrollTop -= distance; // Reversed panes can use negative coordinates.
    scroller.dispatchEvent?.(new Event('scroll', { bubbles: true }));
  }
  async function loadOlderPage(scroller) {
    const first = scroller.querySelector?.('.messageWrapper');
    scrollHistoryUp(scroller);
    if (!first) return wait(450);
    const started = Date.now();
    await wait(100);
    const head = scroller.querySelector('.messageWrapper');
    // Only shorten the wait for an actual prepend with a stable overlap.
    // Recycled panes, loading indicators and incomplete rows keep the full delay.
    if (head && head !== first && scroller.contains(first) && !historyLoading()) {
      await wait(80);
      if (scroller.isConnected && scroller.contains(first) &&
          scroller.querySelector('.messageWrapper') === head &&
          head.querySelector('time, .meta--text, .bubbleContent > .meta')?.textContent?.trim() &&
          head.querySelector('.bubbleContent') && !historyLoading()) return;
    }
    const remaining = 450 - (Date.now() - started);
    if (remaining > 0) await wait(remaining);
  }
  async function resolveHistoryAttachments(messages, options, progress, title, assertActive, checkpoint = async () => {}) {
    const mediaKey = item => JSON.stringify([item.dateLabel, item.time, item.direction, item.text?.replace(/\s+/g, ' ').trim()]);
    const targets = new Map();
    if (!options.media || !options.downloadMedia) return { neededMessages: 0, unresolvedMessages: 0, scrollAttempts: 0 };
    for (const message of messages) {
      if ((options.from || options.to) && !ArchiveFormat.inPeriod(message, options)) continue;
      if(typeof ArchiveFormat!=='undefined') message.attachments=message.attachments.filter(item=>ArchiveFormat.selected(item,options));
      if (!message.attachments.some(item => ['download-button','photo-tile','voice-tile'].includes(item.source))) continue;
      const key = mediaKey(message);
      if (!targets.has(key)) targets.set(key, []);
      targets.get(key).push(message);
    }
    const neededMessages = targets.size, cache = new Map();
    const fileTotal = [...targets.values()].flat().reduce((sum, copy) => sum + copy.attachments.filter(item => ['download-button','photo-tile','voice-tile'].includes(item.source)).length, 0);
    const captureIds = new Map(messages.map((item,index) => [item, `message:${index}`]));
    let scrollAttempts = 0, stable = 0;
    if (!targets.size || cancelled) return { neededMessages, unresolvedMessages: targets.size, scrollAttempts };
    progress({ title, count: messages.length, stage: 'resolving', fileCount: 0, fileTotal });
    let scroller = historyScroller();
    if (scroller) { scroller.scrollTop = scroller.scrollHeight; await wait(500); }
    const started = Date.now();
    for (let round = 0; round < 5000 && Date.now() - started < 10 * 60 * 1000; round++) {
      if (cancelled) break;
      assertActive();
      const visible = snapshot();
      const keys = visible.map(mediaKey);
      // Keep row indexes aligned while resolving only files included by the history limit.
      const occurrences = new Map();
      const wanted = visible.map((item, index) => {
        const key = keys[index], occurrence = occurrences.get(key) || 0;
        occurrences.set(key, occurrence + 1);
        const copy = targets.get(key)?.[occurrence];
        return copy ? {...item, _captureKey:captureIds.get(copy)} : {...item, attachments:[]};
      });
      const before = targets.size;
      let savedAt=Date.now();
      await captureVisibleUrls(wanted, options, cache, value => progress({ ...value, count: messages.length, fileTotal: Math.max(fileTotal, cache.size) }), title, assertActive, async (itemIndex,item) => {
        const copies=targets.get(keys[itemIndex]);
        if(!copies || !item._captureKey) return;
        const copy=copies.shift();
        copy.attachments=item.attachments.map(attachment=>({...attachment}));
        if(!copies.length) targets.delete(keys[itemIndex]);
        if(Date.now()-savedAt>=5000) {await checkpoint();savedAt=Date.now();}
      });
      assertActive();
      await checkpoint();
      if (!targets.size || cancelled) break;
      scroller = historyScroller();
      if (!scroller) break;
      const previousTop = scroller.scrollTop;
      scrollHistoryUp(scroller);
      await wait(450);
      scrollAttempts++;
      const live = historyScroller();
      if (live === scroller && Math.abs(live.scrollTop - previousTop) < 2 && targets.size === before) stable++;
      else stable = 0;
      if (stable >= 12) break;
    }
    const failedFiles = messages.filter(item => (!options.from && !options.to) || ArchiveFormat.inPeriod(item, options)).flatMap(item => item.attachments).filter(item => item.source === 'photo-tile' || item.source === 'download-button').length;
    return { neededMessages, unresolvedMessages: targets.size, failedFiles, scrollAttempts };
  }
  async function socketExport(options, progress, assertActive, title) {
    const path = location.pathname;
    const start = options.from ? new Date(options.from+'T00:00:00').getTime() : 0;
    const end = options.to ? new Date(options.to+'T23:59:59.999').getTime() : Date.now();
    const began=Date.now();
    const {port1,port2} = new MessageChannel();
    const messages=[];
    let timer, poll;
    try {
      return await new Promise((resolve,reject)=>{
        const check=()=>{
          assertActive();
          if (cancelled || path!==location.pathname) throw Error('changed');
        };
        const reset=ms=>{
          clearTimeout(timer);
          timer=setTimeout(()=>reject(Error('timeout')),ms);
        };
        poll=setInterval(()=>{try { check(); } catch(e) { reject(e); }},300);
        reset(12000);
        port1.onmessage=({data})=>{
          try {
            check();
            reset(15000);
            if (data.type==='alive') return;
            if (data.type==='progress') {
              progress({title,count:data.count,stage:'history',limit:options.limit});
            } else if (data.type==='batch') {
              if (!Array.isArray(data.items) || messages.length+data.items.length>options.limit) throw Error('count');
              for (const item of data.items) {
                if (!ArchiveFormat.dateOf(item) || !ArchiveFormat.inPeriod(item,options) ||
                    !Array.isArray(item.attachments) || typeof item.text!=='string') throw Error('shape');
                for (const a of item.attachments) {
                  const missing=a.source==='socket-unavailable' && a.url===null && a.downloadable===false;
                  if (a.inlineData || a.localPath || a.posterPath || a.posterUrl || !missing && !/^https?:\/\//i.test(a.url)) throw Error('media');
                }
                messages.push(item);
              }
            } else if (data.type==='done' && data.count===messages.length && data.count>0) {
              const reason=data.reason==='crossed_start'?'period_start':data.reason;
              if (!['top','period_start','message_limit'].includes(reason)) throw Error('boundary');
              const group={};
              if(options.participants && !options.anonymize && data.group && Array.isArray(data.group.participants)) {
                group.participants=data.group.participants.map(p=>({name:String(p.name),role:String(p.role),self:p.self===true}));
                group.participantsStatus=['complete','partial'].includes(data.group.participantsStatus)?data.group.participantsStatus:'unavailable';
              }
              resolve({...group,title,messages,complete:reason==='top',reason,gaps:0,
                history:{method:'websocket',warnings:data.warnings,pages:data.pages,scrollAttempts:0,elapsedMs:Date.now()-began}});
            } else reject(Error(data.reason || 'unavailable'));
          } catch(e) { reject(e); }
        };
        const {limit,links,media,mediaTypes,anonymize,reactions}=options;
        window.postMessage({type:'max-archive-read-history-v1',path,
          options:{start,end,limit,links,media,mediaTypes,anonymize,reactions,participants:options.participants}},location.origin,[port2]);
      });
    } finally {
      clearInterval(poll);
      clearTimeout(timer);
      port1.postMessage('stop');
      port1.close();
    }
  }
  async function exportOpen(options, progress, assertActive = () => {}, checkpoint = async () => {}) {
    assertActive();
    const root = document.querySelector('.openedChat');
    if (!root) throw new Error('Открытый чат не найден. Выберите переписку в MAX.');
    const title = openedTitle();
    const initialVisibilityWait = await waitForVisible(progress, title, 0);
    let fallback;
    if (globalThis.location?.origin==='https://web.max.ru' && /^\/-?\d+$/.test(location.pathname) &&
        typeof MessageChannel!=='undefined' && typeof ArchiveFormat!=='undefined') {
      let fast;
      try { fast=await socketExport(options,progress,assertActive,title); }
      catch(e) {
        assertActive();
        if (cancelled) throw Error('Остановлено пользователем.');
        fallback=['timeout','boundary','connection','decode','unsupported_attachment','media_url','media','shape'].includes(e.message)
          ? e.message : 'unavailable';
      }
      if (fast) {
        assertActive();
        await checkpoint({...fast,complete:false,reason:'checkpoint'});
        progress({title,count:fast.messages.length,stage:'history-ready',reason:fast.reason});
        return fast;
      }
    }
    let scroller = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      scroller = historyScroller();
      if (scroller || cancelled) break;
      progress({ title, count: document.querySelectorAll(MESSAGE_ROWS).length, stage: 'waiting' });
      await wait(150);
      assertActive();
    }
    if (scroller) { scroller.scrollTop = scroller.scrollHeight; await wait(500); }
    assertActive();
    const reader = historyReader(root);
    try {
      const result=await collectHistory(reader, scroller, title, initialVisibilityWait, options, progress, assertActive, checkpoint);
      result.history.method='scroll';
      if (fallback) result.history.fallback=fallback;
      return result;
    } finally { reader.close(); }
  }
  async function collectHistory(reader, scroller, title, initialVisibilityWait, options, progress, assertActive, checkpoint) {
    let messages = reader.read();
    const initialCount = messages.length;
    const history = { initialMessages: initialCount, scrollAttempts: 0, paneReplacements: 0, restarts: 0, visibilityWaitMs: initialVisibilityWait, pacing: chrome.runtime.sendMessage ? 'extension-worker' : 'page-timer', lastSteps: [] };
    let gaps = 0, stable = 0, reason = 'top', reachedTop = false;
    let checkpointAt=Date.now(), checkpointCount=messages.length;
    const saveHistory = () => checkpoint({title,messages:messages.slice(-options.limit),complete:false,reason:'checkpoint',gaps,history});
    await saveHistory();
    let movedTowardHistory = false;
    if (!scroller) {
      if (messages.length > options.limit) messages = messages.slice(-options.limit);
      progress({ title, count: messages.length, stage: 'history-ready', reason: 'scroll_container_not_found' });
      await saveHistory();
      history.mediaResolution = await resolveHistoryAttachments(messages, options, progress, title, assertActive, saveHistory);
      return { title, messages, complete: false, reason: 'scroll_container_not_found', gaps, history };
    }
    const started = Date.now();
    let visibilityPausedMs = 0;
    for (let round = 0; round < 5000; round++) {
      if (cancelled) { reason = 'cancelled'; break; }
      const paused = await waitForVisible(progress, title, messages.length);
      visibilityPausedMs += paused; history.visibilityWaitMs += paused;
      assertActive();
      if (options.from && messages.length) {
        const firstDay = ArchiveFormat.dateOf(messages[0]);
        if (firstDay && firstDay < options.from) { reason = 'period_start'; break; }
      }
      if (messages.length >= options.limit) { reason = 'message_limit'; break; }
      if (Date.now() - started - visibilityPausedMs > 10 * 60 * 1000) { reason = 'timeout'; break; }
      const liveScroller = historyScroller();
      if (!liveScroller) { reason = 'scroll_container_not_found'; break; }
      let replaced = liveScroller !== scroller;
      if (replaced) history.paneReplacements++;
      scroller = liveScroller;
      const previousTop = scroller.scrollTop;
      const connected = scroller.isConnected !== false;
      const waitStarted = Date.now();
      await loadOlderPage(scroller);
      if (document.visibilityState === 'hidden') { stable=0; continue; }
      assertActive();
      const afterScroller = historyScroller();
      if (!afterScroller) { reason = 'scroll_container_not_found'; break; }
      if (afterScroller !== scroller) { history.paneReplacements++; replaced = true; scroller = afterScroller; }
      const moved = Math.abs(scroller.scrollTop - previousTop) >= 2;
      if (moved) movedTowardHistory = true;
      const before = messages.length;
      const current = reader.read();
      const loading = historyLoading();
      const merged = mergeOlder(messages, current);
      messages = merged.items;
      if (merged.gap) gaps++;
      history.scrollAttempts++;
      history.lastSteps.push({ beforeTop: previousTop, afterTop: scroller.scrollTop, height: scroller.scrollHeight, viewport: scroller.clientHeight, mounted: current.length, collected: messages.length, replaced, connected, loading, waitMs: Date.now() - waitStarted, visibility: document.visibilityState || 'unknown' });
      if (history.lastSteps.length > 20) history.lastSteps.shift();
      progress({ title, count: messages.length, round, stage: 'history', limit: options.limit });
      if (messages.length!==checkpointCount && (Date.now()-checkpointAt>=5000 || messages.length-checkpointCount>=500)) {await saveHistory();checkpointAt=Date.now();checkpointCount=messages.length;}
      if (messages.length === before && !moved && !replaced && !loading) stable++;
      else stable = 0;
      if (stable >= 4 && messages.length === initialCount && history.restarts === 0) {
        // A freshly opened chat can bind its history loader after the first
        // scroll has reached the edge. Cross it again after initialization.
        history.restarts++;
        progress({ title, count: messages.length, stage: 'waiting' });
        scroller.scrollTop = scroller.scrollHeight;
        await wait(750);
        stable = 0;
        continue;
      }
      if (stable >= 12) {
        if (movedTowardHistory && messages.length > initialCount) reachedTop = true;
        else reason = movedTowardHistory ? 'history_not_expanded' : 'scroll_stalled';
        break;
      }
    }
    if (!reachedTop && reason === 'top') reason = 'scroll_limit';
    history.elapsedMs = Date.now() - started;
    if (messages.length > options.limit) messages = messages.slice(-options.limit);
    assertActive();
    progress({ title, count: messages.length, stage: 'history-ready', reason });
    await saveHistory();
    history.mediaResolution = await resolveHistoryAttachments(messages, options, progress, title, assertActive, saveHistory);
    assertActive();
    return { title, messages, complete: reachedTop && gaps === 0 && messages.length < options.limit, reason: gaps ? 'possible_gaps' : reason, gaps, history };
  }
  async function openChat(info, progress = () => {}) {
    await showChatList();
    const list = document.querySelector('.aside');
    if (!list) throw new Error('Список чатов исчез из MAX.');
    const scroller = scrollParent(visibleRows()[0] || list) || list;
    scroller.scrollTop = 0;
    await wait(200);
    for (let round = 0; round < 2000; round++) {
      if (cancelled) throw new Error('Остановлено пользователем.');
      const row = visibleRows().find(row => rowKey(row) === info.key);
      if (row) {
        const cell = row.querySelector('.cell');
        if (!cell) throw new Error(`Строка чата «${info.title}» изменилась в MAX. Обновите список.`);
        progress({ title: info.title, count: 0, stage: 'opening' });
        cell.click();
        for (let attempt = 0; attempt < 120; attempt++) {
          if (cancelled) throw new Error('Остановлено пользователем.');
          await wait(200);
          const root = document.querySelector('.openedChat');
          if (selectedChatMatches(info, row) && comparableTitle(openedTitle()) === comparableTitle(info.title) && root?.querySelector('.messageWrapper, .emptyHistory')) {
            await wait(300);
            const assertActive = activeChatGuard(info, row);
            assertActive();
            return assertActive;
          }
        }
        throw new Error(`Чат «${info.title}» не открылся.`);
      }
      const previous = scroller.scrollTop;
      scroller.scrollTop += Math.max(300, scroller.clientHeight * 0.8);
      await wait(250);
      if (Math.abs(scroller.scrollTop - previous) < 2) break;
    }
    throw new Error(`Чат «${info.title}» не найден в текущем списке.`);
  }

  // Read only a labelled phone field in the newly opened profile, never chat text.
  async function collectContact(options, assertActive) {
    if(options.anonymize) return null;
    const backSelector='button[aria-label="Go back"], button[aria-label="Назад"]';
    const opener=document.querySelector('.openedChat button[aria-label^="Open "][aria-label$="profile"], .openedChat button[aria-label*="профиль"]');
    if(!opener) return null;
    const previous=new Set(document.querySelectorAll(backSelector));
    const name=openedTitle();
    let back;
    try {
      assertActive();opener.click();
      for(let attempt=0;attempt<20;attempt++) {
        await wait(150);assertActive();
        back=[...document.querySelectorAll(backSelector)].find(node=>!previous.has(node));
        if(!back) continue;
        let panel=back.parentElement;
        while(panel && panel!==document.body && !panel.matches?.('.openedChat')) {
          // Group member lists are not the interlocutor's profile.
          if([...panel.querySelectorAll('button')].some(node=>/^(Members|Участники)$/.test(node.textContent.trim()))) return null;
          for(const label of panel.querySelectorAll('*')) {
            if(!/^(?:Телефон|Номер телефона|Phone|Phone number)$/i.test(label.textContent.trim())) continue;
            const field=label.closest?.('.cell') || label.parentElement;
            const text=field?.innerText || field?.textContent || '';
            const phone=text.match(/(?:\+\d|\d)[\d ()\-\u00a0]{5,}\d/)?.[0]?.trim();
            if(phone && phone.replace(/\D/g,'').length>=7 && phone.replace(/\D/g,'').length<=15) return {name,phone};
          }
          panel=panel.parentElement;
        }
      }
      return null;
    } finally {
      back ||= [...document.querySelectorAll(backSelector)].find(node=>!previous.has(node));
      if(back) {back.click();await wait(150);}
    }
  }
  async function collectParticipants(options, progress, assertActive) {
    if(!options.participants || options.anonymize) return {participants:[],participantsStatus:'excluded'};
    const backSelector='button[aria-label="Go back"], button[aria-label="Назад"]';
    const oldBack=new Set(document.querySelectorAll(backSelector));
    const opener=document.querySelector('.openedChat button[aria-label^="Open "][aria-label$="profile"], .openedChat button[aria-label*="профиль"]');
    if(!opener) return {participants:[],participantsStatus:'unavailable'};
    const expectedText=opener.textContent || '';
    const expected=Number(expectedText.match(/(?:of|из)\s+(\d+)/i)?.[1]) || null;
    let opened=false;
    try {
      assertActive();progress({title:openedTitle(),count:0,stage:'participants'});
      opener.click();opened=true;
      let tab;
      for(let attempt=0;attempt<20;attempt++) {
        await wait(150);assertActive();
        tab=[...document.querySelectorAll('button')].find(button=>!button.closest?.('.aside, .messageWrapper, [hidden]') && /^(Members|Участники)$/.test(button.textContent.trim()));
        if(tab) break;
      }
      if(!tab) return {participants:[],participantsStatus:'unavailable'};
      const previous = new Set(document.querySelectorAll('button.cell'));
      const unavailable = {participants:[],participantsStatus:'unavailable'};
      const members = panel => [...panel.querySelectorAll('button.cell')].filter(cell =>
        !previous.has(cell) && !cell.closest?.('.aside, .messageWrapper, .wrapper--withActions, [hidden], [aria-hidden="true"]') &&
        cell.querySelector('.title .name') && (!cell.getClientRects || cell.getClientRects().length));
      tab.click();
      let panel;
      for(let attempt=0;attempt<20 && !cancelled && !panel;attempt++) {
        await wait(150);assertActive();
        for(let node=tab.parentElement;node && node!==document.body;node=node.parentElement) {
          if(node.matches?.('.aside, .openedChat, main, #app') || node.querySelector?.('.aside, .openedChat, .wrapper--withActions')) break;
          if(members(node).length) {panel=node;break;}
        }
      }
      if(!panel) return unavailable;
      const found=new Map();let stable=0;
      for(let round=0;round<200 && !cancelled;round++) {
        await waitForVisible(progress,openedTitle(),0);assertActive();
        const before=found.size;
        const cells=members(panel);
        for(const cell of cells) {
          const name=cell.querySelector('.title .name')?.textContent?.trim();
          if(!name) continue;
          const role=cell.querySelector('.indicator .detail')?.textContent?.trim() || '';
          const own=/\(you\)|вы|владелец.*вы/i.test(role);
          found.set(name,{name,role,self:own});
        }
        progress({title:openedTitle(),count:0,stage:'participants',memberCount:found.size});
        if(expected && found.size>expected) return unavailable;
        if(expected && found.size===expected) break;
        const scroller=cells[0] && scrollParent(cells[0]);
        if(!scroller || (panel.contains && !panel.contains(scroller))) break;
        const top=scroller.scrollTop;
        scroller.scrollTop+=Math.max(300,scroller.clientHeight*0.8);await wait(200);
        if(found.size===before && Math.abs(scroller.scrollTop-top)<2) stable++;else stable=0;
        if(stable>=3) break;
      }
      return {participants:[...found.values()],participantsStatus:expected && found.size===expected?'complete':'partial'};
    } finally {
      if(opened) {const back=[...document.querySelectorAll(backSelector)].filter(button=>!oldBack.has(button)).at(-1);if(back){back.click();await wait(150);}}
    }
  }
  let activeOperation = null;
  let exportBanner;
  function hideExportStatus(port) {
    if (exportBanner?.port !== port) return;
    exportBanner.node.remove();
    clearInterval(exportBanner.timer);
    exportBanner = null;
  }
  function bannerProgress(value) {
    const n=Number(value.count)||0;
    switch(value.stage) {
      case 'opening':return ['Открываем чат'];
      case 'visibility':return ['Ждём открытия вкладки MAX'];
      case 'participants':return ['Участники · '+(value.memberCount || 0)];
      case 'waiting':return ['Ждём историю · сообщений '+n];
      case 'history-ready':return ['История загружена · сообщений '+n];
      case 'resolving':return ['Адреса файлов',value.fileCount || 0,value.fileTotal];
      case 'files':return ['Файлы',value.done,value.total];
      case 'prepare':return ['Готовим переписку'];
      case 'zip':return ['Собираем ZIP'];
      case 'folder':return ['Записываем в папку'];
      case 'save':return ['Сохраняем ZIP'];
      case 'cancel':return ['Останавливаем экспорт'];
      default:return ['Загружаем историю · сообщений '+n];
    }
  }
  function updateExportStatus(port,value) {
    const b=exportBanner;
    if(!b || b.port!==port) return;
    const [stage,done,total]=bannerProgress(value);
    const measured=Number.isInteger(total) && total>0 && Number.isInteger(done);
    const text=b.prefix+stage+(measured?' · '+done+' из '+total:'');
    if(text===b.label.textContent) return;
    b.label.textContent=text;
    b.track.hidden=!measured;
    if(measured) b.fill.style.width=Math.max(0,Math.min(100,done/total*100))+'%';
    b.changed=Date.now();
    b.tick();
  }
  function showExportStatus(port,index,total) {
    if(exportBanner && exportBanner.port!==port || !document.body?.append) return;
    if(!exportBanner) {
      const node=document.createElement('div');
      node.style.cssText='all:initial;position:fixed;z-index:2147483647;inset:auto auto max(82px,env(safe-area-inset-bottom)) 50%;transform:translateX(-50%);pointer-events:none;box-sizing:border-box;max-width:calc(100vw - 24px);width:max-content';
      const box=document.createElement('div'), label=document.createElement('div'), hint=document.createElement('div');
      const track=document.createElement('div'),fill=document.createElement('div');
      label.setAttribute('role','status');
      box.style.cssText='font:600 14px/1.35 system-ui,sans-serif;color:white;background:#114f89;border:1px solid #78b9fa;border-radius:16px;box-shadow:0 3px 14px #0003;padding:9px 16px;text-align:center;overflow-wrap:anywhere';
      hint.style.cssText='font-size:12px;font-weight:400;margin-top:3px;color:#e4f2ff;font-variant-numeric:tabular-nums';
      track.style.cssText='height:4px;margin-top:7px;background:#ffffff42;border-radius:3px;overflow:hidden';
      fill.style.cssText='height:100%;background:#a9edff';
      track.append(fill);box.append(label,hint,track);
      node.attachShadow({mode:'closed'}).append(box);
      document.body.append(node);
      const b={port,node,label,track,fill,changed:Date.now()};
      b.tick=()=>{
        if(!chrome.runtime?.id) return hideExportStatus(port);
        const elapsed=Math.floor((Date.now()-b.changed)/1000);
        const text='Оставьте MAX открытым'+(elapsed>=5?' · на этом шаге '+elapsed+' с':'');
        if(hint.textContent!==text) hint.textContent=text;
      };
      b.timer=setInterval(b.tick,1000);
      exportBanner=b;
    }
    exportBanner.prefix=total>1?'Чат '+index+' из '+total+' · ':'';
    updateExportStatus(port,{stage:'opening'});
  }
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'max-export') return;
    const acknowledgements = new Map();
    let checkpointSequence=0;
    async function checkpoint(id,value) {
      const token=++checkpointSequence;
      const acknowledged=new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{acknowledgements.delete(token);reject(new Error('Нет подтверждения сохранения копии.'));},15000);
        acknowledgements.set(token,{resolve:()=>{clearTimeout(timer);resolve();},reject:error=>{clearTimeout(timer);reject(error);}});
      });
      port.postMessage({type:'checkpoint-start',id,token,value:{...value,messages:[]}});
      for(let index=0;index<value.messages.length;index+=250) port.postMessage({type:'checkpoint-chunk',id,token,messages:value.messages.slice(index,index+250)});
      port.postMessage({type:'checkpoint-end',id,token});
      await acknowledged;
    }
    port.onDisconnect?.addListener(() => { hideExportStatus(port); for(const ack of acknowledgements.values()) ack.reject(new Error('Связь со страницей экспорта потеряна.')); acknowledgements.clear(); if (activeOperation?.port === port) { cancelled = true; for (const cancel of captureCancellations) cancel(); } });
    port.onMessage.addListener(async message => {
      if(message.type==='checkpoint-ack') {const ack=acknowledgements.get(message.token); acknowledgements.delete(message.token); if(message.error) {const error=new Error(message.error);error.code='CHECKPOINT_WRITE';ack?.reject(error);} else ack?.resolve(); return;}
      if (message.type === 'banner') { updateExportStatus(port,message);return; }
      if (message.type === 'end-run') { hideExportStatus(port); return; }
      let ownsOperation = false;
      try {
        if (message.type === 'cancel') { updateExportStatus(port,{stage:'cancel'}); if (activeOperation?.port !== port) return; cancelled = true; for (const cancelCapture of captureCancellations) cancelCapture(); return; }
        if (message.type === 'export' || message.type === 'discover') {
          if (activeOperation) { const error = new Error('В этой вкладке MAX уже выполняется экспорт или поиск чатов. Остановите его перед новым запуском.'); error.code='EXPORT_BUSY'; throw error; }
          activeOperation = {port, id:message.id}; ownsOperation = true; cancelled = false;
        }
        if (message.type === 'discover') port.postMessage({ type: 'result', id: message.id, value: await discover() });
        if (message.type === 'current') port.postMessage({ type: 'result', id: message.id, value: { title: openedTitle() } });
        if (message.type === 'export') {
          if (message.showStatus) showExportStatus(port,message.index,message.total);
          globalThis.window?.postMessage({marker:'max-archive-download-capture',type:'export-start'},globalThis.location?.origin);
          const progress = value => {
            updateExportStatus(port,value);
            port.postMessage({ type: 'progress', id: message.id, value });
          };
          await waitForVisible(progress, message.chat?.title || openedTitle() || 'MAX', 0);
          const assertActive = message.chat ? await openChat(message.chat, progress) : currentChatGuard();
          const route=globalThis.location?.pathname || '/';
          const group=/^\/-\d+$/.test(route);
          const contact=group?null:await collectContact(message.options,assertActive);
          const contacts=group ? {participants:[],participantsStatus:message.options.participants && !message.options.anonymize?'unavailable':'excluded',contact}
            : {...await collectParticipants(message.options,progress,assertActive),contact};
          const sourceUrl=route!=='/' && globalThis.location?.origin==='https://web.max.ru' ? globalThis.location.origin+route : null;
          const result = {...contacts,...await exportOpen(message.options, progress, assertActive, value=>checkpoint(message.id,{...contacts,...value})),sourceUrl};
          if(group && result.history?.method==='scroll') Object.assign(result,await collectParticipants(message.options,progress,assertActive));
          assertActive();
          const self=result.participants.find(person=>person.self)?.name;
          if(self) for(const item of result.messages) if(item.direction==='out') item.author=self;
          const messages = result.messages;
          for (let index = 0; index < messages.length; index += 250) {
            port.postMessage({ type: 'chunk', id: message.id, messages: messages.slice(index, index + 250) });
          }
          port.postMessage({ type: 'result', id: message.id, value: { ...result, messages: [] } });
        }
      } catch (error) { try { port.postMessage({ type: 'error', id: message.id, error: error.message, code: error.code }); } catch {} }
      finally { if (ownsOperation) {globalThis.window?.postMessage({marker:'max-archive-download-capture',type:'export-end'},globalThis.location?.origin);activeOperation = null;} }
    });
  });
})();
