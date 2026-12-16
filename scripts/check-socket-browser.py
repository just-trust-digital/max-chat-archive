"""Exercise the unpacked extension on a fully intercepted synthetic MAX tab."""
import os
import struct
from pathlib import Path

from playwright.sync_api import sync_playwright
from ws_history import HEADER, msgpack

root = Path(os.environ.get("MAX_AUDIT_EXTENSION", Path(__file__).resolve().parents[1])).resolve()
html = """<html><title>Fixture</title><body>
<main class="openedChat"><header><b class="title">Fixture</b></header>
<div class="messageWrapper"><div class="bubbleContent"><span class="text">DOM</span>
<time datetime="2026-12-15T12:30">12:30</time></div></div></main>
<script>
const ws = new WebSocket('wss://api.oneme.ru/websocket');
ws.binaryType='arraybuffer';
ws.onopen=()=>ws.send(new Uint8Array([10,0,0,1,0,19,0,0,0,1,128]));
ws.onmessage=()=>document.title='ready';
</script></body></html>"""


def respond(ws):
    def handle(raw):
        ver, cmd, seq, op, length = HEADER.unpack_from(raw)
        assert ver == 10 and cmd == 0 and length == len(raw)-10
        query = msgpack.unpackb(raw[10:])
        if op == 19:
            data = dict(profile=dict(contact=dict(id=11)))
        elif op == 49:
            assert query["chatId"] == -42
            data = dict(messages=[
                dict(id=2**60, time=1797337800000, sender=11, text="Hello 🙂",
                     attaches=[dict(_type="PHOTO", baseUrl="https://i.oneme.ru/a"),
                               dict(_type="FILE", fileId=123), dict(_type="UNKNOWN")]),
                dict(id=2**60-1, time=1797000000000, sender=12, text="outside")])
        elif op == 88:
            data = dict(error="expired")
        elif op == 180:
            assert query == {"chatId": -42, "messageIds": [2**60]}
            data = dict(messagesReactions={str(2**60):dict(counters=[dict(reaction="👍", count=2)])})
        elif op == 59:
            assert query == {"chatId": -42, "type":"MEMBER", "marker":0, "count":50}
            data = dict(members=[dict(contact=dict(id=11,names=[dict(type="ONEME", name="Test")]))])
        elif op == 32:
            assert query["contactIds"] == [11]
            data = dict(contacts=[dict(id=11, names=[dict(type="ONEME", name="Test")])])
        else:
            raise AssertionError(op)
        body = msgpack.packb(data)
        ws.send(struct.pack(">BBHHI", ver, 1, seq, op, len(body))+body)
    ws.on_message(handle)


with sync_playwright() as pw:
    ctx = pw.chromium.launch_persistent_context("", channel="chromium", chromium_sandbox=True,
        headless=True, ignore_default_args=["--disable-extensions"],
        args=[f"--disable-extensions-except={root}", f"--load-extension={root}"])
    try:
        ctx.route("**/*", lambda route: route.fulfill(content_type="text/html", body=html)
                  if route.request.url.startswith("https://web.max.ru/") else route.abort())
        ctx.route_web_socket("**/*", respond)
        worker = ctx.service_workers[0] if ctx.service_workers else ctx.wait_for_event("serviceworker")
        for mode in ["websocket", "scroll"]:
            page = ctx.new_page()
            page.on("pageerror", lambda exc: print("page error", exc))
            page.goto("https://web.max.ru/-42")
            page.wait_for_function("document.title==='ready'")
            if mode == "scroll":
                page.evaluate("ws.close()")
            result = worker.evaluate("""async () => {
              const [tab]=await chrome.tabs.query({url:'https://web.max.ru/*'});
              const port=chrome.tabs.connect(tab.id,{name:'max-export'});
              const items=[];
              return new Promise((resolve,reject)=>{
                const timer=setTimeout(()=>reject(Error('export timeout')),25000);
                port.onMessage.addListener(m=>{
                  if(m.type==='checkpoint-end') port.postMessage({type:'checkpoint-ack',token:m.token});
                  if(m.type==='chunk') items.push(...m.messages);
                  if(m.type==='error') reject(Error(m.error));
                  if(m.type==='result'){clearTimeout(timer);globalThis.bannerPort=port;resolve({items,participants:m.value.participants,history:m.value.history});}
                });
                port.postMessage({type:'export',id:1,showStatus:true,index:2,total:20,options:{limit:100,from:'2026-12-14',
                  to:'2026-12-16',media:true,downloadMedia:true,participants:true,reactions:true}});
              });
            }""")
            print(mode, result["history"], flush=True)
            assert result["history"]["method"] == mode and len(result["items"]) == 1
            item = result["items"][0]
            if mode == "websocket":
                assert result["participants"][0]["self"] and item["reactions"] == ["👍 2"]
                assert item["text"] == "Hello 🙂" and item["author"] == "Test"
                assert [a.get("resolutionError") for a in item["attachments"]] == [None, "lookup_failed", "unsupported_attachment"]
                assert item["direction"] == "out" and item["attachments"][0]["kind"] == "photo"
            else:
                assert item["text"] == "DOM"
            banner = page.locator("body > div").last
            banner.wait_for(state="visible",timeout=3000)
            worker.evaluate("bannerPort.postMessage({type:'banner',stage:'files',done:75,total:250})")
            if os.environ.get("MAX_BANNER_QA") and mode=="websocket":
                dest = Path(os.environ["MAX_BANNER_QA"])
                dest.mkdir(parents=True,exist_ok=True)
                for width in [320,768,1280]:
                    page.set_viewport_size({"width":width,"height":700})
                    for theme in ["light","dark"]:
                        page.emulate_media(color_scheme=theme)
                        page.evaluate("theme=>document.body.style.background=theme==='dark'?'#18191e':'#f1f5fb'",theme)
                        for stage in ["files","history","save"]:
                            worker.evaluate("stage=>bannerPort.postMessage({type:'banner',stage,done:75,total:250,count:1549})",stage)
                            page.wait_for_timeout(100)
                            box=banner.bounding_box()
                            assert box["x"]>=10 and box["x"]+box["width"]<=width-10 and box["y"]>0
                            assert box["y"]+box["height"]<=619
                            banner.screenshot(path=dest/f"{width}-{theme}-{stage}.png")
                page.wait_for_timeout(6000)
                banner.screenshot(path=dest/"waiting.png")
            worker.evaluate("bannerPort.postMessage({type:'end-run'})")
            banner.wait_for(state="detached",timeout=3000)
            worker.evaluate("bannerPort.disconnect()")
            page.close()
    finally:
        ctx.close()
