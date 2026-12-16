// Included inside a private closure by build-ws-comparison.cjs.
// Prefer a matching history request. Cached chats may open without one.
async function compareOpenChat(scope, collectDom, title) {
  const active = () => location.origin === 'https://web.max.ru' &&
    location.pathname === '/' + scope.chatId && Date.now() < scope.expires;
  if (!active()) return;
  const guard = () => {
    if (!active() || title() !== scope.title) throw Error('changed');
  };
  const report = {version:1, stage:'waiting'};
  const Native = window.WebSocket;
  const cleanup = [];
  let connection, pending, sequence, binary, version, candidate;
  function observe(ws) {
    if (!/^wss:\/\/(?:[\w-]+\.)*(?:max|oneme)\.ru\/websocket(?:[?#]|$)/i.test(ws.url)) return;
    report.sockets = (report.sockets || 0)+1;
    const original = ws.send;
    const wrapped = function(data) {
      if (active() && !connection) {
        try {
          if (typeof data === 'string') {
            report.format = 'text';
            if (/"opcode"\s*:\s*49\b/.test(data)) {
              const req = JSON.parse(data);
              if (req.opcode === 49 && req.cmd === 0 && String(req.payload.chatId) === scope.chatId) {
                connection = ws; binary = false; version = req.ver; sequence = 1000000000;
              }
            }
          } else if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
            report.format = 'bytes';
            const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) :
              new Uint8Array(data.buffer,data.byteOffset,data.byteLength);
            if (bytes.length >= 10 && bytes[1] === 0 && [10,11].includes(bytes[0])) {
              candidate = {ws, ver:bytes[0], seq:(bytes[2]*256+bytes[3]+32768)&65535};
            }
            if (bytes.length >= 10 && bytes[1] === 0 && bytes[4] === 0 && bytes[5] === 49) {
              report.historyRequest = true;
              const body = bytes.subarray(10);
              const query = unpackHistory(bytes[6] ? expandHistory(body) : body);
              if (String(query.chatId) === scope.chatId) {
                connection = ws; binary = true; version = bytes[0];
                sequence = ((bytes[2]*256+bytes[3])+32768)&65535;
              }
            }
          } else report.format = 'other';
        } catch { report.stage = 'unknown_request'; }
      }
      return original.call(this,data);
    };
    ws.send = wrapped;
    function receive(event) {
      if (ws !== connection || !pending) return;
      const current = pending;
      try {
        let body, cmd;
        if (binary) {
          if (!(event.data instanceof ArrayBuffer)) return;
          const bytes = new Uint8Array(event.data);
          if (bytes.length < 10) return;
          const head = new DataView(event.data);
          if (head.getUint16(2) !== current.seq || head.getUint16(4) !== 49) return;
          cmd = bytes[1];
          if (![1,3].includes(cmd)) return;
          event.stopImmediatePropagation();
          if ((head.getUint32(6)&0xffffff) !== bytes.length-10 || bytes[6]>127) throw Error('frame');
          const raw = bytes.subarray(10);
          body = unpackHistory(bytes[6] ? expandHistory(raw) : raw);
        } else {
          if (typeof event.data !== 'string' || !event.data.includes(String(current.seq))) return;
          const frame = JSON.parse(event.data, (_,v,context) =>
            typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) ? context.source : v);
          if (frame.seq !== current.seq || frame.opcode !== 49 || ![1,3].includes(frame.cmd)) return;
          event.stopImmediatePropagation();
          cmd = frame.cmd;
          body = frame.payload;
        }
        if (cmd !== 1 || body?.error) throw Error('rejected');
        guard();
        report.responses = (report.responses || 0)+1;
        if (Array.isArray(body?.messages)) {
          report.lastSize = body.messages.length;
          report.later = body.messages.filter(m=>m.time>current.cursor).length;
          report.invalidIds = body.messages.filter(m=>!(/^-?\d+$/.test(String(m.id)))).length;
          report.invalidTimes = body.messages.filter(m=>!Number.isSafeInteger(m.time)).length;
        }
        current.resolve(body);
      } catch { current.reject(Error('response')); }
    }
    ws.addEventListener('message',receive,true);
    cleanup.push(() => {
      ws.removeEventListener('message',receive,true);
      if (ws.send === wrapped) delete ws.send;
    });
  }
  const tracked = new Proxy(Native,{construct(target,args,newTarget) {
    const ws = Reflect.construct(target,args,newTarget);
    observe(ws);
    return ws;
  }});
  window.WebSocket = tracked;
  async function request(opcode,payload) {
    guard();
    if (opcode !== 49 || payload.chatId !== scope.chatId || connection.readyState !== 1) throw Error('scope');
    const seq = sequence--;
    const data = binary ? packHistory(seq,payload,version) : JSON.stringify({
      ver:version,cmd:0,seq,opcode,payload:{...payload,chatId:Number(scope.chatId)}
    });
    let timer;
    try {
      return await new Promise((resolve,reject) => {
        pending = {seq,resolve,reject,cursor:payload.from};
        timer = setTimeout(()=>reject(Error('timeout')),10000);
        connection.send(data);
      });
    } finally { clearTimeout(timer); pending = null; }
  }
  try {
    for (let i=0;i<120 && active();i++) {
      if (!connection && i>=16 && report.sockets===1 && candidate?.ws.readyState===1 &&
          title()===scope.title && document.querySelector('.openedChat .messageWrapper')) {
        connection=candidate.ws; binary=true; version=candidate.ver; sequence=candidate.seq;
        report.cachedStart=true;
      }
      if (connection && title()===scope.title && document.querySelector('.openedChat .messageWrapper')) break;
      await new Promise(r=>setTimeout(r,250));
    }
    guard();
    if (!connection || ![10,11].includes(version)) return;
    report.transport = binary ? 'binary' : 'json';
    report.responseType = connection.binaryType;
    report.stage = 'socket';
    const start = performance.now();
    const result = await readSocketHistory(request, {chatId:scope.chatId,start:0,end:Date.now(),size:100,maxPages:50});
    report.ws = {ms:Math.round(performance.now()-start), count:result.messages.length,
      pages:result.pages, reason:result.reason};
    if (result.reason === 'stalled' && result.messages[0]?.time > 0) {
      const first = result.messages[0].time;
      const probe = await request(49,{chatId:scope.chatId,from:first-1,backward:10,forward:0,
        backwardTime:0,forwardTime:0,getChat:false,getMessages:true,interactive:false});
      report.ws.earlier = Array.isArray(probe.messages) ? probe.messages.length : null;
      report.ws.firstTies = result.messages.filter(m=>m.time===first).length;
    }
    guard();
    report.stage = 'dom';
    const tick = performance.now();
    const dom = await collectDom({limit:5000,media:false,downloadMedia:false},()=>{},guard);
    guard();
    report.dom = {ms:Math.round(performance.now()-tick),count:dom.messages.length,
      reason:dom.reason,gaps:dom.gaps,scrolls:dom.history.scrollAttempts,initial:dom.history.initialMessages};
    const norm = s => String(s ?? '').replace(/\s+/gu,' ').trim();
    const index = new Map();
    for (const row of result.messages) {
      const key = norm(row.text);
      if (key) index.set(key,(index.get(key)||0)+1);
    }
    report.wsText = [...index.values()].reduce((a,b)=>a+b,0);
    report.domText = report.matchedText = 0;
    for (const row of dom.messages) {
      const key = norm(row.text);
      if (!key) continue;
      report.domText++;
      if (index.get(key)) { index.set(key,index.get(key)-1); report.matchedText++; }
    }
    // Compare positions and multiplicity separately. Never include a message,
    // identifier, name or fingerprint in the download.
    const alnum = t => norm(t).normalize('NFC').replace(/[^\p{L}\p{N}]/gu,'');
    const counts = {};
    const add = name => counts[name] = (counts[name]||0)+1;
    const two = n => String(n).padStart(2,'0');
    const minutes = new Map(), days = new Map();
    for (const [i,row] of result.messages.entries()) {
      const d = new Date(row.time);
      const day = [d.getFullYear(),two(d.getMonth()+1),two(d.getDate())].join('-');
      const time = two(d.getHours())+':'+two(d.getMinutes());
      const key = day+' '+time;
      minutes.set(key,(minutes.get(key)||0)+1);
      days.set(day,(days.get(day)||0)+1);
      const other = dom.messages[i];
      if (!other) continue;
      const date = ArchiveFormat.dateOf(other);
      const clock = other.time?.match(/\d\d:\d\d/)?.[0];
      if (!date) add('unknownDay');
      if (!clock) add('unknownTime');
      if (day === date && time === clock) add('samePositionMinute');
      const a = norm(row.text), b = norm(other.text);
      if (a === b) add(a ? 'equal' : 'bothBlank');
      else if (!a) add('onlyDomText');
      else if (!b) add('onlyWsText');
      else if (alnum(a) === alnum(b)) add('sameLettersAndDigits');
      else if (alnum(a).includes(alnum(b))) add('longerWs');
      else if (alnum(b).includes(alnum(a))) add('longerDom');
      else add('different');
      if (row.attaches?.length) add('wsAttached');
      if (other.attachments?.length) add('domAttached');
      if (row.type === 'CONTROL') add('control');
    }
    for (const row of dom.messages) {
      const day = ArchiveFormat.dateOf(row);
      const key = day+' '+row.time?.match(/\d\d:\d\d/)?.[0];
      if (minutes.get(key)) { minutes.set(key,minutes.get(key)-1); add('minuteOverlap'); }
      if (days.get(day)) { days.set(day,days.get(day)-1); add('dayOverlap'); }
    }
    report.comparison = counts;
    report.stage = 'done';
  } catch (e) {
    report.error = ['changed','timeout','response','scope','Invalid history response',
      'Unexpected history record'].includes(e.message) ? e.message : 'unsupported';
  } finally {
    if (window.WebSocket === tracked) window.WebSocket = Native;
    for (const release of cleanup) release();
    if (active()) {
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(report)],{type:'application/json'}));
      link.download = 'max-history-comparison.json';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),30000);
    }
  }
}
