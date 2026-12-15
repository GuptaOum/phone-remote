# Phone Remote

**Let an AI agent use your real Android phone, without handing a server your data.**

Phone Remote connects an AI (Claude, Cursor, Codex and others) to your Android
phone. You ask in plain words, and the AI reads the screen, taps, types, opens
apps, reads one-time codes and moves files. You can also watch and control the
phone yourself from a web dashboard. No root needed. Free and open source (MIT),
hosted or self-hosted.

[Demo](#demo) ·
[What you can ask](#what-you-can-ask) ·
[Quick start](#quick-start) ·
[Encryption](#end-to-end-encryption) ·
[Pair step by step](#pair-for-encryption-step-by-step) ·
[Hosted on AWS](#hosted-on-aws) ·
[Safety](#safety)

## Demo

You type a request on the laptop and the phone does it. Laptop on the left,
phone on the right:

https://github.com/user-attachments/assets/a040c1e4-bf25-47a5-8cef-a517ba61e52d

### Prompts given to the Phone Remote MCP in this demo

These are the exact requests behind the video above, with spelling tidied. The AI
ran them through the Phone Remote MCP over the **encrypted** route
(`phone-remote-private`). Under each one are the Phone Remote tools it used.

**Before the first prompt:** pair the computer with the phone once. The person
types the codes, never the AI.

**Prompt 1: check the phone**

```text
Check my phone's status and battery, and tell me if anything is wrong.
```

Tools: `get_device_status`

**Prompt 2: use an app on the phone**

```text
Open Chrome on my phone, search "weather in Mumbai" and tell me the temperature.
```

Tools: `open_app`, `tap`, `type_text`, `wait_for`

**Prompt 3: read a long list**

```text
Open my "scores" playlist in YouTube Music, read the whole list, save it to a file
on my laptop and open it.
```

Tools: `open_app`, `tap`, `collect_list`

**Prompt 4: laptop to phone**

```text
Send Desktop\typography OUMM.png to my phone and show it in Gallery.
```

Tools: `send_local_file`, `open_file`

**Prompt 5: phone to laptop**

```text
Show the latest screenshot on my phone, then copy it to my laptop and open it.
```

Tools: `list_files`, `open_file`, `get_file`

**Prompt 6: fetch a photo from a chat**

```text
In WhatsApp Business, open "Fight Club", pull the latest image into the
phone-remote-demo folder on my desktop and show it on screen.
```

Tools: `open_app`, `tap`, `list_files`, `get_file`

### Set a wallpaper with one prompt

One prompt, and the agent sets the phone's wallpaper on its own. Laptop on the
left, phone on the right:

> `C:\Users\hp\Desktop\phoneimg.jpg set this image as phone wallpaper for both homescreen and lockscreen`

https://github.com/user-attachments/assets/2f5ebf74-f221-4b2c-9a6e-888cfde5c90a

## What you can ask

| | |
|---|---|
| **Check** | *"How's my phone? Battery, storage, anything wrong?"* |
| **Find** | *"Where is my phone? Make it ring."* |
| **Read** | *"Did an OTP come in?"* · *"Summarise my notifications."* |
| **Move files** | *"Get medical.pdf from my phone."* · *"Put this photo on my phone."* |
| **Act** | *"Find Mom on WhatsApp and type 'on my way', but don't send it."* |
| **Zoom** | *"Zoom out on the map and tell me which area this is."* (a two-finger pinch) |
| **Settings** | *"Open the Wi-Fi settings."* · *"Set the volume to 40%."* · *"Copy this text to my phone's clipboard."* |
| **Clean up** | *"Which apps haven't I used in 3 months?"* · *"Clear the cache of Instagram."* |

There are **40 tools** behind this. Results are kept short: the agent reads the
screen as a small list of buttons and texts, and takes a screenshot only when it
has to. Because this is a standard MCP server, you can also schedule it
(*"every morning, summarise overnight notifications"*) or build your own agents
on it.

## How it works

There are two ways for an AI app to reach your phone. Both end at the same app
on your phone.

```mermaid
flowchart LR
    A1["AI app"] -->|HTTPS| S1["Server<br/>runs the tools"] --> P1["Your phone"]
    A2["AI app"] -->|stdio| H["Helper<br/>on your computer"] -->|sealed messages| S2["Server<br/>only relays"] --> P2["Your phone"]
```

| | Normal | Encrypted |
|---|---|---|
| **Set up** | Add the server address to your AI app | Install a small helper and pair it once |
| **Who runs the tools** | The server | The helper, on your computer |
| **Can the server read your screens, files and typing?** | Yes | **No** |
| **Works in** | Any AI app that supports MCP, including web chat | Desktop and command-line AI apps |

Start with **Normal** to try it out. Switch to **Encrypted** when you want the
server to see nothing.

## Quick start

1. **Install the app:** [`phone-remote.apk`](https://65-1-96-152.sslip.io/phone-remote.apk) (also on the [releases page](https://github.com/GuptaOum/phone-remote/releases/latest)). It is not on Google Play, so Android asks you to allow installing from your browser or file manager. Create an account and allow the permissions it asks for. [Which Android versions work](#which-android-versions-work).
2. **Connect your AI** to `https://65-1-96-152.sslip.io/mcp` (table below).
3. **Approve once.** Sign in with the same account in the browser window that opens. There is no API key to copy.

**Do you need to pair?** Pairing is a [one-time code exchange](#pair-for-encryption-step-by-step)
with your phone. It depends on what you use:

| You use | Pair first? |
|---|---|
| The web dashboard | **Yes.** Until you pair, it will not open the screen, camera, files or location. Ring and flash still work. |
| The encrypted helper | **Yes.** It only talks to phones it is paired with. |
| The normal MCP address | No. |

Pairing also turns on **Private mode**, and in Private mode the phone refuses the
normal MCP address. To use that address after pairing, tap the lock in the phone
app and turn Private mode off.

**Claude Code** (server and skill together):

```
/plugin marketplace add GuptaOum/phone-remote
/plugin install phone-remote@phone-remote
```

Then run `/mcp`, pick the Phone Remote server and choose *Authenticate*.

| AI app | How to connect |
|---|---|
| Claude app | Add [`phone-remote-plugin.zip`](https://github.com/GuptaOum/phone-remote/releases/latest/download/phone-remote-plugin.zip) as a plugin, or *Settings → Connectors → Add custom connector* with the address |
| OpenAI Codex | `codex mcp add phone-remote --url https://65-1-96-152.sslip.io/mcp`, then `codex mcp login phone-remote` |
| Cursor | [![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=phone-remote&config=eyJ1cmwiOiJodHRwczovLzY1LTEtOTYtMTUyLnNzbGlwLmlvL21jcCJ9) |
| VS Code | In `.vscode/mcp.json`: `{"servers":{"phone-remote":{"type":"http","url":"https://65-1-96-152.sslip.io/mcp"}}}` |
| Antigravity | In `mcp_config.json`: `{"mcpServers":{"phone-remote":{"serverUrl":"https://65-1-96-152.sslip.io/mcp"}}}` |
| Anything else with MCP | Point it at the address |

### Encrypted option (end-to-end)

For end-to-end encryption, use the **helper** instead of the address above. It
needs [Node.js](https://nodejs.org) 22 or newer and the latest app.

The Claude plugin already has it: ask Claude to "pair my phone for encryption".
For any other AI app, save the one file,
[`phone-remote.mjs`](https://github.com/GuptaOum/phone-remote/raw/main/plugin/worker/phone-remote.mjs),
and run:

```bash
node phone-remote.mjs login
node phone-remote.mjs pair
claude mcp add phone-remote-private -- node /full/path/phone-remote.mjs
```

During `pair`, tap the lock at the top of the app and choose *Pair a browser*.
Type the computer's code into the phone, then the phone's code into the
computer. Then switch off the plain connector in that AI app. The last command
is for Claude Code; [other AI apps](agent/README.md) take the same one in their
config file. The full walkthrough is [below](#pair-for-encryption-step-by-step).

**What the helper is.** A small Node program on your computer. Your AI app starts
it and talks to it over stdio (its input and output pipes, no network port). The
helper seals each request, sends it through the server to the phone, and unseals
the reply before handing it back to the AI. Files you fetch or send use a
one-time link that only your own computer can open (`127.0.0.1`, valid for a few
minutes). The plugin zip carries it in `worker/`, so plugin users add nothing.

### Teach it your phone

The Claude plugin carries two skills. The [`phone-remote` skill](plugin/skills/phone-remote)
shows agents the shortcuts and safety rules, and the
[`pinch-zoom` skill](plugin/skills/pinch-zoom) shows them how to zoom a map, photo
or page. They are plain Markdown, so you can add your own apps, routines and
limits (*"never open my banking apps"*).

```bash
npx skills add GuptaOum/phone-remote
```

## End-to-end encryption

A remote-control server sits between you and everything on your phone. Phone
Remote is built so that the server can **pass your messages along without being
able to read them**.

You **pair** once, by typing a code between your phone and one other device (a
browser or a computer with the helper). From then on, only those two hold the
keys. Pairing also turns on **Private mode**: the phone then refuses anything
that is not encrypted.

| Once paired, with Private mode on | |
|---|---|
| Screens, files, typing and live video | **Hidden from the server** |
| Your location | **Hidden from the server** |
| Opening files, tapping and typing | **Only your paired devices can** |
| AI agents | **Encrypted too**, with the [helper](#encrypted-option-end-to-end) |

**Built to hold up**

- **Keys stay on your devices.** The browser's cannot be exported; the phone's is protected by Android Keystore.
- **A server that swaps keys is caught.** The two pairing codes stop matching.
- **Fresh keys every connection.** A key stolen later does not open old traffic.
- **No silent downgrade.** A paired browser never falls back to plain messages.
- **Standard cryptography only:** P-256 ECDH, HKDF-SHA256, AES-256-GCM.
- **Stored files too.** Files in Server storage are locked with a password only you know.

Protocol, threat model and tests: [docs/E2EE.md](docs/E2EE.md).

## Pair for encryption, step by step

Pairing is a one-time handshake between your phone and one other device. You type
two short codes yourself, and from then on only those two can read what they send
each other. The server just passes sealed messages along.

Each browser and each computer that runs the helper pairs **once, separately**.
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
6. Done. The lock shows encrypted, and **Private mode** is on.

If the two codes were ever different, nothing gets paired: someone was in the middle.

### B. An AI app (Claude, Cursor, Codex, Antigravity, VS Code, or any app that can run a local MCP server)

The AI never talks to the phone directly. The **helper** on your computer does the
encrypting, and your AI app starts it like any other MCP tool. This works in
desktop and command-line AI apps. A chatbot that only lives in a web page
(claude.ai in a browser) cannot run it and uses the server address instead, which
is not encrypted.

**1. Sign in (once).** You need [Node.js](https://nodejs.org) 22 or newer. There
is nothing to clone or install: the helper is the single file
[`phone-remote.mjs`](https://github.com/GuptaOum/phone-remote/raw/main/plugin/worker/phone-remote.mjs).
With the Claude plugin you already have it, and Claude tells you the full
command to run.

```bash
node phone-remote.mjs login
```

**2. Pair it with the phone (once).**

1. On the phone, open Phone Remote, tap the **lock**, then **Pair a browser**.
2. On your computer, run `node phone-remote.mjs pair` and press Enter when it asks.
3. Type the code your computer shows into the phone.
4. Type the code the phone then shows into your computer.

**3. Add the helper to your AI app.** The Claude plugin has done this already.
Elsewhere, use the file's full path:

| AI app | How |
|---|---|
| Claude Code | `claude mcp add phone-remote-private -- node /full/path/phone-remote.mjs` |
| OpenAI Codex | `codex mcp add phone-remote-private -- node /full/path/phone-remote.mjs` |
| Claude Desktop, Cursor, Antigravity | Add this under `mcpServers` in the app's MCP config file (`mcp.json`, `mcp_config.json` or similar), then restart the app |
| VS Code | The same, under `servers` in `.vscode/mcp.json`, with `"type": "stdio"` |

```json
"phone-remote-private": {
  "command": "node",
  "args": ["/full/path/phone-remote.mjs"]
}
```

**4. Switch off the plain connector** in that AI app, if you added one.
Otherwise the AI may pick it, and it is not encrypted.

**5. Try it.** Start a new chat and ask *"Check my phone."* A paired, encrypted
helper answers with the phone's status.

**If it fails**

| You see | What it means | Do this |
|---|---|---|
| *"not pairing"* | The phone was not on **Pair a browser** when you pressed Enter | Start again from the phone |
| *"Removed"* or *"not paired"* | The phone forgot this computer (you removed it, or reinstalled the app) | Run `node phone-remote.mjs pair` again |

To undo it all, run `node phone-remote.mjs unpair` and remove the computer in the
phone app.

## The Android app

It keeps working in the background, even when closed.

| Permission | Used for |
|---|---|
| Accessibility service | Tapping, typing, reading the screen |
| Screen capture (asked on first stream) | Live screen |
| Notification access | Notifications and one-time codes |
| Camera, location, storage, contacts | Camera, location, files, finding a number |
| Battery: unrestricted | Staying connected |

**When the phone is locked**, files, notifications, location, status, ring and
flashlight still work. Tapping, typing, opening apps, the screen and the clipboard
need it unlocked. Nothing gets past your PIN or fingerprint.

### Which Android versions work

> **Disclaimer:** the app installs on **Android 7.0 (API 24) and newer**, but it
> has been tested on only one phone: a realme RMX3151 on Android 13. Other
> versions and brands should work as described below, but that has not been
> checked. Phone makers' battery savers and custom Android skins can stop the app
> in the background; if that happens, set its battery use to unrestricted.

| Android | What to expect |
|---|---|
| 7.0 and newer | Taps, swipes, pinch zoom, typing, reading the screen as text, files, notifications, location, the live screen |
| 8.0 and newer | Also the size of each app's storage, once you grant Usage access |
| 12 and newer | Also `take_screenshot`. On older phones it fails with `requires_android_12`, and the AI reads the screen as text instead |
| 14 and newer | Android asks you to allow screen sharing each time the live screen starts |

The phone should be set to **English**: the AI finds buttons by their English
labels, so on another language it reports a warning and some steps may fail.
Android only: there is no iPhone version.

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
  healthy. Changes to Markdown files and the Android app do not redeploy the server.
- **Open ports:** 80 and 443 for the site, the relay's 3478 and its media range
  (49160–49200/udp), and SSH for administration.
- **What it keeps:** your email, a hashed password and your phones' names. With
  encryption on, the server relays sealed messages it cannot read, so AWS holds no
  readable screens, files, typing or location. Stored files are encrypted before
  upload.
- **Run your own:** the same stack runs on any server with Docker. See
  [docs/TECHNICAL.md](docs/TECHNICAL.md#production-deployment).

## Safety

You stay in control:

- **Pair your devices** and keep Private mode on. Then nobody on the network, and
  not even the server, can read or drive the phone.
- **The phone's own screens stay hands-off.** While the app is in front, remote
  control cannot tap or type in it, so nothing remote, an AI helper included, can
  switch Private mode off or answer a pairing prompt.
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
