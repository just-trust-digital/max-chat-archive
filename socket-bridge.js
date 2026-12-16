// MAIN world. Only use the existing MAX connection. No storage access,
// new login, arbitrary RPC endpoint or wire data on the extension channel.
(() => {
  const Native = window.WebSocket;
  const sockets = new Set();
  const marker = 'max-archive-read-history-v1';
  let running = false;
  const numeric = /^\/-?\d+$/;
  const valid = () => location.origin==='https://web.max.ru' && numeric.test(location.pathname);
  const parse = bytes => {
    const header = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    if (bytes[6]>127 || (header.getUint32(6)&0xffffff)!==bytes.length-10) throw Error('frame');
    const body=bytes.subarray(10);
    return unpackHistory(bytes[6]?expandHistory(body):body);
  };
  function watch(ws) {
    if (!/^wss:\/\/(?:[\w-]+\.)*(?:max|oneme)\.ru\/websocket(?:[?#]|$)/i.test(ws.url)) return;
    const state={ws,ver:0,last:0,self:null,pending:null,used:new Set()};
    sockets.add(state);
    const send=ws.send;
    ws.send=function(data) {
      try {
        const buf=data instanceof ArrayBuffer ? new Uint8Array(data) :
          ArrayBuffer.isView(data) ? new Uint8Array(data.buffer,data.byteOffset,data.byteLength) : null;
        if (buf && buf.length>=10 && [10,11].includes(buf[0]) && buf[1]===0) {
          state.ver=buf[0];
          state.last=buf[2]*256+buf[3];
          state.used.add(state.last);
          if (state.pending?.seq===state.last) state.pending.reject(Error('collision'));
        }
      } catch { state.ver=0; }
      return send.apply(this,arguments);
    };
    ws.addEventListener('close',()=>{
      sockets.delete(state);
      state.pending?.reject(Error('closed'));
    },{once:true});
    ws.addEventListener('message',event=>{
      if (!(event.data instanceof ArrayBuffer) || event.data.byteLength<10) return;
      const bytes=new Uint8Array(event.data);
      const cmd=bytes[1], seq=bytes[2]*256+bytes[3], op=bytes[4]*256+bytes[5];
      if (cmd!==1 && cmd!==3) return;
      const pending=state.pending;
      if (state.used.delete(seq)) {
        if (op===19 && cmd===1) {
          try {
            const id=parse(bytes)?.profile?.contact?.id;
            state.self=/^\d+$/.test(String(id))?String(id):null;
          } catch { state.self=null; }
        }
        return;
      }
      if (!pending || pending.seq!==seq || pending.op!==op) return;
      event.stopImmediatePropagation();
      try {
        if (cmd!==1) throw Error('response');
        const result=parse(bytes);
        if (!result || result.error) throw Error('response');
        pending.resolve(result);
      } catch { pending.reject(Error('decode')); }
    },true);
    state.send=send.bind(ws);
  }
  window.WebSocket=new Proxy(Native,{construct(target,args,receiver) {
    const ws=Reflect.construct(target,args,receiver);
    watch(ws);
    return ws;
  }});

  async function run(port,options) {
    const path=location.pathname;
    const chatId=path.slice(1);
    const opened=[...sockets].filter(s=>s.ws.readyState===1 && s.ver && s.ws.binaryType==='arraybuffer');
    if (opened.length!==1) throw Error('connection');
    const state=opened[0], names=new Map();
    let cancelled=false, counter=0;
    port.onmessage=()=>{ cancelled=true; state.pending?.reject(Error('cancelled')); };
    const guard=()=>{
      if (cancelled || state.ws.readyState!==1 || path!==location.pathname ||
          !document.querySelector('.openedChat')) throw Error('changed');
    };
    const request=async(op,payload)=>{
      guard();
      if (state.pending || (op!==32 && payload.chatId!==chatId)) throw Error('scope');
      let seq;
      do {
        if (++counter>16000) throw Error('limit');
        seq=(state.last+32768-counter)&65535;
      } while (state.used.has(seq));
      const data=packHistory(seq,payload,state.ver,op);
      if (op!==49) port.postMessage({type:'alive'});
      let timer;
      try {
        return await new Promise((resolve,reject)=>{
          state.pending={seq,op,resolve,reject};
          timer=setTimeout(()=>reject(Error('timeout')),10000);
          state.send(data);
        });
      } finally { clearTimeout(timer);state.pending=null; }
    };
    const result=await readSocketHistory(request,{chatId,start:options.start,end:options.end,
      limit:options.limit,verifyStart:true,onPage:count=>port.postMessage({type:'progress',count})});
    if (!['top','crossed_start','message_limit'].includes(result.reason) || !result.messages.length) throw Error('boundary');
    const warnings={};
    const optional=async (op,payload)=>{
      try { return await request(op,payload); }
      catch(error) {
        guard();
        if(op!==32 && op!==180) throw error;
        const field=op===32?'contacts':'reactions';
        warnings[field]=(warnings[field] || 0)+1;
        return {};
      }
    };
    for (let i=0;i<result.messages.length;i+=250) {
      const batch=result.messages.slice(i,i+250);
      if (options.reactions) {
        const missing=batch.filter(row=>!row.reactionInfo);
        for(let j=0;j<missing.length;j+=100) {
          const rows=missing.slice(j,j+100);
          const data=await optional(180,{chatId,messageIds:rows.map(row=>row.id)});
          for(const row of rows) row.reactionInfo=data.messagesReactions?.[String(row.id)];
        }
      }
      const items=await socketMessages(batch,optional,chatId,state.self,options,guard,names);
      guard();
      port.postMessage({type:'batch',items});
    }
    let group;
    if(options.participants && !options.anonymize && chatId.startsWith('-')) {
      try {group=await socketMembers(request,chatId,state.self,guard);}
      catch {group={participants:[],participantsStatus:'unavailable'};}
      guard();
    }
    port.postMessage({type:'done',group,warnings,reason:result.reason,pages:result.pages,count:result.messages.length});
  }
  window.addEventListener('message',async event=>{
    if (event.source!==window || event.origin!==location.origin || event.data?.type!==marker ||
        !valid() || running || event.ports.length!==1 || event.data.path!==location.pathname) return;
    const port=event.ports[0], options=event.data.options;
    if (!Number.isInteger(options?.limit) || options.limit<1 || options.limit>100000) return;
    running=true;
    try { await run(port,options); }
    catch(e) { port.postMessage({type:'fallback',reason:['boundary','connection','decode','timeout','unsupported_attachment',
      'media_url','changed'].includes(e.message)?e.message:'unavailable'}); }
    finally { running=false; port.close(); }
  });
})();
