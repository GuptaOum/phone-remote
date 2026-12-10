# Phone Remote

**Give your AI agent a real Android phone, without handing the server your data.**

Claude, Cursor, Codex and other AI agents can read your phone's screen, tap,
type, open apps, read OTPs and move files. You can watch and control it yourself
from a web dashboard. No root. Free and open source (MIT), hosted or
self-hosted.

[End-to-end encryption](#end-to-end-encryption) ·
[Quick start](#quick-start) ·
[What you can ask](#what-you-can-ask) ·
[Safety](#safety)

## Demo

One prompt, and the agent sets the phone's wallpaper on its own. Laptop on the
left, phone on the right:

> `C:\Users\hp\Desktop\phoneimg.jpg set this image as phone wallpaper for both homescreen and lockscreen`

https://github.com/user-attachments/assets/2f5ebf74-f221-4b2c-9a6e-888cfde5c90a

## End-to-end encryption

A remote-control server sits between you and everything on your phone. We built
Phone Remote so that it can **deliver your messages without being able to read
them**.

```mermaid
flowchart LR
    A["Your browser or<br/>AI helper"] <-->|sealed| S["Server<br/>relay only"]
    S <-->|sealed| P["Your phone"]
```

You **pair** once, by typing a code between the two devices. From then on, only
those two hold the keys. **Private mode**, switched on by pairing, makes the
phone refuse anything that is not encrypted.

| | Not paired | Paired | Paired + Private mode |
|---|---|---|---|
| Server can read screens, files and typing between you and the phone | Yes | **No** | **No** |
| Server can read your location | Yes | **No** | **No** |
| A hacked server can open files, tap or type on the phone | Yes | Yes | **No** |
| AI works through the plain server address | Yes | Yes | No |
| AI works through the [encrypted helper](#encrypted-option-end-to-end) | No | Yes | Yes |

**Why it holds up**

- **Keys stay on your devices.** The browser's cannot be exported; the phone's is protected by Android Keystore.
- **A server that swaps keys is caught.** The pairing codes stop matching.
- **Fresh keys every connection.** A key stolen later does not open old traffic.
- **No silent downgrade.** A paired browser never falls back to plain messages.
- **Standard cryptography only:** P-256 ECDH, HKDF-SHA256, AES-256-GCM.
- **Stored files too.** Files in Server storage are locked with a password only you know.

**What it does not hide**

- The server still sees who is connected, when, and how big each message is.
- Your AI company sees whatever your agent reads.
- The dashboard's code is served by the server, so a hacked server could serve a bad page.
- The design has not been reviewed by an outside cryptographer.

Protocol, threat model and tests: [docs/E2EE.md](docs/E2EE.md).

## What you can ask

| | |
|---|---|
| **Check** | *"How's my phone? Battery, storage, anything wrong?"* |
| **Find** | *"Where is my phone? Make it ring."* |
| **Read** | *"Did an OTP come in?"* · *"Summarise my notifications."* |
| **Move files** | *"Get medical.pdf from my phone."* · *"Put this photo on my phone."* |
| **Act** | *"Find Mom on WhatsApp and type 'on my way', but don't send it."* |
| **Clean up** | *"Which apps haven't I used in 3 months?"* |

There are **38 tools** behind this, and the results are trimmed to save tokens:
the agent reads the screen as a short list of buttons and texts, and takes a
screenshot only when it has to.

Because it is a standard MCP server, you can also schedule it (*"every morning,
summarise overnight notifications"*) or build your own agents on it.

## Quick start

1. **Install the app:** [`phone-remote.apk`](https://65-1-96-152.sslip.io/phone-remote.apk). Create an account and grant the permissions it lists.
2. **Connect your agent** to `https://65-1-96-152.sslip.io/mcp` (below).
3. **Approve once.** Sign in with the same account in the browser window that opens. No API key to copy.

**Claude Code** (server and skill together):

```
/plugin marketplace add GuptaOum/phone-remote
/plugin install phone-remote@phone-remote
```

Then run `/mcp`, pick the Phone Remote server and choose *Authenticate*.

| Agent | How to connect |
|---|---|
| Claude app | Add [`phone-remote-plugin.zip`](https://github.com/GuptaOum/phone-remote/releases/latest/download/phone-remote-plugin.zip) as a plugin, or *Settings → Connectors → Add custom connector* with the address |
| OpenAI Codex | `codex mcp add phone-remote --url https://65-1-96-152.sslip.io/mcp`, then `codex mcp login phone-remote` |
| Cursor | [![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=phone-remote&config=eyJ1cmwiOiJodHRwczovLzY1LTEtOTYtMTUyLnNzbGlwLmlvL21jcCJ9) |
| VS Code | In `.vscode/mcp.json`: `{"servers":{"phone-remote":{"type":"http","url":"https://65-1-96-152.sslip.io/mcp"}}}` |
| Antigravity | In `mcp_config.json`: `{"mcpServers":{"phone-remote":{"serverUrl":"https://65-1-96-152.sslip.io/mcp"}}}` |
| Anything else with MCP | Point it at the address |

### Encrypted option (end-to-end)

With the plain address, the server runs the tools, so it can read them. The
**encrypted helper** runs the same tools on your computer instead. It needs
[Node.js](https://nodejs.org) 22 or newer and the latest app.

```bash
git clone https://github.com/GuptaOum/phone-remote
cd phone-remote/server
npm install --omit=dev
cd ..
node agent/index.mjs login
node agent/index.mjs pair
claude mcp add phone-remote-private -- node /full/path/phone-remote/agent/index.mjs
```

During `pair`, tap the lock at the top of the app and choose *Pair a browser*.
Type the computer's code into the phone, then the phone's code into the
computer. Switch off the plain connector in that AI app afterwards.

The last command is for Claude Code; [other AI apps](agent/README.md) take the
same one in their config file. The helper works with AI apps on your computer,
not claude.ai on the web or phone.

### Teach it your phone

The [`phone-remote` skill](plugin/skills/phone-remote) shows agents the
shortcuts and safety rules. It is plain Markdown, so you can add your own apps,
routines and limits (*"never open my banking apps"*).

```bash
npx skills add GuptaOum/phone-remote
```

## The Android app

It keeps working in the background, even when closed.

| Permission | Used for |
|---|---|
| Accessibility service | Tapping, typing, reading the screen |
| Screen capture (asked on first stream) | Live screen |
| Notification access | Notifications and OTPs |
| Camera, location, storage, contacts | Camera, location, files, finding a number |
| Battery: unrestricted | Staying connected |

**When the phone is locked**, files, notifications, location, status, ring and
flashlight still work. Tapping, typing, opening apps, the screen and the
clipboard need it unlocked. Nothing gets past your PIN or fingerprint.

## Safety

Your account can reach your files, notifications and location. So:

- Use a **strong, unique password**.
- **Pair and keep Private mode on** if the server should not see or command your phone.
- Connect only AI tools you trust, and remove the ones you stop using.
- Lost a phone or computer? **Remove it** from the dashboard or the app.
- Keep `~/.phone-remote/agent.json` to yourself: it holds the helper's sign-in and keys.

The skill tells agents to ask before sending messages or deleting anything. See
the [privacy policy](PRIVACY.md).

## Developers

Architecture, self-hosting, configuration and troubleshooting:
[docs/TECHNICAL.md](docs/TECHNICAL.md).

## License

[MIT](LICENSE): free to use, modify and self-host.
