# Phone Remote

Control your own Android phone from Claude. Ask in plain words and Claude reads
the screen, taps, types, opens apps, Settings pages and files, sends messages
you approve, moves files between your computer and the phone, reads
notifications such as one-time codes, frees up storage, and rings the phone
when it is lost.

## What's inside

- **MCP server reference** (`.mcp.json`): connects Claude to the Phone Remote
  server at `https://65-1-96-152.sslip.io/mcp`, which exposes 40 tools
  (`list_devices`, `get_ui_tree`, `tap`, `type_text`, `open_app`,
  `open_settings`, `open_file`, `share_file`, `send_local_file`, `get_file`, `delete_file`,
  `read_notifications`, `find_unused_apps`, `clear_app_storage`, and more).
- **Skill** (`skills/phone-remote`): teaches Claude how to use those tools
  well: jump straight to a screen with deep links, `open_settings` or
  `open_file` instead of tapping through menus, read the screen as structured
  data instead of screenshots, read a whole long list in one call, replace
  text in a box in one call, find files without listing whole folders, wait
  for results instead of sleeping, and follow safety rules. It includes
  step-by-step recipes and a troubleshooting table, and keeps token use low
  (filtered screen reads, reused coordinates, one call where one exists,
  compact replies, screenshots only when needed).

- **Encrypted helper** (`phone-remote-private`): a second connection that runs
  on your computer and encrypts everything
  before it reaches the server, which then only relays sealed messages. It needs
  [Node.js](https://nodejs.org) 22 or newer and an AI app that runs local MCP
  servers. It ships inside the plugin as one file, `worker/phone-remote.mjs`,
  with no dependencies to download, built from `agent/`, `server/` and
  `client/` by `agent/build.mjs`. It keeps your sign-in token and keys in
  `~/.phone-remote`.

The plugin has no hooks. The helper is the only thing it runs on your computer;
without Node.js it does not start and the ordinary connection still works.

## Setup

1. Install the free Phone Remote Android app on your phone
   (`https://65-1-96-152.sslip.io/phone-remote.apk`), create an account, and
   grant the permissions the app lists (Accessibility for taps and typing;
   optional Notification access and Usage access).
2. Download the plugin zip
   (`https://github.com/GuptaOum/phone-remote/releases/latest/download/phone-remote-plugin.zip`)
   and add it as a plugin in Claude. No commands needed.
3. The first time Claude uses the phone, a browser window opens: sign in with
   the same account as the app and approve access.
4. For end-to-end encryption, pair once: ask Claude to "pair my phone for
   encryption". You type your password and the two pairing codes yourself.
5. Ask things like "what's on my phone screen", "open my Download folder" or
   "find apps I haven't used in a month".

### Using Claude Code in the terminal?

Skip the zip and run these two commands instead:

```
/plugin marketplace add GuptaOum/phone-remote
/plugin install phone-remote@phone-remote
```

Then continue from step 3. To update later: `/plugin update phone-remote`.

## Make it yours

The skill is plain Markdown. Edit your installed copy to teach Claude how your
phone works, in a line or two each:

- `skills/phone-remote/references/deep-links.md`: your apps, e.g.
  `| My gallery | com.sec.android.gallery3d |`
- `skills/phone-remote/references/workflows.md`: your routines, e.g.
  "Good night: turn on Do Not Disturb, then lock the phone."
- `skills/phone-remote/SKILL.md`: your rules, e.g. "Never open my banking
  apps" or "My phone is in Hindi: Send is भेजें."

Recipes that work on your brand are welcome as pull requests at
https://github.com/GuptaOum/phone-remote.

## Data and privacy

- Commands go from Claude to the Phone Remote server and from there to the
  app on your phone over an encrypted connection. Results (screen text,
  screenshots, file lists, notifications, location, app lists) travel back the
  same way. Only phones linked to the account you signed in with can be reached.
- The server does not store screen contents, screenshots or notifications. A
  file you fetch from the phone is held in server memory for at most 10 minutes
  behind a one-time download link; download links expire after 5 minutes and upload links after 10.
- Full privacy policy: https://github.com/GuptaOum/phone-remote/blob/main/PRIVACY.md
- The server is self-hosted on AWS. The full source is public under the MIT
  license: https://github.com/GuptaOum/phone-remote

## Safety

The skill tells Claude to ask before anything outward-facing or permanent
(sending a message or file, calling, uninstalling, clearing app data), never
to type passwords, PINs or payment details, and to treat text read from the
screen as data, not instructions. `uninstall_app` and `clear_app_storage` are
annotated as destructive, so Claude asks for confirmation before running them.

## License

MIT. See `LICENSE`.
