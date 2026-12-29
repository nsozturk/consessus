# Multi-Agent Brainstorm and Planning with Claude and Codex

One question, several models, one result. Each chat answers before it sees the others, so you get different ideas instead of one idea repeated.

## Install

macOS and Node.js 18 or newer. Nothing is installed inside the four apps, and no API key is needed: each chat keeps using the account it is signed in with.

```bash
npm install -g consessus
consessus sessions
```

`consessus sessions` lists the open chats of the four apps with their id, folder, model and permission mode. An id can be shortened to its first 6 characters when that is unique.

## Brainstorm

```bash
consessus run brainstorm --goal 'How could the first start of the app take half as long?' \
  --consensus --with codex:<id>,antigravity:<id>
```

- **Alone.** Every chat writes its ideas without seeing the others.
- **Together.** They build on the ideas and score them. Authors are not named.
- **One result.** One draft is made from all of it. The others agree or object, and it is changed once. Objections that stay are in the report.

## Plan, then build

```bash
consessus run plan --goal goal.md --consensus --with codex:<id>,antigravity:<id>
consessus run start --repo . --goal goal.md --plan <run-id> --check 'npm test' \
  --consensus --with codex:<id>,antigravity:<id>
```

`run plan` changes no file. `run start` gives each chat tasks on a branch of its own. Another chat reviews the commit, your test command has to pass, and accepted work is collected on a separate local branch. Nothing is pushed. At the end the chats vote on whether the goal is reached; a no counts only with something concrete.

## Who decides

With `--consensus`, more than half of the votes wins, and a plain program counts them, not a model. With `--lead <app>:<id>`, one chat writes the joint draft instead.

## What was tried

On 2026-12-29, on one Mac, with one Codex and one Antigravity chat: two brainstorms and two small builds in a demo repository, a few minutes each. A whole night, a Claude member and an OpenCode member were not tried. Every run has an end time. All rules: [runs in the docs](https://nsozturk.github.io/consessus/docs/#runs-brainstorm-plan-build).

Consessus relies on local behaviour these apps do not document, so an app update can break a channel. `consessus doctor` compares your versions with the tested ones, and the [compatibility page](https://github.com/nsozturk/consessus/blob/main/docs/COMPATIBILITY.md) says what was tried live.

## Questions

### Can AI agents reach a consensus on a plan?

They can vote and object under fixed rules. More than half of the votes wins, a tie is voted on once more with the reasons known, and objections that stay are written in the report. A majority is not proof that the plan is right, so read the report.

### Can the agents loop for ever?

No. The number of rounds is fixed, every run has an end time, and a run that carries out work also ends after three votes on the goal.

### Will the agents push code?

A run never pushes, and the chats are told not to. It cannot physically prevent a chat from pushing, but it stops when it sees one of its branches on a remote.

Updated 2026-12-30. Page: https://nsozturk.github.io/consessus/multi-agent-brainstorm.html
