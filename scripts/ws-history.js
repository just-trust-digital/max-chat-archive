// The caller supplies an authenticated, scoped history
// transport. IDs must reach this boundary as decimal strings or safe integers.
async function readSocketHistory(request, {chatId, start, end, size = 100, maxPages = 20000,
  limit = Infinity, onPage = () => {}, verifyStart = false}) {
  const validId = id => Number.isSafeInteger(id) || (typeof id === 'string' && /^-?\d+$/.test(id));
  if (!validId(chatId) || ![start, end, size, maxPages].every(Number.isSafeInteger) ||
      start < 0 || end < start || size < 2 || size > 1000 || maxPages < 1 || maxPages > 20000) {
    throw new RangeError('Invalid history scope');
  }
  const seen = new Map();
  let cursor = end, pages = 0, reason = 'page_limit';
  while (pages < maxPages) {
    pages++;
    const query = {
      chatId, from: cursor, backward: size, forward: 0, backwardTime: 0, forwardTime: 0,
      getChat: false, getMessages: true, interactive: false
    };
    const reply = await request(49, query);
    if (reply?.error || !Array.isArray(reply?.messages) ||
        (reply.chatId !== undefined && String(reply.chatId) !== String(chatId))) {
      throw new Error('Invalid history response');
    }
    if (!reply.messages.length) { reason = 'empty_page'; break; }
    const before = seen.size;
    let oldest = cursor;
    for (const row of reply.messages) {
      if (!validId(row.id) || !Number.isSafeInteger(row.time) || row.time < 0 || row.time > cursor ||
          (row.chatId !== undefined && String(row.chatId) !== String(chatId))) {
        throw new Error('Unexpected history record');
      }
      oldest = Math.min(row.time, oldest);
      const id = String(row.id);
      if (row.time >= start && !seen.has(id)) seen.set(id, row);
    }
    onPage(Math.min(seen.size,limit));
    if (seen.size >= limit) { reason = 'message_limit'; break; }
    if (oldest < start) { reason = 'crossed_start'; break; }
    if (before === seen.size) {
      reason = 'stalled';
      if (verifyStart && oldest > 0 && reply.messages.length === 1 && oldest === cursor) {
        const probe = await request(49,{...query,from:oldest-1,backward:10});
        if (!probe?.error && Array.isArray(probe?.messages) && !probe.messages.length &&
            (probe.chatId === undefined || String(probe.chatId) === String(chatId))) reason = 'top';
      }
      break;
    }
    cursor = oldest;
  }
  const messages = [...seen.values()].sort((a,b) =>
    a.time - b.time || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  return {messages:messages.slice(-limit), pages, reason};
}

// Call only on an explicit export action. Keep the stop reason in the file
// even when the server stopped returning older records.
function saveSocketHistory(result) {
  const blob = new Blob([JSON.stringify(result)], {type:'application/json'});
  const link = document.createElement('a');
  link.download = 'history.json';
  link.href = URL.createObjectURL(blob);
  try { link.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000); }
}

if (typeof module !== 'undefined') module.exports = readSocketHistory;
