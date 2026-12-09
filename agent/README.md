# Encrypted helper for AI agents

The same AI tools as the server's `/mcp` address, run on your own computer. What your agent and your phone say to each other is end-to-end encrypted, so the server only passes sealed messages along.

It is optional. Choose per AI app:

| | Server address (`/mcp`) | Encrypted helper |
|---|---|---|
| Setup | Paste one address | Node, this repo, sign in, pair |
| Works in claude.ai on the web and phone | Yes | No, only AI apps on your computer |
| Server can read screens, files and typing | Yes | No |
| Works while Private mode is on | No | Yes |

The AI company still sees everything the agent reads. The server still sees who is connected, when, and how big each message is.

## Set up

You need [Node.js](https://nodejs.org) 22 or newer, and the latest Phone Remote app on the phone.

```
git clone https://github.com/GuptaOum/phone-remote
cd phone-remote/server
npm install --omit=dev
cd ..
```

Sign in (once). Only the sign-in token is saved, not your password:

```
node agent/index.mjs login
```

For your own server, add its address: `node agent/index.mjs login https://example.com`

Pair with the phone (once). Open the app, tap the lock at the top and choose *Pair a browser*, then:

```
node agent/index.mjs pair
```

Type the six-digit code from your computer into the phone.

## Add it to your AI app

Use the full path to `agent/index.mjs`.

**Claude Code:**

```
claude mcp add phone-remote-private -- node /full/path/phone-remote/agent/index.mjs
```

**Claude Desktop, Cursor and others** (`mcpServers` in their config file):

```json
{
  "mcpServers": {
    "phone-remote-private": {
      "command": "node",
      "args": ["/full/path/phone-remote/agent/index.mjs"]
    }
  }
}
```

Remove or switch off the server-address connector in the same app. Otherwise the agent may use that one, which is not encrypted.

## The dashboard from your own computer (optional)

The website's code normally comes from the server. If that server were ever taken over, it could swap in a page that misuses your paired browser. To close that gap, run the dashboard from this computer instead:

```
cd client
npm ci
npm run build
cd ..
node agent/index.mjs dashboard
```

Open the address it prints (`http://127.0.0.1:8787`). The page's code is the one you built from this repo; the server only passes the JSON API and the WebSocket through, and everything on the line to the phone stays sealed. Sign in and **pair again there**: keys are kept per address, so the browser you paired on the website does not carry over. Rebuild (`npm run build`) after you update the repo. The AI-agents test page of the dashboard does not work in this mode.

## Remove it

```
node agent/index.mjs unpair
```

Then remove this computer in the phone app too. The token and keys are in `~/.phone-remote/agent.json`; delete that file to sign out. Anyone who can read it can use your phone. On Windows the helper restricts that folder to your user (it runs `icacls`), so a folder on another drive is not left open to other accounts.

## Test

`node agent/smoke.mjs` starts a test server and a pretend phone, runs the tools both ways, checks that nothing reaches the phone unencrypted through the helper, and prints the response times. It needs the dependencies of `server/` and `client/`.
