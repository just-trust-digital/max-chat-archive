"""Loopback-only comparison against content.js in a fresh headless browser."""
import argparse
import asyncio
import bisect
import json
import secrets
import statistics
import time
from datetime import datetime, timezone
from pathlib import Path

from playwright.async_api import async_playwright
from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from ws_history import History, decode, frame

ROOT = Path(__file__).resolve().parents[1]
CHAT, BASE, SIZE, COUNT = -76543210987654321, 1795996800000, 100, 3000
DELAY = .025


def record(i):
    return dict(id=9007199254740993 + i, chatId=CHAT, time=BASE + i * 60000,
                sender=1 + i % 2, text=f"Запись {i}", attaches=[])


def fields(row):
    stamp = datetime.fromtimestamp(row["time"] / 1000, timezone.utc)
    return [row["text"], stamp.isoformat(timespec="milliseconds").replace("+00:00", "Z"),
            str(row["sender"])]


def replay(path):
    messages = json.loads(path.read_text(encoding="utf-8-sig"))["messages"]
    authors, rows = {}, []
    for i, msg in enumerate(messages, 1):
        day = msg["date"]
        moment = datetime.fromisoformat(day + "T" + (msg["time"] or "00:00"))
        stamp = int(moment.replace(tzinfo=timezone.utc).timestamp()*1000)
        if rows:
            stamp = max(stamp, rows[-1]["time"])
        author = authors.setdefault((msg["direction"], msg["author"]), len(authors)+1)
        rows.append(dict(record(i), sender=author, time=stamp, text=msg["text"].strip()))
    if not rows:
        raise ValueError("Empty archive")
    return [dict(record(0), time=rows[0]["time"]-1), *rows]


async def compare(archive=None):
    rows = replay(archive) if archive else [record(i) for i in range(100001)]
    count = len(rows)-1 if archive else COUNT
    size = min(SIZE, max(20, count//2)) if archive else SIZE
    key = secrets.token_hex(32)
    times = [r["time"] for r in rows]
    expected = [fields(row) for row in rows[1:count+1]]
    end = times[count]

    async def server(ws):
        if not secrets.compare_digest(ws.request.path, "/" + key):
            return
        async for message in ws:
            seq, req = decode(message, 0)
            assert req["chatId"] == CHAT and req["forward"] == 0
            stop = bisect.bisect_right(times, req["from"])
            batch = rows[max(0, stop-req["backward"]):stop]
            await asyncio.sleep(DELAY)
            await ws.send(frame(1, seq, dict(chatId=CHAT, messages=batch)))

    async with serve(server, "127.0.0.1", 0, origins=[None]) as host, async_playwright() as pw:
        url = f"ws://127.0.0.1:{host.sockets[0].getsockname()[1]}/{key}"
        browser = await pw.chromium.launch(chromium_sandbox=True)
        source = (ROOT / "content.js").read_text(encoding="utf-8")
        # Expose the unchanged collection entry point only in the blank fixture.
        source = source.split("  chrome.runtime.onConnect.addListener(")[0]
        source += "  window.readDom = exportOpen; })();"

        async def run(reader, mode, count, save=False):
            page = await browser.new_page(timezone_id="UTC")
            try:
                await page.set_content('<main class="openedChat" style="overflow:auto;height:240px"></main>')
                await page.add_script_tag(path=str(ROOT / "format.js"))
                await page.add_script_tag(content=source)
                await page.add_script_tag(path=str(ROOT / "scripts/ws-history.js"))
                await page.expose_function("requestPage", reader.request)
                scope = dict(chatId=str(CHAT), start=times[1], end=times[count], size=reader.size)
                if save:
                    async with page.expect_download() as download:
                        await page.evaluate("""async scope => {
                            saveSocketHistory(await readSocketHistory(requestPage, scope));
                        }""", scope)
                    target = ROOT / "output" / "ws-experiment" / "synthetic-history.json"
                    target.parent.mkdir(parents=True, exist_ok=True)
                    await (await download.value).save_as(target)
                    saved = json.loads(target.read_text(encoding="utf-8"))
                    assert saved["reason"] == "crossed_start"
                    assert saved["messages"] == [
                        dict(r, id=str(r["id"]), chatId=str(CHAT)) for r in rows[1:count+1]]
                    print("JSON OK", target, flush=True)
                    return
                if mode == "ws":
                    return await page.evaluate("""async scope => {
                        const result = await readSocketHistory(requestPage, scope);
                        const items = result.messages.map((row,i) => {
                            if (row.id !== String(9007199254740994n + BigInt(i)))
                                throw Error('ID mismatch');
                            return [row.text,new Date(row.time).toISOString(),String(row.sender)];
                        });
                        return {items, reason:result.reason, gaps:0};
                    }""", scope)
                cursor = end

                async def older():
                    nonlocal cursor
                    batch = (await reader.request(49, dict(chatId=str(CHAT), backward=reader.size,
                        forward=0, **{"from":cursor}, backwardTime=0, forwardTime=0,
                        getChat=False, getMessages=True, interactive=False)))["messages"]
                    cursor = batch[0]["time"]
                    return [[*fields(r), int(r["id"])-9007199254740993] for r in batch if r["time"] >= times[1]]

                await page.expose_function("older", older)
                return await page.evaluate("""async limit => {
                    window.chrome ??= {};
                    window.chrome.runtime ??= {};
                    const pane = document.querySelector('main');
                    let busy = false, first = Infinity, failure;
                    async function prepend() {
                        if (busy || first === 1) return;
                        busy = true;
                        try {
                            const batch = await older();
                            const fragment = document.createDocumentFragment();
                            for (const [text, stamp, author, id] of batch) {
                                if (id >= first) continue;
                                const row = document.createElement('div');
                                row.className = 'messageWrapper';
                                row.style.whiteSpace = 'pre-wrap';
                                row.innerHTML = '<div class="bubbleContent"><span class="header"><b class="name"></b></span><span class="text"></span><time></time></div>';
                                row.querySelector('.name').textContent = author;
                                row.querySelector('.text').textContent = text;
                                row.querySelector('time').dateTime = stamp;
                                row.querySelector('time').textContent = stamp.slice(11,16);
                                fragment.append(row);
                            }
                            first = batch[0][3];
                            pane.prepend(fragment);
                        } catch(e) { failure = e; }
                        finally { busy = false; }
                    }
                    await prepend();
                    if (failure) throw failure;
                    pane.onscroll = e => { if (!e.isTrusted && !pane.scrollTop) prepend(); };
                    const result = await readDom({limit}, () => {});
                    if (failure) throw failure;
                    return {items:result.messages.map(m=>[m.text,m.time,m.author]),
                            reason:result.reason, gaps:result.gaps};
                }""", count+1)
            finally:
                await page.close()

        if not archive:
            async with connect(url, proxy=None) as socket:
                await run(History(socket, CHAT, SIZE), "ws", COUNT, save=True)
        stats = {"dom": [], "ws": []}
        for i in range(3):
            for mode in (("ws", "dom") if i % 2 else ("dom", "ws")):
                async with connect(url, proxy=None) as socket:
                    reader = History(socket, CHAT, size)
                    start = time.perf_counter()
                    result = await asyncio.wait_for(run(reader, mode, count), 55)
                    actual, reason = result["items"], result["reason"]
                    assert result["gaps"] == 0
                    assert reason == ("top" if mode == "dom" else "crossed_start")
                    elapsed = round(time.perf_counter()-start, 3)
                    print(mode, elapsed, len(actual), reader.pages, reason, flush=True)
                    assert actual == expected, sum(a != b for a,b in zip(actual,expected))
                    stats[mode].append(elapsed)
        print(json.dumps({k: statistics.median(v) for k,v in stats.items()}), flush=True)
        if archive:
            await browser.close()
            return
        async with connect(url, proxy=None) as socket:
            start = time.perf_counter()
            reader = History(socket, CHAT, 1000)
            result = await asyncio.wait_for(run(reader, "ws", 100000), 75)
            elapsed = round(time.perf_counter()-start, 3)
            assert result["items"] == list(map(fields, rows[1:])) and result["reason"] == "crossed_start"
            print("ws-scale", elapsed, len(result["items"]), reader.pages)
        await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path)
    asyncio.run(compare(parser.parse_args().archive))
