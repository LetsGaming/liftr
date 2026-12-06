#!/usr/bin/env node
/**
 * Checks the documentation against the repository: relative links, heading anchors, code path
 * references, the documented health response and route counts. Env name gaps are warnings.
 *
 * Usage: node scripts/check-doc-links.mjs [root]    exit 1 on any failing finding
 */
import { fileURLToPath } from "node:url";
import { failureCount, formatReport, runChecks } from "./lib/docLinks.mjs";

const root = process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url));
const result = runChecks(root);
const report = formatReport(result);
if (report) console.log(report);
const failures = failureCount(result);
console.log(failures === 0 ? `Docs check passed (${result.files} files).` : `Docs check failed: ${failures} finding(s) in ${result.files} files.`);
process.exit(failures === 0 ? 0 : 1);
