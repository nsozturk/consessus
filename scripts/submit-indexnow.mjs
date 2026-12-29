#!/usr/bin/env node
// Tells Bing and the other IndexNow engines that the published pages changed.
// Usage: node scripts/submit-indexnow.mjs          shows what would be sent
//        node scripts/submit-indexnow.mjs --send   sends it (only after the site is live)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const docs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "docs");
// The key is public: IndexNow reads it from the site to see that the sender owns the pages below it.
const key = fs.readdirSync(docs).find(name => /^[0-9a-f]{32}\.txt$/.test(name)).slice(0, 32);
const urlList = [...fs.readFileSync(path.join(docs, "sitemap.xml"), "utf8").matchAll(/<loc>([^<]+)/g)].map(match => match[1]);
const body = { host: "nsozturk.github.io", key, keyLocation: `https://nsozturk.github.io/consessus/${key}.txt`, urlList };

if (!process.argv.includes("--send")) console.log(JSON.stringify(body, null, 2));
else {
  const live = await fetch(body.keyLocation);
  if (!live.ok || (await live.text()).trim() !== key) throw new Error(`The key file is not live yet: ${body.keyLocation}`);
  const response = await fetch("https://api.indexnow.org/indexnow", {
    method: "POST", headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(body),
  });
  console.log(`IndexNow answered ${response.status} for ${urlList.length} pages`);
  if (!response.ok) process.exitCode = 1;
}
