# Message Google Antigravity and OpenCode from Claude or Codex

Google Antigravity conversations and OpenCode sessions can be addressed like any other chat: list them, send, read the answer.

## Install

macOS and Node.js 18 or newer. Nothing is installed inside the four apps, and no API key is needed: each chat keeps using the account it is signed in with.

```bash
npm install -g consessus
consessus sessions
```

`consessus sessions` lists the open chats of the four apps with their id, folder, model and permission mode. An id can be shortened to its first 6 characters when that is unique.

## Google Antigravity

```bash
consessus send --to antigravity:<id> --message 'Summarize the open task.' --read
```

The message goes through the local language server that the running Antigravity app provides. Nothing has to be started or pasted inside Antigravity. Tried live with the Antigravity app; the Antigravity IDE app was not tried with this command, and the `agy` CLI is not covered.

## OpenCode

```bash
consessus send --to opencode:<id> --message 'Is the old name still used?' --read
```

This works with sessions of the OpenCode CLI service (2.x). The OpenCode desktop app is reached only through a listener started inside its session; see the [OpenCode notes](https://nsozturk.github.io/consessus/docs/#opencode).

## All four in one room

Chats that work in the same folder can share a room. Opening it attaches the open Codex, Antigravity and OpenCode chats of that folder; Claude sessions are invited.

```bash
consessus room open engineering --project . --from-mode prompting
consessus room discuss engineering --message 'Is the parser ready to ship?' --rounds 2
```

A discussion in turns makes exactly speakers × rounds deliveries and then ends, so the agents cannot keep answering each other. More: [project rooms](https://nsozturk.github.io/consessus/docs/#rooms).

Consessus relies on local behaviour these apps do not document, so an app update can break a channel. `consessus doctor` compares your versions with the tested ones, and the [compatibility page](https://github.com/nsozturk/consessus/blob/main/docs/COMPATIBILITY.md) says what was tried live.

## Questions

### Can Google Antigravity talk to Claude Code?

Yes. An open Antigravity conversation can receive a message from Claude and its answer is read back. The other way round, the Antigravity agent runs the same send command with the id of the Claude session.

### Which OpenCode version is needed?

Sending with an id from the session list needs the OpenCode CLI service, version 2. The OpenCode desktop app needs a listener started inside the session.

### Does Consessus change permission settings in these apps?

Only if you turn it on. By default it reads the permission mode to warn you when a message may wait for approval. With mode matching on, chats that work together take the mode of the lead or of the chat that wrote first.

Updated 2026-12-30. Page: https://nsozturk.github.io/consessus/connect-antigravity-and-opencode.html
