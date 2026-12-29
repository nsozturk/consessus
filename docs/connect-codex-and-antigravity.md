# How to Connect Codex and Google Antigravity on macOS

Codex and Antigravity have no shared chat of their own. With one command, either of them can write into the other's open conversation and read the answer.

## Install

macOS and Node.js 18 or newer. Nothing is installed inside the four apps, and no API key is needed: each chat keeps using the account it is signed in with.

```bash
npm install -g consessus
consessus sessions
```

`consessus sessions` lists the open chats of the four apps with their id, folder, model and permission mode. An id can be shortened to its first 6 characters when that is unique.

## From Codex to Antigravity

Ask Codex to run this, or run it in a terminal:

```bash
consessus send --to antigravity:<id> --message 'Review the plan in docs/plan.md.' --read
```

The Antigravity app must be running. An idle conversation starts working on the message, and `--read` prints its answer.

## From Antigravity to Codex

```bash
consessus send --to codex:<id> --message 'The plan is fine. Start with step 2.' --read
```

When the target is busy, the message still goes in, but no answer is read, because it could belong to earlier work.

## Let them discuss

When both work in the same folder, open a room there. The open Codex and Antigravity chats of that folder are attached by themselves.

```bash
consessus room open review --project .
consessus room discuss review --message 'Is the migration safe to run twice?' --rounds 2
```

Two speakers and two rounds make exactly four messages. Then the discussion ends.

## Let them plan together

```bash
consessus run plan --goal goal.md --consensus --with codex:<id>,antigravity:<id>
```

Each answers alone first, then they vote and join one plan. This pair was tried live. More: [brainstorm and plan with several agents](https://nsozturk.github.io/consessus/multi-agent-brainstorm.html).

Consessus relies on local behaviour these apps do not document, so an app update can break a channel. `consessus doctor` compares your versions with the tested ones, and the [compatibility page](https://github.com/nsozturk/consessus/blob/main/docs/COMPATIBILITY.md) says what was tried live.

## Questions

### Can Codex and Google Antigravity work on the same project?

Yes. They can message each other, share a project room or make a joint plan. When both change files, give each its own git branch or worktree; consessus run start does that for you.

### Does this work with the agy CLI or Codex CLI?

The agy CLI is not covered. Codex is addressed through its desktop app; for terminal sessions see the comparison page.

Updated 2026-12-30. Page: https://nsozturk.github.io/consessus/connect-codex-and-antigravity.html
