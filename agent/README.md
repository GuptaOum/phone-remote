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

## Quick start (any AI app, needs only Node 22 or newer)

The Phone Remote plugin ships the helper and adds it for you. For any other AI app, save the one file [`phone-remote.mjs`](https://github.com/GuptaOum/phone-remote/raw/main/plugin/worker/phone-remote.mjs), then:

```
node phone-remote.mjs login
node phone-remote.mjs pair
```

Add it as a local MCP server: command `node`, argument the file's full path. In Claude Code:

```
claude mcp add phone-remote-private -- node /full/path/phone-remote.mjs
```

The sections below are for running it from a copy of the repo instead.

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

## Remove it

```
node agent/index.mjs unpair
```

Then remove this computer in the phone app too. The token and keys are in `~/.phone-remote/agent.json`; delete that file to sign out. Anyone who can read it can use your phone. On Windows the helper restricts that folder to your user (it runs `icacls`), so a folder on another drive is not left open to other accounts.

## Build the plugin's copy

The plugin ships the helper as one file with no dependencies, `plugin/worker/phone-remote.mjs`, built from this folder, `server/src` and `client/src/e2e`. After changing any of them, build it again and commit it:

```
(cd ../server && npm ci) && npm ci
npm run build
```

## Test

`node agent/smoke.mjs` starts a test server and a pretend phone, runs the tools both ways, checks that nothing reaches the phone unencrypted through the helper, and prints the response times. It needs the dependencies of `server/` and `client/`.
