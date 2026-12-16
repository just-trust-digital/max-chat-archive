// Restricted MessagePack subset. Only encode read operations used by export.
function packHistory(seq, payload, version = 10, opcode = 49) {
  if (![32,49,59,83,88,180].includes(opcode)) throw Error('operation');
  const data = new Uint8Array(8192);
  const view = new DataView(data.buffer);
  data[0] = version;
  view.setUint16(2, seq);
  view.setUint16(4, opcode);
  let at = 10;
  const entries = Object.entries(payload);
  if (entries.length > 15) throw Error('fields');
  data[at++] = 128 + entries.length;
  for (const [key, value] of entries) {
    if (!/^[a-zA-Z]{1,31}$/.test(key)) throw Error('key');
    data[at++] = 160 + key.length;
    for (const ch of key) data[at++] = ch.charCodeAt(0);
    if (typeof value === 'boolean') data[at++] = value ? 195 : 194;
    else if (key === 'contactIds' || key === 'messageIds') {
      if (!Array.isArray(value) || value.length > 100) throw Error('contacts');
      data[at++] = 220;
      view.setUint16(at,value.length); at+=2;
      for (const id of value) {
        data[at++] = 211;
        const n=BigInt(id);
        if(n<0n || n>=(1n<<64n)) throw Error('id');
        if(n>=(1n<<63n)) data[at-1]=207;
        view.setBigUint64(at,n); at+=8;
      }
    } else if (key === 'token' || (key === 'type' && value === 'MEMBER')) {
      const bytes = new TextEncoder().encode(value);
      if (bytes.length > 4096) throw Error('size');
      data[at++] = 218;
      view.setUint16(at,bytes.length); at+=2;
      data.set(bytes,at); at+=bytes.length;
    } else if (['marker','chatId','from','fileId','videoId','messageId'].includes(key)) {
      data[at++] = 211;
      const n = BigInt(value);
      if (n < -(1n<<63n) || n >= (1n<<64n)) throw Error('id');
      if (n >= (1n<<63n)) data[at-1] = 207;
      view.setBigInt64(at, n);
      at += 8;
    } else if (Number.isInteger(value) && value >= 0 && value <= 127) data[at++] = value;
    else throw Error('value');
  }
  view.setUint32(6, at-10);
  return data.slice(0,at);
}

function expandHistory(src) {
  const out = new Uint8Array(Math.min(16*1024*1024, src.length*256+64));
  let i = 0, pos = 0;
  function length(n) {
    if (n === 15) {
      do {
        if (i >= src.length) throw Error('length');
        n += src[i++];
      } while (src[i-1] === 255);
    }
    return n;
  }
  while (i < src.length) {
    const tag = src[i++];
    const literal = length(tag >> 4);
    if (i+literal > src.length || pos+literal > out.length) throw Error('literal');
    out.set(src.subarray(i,i+literal),pos);
    i += literal;
    pos += literal;
    if (i === src.length) break;
    if (i+2 > src.length) throw Error('offset');
    const offset = src[i++] + 256*src[i++];
    const stop = pos + 4 + length(tag & 15);
    if (!offset || offset > pos || stop > out.length) throw Error('match');
    while (pos < stop) { out[pos] = out[pos-offset]; pos++; }
  }
  return out.subarray(0,pos);
}

function unpackHistory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let at = 0, budget = 300000;
  function take(n) {
    at += n;
    if (at > bytes.length) throw Error('short');
    return at-n;
  }
  function uint(n) {
    return view['getUint'+n*8](take(n));
  }
  function string(n) { return decoder.decode(bytes.subarray(take(n),at)); }
  function read(depth) {
    if (depth > 64 || --budget < 0) throw Error('limit');
    const t = uint(1);
    if (t < 128) return t;
    if (t >= 224) return t-256;
    if (t >= 160 && t < 192) return string(t-160);
    if (t === 192) return null;
    if (t === 194 || t === 195) return t === 195;
    if (t === 202) return view.getFloat32(take(4));
    if (t === 203) return view.getFloat64(take(8));
    if (t >= 204 && t <= 206) return uint(1 << (t-204));
    if (t >= 208 && t <= 210) {
      const n = 1 << (t-208);
      return view['getInt'+n*8](take(n));
    }
    if (t === 207 || t === 211) {
      const x = t === 207 ? view.getBigUint64(take(8)) : view.getBigInt64(take(8));
      return Number.isSafeInteger(Number(x)) ? Number(x) : String(x);
    }
    if (t >= 217 && t <= 219) return string(uint(1 << (t-217)));
    if (t >= 196 && t <= 201 || t >= 212 && t <= 216) {
      const size = t >= 212 ? 1 << (t-212) : uint(1 << ((t-196)%3));
      if (t >= 199 && uint(1) === 1) {
        const stop = at + size;
        const inner = read(depth+1);
        if (at !== stop) throw Error('extension');
        return inner;
      }
      take(size);
      return null; // Opaque binary and extension fields are outside the comparison.
    }
    if (t >= 144 && t < 160 || t === 220 || t === 221) {
      let n = t < 160 ? t-144 : uint(t===220 ? 2 : 4);
      const list = [];
      while (n--) list.push(read(depth+1));
      return list;
    }
    if (t >= 128 && t < 144 || t === 222 || t === 223) {
      let n = t < 144 ? t-128 : uint(t===222 ? 2 : 4);
      const obj = Object.create(null);
      while (n--) {
        const key = read(depth+1);
        obj[key] = read(depth+1);
      }
      return obj;
    }
    throw Error('type');
  }
  const result = read(0);
  if (at !== bytes.length) throw Error('trailing');
  return result;
}

if (typeof module !== 'undefined') module.exports = {packHistory, unpackHistory, expandHistory};
