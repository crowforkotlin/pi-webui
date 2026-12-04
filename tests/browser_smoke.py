"""Drive the real OMP TUI and WebUI without access to external services.

Requires OMP, tmux, Python Playwright with Chromium, and a Linux loopback-only
network namespace. Run from the repository root:

    unshare --user --map-root-user --net sh -c \
      'ip link set lo up && exec python -I tests/browser_smoke.py --screenshots'

Omit --screenshots to leave docs/images untouched.
"""

import argparse
from contextlib import contextmanager
from http.client import HTTPConnection, RemoteDisconnected
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import tempfile
from threading import Event, Thread
import time
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


REPO = Path(__file__).resolve().parents[1]
PORT = 3431
ORIGIN = f"http://127.0.0.1:{PORT}"
KEY_PATTERN = re.compile(r"#key=[a-f0-9]{64}")
FIXTURE_KEY = "browser-smoke-placeholder-not-a-real-key"
STARTUP_URL = "http://127.0.0.1:9/v1"
MODEL_URL = "http://127.0.0.1:9/example-model/v1"
CHAT_PROMPTS = ("Fixture turn one", "Fixture turn two", "Fixture turn to stop")
CHAT_REPLIES = (
    "Fixture reply one. Here is the original command:\n\n```sh\nomp config get cycleOrder\n```",
    "Fixture reply two. Your earlier message is still in this conversation.",
    "Fixture partial reply",
)


def reply_summary(index):
    return CHAT_REPLIES[index].split('\n', 1)[0]
def wait_for(check, description, timeout=20):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        value = check()
        if value:
            return value
        time.sleep(0.1)
    raise AssertionError(f"Timed out waiting for {description}")


@contextmanager
def synthetic_provider():
    seen = []
    release = Event()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            if (self.path != "/v1/chat/completions" or not 0 < length <= 256 * 1024):
                self.send_error(400, "Unexpected fixture request")
                return
            body = json.loads(self.rfile.read(length))
            def text(content):
                value = content if isinstance(content, str) else "".join(part.get("text", "") for part in content)
                # Native OMP prefixes a reminder containing the isolated worker path.
                return re.sub(r"<system-reminder>.*?</system-reminder>", "", value, flags=re.DOTALL).strip()

            received = [(m["role"], text(m["content"])) for m in body["messages"] if m["role"] in {"user", "assistant"}]
            index = len(seen)
            expected = []
            for prompt, reply in zip(CHAT_PROMPTS[:index], CHAT_REPLIES[:index]):
                expected.extend((("user", prompt), ("assistant", reply)))
            if index < len(CHAT_PROMPTS):
                expected.append(("user", CHAT_PROMPTS[index]))
            if index >= len(CHAT_PROMPTS) or received != expected or body.get("model") != "initial-model":
                self.send_response(400)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            seen.append(index)
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()

            def chunk(delta, finish_reason=None):
                data = {"id": f"fixture-{index}", "object": "chat.completion.chunk", "created": 1,
                        "model": body["model"], "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}]}
                self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())
                self.wfile.flush()

            chunk({"role": "assistant", "content": CHAT_REPLIES[index]})
            if index == 2:
                # Do not send a natural completion: the browser must explicitly stop this stream.
                release.wait(timeout=30)
                return
            chunk({}, "stop")
            self.wfile.write(b"data: [DONE]\n\n")

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1", seen
        finally:
            release.set()
            server.shutdown()
            thread.join()


class Terminals:
    def __init__(self, root, omp):
        self.root = root
        self.omp = omp
        self.home = root / "home"
        self.agent = self.home / ".omp" / "agent"
        self.agent.mkdir(parents=True)
        self.cwd = root / "workspace"
        self.cwd.mkdir()
        self.env = {
            "HOME": str(self.home),
            "LANG": "C.UTF-8",
            "PATH": f"{Path(omp).parent}{os.pathsep}{os.environ['PATH']}",
            "SHELL": "/bin/sh",
            "OMP_SKIP_SETUP": "1",
            "PI_CODING_AGENT_DIR": str(self.agent),
        }
        for variable in ("XDG_CACHE_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "TMPDIR"):
            path = self.home / variable.lower()
            path.mkdir(mode=0o700)
            self.env[variable] = str(path)
        # JSON is a YAML subset; no Python YAML dependency is needed for the fixture.
        self.models = self.agent / "models.yml"
        self.models.write_text(json.dumps({"providers": {"example": {
            "api": "openai-completions",
            "baseUrl": STARTUP_URL,
            "apiKey": FIXTURE_KEY,
            "models": [{"id": "example-model", "name": "Example Model"}],
        }}}), encoding="utf-8")
        (self.agent / "config.yml").write_text(json.dumps({
            "startup": {"setupWizard": False, "checkUpdate": False},
            "update": {"auto": False},
            "marketplace": {"autoUpdate": False},
            "modelRoles": {"default": "example/example-model"},
        }), encoding="utf-8")
        self.tmux_command = ["tmux", "-f", "/dev/null", "-S", str(root / "tmux.sock")]

    def tmux(self, *args, check=True):
        return subprocess.run(
            [*self.tmux_command, *args], env=self.env, text=True,
            cwd=self.cwd, capture_output=True, timeout=10, check=check,
        )

    def capture(self, name):
        return self.tmux("capture-pane", "-t", f"={name}:", "-J", "-p", check=False).stdout

    def diagnostic(self, name):
        text = self.capture(name)
        text = KEY_PATTERN.sub("#key=<redacted>", text)
        return text.replace(str(self.root), "<fixture>").strip() or "terminal exited"

    def launch(self, name, development=False, profile=None):
        command = ["npm", "--prefix", str(REPO), "run", "dev", "--"] if development else [
            self.omp, "--no-extensions", "--extension", str(REPO / "index.ts"),
        ]
        model_flags = ["--profile", profile] if profile else ["--model", "example/example-model"]
        self.tmux(
            "new-session", "-d", "-s", name, "-x", "280", "-y", "38", "-c", str(self.cwd),
            *command, "--cwd", str(self.cwd),
            "--offline", "--no-skills", "--no-rules", "--no-context-files", "--no-lsp",
            "--no-session", "--no-title", "--prepaint=off", "--motion=none", *model_flags,
        )
        if profile:  # Fresh profile has no fixture model; link() waits for the TUI notification instead.
            return
        def ready():
            screen = self.capture(name)
            if "Failed to load extension" in screen:
                raise AssertionError(f"OMP could not load the extension in {name}")
            return "Example Model" in screen

        try:
            wait_for(ready, f"OMP model in {name}")
        except AssertionError as error:
            raise AssertionError(f"{error}\n{self.diagnostic(name)}") from None

    def command(self, name, text):
        self.tmux("send-keys", "-t", f"={name}:", "-l", text)
        self.tmux("send-keys", "-t", f"={name}:", "Enter")

    def link(self, name, prefix):
        result = re.compile(rf"{prefix}: ({re.escape(ORIGIN)}/#key=[a-f0-9]{{64}})")

        def read_link():
            screen = self.capture(name)
            match = result.search(screen)
            if match:
                return match.group(1)
            if "WebUI failed to start" in screen:
                raise AssertionError(f"/pi-webui failed in {name}\n{self.diagnostic(name)}")

        try:
            return wait_for(read_link, f"{prefix} link in {name}")
        except AssertionError as error:
            raise AssertionError(f"{error}\n{self.diagnostic(name)}") from None

    def close(self):
        self.tmux("kill-server", check=False)


def health():
    connection = HTTPConnection("127.0.0.1", PORT, timeout=1)
    try:
        connection.request("GET", "/health")
        response = connection.getresponse()
        assert response.status == 200 and response.read() == b'{"service":"pi-webui/1"}'
        return True
    except (ConnectionRefusedError, ConnectionResetError, RemoteDisconnected):
        return False
    finally:
        connection.close()


def visit(page, route, heading):
    nav = page.locator(f'#sidebar a[data-route="{route}"]')
    current = urlsplit(page.url).fragment or "dashboard"
    if current != route:
        nav.click()
    expect(nav).to_have_attribute("aria-current", "page")
    expect(page.get_by_role("heading", name=heading, exact=True)).to_be_visible()
    expect(page.locator("#view")).to_have_attribute("aria-busy", "false")
    expect(page.get_by_role("button", name="Retry", exact=True)).to_have_count(0)
    expect(page.get_by_text("Some data could not be loaded.", exact=True)).to_have_count(0)


def save_dialog(page):
    dialog = page.get_by_role("dialog")
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/config"
                              and res.request.method == "POST") as saved:
        dialog.get_by_role("button", name="Save", exact=True).click()
    response = saved.value
    assert response.ok, f"Configuration save returned HTTP {response.status}: {response.json().get('error')}"
    payload = response.text()
    assert FIXTURE_KEY not in payload, "Stored fixture key was returned by the config API"
    expect(dialog).to_be_hidden()


def edit_models(page, terminals, provider_url):
    visit(page, "providers", "Configured providers")
    fixture_provider = page.get_by_role("row").filter(has=page.get_by_role("cell", name="example", exact=True))
    expect(fixture_provider.get_by_text("Key saved", exact=True)).to_be_visible()
    fixture_provider.get_by_role("button", name="Edit", exact=True).click()
    dialog = page.get_by_role("dialog")
    expect(dialog.locator('[name="apiKey"]')).to_have_value("")
    dialog.get_by_role("button", name="Cancel", exact=True).click()
    page.get_by_role("button", name="Add provider", exact=True).click()
    dialog.get_by_label("Provider ID", exact=True).fill("browser-smoke")
    dialog.locator('select[name="api"]').select_option("openai-completions")
    dialog.get_by_label("Base URL", exact=True).fill(provider_url)
    dialog.get_by_label("Initial model ID", exact=True).fill("initial-model")
    dialog.locator('select[name="auth"]').select_option("none")
    save_dialog(page)
    row = page.get_by_role("row").filter(has=page.get_by_role("cell", name="browser-smoke", exact=True))
    expect(row.get_by_role("cell", name="No authentication", exact=True)).to_be_visible()
    for action, status in (("Disable globally", "Disabled"), ("Enable globally", "Enabled")):
        row.get_by_role("button", name=action, exact=True).click()
        with page.expect_response(lambda res: urlsplit(res.url).path == "/api/config"
                                  and res.request.method == "POST") as updated:
            dialog.get_by_role("button", name=action, exact=True).click()
        assert updated.value.ok
        assert ("browser-smoke" in updated.value.json()["disabledProviderIds"]) == (status == "Disabled")
        expect(row.get_by_role("cell", name=status, exact=True)).to_be_visible()
        visit(page, "chat", "Native OMP conversation")
        expect(page.locator("#chat-model")).to_have_attribute("aria-busy", "false")
        expect(page.locator('#chat-model-menu [role="option"]', has_text="browser-smoke / initial-model")).to_have_count(0 if status == "Disabled" else 1)
        visit(page, "providers", "Configured providers")

    visit(page, "models", "Configured models")
    expect(page.get_by_role("heading", name="Native model catalog", exact=True)).to_be_visible()
    page.get_by_role("button", name="Add model", exact=True).click()
    dialog.locator('select[name="provider"]').select_option("browser-smoke")
    dialog.get_by_label("Model ID", exact=True).fill("second-model")
    dialog.get_by_label("Display name", exact=True).fill("Second Model")
    dialog.get_by_label("Context window", exact=True).fill("8192")
    dialog.get_by_label("Maximum output tokens", exact=True).fill("512")
    save_dialog(page)
    expect(page.locator("#view table").first.get_by_text("Second Model", exact=True)).to_be_visible()

    visit(page, "endpoints", "Endpoint mappings")
    row = page.get_by_role("row").filter(has=page.get_by_role("cell", name="second-model", exact=True))
    expect(row.get_by_role("cell", name=provider_url, exact=True)).to_be_visible()
    row.get_by_role("button", name="Add model override", exact=True).click()
    dialog.get_by_label("Override URL", exact=True).fill(MODEL_URL)
    dialog.locator('input[name="confirm"]').check()
    save_dialog(page)
    expect(row.get_by_role("cell", name=MODEL_URL, exact=True)).to_be_visible()

    page.reload(wait_until="domcontentloaded")
    visit(page, "endpoints", "Endpoint mappings")
    expect(row.get_by_role("cell", name=MODEL_URL, exact=True)).to_be_visible()

    visit(page, "models", "Configured models")
    initial = page.locator("#view table").first.get_by_role("row").filter(has_text="initial-model")
    initial.get_by_role("button", name="Edit", exact=True).click()
    # Avoid OMP's reasoning capability probes; this fixture only handles conversation turns.
    dialog.locator('select[name="reasoning"]').select_option("false")
    save_dialog(page)
    # The server writes native YAML in the isolated agent directory and preserves the fixture key.
    native = terminals.models.read_text(encoding="utf-8")
    for value in (FIXTURE_KEY, "browser-smoke:", "auth: none", "id: initial-model", "id: second-model", MODEL_URL):
        assert value in native, "The fixture models file did not contain the saved configuration"
    assert native.count("apiKey:") == 1, "The no-auth provider must not write a key"


def backups_smoke(page, terminals):
    visit(page, "backups", "Configuration snapshots")
    dialog = page.get_by_role("dialog")
    native = terminals.models.read_bytes()
    page.get_by_role("button", name="Create snapshot", exact=True).click()
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/config"
                              and res.request.method == "POST") as created:
        dialog.get_by_role("button", name="Create snapshot", exact=True).click()
    assert created.value.ok and FIXTURE_KEY not in created.value.text()
    expect(dialog).to_be_hidden()
    backups = created.value.json()["backups"]
    assert backups and not any("raw" in backup for backup in backups)

    with page.expect_download() as exported:
        page.get_by_role("button", name="Export portable JSON", exact=True).click()
    raw = exported.value.path().read_text(encoding="utf-8")
    assert FIXTURE_KEY not in raw
    portable = json.loads(raw)
    portable["scopes"]["global"]["providers"][0]["models"][0]["data"]["name"] = "Imported name"
    page.locator("#import-file").set_input_files({
        "name": "fixture.json", "mimeType": "application/json", "buffer": json.dumps(portable).encode(),
    })
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/config"
                              and res.request.method == "POST") as imported:
        dialog.get_by_role("button", name="Import portable JSON", exact=True).click()
    assert imported.value.ok and FIXTURE_KEY not in imported.value.text()
    expect(dialog).to_be_hidden()
    assert "Imported name" in terminals.models.read_text(encoding="utf-8")

    # Both the manual snapshot and the import's automatic snapshot hold the original file.
    model_snapshots = page.get_by_role("row").filter(has=page.get_by_role("cell", name="Models", exact=True))
    model_snapshots.first.get_by_role("button", name="Restore", exact=True).click()
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/config"
                              and res.request.method == "POST") as restored:
        dialog.get_by_role("button", name="Restore", exact=True).click()
    assert restored.value.ok and FIXTURE_KEY not in restored.value.text()
    expect(dialog).to_be_hidden()
    assert terminals.models.read_bytes() == native


def library_smoke(page, terminals):
    visit(page, "prompts", "System prompts")
    page.locator('[data-prompt-index="0"]').click()
    editor = page.locator("#prompt-content")
    expect(editor).to_be_visible()
    editor.fill("# Smoke prompt\n")
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/prompts" and res.request.method == "POST") as saved:
        page.get_by_role("button", name="Save", exact=True).click()
    assert saved.value.ok, f"Prompt save returned HTTP {saved.value.status}"
    assert (terminals.agent / "APPEND_SYSTEM.md").read_text(encoding="utf-8") == "# Smoke prompt\n"

    visit(page, "skills", "Skills")
    expect(page.get_by_text("No files yet.", exact=True)).to_be_visible()
    page.get_by_role("button", name="New", exact=True).click()
    dialog = page.get_by_role("dialog")
    dialog.locator('input[name="name"]').fill("smoke-skill")
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/resources" and res.request.method == "POST") as created:
        dialog.get_by_role("button", name="Create", exact=True).click()
    assert created.value.ok, f"Skill create returned HTTP {created.value.status}"
    expect(page.get_by_text("smoke-skill", exact=True).first).to_be_visible()
    assert (terminals.agent / "skills" / "smoke-skill" / "SKILL.md").is_file()

    visit(page, "agents", "Agents")
    expect(page.get_by_text("No files yet.", exact=True)).to_be_visible()
    visit(page, "hooks", "Hooks")
    expect(page.get_by_role("link", name="Before tool", exact=True)).to_have_attribute("aria-current", "page")
    page.get_by_role("link", name="After tool", exact=True).click()
    expect(page.get_by_text("No files yet.", exact=True)).to_be_visible()
    visit(page, "extensions", "Extensions")
    expect(page.get_by_text("No files yet.", exact=True)).to_be_visible()
    visit(page, "tools", "Tools")
    expect(page.get_by_text("No files yet.", exact=True)).to_be_visible()

    visit(page, "memory", "Memory")
    memory = page.locator("#memory-backend")
    expect(memory).to_have_value("off")
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/native-settings" and res.request.method == "POST") as changed:
        memory.select_option("local")
    assert changed.value.ok, f"Memory save returned HTTP {changed.value.status}"

    visit(page, "keybindings", "Keybindings")
    page.get_by_role("button", name="Add keybinding", exact=True).click()
    dialog = page.get_by_role("dialog")
    dialog.locator('input[name="action"]').fill("app.plan.toggle")
    dialog.locator('input[name="chords"]').fill("Alt+Shift+P")
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/keybindings" and res.request.method == "POST") as keyed:
        dialog.get_by_role("button", name="Save", exact=True).click()
    assert keyed.value.ok, f"Keybinding save returned HTTP {keyed.value.status}"
    expect(page.get_by_text("app.plan.toggle", exact=True)).to_be_visible()
    assert "app.plan.toggle: Alt+Shift+P" in (terminals.agent / "keybindings.yml").read_text(encoding="utf-8")


def mobile_smoke(page):
    page.set_viewport_size({"width": 375, "height": 812})
    page.emulate_media(reduced_motion="reduce")
    toggle = page.get_by_role("button", name="Toggle navigation", exact=True)
    expect(toggle).to_have_attribute("aria-expanded", "false")
    toggle.click()
    expect(toggle).to_have_attribute("aria-expanded", "true")
    assert page.locator("#sidebar").evaluate("el => getComputedStyle(el).transitionDuration === '0s'")
    visit(page, "settings", "WebUI preferences")
    expect(toggle).to_have_attribute("aria-expanded", "false")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def choose_chat_model(page):
    page.locator("#chat-model").click()
    page.locator('#chat-model-menu [role="option"]').filter(has_text="browser-smoke / initial-model").click()


def chat_smoke(page):
    visit(page, "chat", "Native OMP conversation")
    model = page.locator("#chat-model")
    expect(model).to_have_attribute("aria-haspopup", "listbox")
    prompt = page.locator("#prompt")
    send = page.get_by_role("button", name="Send", exact=True)
    chat_route = re.compile(r"#chat\?.*\bid=")
    transcript = page.locator("#messages article")
    for index in range(2):
        expect(model).to_be_enabled()
        choose_chat_model(page)
        prompt.fill(CHAT_PROMPTS[index])
        send.click()
        expect(page).to_have_url(chat_route)
        expect(transcript.nth(index * 2)).to_contain_text(CHAT_PROMPTS[index], timeout=15_000)
        expect(transcript.nth(index * 2 + 1)).to_contain_text(reply_summary(index), timeout=15_000)
        expect(send).to_be_enabled(timeout=15_000)
    expect(transcript).to_have_count(4)
    expect(transcript.nth(1).locator('pre code')).to_have_text('omp config get cycleOrder\n')
    expect(transcript.nth(1).get_by_role('button', name='Copy code')).to_be_visible()

    conversation = page.url
    page.reload(wait_until="domcontentloaded")
    expect(page).to_have_url(conversation)
    expect(transcript).to_have_count(4, timeout=15_000)
    for index in range(2):
        expect(transcript.nth(index * 2)).to_contain_text(CHAT_PROMPTS[index])
        expect(transcript.nth(index * 2 + 1)).to_contain_text(reply_summary(index))

    expect(model).to_be_enabled()
    choose_chat_model(page)
    prompt.fill(CHAT_PROMPTS[2])
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/chat"
                              and res.request.method == "POST") as started:
        send.click()
        expect(page.locator("#live .assistant")).to_contain_text(CHAT_REPLIES[2], timeout=15_000)
    with page.expect_response(lambda res: urlsplit(res.url).path == "/api/sessions"
                              and res.request.method == "POST") as stopped:
        page.get_by_role("button", name="Stop", exact=True).click()
    assert stopped.value.ok, f"Stop returned HTTP {stopped.value.status}"
    assert started.value.ok, f"Chat returned HTTP {started.value.status}"
    expect(page.get_by_role("button", name="Stop", exact=True)).to_have_count(0, timeout=15_000)
    expect(send).to_be_enabled(timeout=15_000)
    expect(page.locator("#toast")).to_have_text("Stopped")
    expect(page.locator("#toast")).to_have_attribute("data-type", "success")
    page.reload(wait_until="domcontentloaded")
    expect(page).to_have_url(conversation)
    for index in range(2):
        expect(transcript.nth(index * 2)).to_contain_text(CHAT_PROMPTS[index])
        expect(transcript.nth(index * 2 + 1)).to_contain_text(reply_summary(index))
    expect(send).to_be_enabled()


def session_visibility_smoke(page):
    conversation = urlsplit(page.url).fragment
    visit(page, "sessions", "Session history")
    link_selector = f'a[href="#{conversation}"]'
    row = page.locator("#matches").get_by_role("row").filter(has=page.locator(link_selector))
    session_link = row.locator(link_selector)
    expect(row).to_have_count(1)
    title = session_link.inner_text()
    row.get_by_role("button", name="Hide from WebUI", exact=True).click()
    page.get_by_role("dialog").get_by_role("button", name="Hide from WebUI", exact=True).click()
    expect(page.get_by_text("No conversation history yet.", exact=True)).to_be_visible()
    page.get_by_role("button", name="View hidden sessions", exact=True).click()
    hidden = page.get_by_role("row").filter(has=page.get_by_text(title, exact=True))
    hidden.get_by_role("button", name="Restore session", exact=True).click()
    expect(page.get_by_text("No hidden conversations.", exact=True)).to_be_visible()
    page.get_by_role("button", name="View visible sessions", exact=True).click()
    expect(session_link).to_be_visible()
    session_link.click()
    expect(page.locator("#messages article").nth(1)).to_contain_text(reply_summary(0))


def native_settings_smoke(page, terminals):
    item = page.locator('[data-setting-key="startup.quiet"]')
    item.locator('select[name=value]').select_option('true')
    with page.expect_response(lambda res: urlsplit(res.url).path == '/api/native-settings'
                              and res.request.method == 'POST') as saved:
        item.get_by_role('button', name='Save', exact=True).click()
    assert saved.value.ok
    expect(page.get_by_text('Saved native setting: startup.quiet', exact=True)).to_be_visible()
    global_settings = terminals.agent / 'config.yml'
    assert re.search(r'quiet["\s]*:\s*true', global_settings.read_text())
    page.once('dialog', lambda dialog: dialog.accept())
    item.get_by_role('button', name='Reset', exact=True).click()
    expect(page.get_by_text('Reset native setting: startup.quiet', exact=True)).to_be_visible()
    assert 'quiet' not in global_settings.read_text()


def roles_smoke(page, terminals):
    visit(page, 'roles', 'Model roles')
    expect(page.get_by_text('example/example-model', exact=True)).to_be_visible()
    dialog = page.get_by_role('dialog')
    page.get_by_role('button', name='Add role', exact=True).click()
    dialog.get_by_label('Role', exact=True).fill('review')
    dialog.locator('[name=selector]').fill('browser-smoke/initial-model')
    save_dialog(page)
    expect(page.get_by_text('browser-smoke/initial-model', exact=True)).to_be_visible()
    page.locator('[name=order]').fill('review, default')
    page.get_by_role('button', name='Save order', exact=True).click()
    expect(page.get_by_role('button', name='Use inherited order', exact=True)).to_be_visible()
    page.get_by_role('button', name='Save as preset', exact=True).click()
    dialog.get_by_label('Name', exact=True).fill('browser-fixture')
    save_dialog(page)
    expect(page.get_by_text('browser-fixture', exact=True)).to_be_visible()
    native = (terminals.agent / 'config.yml').read_text()
    assert 'review: browser-smoke/initial-model' in native and 'browser-fixture:' in native
    page.locator('select[name=role-scope]').select_option('project')
    expect(page.get_by_text('Only assignments in the project file are shown. Other roles may be inherited.', exact=True)).to_be_visible()
    page.get_by_role('button', name='Add role', exact=True).click()
    dialog.get_by_label('Role', exact=True).fill('review')
    dialog.locator('[name=selector]').fill('example/example-model')
    save_dialog(page)
    assert 'review: example/example-model' in (terminals.cwd / '.omp' / 'config.yml').read_text()
    assert (terminals.agent / 'config.yml').read_text() == native
    def native_setting(key):
        result = subprocess.run([terminals.omp, 'config', 'get', key, '--json'], env=terminals.env,
                                cwd=terminals.cwd, text=True, capture_output=True, timeout=10, check=True)
        return json.loads(result.stdout)['value']
    assert native_setting('cycleOrder') == ['review', 'default']
    assert native_setting('modelPresets')['browser-fixture']['modelRoles']['review'] == 'browser-smoke/initial-model'


def mcp_smoke(page, terminals):
    visit(page, 'mcp', 'MCP configuration')
    expect(page.get_by_text('No MCP servers configured.', exact=True)).to_be_visible()
    dialog = page.get_by_role('dialog')
    page.get_by_role('button', name='Add MCP endpoint', exact=True).click()
    dialog.get_by_label('Name', exact=True).fill('browser-fixture')
    dialog.locator('[name=url]').fill('http://127.0.0.1:9/mcp')
    dialog.get_by_role('button', name='Save', exact=True).click()
    expect(dialog).to_be_hidden()
    expect(page.get_by_text('browser-fixture', exact=True)).to_be_visible()
    path = terminals.agent / 'mcp.json'
    assert json.loads(path.read_text())['mcpServers']['browser-fixture']['url'] == 'http://127.0.0.1:9/mcp'
    page.get_by_role('button', name='Edit', exact=True).click()
    dialog.locator('select[name=transport]').select_option('sse')
    dialog.get_by_role('button', name='Save', exact=True).click()
    expect(dialog).to_be_hidden()
    expect(page.get_by_role('cell', name='Legacy SSE', exact=True)).to_be_visible()
    page.get_by_role('button', name='Delete', exact=True).click()
    dialog.get_by_role('button', name='Delete', exact=True).click()
    expect(page.get_by_text('No MCP servers configured.', exact=True)).to_be_visible()
    assert json.loads(path.read_text())['mcpServers']['browser-fixture'] == {'enabled': False}


def browser_smoke(link, terminals, screenshots, provider_url):
    captures = {}
    faults = []
    requested = []
    held_catalog = []
    delay_catalog = True
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True, env=terminals.env)
        context = browser.new_context(viewport={"width": 1440, "height": 980}, locale="en-US", color_scheme="light")
        page = context.new_page()
        page.set_default_timeout(10_000)
        page.on("pageerror", lambda error: faults.append(f"JavaScript: {error}"))
        page.on("console", lambda message: faults.append(f"Console: {message.text}") if message.type == "error" else None)
        page.on("response", lambda res: faults.append(f"HTTP {res.status} {urlsplit(res.url).path}") if res.status >= 400 else None)

        def request_failed(req):
            path = urlsplit(req.url).path
            # readEvents cancels its reader when done; Chromium can report this as a network abort.
            if (req.method, path, req.failure) != ("POST", "/api/chat", "net::ERR_ABORTED"):
                faults.append(f"Request failed: {path}: {req.failure}")

        page.on("requestfailed", request_failed)

        def route_request(route):
            target = urlsplit(route.request.url)
            requested.append(target.path)
            if f"{target.scheme}://{target.netloc}" != ORIGIN:
                faults.append(f"Unexpected request: {route.request.method} {target.path}")
                route.abort()
            elif target.path == "/api/models" and delay_catalog:
                held_catalog.append(route)
            else:
                route.continue_()

        context.route("**/*", route_request)
        page.goto(link, wait_until="domcontentloaded")
        visit(page, "dashboard", "Your OMP workspace")
        assert not urlsplit(page.url).fragment, "Private URL fragment was not removed"
        expect(page.get_by_text("No conversation history yet.", exact=True)).to_be_visible()
        if screenshots:
            captures["dashboard.png"] = page.screenshot(animations="disabled")
        assert set(p for p in requested if p.startswith('/api/')) == {'/api/status', '/api/config', '/api/sessions'}
        visit(page, "chat", "Native OMP conversation")
        expect(page.locator('#prompt')).to_be_editable()
        expect(page.get_by_role("button", name="Send", exact=True)).to_be_enabled()
        expect(page.locator('#chat-model')).to_have_attribute('aria-busy', 'true')
        expect(page.locator('#chat-model-status')).to_have_text('Loading models…')
        assert len(held_catalog) == 1
        delay_catalog = False
        held_catalog.pop().continue_()
        expect(page.locator('#chat-model')).to_have_attribute('aria-busy', 'false')
        visit(page, "sessions", "Session history")
        expect(page.get_by_text("No conversation history yet.", exact=True)).to_be_visible()
        expect(page.locator("[name=workspace]")).to_have_value("")
        visit(page, "workspaces", "Workspaces")
        expect(page.get_by_text("Current workspace", exact=True)).to_be_visible()
        visit(page, "plugins", "Manage OMP plugins")
        expect(page.get_by_text("No installed plugins reported.", exact=True)).to_be_visible()
        visit(page, "backups", "Configuration snapshots")
        expect(page.get_by_text("No local snapshots.", exact=True)).to_be_visible()
        visit(page, "settings", "WebUI preferences")
        expect(page.get_by_role("heading", name="Native OMP settings", exact=True)).to_be_visible()
        theme = page.locator('select[name="theme"]')
        language = page.locator('select[name="language"]')
        theme.select_option("dark")
        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        language.select_option("zh")
        expect(page.get_by_role("heading", name="WebUI 偏好设置", exact=True)).to_be_visible()
        page.reload(wait_until="domcontentloaded")
        expect(page.get_by_role("heading", name="WebUI 偏好设置", exact=True)).to_be_visible()
        expect(page.locator("html")).to_have_attribute("lang", "zh-CN")
        expect(page.locator("html")).to_have_attribute("data-theme", "dark")
        page.locator('[name="language"]').select_option("en")
        expect(page.get_by_role("heading", name="WebUI preferences", exact=True)).to_be_visible()
        expect(page.get_by_role("button", name="All groups", exact=True)).to_be_visible()
        page.get_by_role("searchbox", name="Search native settings").fill("startup.quiet")
        expect(page.locator('[data-setting-key="startup.quiet"]')).to_be_visible()
        if screenshots:
            captures["settings.png"] = page.screenshot(animations="disabled")
        native_settings_smoke(page, terminals)
        edit_models(page, terminals, provider_url)
        roles_smoke(page, terminals)
        mcp_smoke(page, terminals)
        backups_smoke(page, terminals)
        library_smoke(page, terminals)
        chat_smoke(page)
        if screenshots:
            expect(page.locator('#chat-model')).to_have_attribute('aria-busy', 'false')
            captures["chat.png"] = page.screenshot(animations="disabled")
        session_visibility_smoke(page)
        visit(page, "workspaces", "Workspaces")
        current_row = page.get_by_role("row").filter(has=page.get_by_text("/workspace", exact=False)).first
        expect(current_row.locator("td").nth(2)).to_have_text("1")
        mobile_smoke(page)
        expect(page.locator("#toast[data-type='error']")).to_be_hidden()
        assert not faults, "Browser reported errors:\n" + "\n".join(faults)
        browser.close()
    return captures


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--screenshots", action="store_true", help="Update dashboard.png, settings.png and chat.png after the smoke test passes")
    args = parser.parse_args()
    if {name for _, name in socket.if_nameindex()} != {"lo"}:
        parser.error("Run inside a loopback-only network namespace; see --help for the command.")
    omp = shutil.which("omp")
    if not omp or not shutil.which("tmux"):
        parser.error("OMP and tmux must be in PATH.")
    with tempfile.TemporaryDirectory(prefix="pi-webui-demo-") as temporary:
        terminals = Terminals(Path(temporary).resolve(), omp)
        try:
            assert not health(), "The fixture port is already occupied"
            terminals.launch("owner", development=True)
            link = terminals.link("owner", "WebUI")
            assert health(), "npm run dev did not start a WebUI listener on OMP startup"
            terminals.launch("visitor")
            terminals.command("visitor", "/pi-webui")
            assert terminals.link("visitor", "Reused WebUI") == link, "The visitor did not reuse the owner's private link"
            terminals.command("visitor", "/pi-webui stop")
            wait_for(lambda: "This terminal does not own a running WebUI." in terminals.capture("visitor"), "visitor stop notification")
            assert health(), "Stopping in the visitor terminal closed the owner's listener"
            print("PASS: npm run dev started WebUI in OMP, and a second terminal reused it without stopping the owner.", flush=True)

            with synthetic_provider() as (provider_url, turns):
                captures = browser_smoke(link, terminals, args.screenshots, provider_url)
                assert turns == [0, 1, 2], "The synthetic provider did not receive exactly three fixture turns"
            print("PASS: Chromium rendered all pages, saved native configuration, restored a snapshot, and checked narrow layout and reduced motion.", flush=True)
            print("PASS: Browser Chat completed two loopback SSE turns, stopped the third, and preserved the conversation after reload.", flush=True)
            assert health(), "Closing Chromium stopped the listener"
            terminals.command("owner", "/pi-webui stop")
            wait_for(lambda: not health(), "owner listener shutdown")
            lease = terminals.agent / "pi-webui" / f"listener-{PORT}.json"
            assert not lease.exists()
            print("PASS: Owner stop closed the listener and removed its lease.", flush=True)

            terminals.launch("fresh-profile", development=True, profile="pi-webui-test")
            fresh_link = terminals.link("fresh-profile", "WebUI")
            fresh = HTTPConnection("127.0.0.1", PORT, timeout=2)
            try:
                fresh.request("GET", "/api/config", headers={"Authorization": "Bearer " + urlsplit(fresh_link).fragment[4:]})
                result = fresh.getresponse()
                assert result.status == 200
                config = json.loads(result.read())
                expected = terminals.home / ".omp" / "profiles" / "pi-webui-test" / "agent" / "models.yml"
                assert config["path"] == str(expected) and config["providers"] == []
            finally:
                fresh.close()
            terminals.command("fresh-profile", "/pi-webui stop")
            wait_for(lambda: not health(), "test profile listener shutdown")
            print("PASS: A fresh OMP profile started WebUI without a model and exposed only that profile's configuration.", flush=True)

            terminals.launch("crash-owner")
            terminals.command("crash-owner", "/pi-webui")
            old_link = terminals.link("crash-owner", "WebUI")
            pid = int(terminals.tmux("display-message", "-p", "-t", "=crash-owner:", "#{pane_pid}").stdout)
            os.kill(pid, 9)  # Disposable terminal only: SIGKILL cannot run shutdown hooks.
            wait_for(lambda: not health(), "listener after forced terminal exit")
            terminals.launch("replacement")
            terminals.command("replacement", "/pi-webui")
            assert terminals.link("replacement", "WebUI") != old_link, "The replacement reused the old launch key"
            assert health()
            print("PASS: A fresh terminal replaced the stale listener after forced owner exit.", flush=True)
        finally:
            terminals.close()
    if captures:
        target = REPO / "docs" / "images"
        target.mkdir(parents=True, exist_ok=True)
        for name, data in captures.items():
            (target / name).write_bytes(data)
            print(f"Saved {target / name}")


if __name__ == "__main__":
    main()
