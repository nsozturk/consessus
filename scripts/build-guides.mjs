#!/usr/bin/env node
// Writes the guide pages docs/<slug>.html, one per question people search for, and docs/sitemap.xml.
// Usage: node scripts/build-guides.mjs [--check]   (--check only says whether the files are up to date)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = "https://nsozturk.github.io/consessus/";
const { version } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const updated = /^date-released: "([^"]+)"/m.exec(fs.readFileSync(path.join(root, "CITATION.cff"), "utf8"))[1];
const icon = /<link rel="icon"[^>]*>/.exec(fs.readFileSync(path.join(root, "docs/index.html"), "utf8"))[0];

const INSTALL = `<h2>Install</h2>
<p>macOS and Node.js 18 or newer. Nothing is installed inside the four apps, and no API key is needed: each chat keeps using the account it is signed in with.</p>
<pre><code>npm install -g consessus
consessus sessions</code></pre>
<p><code>consessus sessions</code> lists the open chats of the four apps with their id, folder, model and permission mode. An id can be shortened to its first 6 characters when that is unique.</p>`;
const LIMITS = `<p class="note">Consessus relies on local behaviour these apps do not document, so an app update can break a channel. <code>consessus doctor</code> compares your versions with the tested ones, and the <a href="https://github.com/nsozturk/consessus/blob/main/docs/COMPATIBILITY.md">compatibility page</a> says what was tried live.</p>`;

const guides = [
  {
    slug: "connect-claude-code-and-codex",
    title: "How to Make Claude Code and Codex Talk to Each Other on macOS",
    short: "Connect Claude Code and Codex",
    description: "Send a message from Claude Code or Claude Desktop to an open Codex desktop chat on macOS and read the answer, or write from Codex to Claude. Local, no API key.",
    lead: "Both chats stay open in their own apps. One of them runs a command, the message appears in the other, and the answer comes back to the command.",
    body: `${INSTALL}
<h2>From Claude to Codex</h2>
<p>Ask Claude to run this, or run it in a terminal:</p>
<pre><code>consessus send --to codex:&lt;id&gt; --message 'Which tests cover the parser?' --read</code></pre>
<p>An idle Codex chat starts a turn and <code>--read</code> prints its answer. A busy chat gets the message too, but its answer is not read. In Codex desktop builds that open no local socket the message goes in with <code>codex queue</code>, and a busy chat shows it as a Queue/Steer card.</p>
<h2>From Codex to Claude</h2>
<pre><code>consessus send --to claude:&lt;id&gt; --message 'The parser tests pass.' --from-mode prompting</code></pre>
<p><code>--from-mode</code> states how the sending chat really runs: <code>prompting</code> when it asks you before it uses tools, <code>bypass</code> when it does not. Claude holds messages from a session in a different mode until you approve them, so Consessus compares the modes first and does not send a message that would only be held.</p>
<h2>What the other chat sees</h2>
<p>Every message is labelled as data from another agent, not as your instruction. A careful chat may answer a question but decline a task. When you want it to do the task, use a <a href="docs/#work-orders">work order</a>: the chat can then check that the task is recorded in your own files.</p>
${LIMITS}`,
    faq: [
      ["Can Claude Code send messages to Codex without MCP?", "Yes. Consessus is a command-line tool. Claude runs one command and the message goes into the open Codex desktop chat through the app's own local channel. No MCP server is registered in either app."],
      ["Does it work with Codex CLI in a terminal?", "Not yet. Consessus reaches Codex desktop chats. For Codex CLI sessions in a terminal, see the projects on the comparison page."],
      ["Do I need an OpenAI or Anthropic API key?", "No. The chats use the accounts you are signed in with in the apps, and their normal plan usage counts."],
    ],
  },
  {
    slug: "connect-antigravity-and-opencode",
    title: "Message Google Antigravity and OpenCode from Claude or Codex",
    short: "Connect Antigravity and OpenCode",
    description: "Send a message from Claude Code or Codex to an open Google Antigravity conversation or OpenCode session on macOS and read the answer in the same command.",
    lead: "Google Antigravity conversations and OpenCode sessions can be addressed like any other chat: list them, send, read the answer.",
    body: `${INSTALL}
<h2>Google Antigravity</h2>
<pre><code>consessus send --to antigravity:&lt;id&gt; --message 'Summarize the open task.' --read</code></pre>
<p>The message goes through the local language server that the running Antigravity app provides. Nothing has to be started or pasted inside Antigravity. Tried live with the Antigravity app; the Antigravity IDE app was not tried with this command, and the <code>agy</code> CLI is not covered.</p>
<h2>OpenCode</h2>
<pre><code>consessus send --to opencode:&lt;id&gt; --message 'Is the old name still used?' --read</code></pre>
<p>This works with sessions of the OpenCode CLI service (2.x). The OpenCode desktop app is reached only through a listener started inside its session; see the <a href="docs/#opencode">OpenCode notes</a>.</p>
<h2>All four in one room</h2>
<p>Chats that work in the same folder can share a room. Opening it attaches the open Codex, Antigravity and OpenCode chats of that folder; Claude sessions are invited.</p>
<pre><code>consessus room open engineering --project . --from-mode prompting
consessus room discuss engineering --message 'Is the parser ready to ship?' --rounds 2</code></pre>
<p>A discussion in turns makes exactly speakers × rounds deliveries and then ends, so the agents cannot keep answering each other. More: <a href="docs/#rooms">project rooms</a>.</p>
${LIMITS}`,
    faq: [
      ["Can Google Antigravity talk to Claude Code?", "Yes. An open Antigravity conversation can receive a message from Claude and its answer is read back. The other way round, the Antigravity agent runs the same send command with the id of the Claude session."],
      ["Which OpenCode version is needed?", "Sending with an id from the session list needs the OpenCode CLI service, version 2. The OpenCode desktop app needs a listener started inside the session."],
      ["Does Consessus change permission settings in these apps?", "Only if you turn it on. By default it reads the permission mode to warn you when a message may wait for approval. With mode matching on, chats that work together take the mode of the lead or of the chat that wrote first."],
    ],
  },
  {
    slug: "multi-agent-brainstorm",
    title: "Multi-Agent Brainstorm and Planning with Claude and Codex",
    short: "Brainstorm and plan with several agents",
    description: "Put one question to several open AI coding chats. Each answers alone, then they vote, join one plan and object. How multi-agent consensus works in Consessus.",
    lead: "One question, several models, one result. Each chat answers before it sees the others, so you get different ideas instead of one idea repeated.",
    body: `${INSTALL}
<h2>Brainstorm</h2>
<pre><code>consessus run brainstorm --goal 'How could the first start of the app take half as long?' \\
  --consensus --with codex:&lt;id&gt;,antigravity:&lt;id&gt;</code></pre>
<ol>
  <li><strong>Alone.</strong> Every chat writes its ideas without seeing the others.</li>
  <li><strong>Together.</strong> They build on the ideas and score them. Authors are not named.</li>
  <li><strong>One result.</strong> One draft is made from all of it. The others agree or object, and it is changed once. Objections that stay are in the report.</li>
</ol>
<h2>Plan, then build</h2>
<pre><code>consessus run plan --goal goal.md --consensus --with codex:&lt;id&gt;,antigravity:&lt;id&gt;
consessus run start --repo . --goal goal.md --plan &lt;run-id&gt; --check 'npm test' \\
  --consensus --with codex:&lt;id&gt;,antigravity:&lt;id&gt;</code></pre>
<p><code>run plan</code> changes no file. <code>run start</code> gives each chat tasks on a branch of its own. Another chat reviews the commit, your test command has to pass, and accepted work is collected on a separate local branch. Nothing is pushed. At the end the chats vote on whether the goal is reached; a no counts only with something concrete.</p>
<h2>Who decides</h2>
<p>With <code>--consensus</code>, more than half of the votes wins, and a plain program counts them, not a model. With <code>--lead &lt;app&gt;:&lt;id&gt;</code>, one chat writes the joint draft instead.</p>
<h2>What was tried</h2>
<p>On 2026-12-29, on one Mac, with one Codex and one Antigravity chat: two brainstorms and two small builds in a demo repository, a few minutes each. A whole night, a Claude member and an OpenCode member were not tried. Every run has an end time. All rules: <a href="docs/#runs-brainstorm-plan-build">runs in the docs</a>.</p>
${LIMITS}`,
    faq: [
      ["Can AI agents reach a consensus on a plan?", "They can vote and object under fixed rules. More than half of the votes wins, a tie is voted on once more with the reasons known, and objections that stay are written in the report. A majority is not proof that the plan is right, so read the report."],
      ["Can the agents loop for ever?", "No. The number of rounds is fixed, every run has an end time, and a run that carries out work also ends after three votes on the goal."],
      ["Will the agents push code?", "A run never pushes, and the chats are told not to. It cannot physically prevent a chat from pushing, but it stops when it sees one of its branches on a remote."],
    ],
  },
  {
    slug: "compare",
    title: "Multi-Agent Bridge, agmsg, Open Agent Bridge and Consessus",
    short: "Compare agent messaging tools",
    description: "Tools that let Claude Code, Codex, OpenCode and Antigravity message each other, compared: what they reach, what they install, systems, and when to pick which.",
    lead: "Several projects connect AI coding agents. They differ mostly in what they reach (desktop chats or terminals) and in what you install.",
    body: `<p>The statements about other projects are from their own READMEs, read on 2026-12-29. None of them was installed or tested for this page. Projects change, so check the links.</p>
<table>
  <thead><tr><th>Project</th><th>Reaches</th><th>Set up in the agents</th><th>Systems</th></tr></thead>
  <tbody>
    <tr><td><strong>Consessus</strong></td><td>Claude Code and Claude Desktop, Codex desktop, Antigravity app, OpenCode CLI service</td><td>Nothing</td><td>macOS</td></tr>
    <tr><td><a href="https://github.com/KeeVeeG/multi-agent-bridge">Multi-Agent Bridge</a></td><td>Desktop apps, IDEs and CLIs of the same four; on macOS, Codex through a configured SSH host</td><td>An installer adds an MCP bridge; the apps are restarted</td><td>Windows, macOS</td></tr>
    <tr><td><a href="https://github.com/kevinArgueta96/open-agent-bridge">Open Agent Bridge</a></td><td>Claude Code, Codex, OpenCode, pi and the <code>agy</code> CLI, also across machines</td><td>MCP server or plugin per client</td><td>See its README</td></tr>
    <tr><td><a href="https://github.com/fujibee/agmsg">agmsg</a></td><td>Claude Code, Codex, Gemini, Copilot, Antigravity, OpenCode, Hermes</td><td>A skill in each agent; messages are kept in SQLite</td><td>macOS, Linux, Windows</td></tr>
  </tbody>
</table>
<h2>Pick Consessus when</h2>
<ul>
  <li>your chats are already open in the desktop apps and you do not want to install anything inside them;</li>
  <li>you want to send and read the answer in one command;</li>
  <li>you want discussions, votes or joint plans that end by themselves.</li>
</ul>
<h2>Pick another tool when</h2>
<ul>
  <li>you use Windows or Linux: Multi-Agent Bridge or agmsg;</li>
  <li>you work with Codex CLI or <code>agy</code> in a terminal: Open Agent Bridge or agmsg;</li>
  <li>your agents run on several machines: Open Agent Bridge;</li>
  <li>you want a message history you can search later: agmsg.</li>
</ul>
<p>More projects are listed under <a href="docs/#alternatives">Alternatives</a> in the docs.</p>`,
    faq: [
      ["What is the difference between an agent bridge and an agent orchestrator?", "A bridge connects chats that are already running. An orchestrator starts agents itself and hands them work. Consessus is a bridge; its runs also hand out work, but only to chats you already have open."],
      ["Does Claude Code have this built in?", "Claude Code can message your other Claude Code sessions. That feature does not cover Codex, OpenCode or Antigravity."],
    ],
  },
];

const text = value => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attribute = value => text(value).replace(/"/g, "&quot;");
const jsonLd = data => `<script type="application/ld+json">\n${JSON.stringify({ "@context": "https://schema.org", ...data }, null, 2)}\n</script>`;

export function renderGuide(guide) {
  const url = `${site}${guide.slug}.html`;
  const others = guides.filter(other => other !== guide);
  return `<!doctype html>
<!-- Written by scripts/build-guides.mjs; edit that file, not this one. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text(guide.title)}</title>
<meta name="description" content="${attribute(guide.description)}">
<link rel="canonical" href="${url}">
<meta name="color-scheme" content="light dark">
${icon}
<meta property="og:type" content="article">
<meta property="og:site_name" content="Consessus">
<meta property="og:title" content="${attribute(guide.title)}">
<meta property="og:description" content="${attribute(guide.description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="${site}assets/site/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta name="twitter:card" content="summary_large_image">
<link rel="stylesheet" href="assets/site/site.css">
${jsonLd({ "@type": "BreadcrumbList", itemListElement: [
    { "@type": "ListItem", position: 1, name: "Consessus", item: site },
    { "@type": "ListItem", position: 2, name: guide.short, item: url }] })}
${jsonLd({ "@type": "FAQPage", mainEntity: guide.faq.map(([question, answer]) => (
    { "@type": "Question", name: question, acceptedAnswer: { "@type": "Answer", text: answer } })) })}
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="top">
  <a class="brand" href="./">Consessus</a>
  <span class="ver">v${version}</span>
  <span class="spacer"></span>
  <nav aria-label="Site">
    <a href="docs/">Docs</a>
    <a href="https://github.com/nsozturk/consessus">GitHub</a>
  </nav>
</header>
<main id="main" class="docs guide">
<nav class="crumbs" aria-label="Breadcrumb"><ol><li><a href="./">Consessus</a></li><li aria-current="page">${text(guide.short)}</li></ol></nav>
<h1>${text(guide.title)}</h1>
<p class="lead">${text(guide.lead)}</p>
${guide.body}
<h2>Questions</h2>
${guide.faq.map(([question, answer]) => `<h3>${text(question)}</h3>\n<p>${text(answer)}</p>`).join("\n")}
<h2>More guides</h2>
<ul>
${others.map(other => `  <li><a href="${other.slug}.html">${text(other.short)}</a></li>`).join("\n")}
  <li><a href="docs/">Full documentation</a></li>
</ul>
<footer class="site">
  <p>Updated ${updated}. MIT license. Independent project; Claude, Anthropic, Codex, OpenAI, OpenCode, Antigravity and Google names are used for identification only, without endorsement.</p>
</footer>
</main>
</body>
</html>
`;
}

const pages = ["", "docs/", ...guides.map(guide => `${guide.slug}.html`), "llms.txt", "llms-full.txt"];
const outputs = new Map(guides.map(guide => [`docs/${guide.slug}.html`, renderGuide(guide)]));
outputs.set("docs/sitemap.xml", `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map(page => `  <url><loc>${site}${page}</loc><lastmod>${updated}</lastmod></url>`).join("\n")}
</urlset>
`);

const stale = [...outputs].filter(([file, content]) => {
  try { return fs.readFileSync(path.join(root, file), "utf8") !== content; } catch { return true; }
});
if (process.argv.includes("--check")) {
  for (const [file] of stale) console.error(`out of date: ${file}`);
  process.exitCode = stale.length ? 1 : 0;
} else {
  for (const [file, content] of stale) { fs.writeFileSync(path.join(root, file), content); console.log(`wrote ${file}`); }
}
