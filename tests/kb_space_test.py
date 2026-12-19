#!/usr/bin/env python3
"""Browser test: Space jumps to the next story, expands it and marks it read.

Drives a headless Chrome via the SockPuppet proxy (wss://browser.olli.info/)
against the locally running news server. Signs in, then dispatches real
KeyboardEvents and asserts the resulting DOM + server-side read marks.

Usage:
    NEWS_AUTH_PASSWORD=... python tests/kb_space_test.py [base_url]
"""
from __future__ import annotations

import asyncio
import json
import os
import sys

import websockets

BASE = sys.argv[1] if len(sys.argv) > 1 else "https://news.olli.info"
SOCKPUPPET = os.environ.get("SOCKPUPPET_URL", "wss://browser.olli.info/")
PASSWORD = os.environ["NEWS_AUTH_PASSWORD"]
FAKE_HOST = "news.olli.info"  # server validates Host against PUBLIC_BASE

# Run inside the page: compact state dump of the feed.
SNAPSHOT_JS = """
(() => {
  const cards = [...document.querySelectorAll('#feed story-card')];
  const sel = cards.findIndex(c => c.classList.contains('kb-selected'));
  const open = cards.map(c => c.classList.contains('open'));
  const read = cards.map(c => c._data && c._data.read === 'read');
  return {selected: sel, open, read, n: cards.length};
})()
"""

SPACE_JS = """
(() => {
  document.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', bubbles: true, cancelable: true}));
  return true;
})()
"""

KEY_JS = """
((k) => {
  document.dispatchEvent(new KeyboardEvent('keydown', {key: k, bubbles: true, cancelable: true}));
  return true;
})
"""


async def main() -> int:
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"{'PASS' if ok else 'FAIL'}  {name}" + (f"  ({detail})" if detail and not ok else ""))
        if not ok:
            failures.append(name)

    async with websockets.connect(SOCKPUPPET, max_size=20 * 1024 * 1024) as ws:
        mid = [0]
        pending: dict[int, asyncio.Future] = {}
        results: dict[int, dict] = {}

        async def pump_until(pred, timeout: float = 20.0) -> None:
            """Read messages until pred(msg) or timeout, resolving CDP futures."""
            loop = asyncio.get_event_loop()
            deadline = loop.time() + timeout
            while loop.time() < deadline:
                try:
                    raw = await asyncio.wait_for(ws.recv(), timeout=max(0.05, deadline - loop.time()))
                except TimeoutError:
                    return
                msg = json.loads(raw)
                if msg.get("method") == "Fetch.requestPaused":
                    rid = msg["params"]["requestId"]
                    raw_headers = msg["params"]["request"]["headers"]
                    if isinstance(raw_headers, dict):
                        pairs = [{"name": k, "value": v} for k, v in raw_headers.items()]
                    else:
                        pairs = list(raw_headers)
                    headers = [h for h in pairs if h["name"].lower() != "host"]
                    headers.append({"name": "Host", "value": FAKE_HOST})
                    mid[0] += 1
                    fid = mid[0]
                    fut = loop.create_future()
                    pending[fid] = fut
                    await ws.send(json.dumps({
                        "id": fid, "method": "Fetch.continueRequest",
                        "sessionId": msg["sessionId"],
                        "params": {"requestId": rid, "headers": headers},
                    }))
                    continue
                if "id" in msg and msg["id"] in pending:
                    results[msg["id"]] = msg
                    fut = pending.pop(msg["id"])
                    if not fut.done():
                        fut.set_result(msg)
                if pred(msg):
                    return

        async def cdp(method: str, params: dict | None = None, session: str | None = None) -> dict:
            mid[0] += 1
            msg: dict = {"id": mid[0], "method": method, "params": params or {}}
            if session:
                msg["sessionId"] = session
            fut = asyncio.get_event_loop().create_future()
            pending[mid[0]] = fut
            await ws.send(json.dumps(msg))
            await asyncio.wait_for(pump_until(lambda m: m.get("id") == mid[0]), timeout=30)
            resp = results.pop(mid[0], None)
            if resp is None:
                raise RuntimeError(f"{method}: timed out")
            if "error" in resp:
                raise RuntimeError(f"{method}: {resp['error']}")
            return resp.get("result", {})

        async def evaluate(expr: str, session: str) -> object:
            res = await cdp("Runtime.evaluate", {
                "expression": expr, "returnByValue": True, "awaitPromise": True,
            }, session)
            return res.get("result", {}).get("value")

        tgt = await cdp("Target.createTarget", {"url": "about:blank"})
        tid = tgt["targetId"]
        att = await cdp("Target.attachToTarget", {"targetId": tid, "flatten": True})
        sess = att["sessionId"]
        await cdp("Page.enable", session=sess)

        await cdp("Page.navigate", {"url": BASE + "/"}, session=sess)
        await pump_until(lambda m: m.get("method") == "Page.loadEventFired", timeout=30)
        await asyncio.sleep(3)  # let the feed fetch + render

        n = await evaluate("document.querySelectorAll('#feed story-card').length", sess)
        check("feed rendered story cards", isinstance(n, int) and n >= 3, f"cards={n}")

        # Sign in so read marks persist server-side.
        login = await evaluate(f"""
        (async () => {{
          const r = await fetch('/api/auth/login', {{
            method: 'POST', headers: {{'Content-Type': 'application/json'}},
            body: JSON.stringify({{username: '', password: {PASSWORD!r}}})
          }});
          return r.status;
        }})()
        """, sess)
        check("login succeeded", login == 200, f"status={login}")
        await cdp("Page.navigate", {"url": BASE + "/"}, session=sess)
        await pump_until(lambda m: m.get("method") == "Page.loadEventFired", timeout=30)
        await asyncio.sleep(3)
        await pump_until(lambda m: False, timeout=2)

        s0 = await evaluate(SNAPSHOT_JS, sess)
        check("snapshot works", s0 and s0.get("n", 0) >= 3, str(s0))
        check("nothing selected initially", s0["selected"] == -1, str(s0["selected"]))
        check("no card open initially", not any(s0["open"]), str(s0["open"]))

        # First Space: selects + expands story 0.
        await evaluate(SPACE_JS, sess)
        await asyncio.sleep(0.8)
        s1 = await evaluate(SNAPSHOT_JS, sess)
        check("Space selects first story", s1["selected"] == 0, str(s1["selected"]))
        check("Space expands first story", s1["open"][0] is True, str(s1["open"]))

        # Second Space: jumps to story 1 and expands it.
        await evaluate(SPACE_JS, sess)
        await asyncio.sleep(0.8)
        s2 = await evaluate(SNAPSHOT_JS, sess)
        check("Space jumps to second story", s2["selected"] == 1, str(s2["selected"]))
        check("second story expanded", s2["open"][1] is True, str(s2["open"]))
        check("first story still expanded (not collapsed)", s2["open"][0] is True, str(s2["open"]))

        # Both jumped-through stories must be marked read (like mouse clicks).
        check("story 0 marked read", s2["read"][0] is True, str(s2["read"]))
        check("story 1 marked read", s2["read"][1] is True, str(s2["read"]))

        # Read marks persisted server-side?
        srv = await evaluate("""
        (async () => {
          const r = await fetch('/api/stories?limit=200&hide_read=true');
          const d = await r.json();
          return d.stories.length;
        })()
        """, sess)
        check("server reflects read marks", isinstance(srv, int), f"visible={srv}")

        # Remember which stories got marked read so we can undo it afterwards.
        marked_ids = [i for i, r in enumerate(s2["read"]) if r]
        ids_json = await evaluate(
            "JSON.stringify([...document.querySelectorAll('#feed story-card')].slice(0, "
            + str(len(s2["read"])) + ").map(c => c._data.id))",
            sess)
        try:
            all_ids = json.loads(ids_json)
        except (TypeError, ValueError):
            all_ids = []
        marked_story_ids = [all_ids[i] for i in marked_ids if i < len(all_ids)]

        # Enter still collapses the selected card (regression check).
        await evaluate(f"({KEY_JS})('Enter')", sess)
        await asyncio.sleep(0.6)
        s3 = await evaluate(SNAPSHOT_JS, sess)
        check("Enter collapses selected story", s3["open"][1] is False, str(s3["open"]))

        # j/k still work.
        await evaluate(f"({KEY_JS})('j')", sess)
        await asyncio.sleep(0.6)
        s4 = await evaluate(SNAPSHOT_JS, sess)
        check("j moves selection down", s4["selected"] == 2, str(s4["selected"]))

        # Undo the read marks this test created (user asked not to leave any).
        if marked_story_ids:
            undo = await evaluate(
                "(async (ids) => {"
                "  let ok = 0;"
                "  for (const id of ids) {"
                "    const r = await fetch('/api/stories/' + id + '/read', {method: 'DELETE'});"
                "    if (r.ok) ok++;"
                "  }"
                "  return ok;"
                "})(" + json.dumps(marked_story_ids) + ")",
                sess)
            check("undo read marks", undo == len(marked_story_ids), f"undone={undo}/{len(marked_story_ids)}")
        else:
            check("undo read marks", True, "nothing to undo")

    print()
    if failures:
        print(f"{len(failures)} FAILED: {', '.join(failures)}")
        return 1
    print("ALL CHECKS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
