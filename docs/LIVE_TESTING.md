# Live Testing in Obsidian (Windows Host + WSL Agent)

This guide describes how to run an isolated desktop Obsidian instance on Windows with Chrome DevTools Protocol (CDP) enabled so an agent running in WSL can deploy builds, hot-reload the plugin, inspect DOM/styles, capture screenshots, and test workflows live.

---

## 1. User Setup (Windows Host)

### Launch an isolated Obsidian test instance
Pass `--user-data-dir` so the test instance runs side-by-side with your main Obsidian without colliding with Electron's single-instance lock:

```powershell
& "C:\Program Files\Obsidian\Obsidian.exe" `
  --user-data-dir="D:\Temporary\Obsidian\user-data-test" `
  --remote-debugging-port=9222 `
  "obsidian://open?path=D%3A%5CTemporary%5CObsidian%5CTesting"
```

* Confirm the terminal logs `DevTools listening on ws://127.0.0.1:9222/...`.
* The first time you use a fresh `--user-data-dir`, open `D:\Temporary\Obsidian\Testing` as a vault and enable **Bible Search Modal** in **Settings → Community plugins**.

### Expose port 9222 to WSL2 (NAT mode)
Chromium binds `--remote-debugging-port` to `127.0.0.1` only. Forward the WSL host gateway IP (e.g. `172.19.96.1`) to `127.0.0.1:9222` in an **Administrator PowerShell**:

```powershell
netsh interface portproxy add v4tov4 listenaddress=172.19.96.1 listenport=9222 connectaddress=127.0.0.1 connectport=9222
New-NetFirewallRule -DisplayName "WSL Obsidian CDP 9222" -Direction Inbound -LocalPort 9222 -Protocol TCP -Action Allow
```

> **Note:** WSL2's host IP can change after a Windows reboot. Find the current IP from WSL with `ip route | awk '/default/ {print $3}'`.
>
> **Cleanup (optional):**
> ```powershell
> netsh interface portproxy delete v4tov4 listenaddress=172.19.96.1 listenport=9222
> Remove-NetFirewallRule -DisplayName "WSL Obsidian CDP 9222"
> ```

---

## 2. Agent Usage (from WSL)

### Deploy build artifacts
Build and copy the release artifacts directly into the test vault plugin folder:

```bash
npm run build
cp main.js manifest.json styles.css /mnt/d/Temporary/Obsidian/Testing/.obsidian/plugins/bible-search-modal/
```

### Verify CDP connectivity
```bash
WIN_IP=$(ip route | awk '/default/ {print $3}')
curl -s "http://${WIN_IP}:9222/json/list"
```
Look for the `"type": "page"` entry and its `webSocketDebuggerUrl`.

### Drive Obsidian via CDP (Node 22+ built-in `WebSocket`)
Connect to `webSocketDebuggerUrl` and send JSON-RPC messages (`Runtime.evaluate`, `Page.captureScreenshot`, `Runtime.enable` for console/exception capture).

**Useful `Runtime.evaluate` snippets:**

| Action | Expression |
| --- | --- |
| Hot-reload plugin | `await app.plugins.disablePlugin('bible-search-modal'); await app.plugins.enablePlugin('bible-search-modal');` |
| Open search modal | `app.commands.executeCommandById('bible-search-modal:bible-search-open'); undefined;` |
| Open settings tab | `app.setting.open(); app.setting.openTabById('bible-search-modal'); undefined;` |
| Switch theme | `app.changeTheme('moonstone')` (Light) / `app.changeTheme('obsidian')` (Dark) |
| Type search query | `const i = document.querySelector('.bible-search-modal .bible-search-input'); i.focus(); i.value = 'John 3:16'; i.dispatchEvent(new Event('input', { bubbles: true }));` |
| Capture screenshot | CDP method `Page.captureScreenshot` with `{ format: 'png' }` (returns base64 PNG) |

### Gotchas
* **Avoid circular serialization errors:** When using `Runtime.evaluate` with `returnByValue: true`, append `; undefined;` to expressions that return Obsidian objects (like `app.setting.openTabById(...)`).
* **Leave the vault clean:** If testing verse insertion, save and restore `app.workspace.activeLeaf.view.editor.getValue()`, close modals/settings, and restore the user's original theme when finished.
