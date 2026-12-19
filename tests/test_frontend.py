"""Syntax check of the vanilla-JS frontend (no Node needed: tree-sitter parses modern JS)."""
from pathlib import Path

import pytest

tree_sitter = pytest.importorskip("tree_sitter")
tree_sitter_javascript = pytest.importorskip("tree_sitter_javascript")

FRONTEND = Path(__file__).resolve().parents[1] / "app" / "frontend"


@pytest.mark.parametrize("path", sorted(FRONTEND.glob("*.js")), ids=lambda p: p.name)
def test_frontend_js_parses(path):
    parser = tree_sitter.Parser(tree_sitter.Language(tree_sitter_javascript.language()))
    root = parser.parse(path.read_bytes()).root_node
    bad, stack = [], [root]
    while stack:
        node = stack.pop()
        if node.type == "ERROR" or node.is_missing:
            bad.append(node.start_point[0] + 1)
        stack.extend(node.children)
    assert not root.has_error, f"{path.name}: syntax error near line(s) {sorted(bad)[:5]}"


def test_default_theme_injected_from_config(client, monkeypatch):
    from app import config

    monkeypatch.setattr(config, "DEFAULT_THEME", "warm-paper")
    r = client.get("/")
    assert r.status_code == 200
    assert 'data-theme="warm-paper" data-default-theme="warm-paper"' in r.text

    # Invalid values fall back safely to nordic-slate (no attribute injection).
    monkeypatch.setattr(config, "DEFAULT_THEME", '"><script>alert(1)</script>')
    r2 = client.get("/")
    assert r2.status_code == 200
    assert 'data-theme="nordic-slate" data-default-theme="nordic-slate"' in r2.text

    monkeypatch.setattr(config, "DEFAULT_TINT", "sage")
    r3 = client.get("/")
    assert 'data-tint="sage" data-default-tint="sage"' in r3.text

    monkeypatch.setattr(config, "DEFAULT_TINT", '"><script>alert(1)</script>')
    r4 = client.get("/")
    assert 'data-default-tint="default"' in r4.text
    assert 'data-tint="' not in r4.text


def test_pages_render_and_no_inline_style_csp_violations(client):
    """All core pages render 200 with UI config attributes, and new JS avoids inline style= attributes."""
    for path in ("/", "/settings", "/analytics", "/feeds", "/podcasts", "/chats"):
        r = client.get(path)
        assert r.status_code == 200, f"{path} returned {r.status_code}"
        assert "data-max-width=" in r.text
        assert "data-translation-enabled=" in r.text
        assert "style-src 'self'" in r.headers.get("content-security-policy", "")

    # Guard against inline style="..." in template strings (blocked by strict style-src 'self').
    settings_js = (FRONTEND / "settings.js").read_text(encoding="utf-8")
    assert 'style="' not in settings_js


def test_headless_browser_mobile_and_desktop_smoke():
    """Optional fast headless browser smoke test (runs when playwright is installed)."""
    pw = pytest.importorskip("playwright.sync_api")
    import socket
    import threading
    import time

    import uvicorn

    from app import api

    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()

    server = uvicorn.Server(uvicorn.Config(api.app, host="127.0.0.1", port=port, log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(40):
            if server.started:
                break
            time.sleep(0.05)
        with pw.sync_playwright() as p:
            browser = p.chromium.launch()
            page = browser.new_page(viewport={"width": 390, "height": 844})
            csp_errors: list[str] = []
            page.on("console", lambda m: csp_errors.append(m.text) if m.type == "error" and "Content Security Policy" in m.text else None)
            page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
            overflow = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
            assert overflow <= 0, f"Mobile horizontal overflow: {overflow}px"
            assert not csp_errors, f"CSP errors: {csp_errors}"
            browser.close()
    finally:
        server.should_exit = True
        thread.join(timeout=5)


def test_i18n_keys_complete_in_en_and_de():
    """Every static data-i18n / I18n.t key must exist in both en and de dictionaries."""
    import re

    common_js = (FRONTEND / "common.js").read_text(encoding="utf-8")
    m_en = re.search(r"\ben:\s*\{(.*?)\n\s*\},", common_js, re.S)
    m_de = re.search(r"\bde:\s*\{(.*?)\n\s*\},", common_js, re.S)
    assert m_en and m_de, "Could not parse _I18N_DICT en/de blocks in common.js"
    en_keys = set(re.findall(r'"([a-zA-Z0-9_.-]+)"\s*:', m_en.group(1)))
    de_keys = set(re.findall(r'"([a-zA-Z0-9_.-]+)"\s*:', m_de.group(1)))
    assert en_keys == de_keys, f"en/de key mismatch: only_en={sorted(en_keys - de_keys)} only_de={sorted(de_keys - en_keys)}"

    used_keys: set[str] = set()
    for html in FRONTEND.glob("*.html"):
        text = html.read_text(encoding="utf-8")
        used_keys.update(re.findall(r'data-i18n(?:-placeholder)?="([a-zA-Z0-9_.-]+)"', text))
    for js in FRONTEND.glob("*.js"):
        text = js.read_text(encoding="utf-8")
        used_keys.update(re.findall(r'\bI18n\.t\(\s*"([a-zA-Z0-9_.-]+)"', text))
        used_keys.update(re.findall(r'(?<![.\w])[tT]\(\s*"([a-zA-Z0-9_.-]+)"', text))

    missing_en = sorted(used_keys - en_keys)
    missing_de = sorted(used_keys - de_keys)
    assert not missing_en and not missing_de, f"Missing i18n keys: en={missing_en} de={missing_de}"

    # Guardrail: every section heading, table header, and non-empty <p class="hint"> must carry data-i18n.
    from bs4 import BeautifulSoup

    untranslated: list[str] = []
    for html_file in sorted(FRONTEND.glob("*.html")):
        soup = BeautifulSoup(html_file.read_text(encoding="utf-8"), "html.parser")
        for tag in soup.find_all(["th", "div", "p"]):
            cls = tag.get("class") or []
            if tag.name == "div" and not any(c in cls for c in ("heads-up-label", "user-section-label")):
                continue
            if tag.name == "p" and "hint" not in cls:
                continue
            if tag.has_attr("data-i18n") or tag.find(attrs={"data-i18n": True}):
                continue
            txt = " ".join(tag.get_text(" ", strip=True).split())
            if len(txt) >= 2 and any(ch.isalpha() for ch in txt):
                untranslated.append(f"{html_file.name} <{tag.name}>: {txt}")
    assert not untranslated, "Untranslated HTML headings/headers/hints:\n" + "\n".join(untranslated)


def test_ssr_unsigned_in_and_german_pretranslation(client):
    from fastapi.testclient import TestClient

    from app import api

    with TestClient(api.create_app()) as anon:
        r_anon = anon.get("/podcasts", headers={"Accept-Language": "de-DE,de;q=0.9"})
        assert r_anon.status_code == 200
        assert '<body class="unsigned-in">' in r_anon.text
        assert "Öffentliche Nachrichten-Podcasts" in r_anon.text

    r_auth = client.get("/podcasts", headers={"Accept-Language": "en-US,en;q=0.9"})
    assert r_auth.status_code == 200
    assert 'unsigned-in' not in r_auth.text
    assert "Public News Podcasts" in r_auth.text

