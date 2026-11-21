// What `consessus doctor --probe` checks after an app update, without sending anything to any chat:
//  1. each app's channel, the way `consessus sessions` reaches it (listed, or why not), and
//  2. for the Codex desktop app, whether its bundle still contains the IPC methods Consessus speaks.
// Step 2 also works on a build that is downloaded but not installed (`--codex-app <path>.app`), so an update can be
// checked before it replaces the working one.
import fs from "node:fs";
import path from "node:path";
import { listSessions } from "./sessions.mjs";

// The Codex desktop IPC messages Consessus uses (src/sessions.mjs, src/codex-desktop.mjs). 26.1117.41037 has none of
// them: its window router was removed, and the app talks to `codex app-server` instead.
export const CODEX_MARKERS = [
  "initializing-client", "client-discovery-request", "thread-stream-following-changed",
  "thread-owner-discovery", "thread-follower-start-turn", "thread-follower-steer-turn",
];

// Counts each marker in a file, read in chunks; a marker that spans two chunks is still counted once.
export function countMarkers(file, markers, chunkSize = 8 * 1024 * 1024) {
  const needles = markers.map(text => Buffer.from(text)), counts = Object.fromEntries(markers.map(text => [text, 0]));
  const overlap = Math.max(...needles.map(needle => needle.length)) - 1;
  const fd = fs.openSync(file, "r");
  try {
    let carry = Buffer.alloc(0), read;
    const chunk = Buffer.alloc(chunkSize);
    while ((read = fs.readSync(fd, chunk, 0, chunkSize, null)) > 0) {
      const window = Buffer.concat([carry, chunk.subarray(0, read)]);
      needles.forEach((needle, index) => {
        // Only matches that end after the carried part are new: the carried bytes were searched last time.
        for (let at = window.indexOf(needle); at !== -1; at = window.indexOf(needle, at + 1)) {
          if (at + needle.length > carry.length) counts[markers[index]] += 1;
        }
      });
      carry = window.subarray(Math.max(0, window.length - overlap));
    }
  } finally { fs.closeSync(fd); }
  return counts;
}

export function codexBundleCheck(app = "/Applications/ChatGPT.app") {
  const asar = path.join(app, "Contents", "Resources", "app.asar");
  if (!fs.existsSync(asar)) return { app, status: "not found" };
  const counts = countMarkers(asar, CODEX_MARKERS);
  const missing = CODEX_MARKERS.filter(marker => counts[marker] === 0);
  return { app, status: missing.length ? "missing" : "ok", missing, counts };
}

export async function probeChannels({ list = listSessions } = {}) {
  const { sessions, unavailable } = await list();
  const apps = ["claude", "codex", "antigravity", "opencode"];
  return apps.map(app => {
    const down = unavailable.find(row => row.app === app);
    return down ? { app, status: "unavailable", reason: down.reason } : { app, status: "reachable", sessions: sessions.filter(row => row.app === app).length };
  });
}

export function formatProbe({ channels, codex }) {
  const lines = ["", "Channels (read only, nothing is sent):"];
  for (const row of channels) lines.push(`  ${row.app.padEnd(12)} ${row.status.padEnd(12)} ${row.status === "reachable" ? `${row.sessions} open` : row.reason}`);
  lines.push("", `Codex desktop bundle ${codex.app}:`);
  if (codex.status === "not found") lines.push("  not found");
  else {
    for (const [marker, count] of Object.entries(codex.counts)) lines.push(`  ${marker.padEnd(34)} ${count ? "present" : "MISSING"}`);
    lines.push(codex.status === "ok" ? "  Every IPC message Consessus uses is in this build."
      : "  This build lacks IPC messages Consessus uses: the Codex desktop channel will not work with it. See docs/COMPATIBILITY.md.");
  }
  return lines.join("\n") + "\n";
}
