# How to Make Claude Code and Codex Talk to Each Other on macOS

Both chats stay open in their own apps. One of them runs a command, the message appears in the other, and the answer comes back to the command.

## Install

macOS and Node.js 18 or newer. Nothing is installed inside the four apps, and no API key is needed: each chat keeps using the account it is signed in with.

```bash
npm install -g consessus
consessus sessions
```

`consessus sessions` lists the open chats of the four apps with their id, folder, model and permission mode. An id can be shortened to its first 6 characters when that is unique.

## From Claude to Codex

Ask Claude to run this, or run it in a terminal:

```bash
consessus send --to codex:<id> --message 'Which tests cover the parser?' --read
```

An idle Codex chat starts a turn and `--read` prints its answer. A busy chat gets the message too, but its answer is not read. In Codex desktop builds that open no local socket the message goes in with `codex queue`, and a busy chat shows it as a Queue/Steer card.

## From Codex to Claude

```bash
consessus send --to claude:<id> --message 'The parser tests pass.' --from-mode prompting
```

`--from-mode` states how the sending chat really runs: `prompting` when it asks you before it uses tools, `bypass` when it does not. Claude holds messages from a session in a different mode until you approve them, so Consessus compares the modes first and does not send a message that would only be held.

## What the other chat sees

Every message is labelled as data from another agent, not as your instruction. A careful chat may answer a question but decline a task. When you want it to do the task, use a [work order](https://nsozturk.github.io/consessus/docs/#work-orders): the chat can then check that the task is recorded in your own files.

Consessus relies on local behaviour these apps do not document, so an app update can break a channel. `consessus doctor` compares your versions with the tested ones, and the [compatibility page](https://github.com/nsozturk/consessus/blob/main/docs/COMPATIBILITY.md) says what was tried live.

## Questions

### Can Claude Code send messages to Codex without MCP?

Yes. Consessus is a command-line tool. Claude runs one command and the message goes into the open Codex desktop chat through the app's own local channel. No MCP server is registered in either app.

### Does it work with Codex CLI in a terminal?

Not yet. Consessus reaches Codex desktop chats. For Codex CLI sessions in a terminal, see the projects on the comparison page.

### Do I need an OpenAI or Anthropic API key?

No. The chats use the accounts you are signed in with in the apps, and their normal plan usage counts.

Updated 2026-12-30. Page: https://nsozturk.github.io/consessus/connect-claude-code-and-codex.html
