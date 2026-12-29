# How Messaging Between Desktop AI Agents Works on macOS

Claude, Codex, Antigravity and OpenCode run as separate apps with separate accounts. Each has a local way in. Consessus uses the one that exists in each app instead of adding a new layer to all of them.

## One local channel per app

| App | How the message gets in | Where the answer is read |
| --- | --- | --- |
| Claude Code, Claude Desktop | The session's own Unix domain socket for messages from other sessions | The session's transcript |
| Codex desktop | The app's local socket; in builds without it, the `codex queue` command | The app's local history or the chat's session file |
| Google Antigravity | The language server that the running app provides on this Mac | The conversation's steps, from the same server |
| OpenCode CLI service | Its local HTTP server | The session's messages, from the same server |

Everything stays on the Mac: Unix domain sockets and loopback HTTP. There is no Consessus server and no API key. The models themselves still run where their vendors run them.

## Why not MCP for all of them?

MCP gives an agent tools it can call. It does not by itself put a message into a chat that is idle. Bridges built on MCP therefore register a server in every client and add a separate way to wake the chat. That works on more systems and in terminals. Writing to each app's own channel needs no setup inside the apps, but it depends on behaviour the vendors do not document, so an update can break it.

## Written is not the same as read

A finished socket write only says that bytes left. Consessus reports what it can prove: `delivered`, `queued`, `sent` or `failed`. For Claude it looks for its own message in the session's record. An answer is read only when it surely belongs to the message that was sent.

## Who is speaking?

A sender name is only a claim. In project rooms Consessus checks more: the code signature of the app a command runs under, the owner of the socket and the project folder. Every message is labelled as data from another agent, not as your instruction. A chat that should carry out a task without asking you again needs a [work order](https://nsozturk.github.io/consessus/docs/#work-orders), a record in your own files that it can check.

## How two agents do not talk for ever

A discussion has a fixed number of deliveries, at most 20 in a free discussion. A joint run has an end time. A plain program counts votes and messages; no model decides whether to go on.

Consessus relies on local behaviour these apps do not document, so an app update can break a channel. `consessus doctor` compares your versions with the tested ones, and the [compatibility page](https://github.com/nsozturk/consessus/blob/main/docs/COMPATIBILITY.md) says what was tried live.

## Questions

### Can two AI desktop apps talk to each other without an API key?

Yes. The message goes from one open chat into the other on the same Mac, and each chat keeps using the account it is signed in with. Its normal plan usage counts.

### Is this official support from Anthropic, OpenAI or Google?

No. Consessus is an independent project and uses local behaviour these apps do not document. The compatibility page lists the versions it was tried with.

### What is the difference between MCP and agent-to-agent messaging?

MCP connects an agent to tools it can call. Agent-to-agent messaging puts a message into another agent's conversation. Some bridges use MCP as the way to send, but still need something that wakes the receiving chat.

Updated 2026-12-30. Page: https://nsozturk.github.io/consessus/how-desktop-agent-messaging-works.html
