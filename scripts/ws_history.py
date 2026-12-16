"""Experimental reader for an already open, exclusively assigned WebSocket.

Wire format and pagination references in docs/development.md. No login, socket
discovery or storage access. Do not share recv() with an active web client.
"""
import asyncio
import struct

try:
    import msgpack
except ImportError:
    from pip._vendor import msgpack  # Offline benchmark on stock CPython with pip

HEADER = struct.Struct(">BBHHI")
HISTORY = 49


def frame(command, seq, payload):
    body = msgpack.packb(payload, use_bin_type=True)
    if len(body) > 0xffffff:
        raise ValueError("frame too large")
    return HEADER.pack(10, command, seq, HISTORY, len(body)) + body


def decode(data, command):
    if not isinstance(data, bytes) or len(data) < HEADER.size:
        raise ValueError("expected binary frame")
    version, cmd, seq, opcode, length = HEADER.unpack_from(data)
    body = data[HEADER.size:]
    flags = length >> 24
    if (version, cmd, opcode) != (10, command, HISTORY) or len(body) != length & 0xffffff:
        raise ValueError("unexpected history frame")
    if flags:
        if flags > 127:
            raise ValueError("unsupported compression")
        import lz4.block
        body = lz4.block.decompress(body, uncompressed_size=32 * 1024 * 1024)
    payload = msgpack.unpackb(body, raw=False, strict_map_key=False)
    if not isinstance(payload, dict) or payload.get("error"):
        raise ValueError("history request failed")
    return seq, payload


class History:
    def __init__(self, socket, chat_id, page_size=100):
        if type(chat_id) is not int or not 2 <= page_size <= 1000:
            raise ValueError("invalid scope")
        self.socket, self.chat_id, self.size = socket, chat_id, page_size
        self.pages = 0

    async def request(self, opcode, payload):
        if opcode != HISTORY or payload["chatId"] != str(self.chat_id) or payload["backward"] != self.size:
            raise ValueError("unexpected scope")
        self.pages += 1
        request = frame(0, self.pages, {**payload, "chatId": self.chat_id})
        async with asyncio.timeout(10):
            await self.socket.send(request)
            seq, reply = decode(await self.socket.recv(), 1)
        if seq != self.pages:
            raise ValueError("unexpected response sequence")
        return browser_safe(reply)


def browser_safe(value):
    if isinstance(value, dict):
        return {key: browser_safe(item) for key, item in value.items()}
    if isinstance(value, list):
        return list(map(browser_safe, value))
    if type(value) is int and abs(value) >= 2**53:
        return str(value)
    return value
