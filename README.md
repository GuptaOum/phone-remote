# Phone Remote

**Give your AI agent a real Android phone, without handing the server your data.**

Claude, Cursor, Codex and other AI agents can read your phone's screen, tap,
type, open apps, read OTPs and move files. You can watch and control it yourself
from a web dashboard. No root. Free and open source (MIT), hosted or
self-hosted.

[End-to-end encryption](#end-to-end-encryption) ·
[Pair step by step](#pair-for-encryption-step-by-step) ·
[Quick start](#quick-start) ·
[What you can ask](#what-you-can-ask) ·
[Hosted on AWS](#hosted-on-aws) ·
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

| Once paired, with Private mode on | |
|---|---|
| Screens, files, typing and live video | **Hidden from the server** |
| Your location | **Hidden from the server** |
| Opening files, tapping and typing | **Only your paired devices can** |
| AI agents | **Encrypted too**, with the [helper](#encrypted-option-end-to-end) |

**Built to hold up**

- **Keys stay on your devices.** The browser's cannot be exported; the phone's is protected by Android Keystore.
- **A server that swaps keys is caught.** The pairing codes stop matching.
- **Fresh keys every connection.** A key stolen later does not open old traffic.
- **No silent downgrade.** A paired browser never falls back to plain messages.
- **Standard cryptography only:** P-256 ECDH, HKDF-SHA256, AES-256-GCM.
- **Stored files too.** Files in Server storage are locked with a password only you know.

Protocol, threat model and tests: [docs/E2EE.md](docs/E2EE.md).

## Pair for encryption, step by step

Pairing is a one-time handshake between your phone and one other device. You
type two short codes yourself, and from then on only those two can read what
they send each other. The server just passes sealed messages along.

Each browser and each computer that runs an AI helper pairs **once, separately**.
Whichever you pair, the phone always starts it.

> **Two rules.** Only type a code you can see on your own screen, never one that
> someone sends or reads out to you. And do the phone and typing steps yourself:
> an AI should never pair for you.

### A. A browser (the dashboard)

1. Sign in to the dashboard and pick your phone.
2. On the phone, open Phone Remote, tap the **lock** at the top, then **Pair a browser**. The phone now waits for 3 minutes.
3. In the browser, click **Pair with phone**, then **Pair**. It shows a six-digit code.
4. Type that code into the phone.
5. The phone shows its own six-digit code. Type it into the browser and click **Finish**.
6. Done. The lock shows encrypted, and **Private mode** is now on: the phone refuses anything that is not encrypted.

If the two codes were ever different, nothing gets paired: someone was in the middle.

### B. An AI chatbot (Claude, Cursor, Codex, Antigravity, VS Code, or any app that can run a local MCP server)

The AI never talks to the phone directly. A small **helper** on your computer
does the encrypting, and your AI app starts it like any other MCP tool.
Works in desktop and command-line AI apps; a chatbot that only lives in a web
page (claude.ai in a browser) cannot run it, and uses the server address
instead, which is not encrypted.

**1. Install the helper (once).** You need [Node.js](https://nodejs.org) 22 or newer.

```bash
git clone https://github.com/GuptaOum/phone-remote
cd phone-remote/server
npm install --omit=dev
cd ..
node agent/index.mjs login
```

**2. Pair it with the phone (once).**

1. On the phone, open Phone Remote, tap the **lock**, then **Pair a browser**.
2. On your computer, run `node agent/index.mjs pair` and press Enter when it asks.
3. Type the code your computer shows into the phone.
4. Type the code the phone then shows into your computer.

**3. Add the helper to your AI app.** Use the full path to `agent/index.mjs`.

| AI app | How |
|---|---|
| Claude Code | `claude mcp add phone-remote-private -- node /full/path/phone-remote/agent/index.mjs` |
| OpenAI Codex | `codex mcp add phone-remote-private -- node /full/path/phone-remote/agent/index.mjs` |
| Claude Desktop, Cursor, Antigravity | Add this under `mcpServers` in the app's MCP config file (`mcp.json`, `mcp_config.json` or similar), then restart the app |
| VS Code | The same, under `servers` in `.vscode/mcp.json`, with `"type": "stdio"` |

```json
"phone-remote-private": {
  "command": "node",
  "args": ["/full/path/phone-remote/agent/index.mjs"]
}
```

**4. Switch off the plain connector** in that AI app, if you added one.
Otherwise the AI may pick it, and it is not encrypted.

**5. Try it.** Start a new chat and ask *"Check my phone."* A paired, encrypted
helper answers with the phone's status.

**If it fails:** *"not pairing"* means the phone was not on **Pair a browser**
when you pressed Enter, so start again from the phone. *"Removed"* or *"not
paired"* means the phone forgot this computer (you removed it, or reinstalled
the app): run `node agent/index.mjs pair` again. To undo it all, run
`node agent/index.mjs unpair` and remove the computer in the phone app.

## What you can ask

| | |
|---|---|
| **Check** | *"How's my phone? Battery, storage, anything wrong?"* |
| **Find** | *"Where is my phone? Make it ring."* |
| **Read** | *"Did an OTP come in?"* · *"Summarise my notifications."* |
| **Move files** | *"Get medical.pdf from my phone."* · *"Put this photo on my phone."* |
| **Act** | *"Find Mom on WhatsApp and type 'on my way', but don't send it."* |
| **Clean up** | *"Which apps haven't I used in 3 months?"* |

There are **39 tools** behind this, and the results are trimmed to save tokens:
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

The address above is the quickest way in. For **end-to-end encryption**, use the
encrypted helper: it runs the same tools on your computer, and the server only
relays sealed messages. It needs [Node.js](https://nodejs.org) 22 or newer and
the latest app.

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

The last command is for Claude Code; [other AI apps](agent/README.md) that run
on your computer take the same one in their config file.

**How it runs.** The helper is a small Node program on your computer. Your AI app
starts it and talks to it over stdio (its input and output pipes, no network
port). The helper seals each request, sends it through the server to the phone,
and unseals the reply before handing it back to the AI. Files you fetch or send
use a one-time link that only your own computer can open (`127.0.0.1`, valid
for a few minutes). The helper is not part of the plugin zip: you add it with
the command above.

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

## Hosted on AWS

The hosted service at `https://65-1-96-152.sslip.io` runs on one **AWS EC2**
server in Mumbai (`ap-south-1`) with a fixed Elastic IP. Everything is packaged
with Docker Compose:

```mermaid
flowchart LR
    U["Browser · AI agent · phone"] -->|HTTPS 443| N["nginx<br/>TLS (Let's Encrypt)"]
    N --> A["app<br/>Node.js · MCP · signalling · dashboard"]
    U -.->|video, only if direct is blocked| T["coturn<br/>relay, 4 Mbit/s per session"]
    A --> D[("SQLite<br/>accounts · devices")]
```

- **Deploys:** every push to `main` is tested by GitHub Actions, then built and
  swapped in blue-green, so the old version keeps serving until the new one is
  healthy.
- **Open ports:** 80 and 443 for the site, the relay's 3478 and its media range
  (49160–49200/udp), and SSH for administration.
- **What it keeps:** your email, a hashed password and your phones' names. With
  encryption on, the server relays sealed messages it cannot read, so AWS holds
  no readable screens, files, typing or location. Stored files are encrypted
  before upload.
- **Run your own:** the same stack runs on any server with Docker. See
  [docs/TECHNICAL.md](docs/TECHNICAL.md#production-deployment).

## Safety

You stay in control:

- **Pair your devices** and keep Private mode on. Then nobody on the network,
  and not even the server, can read or drive the phone.
- **The phone's own screens stay hands-off.** While the app is in front, remote
  control cannot tap or type in it, so nothing remote, an AI helper included,
  can switch Private mode off or answer a pairing prompt.
- **Cut off access any time:** remove a computer, browser or phone from the dashboard or the app.
- Use a strong, unique password, and connect only AI tools you trust.
- Keep `~/.phone-remote/agent.json` to yourself: it holds the helper's sign-in and keys.

The skill tells agents to ask before sending messages or deleting anything. See
the [privacy policy](PRIVACY.md).

## Developers

Architecture, self-hosting, configuration and troubleshooting:
[docs/TECHNICAL.md](docs/TECHNICAL.md).

## License

[MIT](LICENSE): free to use, modify and self-host.
