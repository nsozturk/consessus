import { plainText } from "./sessions.mjs";

// The thinking part of a run: what the chats are asked when they plan, brainstorm or vote together, and how their
// answers are read. The counting is done here, never by a model. Nothing in this file touches a disk or an app.
export const COUNCIL = ["propose", "choose", "score", "draft", "agree", "vote"];
export const MAX_VOTES = 3, MAX_IDLE_VOTES = 2;

// Chats like to wrap JSON in a code fence or a sentence.
function jsonIn(text, open, close) {
  const from = text.indexOf(open), to = text.lastIndexOf(close);
  try { return from < 0 || to < from ? undefined : JSON.parse(text.slice(from, to + 1)); } catch { return undefined; }
}
const line = (value, max) => typeof value === "string" ? [...plainText(value).trim()].slice(0, max).join("") : "";
const body = (value, max) => typeof value === "string" ? value.trim().slice(0, max) : "";

const wordsOf = kind => kind === "brainstorm" ? { list: "ideas", text: "idea" } : { list: "tasks", text: "task" };
function entriesOf(list, kind, max) {
  if (!Array.isArray(list) || !list.length || list.length > max) return undefined;
  const entries = list.map(entry => ({ title: plainText(entry?.title ?? "").trim(), text: typeof entry?.[wordsOf(kind).text] === "string" ? entry[wordsOf(kind).text].trim() : "" }));
  return entries.every(entry => entry.title && entry.title.length <= 120 && entry.text && entry.text.length <= 3000) ? entries : undefined;
}
// { summary, entries }: the shape of a proposal, of the joint draft and of the final result.
export function parseProposal(text, kind, max) {
  const whole = jsonIn(text, "{", "}"), entries = entriesOf(whole?.[wordsOf(kind).list], kind, max) ?? entriesOf(jsonIn(text, "[", "]"), kind, max);
  return entries && { summary: body(whole?.summary, 3000), entries };
}
export function parseChoice(text, letters) {
  const answer = jsonIn(text, "{", "}"), choice = line(answer?.choice, 3).toUpperCase();
  return letters.includes(choice) ? { choice, reason: body(answer.reason, 1200) } : undefined;
}
export function parseScores(text, ids) {
  const answer = jsonIn(text, "{", "}"), top = [...new Set(Array.isArray(answer?.top) ? answer.top.map(id => line(id, 6).toUpperCase()) : [])];
  if (!top.length || top.length > 3 || top.some(id => !ids.includes(id))) return undefined;
  return { top, build: entriesOf(answer.build, "brainstorm", 5) ?? [], reason: body(answer.reason, 1200) };
}
export function parsePosition(text) {
  const answer = jsonIn(text, "{", "}");
  return ["agree", "object"].includes(answer?.position) ? { agrees: answer.position === "agree", reason: body(answer.reason, 1500) } : undefined;
}
// "Not done" counts only with something concrete that can be checked and worked on.
export function parseVote(text, max) {
  const answer = jsonIn(text, "{", "}");
  if (answer?.done === true) return { done: true, missing: [], reason: body(answer.reason, 800) };
  const missing = answer?.done === false ? entriesOf(answer.missing, "build", max) : undefined;
  return missing && answer.missing.every(entry => body(entry.evidence, 1)) ? { done: false, missing: missing.map((entry, index) => ({ ...entry, evidence: body(answer.missing[index].evidence, 1200) })) } : undefined;
}

// The proposal most chats chose, and whether that is more than half of them. Without a clear winner the one with
// the fewest tasks leads: all work stays on local branches, so the smallest step is the one easiest to undo.
export function tally(choices, proposals) {
  const count = letter => choices.filter(entry => entry.choice === letter).length;
  const ranked = [...proposals].sort((one, other) => count(other.letter) - count(one.letter) || one.entries.length - other.entries.length);
  return { winner: ranked[0], votes: count(ranked[0].letter), clear: count(ranked[0].letter) * 2 > choices.length };
}
// Three points for a chat's first pick, two for the second, one for the third.
export function rankIdeas(ideas, scores) {
  return ideas.map(idea => ({ ...idea, points: scores.reduce((sum, { top }) => sum + (top.includes(idea.id) ? 3 - top.indexOf(idea.id) : 0), 0) })).sort((one, other) => other.points - one.points);
}
export const titleKey = title => plainText(title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const formatEntries = entries => entries.map((entry, index) => `### ${entry.id ?? index + 1}. ${entry.title}${entry.points === undefined ? "" : ` (${entry.points} points)`}\n\n${entry.text}\n`).join("\n");
export const formatProposals = proposals => proposals.map(proposal => `## Proposal ${proposal.letter}\n\n${proposal.summary}\n\n${formatEntries(proposal.entries)}`).join("\n");

export function councilTexts({ run, finishHint }) {
  const kind = run.kind ?? "build", { list, text } = wordsOf(kind), max = run.maxTasks;
  const goal = `${kind === "brainstorm" ? "Question or topic" : "Goal"}:\n${run.goal}\n\nFolder: ${run.repo}`;
  const shape = `{"summary": "the thinking behind it in a few sentences", "${list}": [{"title": "at most 120 characters", "${text}": "${kind === "brainstorm" ? "the idea, why it is worth it, its weak point" : "what to do, which files, when it is done"}; at most 3000 characters"}]} with 1 to ${max} entries`;
  const split = kind === "brainstorm" ? "Write in the language of the question."
    : `Tasks are done at the same time by different chats, each on a branch of its own: they must not touch the same files or need each other's result.${run.check ? ` Every task must keep this passing: ${run.check}` : ""} Write in the language of the goal.`;
  const skills = run.skills ? "You may use one skill of your own choice if it really helps; name it in the summary." : "Use no skill, no plugin and no other agent for this. Your own thinking is wanted, so that the answers differ.";
  return {
    propose: () => `${kind === "brainstorm" ? "Brainstorm on your own first." : "Make your own plan first."} Other chats do the same and you do not see theirs yet. Do not look for them.\n\n${goal}\n\n${split}\n${kind === "brainstorm" ? "Aim for ideas that differ from each other and that others would not think of; no safe list." : "Look at the folder before you plan."}\n${skills}\n\nReport only JSON: ${shape}\n\n${finishHint}`,
    choose: (file, reasons) => `Choose the best plan. The authors are not named; judge the plan, also your own.\n\n${goal}\n\nRead the proposals in: ${file}${reasons ? `\n\nThe first vote had no majority. What was said:\n${reasons}` : ""}\n\nReport only JSON: {"choice": "the letter", "reason": "why, and what to take over from the others"}\n\n${finishHint}`,
    score: file => `Read all ideas, build on them and pick the best.\n\n${goal}\n\nIdeas: ${file}\n\nReport only JSON: {"top": ["up to three idea ids, best first, not only your own"], "build": [{"title": "...", "idea": "a better version or a combination of ideas; up to 5, may be empty"}], "reason": "why these"}\n\n${finishHint}`,
    draft: ({ file, notes, objections, draft }) => `Write the joint ${kind === "brainstorm" ? "result" : "plan"} from what all chats brought. Take the strongest parts of each; do not just repeat your own. Say in the summary what was left out and why.\n\n${goal}\n\nAll contributions: ${file}${notes ? `\n\n${notes}` : ""}${objections ? `\n\nYour draft is in ${draft}. The others object. Change it, or say in the summary why not:\n${objections}` : ""}\n\n${split}\n\nReport only JSON: ${shape}\n\n${finishHint}`,
    agree: file => `Do you agree with this joint ${kind === "brainstorm" ? "result" : "plan"}? Object only to something concrete that would make it fail or miss the point.\n\n${goal}\n\nDraft: ${file}\n\nReport only JSON: {"position": "agree" or "object", "reason": "what exactly has to change"}\n\n${finishHint}`,
    vote: ({ night, base, parked }) => `Is the goal reached? Judge for yourself; the other chats are asked the same and you do not see their answers. Measure against the goal as written. New wishes do not count.\n\n${goal}\n\nThe result is checked out in ${night} (changes: git -C '${night}' diff ${base} HEAD). You may run this there: ${run.check}\n${parked ? `\nTasks that were given up:\n${parked}\n` : ""}\nReport only JSON: {"done": true} or {"done": false, "missing": [{"title": "...", "task": "what is still to do", "evidence": "how you saw that it is missing: file and line, command and output"}]} with at most ${max} entries\n\n${finishHint}`,
  };
}
