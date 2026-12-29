import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { openPrivate, privatePath, unlinkIfPresent } from "./agent-inbox.mjs";

// Small owner-only JSON files, each replaced whole, so a reader or a crash never sees half of one.
export function privateDirectory(...directories) {
  for (const directory of directories) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    privatePath(fs.lstatSync(directory), "directory", directory);
  }
}

export function writePrivateJson(filename, data, { once = false } = {}) {
  const temporary = path.join(path.dirname(filename), `.write-${randomBytes(8).toString("hex")}`);
  try {
    fs.writeFileSync(temporary, JSON.stringify(data) + "\n", { flag: "wx", mode: 0o600, flush: true });
    // A link fails when the name exists, a rename replaces it.
    if (once) fs.linkSync(temporary, filename); else fs.renameSync(temporary, filename);
  } finally { unlinkIfPresent(temporary); }
  return data;
}

// undefined when there is no such file, null when it holds no JSON.
export function readPrivateJson(filename) {
  let fd;
  try { fd = openPrivate(filename, fs.constants.O_RDONLY); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  try { return JSON.parse(fs.readFileSync(fd, "utf8")); } catch { return null; } finally { fs.closeSync(fd); }
}
