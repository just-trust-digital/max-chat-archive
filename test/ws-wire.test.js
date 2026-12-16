const test = require('node:test');
const assert = require('node:assert/strict');
const {unpackHistory, packHistory, expandHistory} = require('../scripts/ws-wire');

test('history wire preserves nested MessagePack integers and ignores opaque extensions', () => {
  // ext8 type 1, containing uint64 2^53 + 1
  const wrapped = [0xc7,9,1,0xcf,0,32,0,0,0,0,0,1];
  assert.equal(unpackHistory(Uint8Array.from(wrapped)), '9007199254740993');
  assert.throws(() => unpackHistory(Uint8Array.from([0xc7,2,1,5,6])));
  assert.deepEqual(unpackHistory(Uint8Array.from([0x92,0xd4,2,7,8])), [null,8]);
});

test('history request binds the chat and cursor without rounding', () => {
  const frame = packHistory(32768,{chatId:'-9007199254740993',from:1700000000000,backward:100});
  assert.deepEqual([...frame.slice(0,6)], [10,0,128,0,0,49]);
  assert.equal(new DataView(frame.buffer).getUint32(6),frame.length-10);
  assert.deepEqual({...unpackHistory(frame.slice(10))},
    {chatId:'-9007199254740993',from:1700000000000,backward:100});
});

test('LZ4 overlap works and invalid offsets fail closed', () => {
  assert.equal(Buffer.from(expandHistory(Uint8Array.of(0x32,97,98,99,3,0))).toString(),'abcabcabc');
  assert.throws(() => expandHistory(Uint8Array.of(0,0,0)));
});
