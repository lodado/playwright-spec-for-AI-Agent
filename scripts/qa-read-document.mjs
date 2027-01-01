#!/usr/bin/env node
/**
 * Shell form of Hermes's `qa_read_document` tool, for exec agents that only
 * have a terminal. The runner hands out the spec documents of the task's list
 * and records which ones were opened; the agent gives a name, never a file path.
 *
 *   node qa-read-document.mjs <name>
 */
import { pathToFileURL } from "node:url";
import { requestBrowserTool } from "./qa-checkpoint.mjs";

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [name] = process.argv.slice(2);
  if (!name) {
    console.error("usage: qa-read-document.mjs <name>");
    process.exit(2);
  }
  try {
    console.log((await requestBrowserTool({ action: "read", document: name })).text);
  } catch (error) {
    console.error(JSON.stringify({ error: error.message }));
    process.exit(1);
  }
}
