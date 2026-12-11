# End-to-end encryption

A browser and a phone can be **paired**. From then on, what passes between them is encrypted with keys only those two devices have. The server in the middle still delivers every message, but can no longer read or change one without being noticed.

| | Not paired | Paired | Paired, Private mode on |
|---|---|---|---|
| Server can read what this dashboard and the phone send each other: files, typing, screenshots, live video | Yes | No | No |
| Server can read the phone's location | Yes | No | No |
| A hacked server can give the phone its own commands (open files, take screenshots, start a video of its own) | Yes | Yes | **No** |
| AI agents work through the server's `/mcp` address | Yes | Yes | No |
| AI agents work through the [encrypted helper](../agent/README.md) (needs pairing) | — | Yes | Yes |

The dashboard does not use a phone until the two are paired; only Ring and Flash work before that. This is the dashboard's own rule. The phone still accepts plain commands from the server until Private mode is on.

Pairing also ends plain location: the phone sends it only to paired browsers, so the `/mcp` address and browsers that are not paired no longer get it. Removing a browser stops all live video at once. Removing the pairing in the dashboard also removes that browser from the phone, if the two are connected then.

On the `/mcp` address the server runs the AI tools itself, so it reads what they send and receive. The [encrypted helper](../agent/README.md) runs the same tools on your computer instead: it pairs like a browser, and the server only relays. **Private mode** makes the phone refuse everything that is not encrypted, including the `/mcp` address. That covers starting video too: the phone turns its screen share or camera on only when a paired browser asks through the encrypted line, never on the server's word.

## How it works

Only standard building blocks, built into the browser (WebCrypto) and Android (JCA): P-256 ECDH, HKDF-SHA256, HMAC-SHA256, AES-256-GCM.

**Keys.** Each browser and each phone makes one long-term key pair. The browser's private key is non-extractable (IndexedDB); the phone's is stored encrypted under a key held by the Android Keystore.

**Pairing.** The browser shows a six-digit code, and the user types it into the phone. The phone accepts only if it worked out the same code, and never shows it, so it cannot be accepted without looking.

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as Server (not trusted)
    participant P as Phone
    Note over P: user taps "Pair a browser"
    B->>P: commit = H(browser key, nonce B)
    P->>B: phone key, nonce P
    B->>P: browser key, nonce B
    Note over B,P: code = H(device, both keys, both nonces) mod 1,000,000
    Note over B,P: the user types the browser's code into the phone, then confirms in the browser
```

A server that swaps the keys makes the codes differ. It cannot search for keys that give equal codes, because the browser commits to its key and nonce before the phone reveals its own, and the phone allows one attempt each time the user starts pairing. That leaves a one-in-a-million guess. While pairing is open, the phone ignores remote taps, so the server cannot type the code itself.

**Session.** Every connection makes fresh one-time keys. The session keys come from four ECDH results (long-term and one-time keys of both sides, the same shape as Noise KK). The long-term keys prove who is there; the one-time keys mean that a key stolen later does not open recorded traffic.

**Messages.** Each direction has its own AES-256-GCM key. The nonce is a counter that must increase, and the session and direction are authenticated with each message, so replayed, reordered, reflected or altered messages are refused.

**Video.** WebRTC already encrypts media, but trusts whoever delivers the key fingerprints (in the SDP). Paired devices encrypt the SDP, so the server cannot put itself in the middle of the call.

**No way back.** A paired browser never falls back to plain messages, whatever the server says. If the handshake fails it shows an error.

## Files kept on the server

**Server storage** works without pairing: files are encrypted before they are uploaded, so the server stores them without being able to read them or their names.

- **One random key per account** encrypts everything. The server keeps two locked copies of it: one locked with your **storage password** (PBKDF2-SHA256, 600,000 rounds), one with a 160-bit **recovery code** shown once. It has neither of those, so it cannot open either copy.
- **Contents.** Each file gets its own key, and is encrypted in 1 MiB pieces with AES-256-GCM. A piece that was changed, moved, removed or taken from another file does not decrypt, and neither does a file the server has renamed.
- **Names** are encrypted too; the server sees `e1~` and a jumble.
- **No slipping back.** A browser or phone that has the key never uploads a plain file, and the server refuses plain files from an account that encrypts.

Lose both the password and the recovery code, and the files are gone: nobody can reset them. Use a password you do not use to sign in, because the server does see that one.

The server still sees how many files there are, their sizes and dates, and any folder names. It could also delete a file, or give back an older copy of one. Changing the password with the recovery code does not change the key, so it does not lock out someone who already had it.

## What it does not protect

- **The dashboard's own code comes from the server.** A hacked server could send a page that leaks what you see. This is true of every web app; only an installed client would fix it.
- **Who and when.** The server still sees that you are connected, message sizes and timing, and when a stream starts.
- **Without Private mode**, the phone still obeys the server's ordinary (`/mcp`) commands, so a hacked server could use them to look at the phone.
- **Phone Remote's own screens are hands-off to remote control.** While the app itself is in front, the phone refuses remote taps, swipes, scrolls and typing, from the server, a paired browser or the AI helper alike. So nothing remote can switch Private mode off or answer a pairing prompt; only the person holding the phone can. Back, Home and Recents still work. (If the phone cannot tell which app is in front at that instant, it does not block.)
- **Availability.** The server can always refuse to deliver.
- **A stolen unlocked phone or computer**, or malware on either.

The design uses standard primitives but has not been reviewed by an outside cryptographer.

## Code and tests

| | |
|---|---|
| Browser | `client/src/e2e/` (`crypto.js` primitives, `channel.js` protocol, `store.js` keys) |
| Phone | `E2eCrypto.java` primitives, `E2e.kt` protocol, keys and Private mode |
| AI helper | `agent/` (uses the browser's `client/src/e2e/`) |
| Server | `e2e` and `e2e_hs` in `server/src/services/signaling.js`: relay only |
| Stored files | `client/src/e2e/vault.js`, `VaultCrypto.java` and `Vault.kt`, `/api/files/vault` in `server/src/routes/files.js` |

`npm test` in `client/` compiles the phone's actual Java and runs it against the browser's code (needs a JDK), then attacks the channel from the server's position. `server/test/e2e-relay.test.js` covers the relay and Private mode, `server/test/vault.test.js` the stored files.
