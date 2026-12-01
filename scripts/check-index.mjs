// Validates index.json with the same reader the server uses, and refuses a row a consumer could
// not install from: the reader itself is strict about the document, `indexChannelOf` is strict
// about the bytes (a github channel with no sha512, or one that is not https, installs nothing).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  indexChannelOf,
  newestPerName,
  parsePluginIndex,
} from "@prismshadow/penguin-core/plugin-index";

const file = process.argv[2] ?? fileURLToPath(new URL("../index.json", import.meta.url));

let entries;
try {
  entries = parsePluginIndex(JSON.parse(readFileSync(file, "utf8")), file);
} catch (error) {
  console.error(`[index] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

let failed = false;
for (const entry of entries) {
  const { channel, fault } = indexChannelOf(entry);
  if (fault !== null) {
    console.error(`[index] ${fault}`);
    failed = true;
  } else if (channel === null) {
    console.error(`[index] ${entry.name}@${entry.version} lists no github channel, so it is not installable`);
    failed = true;
  }
}

const newest = newestPerName(entries);
console.log(`[index] ${entries.length} row(s), ${newest.length} package(s)`);
for (const entry of newest) {
  const channel = indexChannelOf(entry);
  console.log(`  ${entry.name}@${entry.version}  ${channel.channel?.url ?? "(not installable)"}`);
}

if (failed) process.exit(1);
