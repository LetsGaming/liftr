/** Shared by dev-up.mjs and dev-down.mjs: parses `--id <name>` (default "default"), validated to
 *  alphanumeric/dash/underscore only since it's used to namespace filesystem paths. Also parses
 *  `--verbose` (dev-up.mjs only) for restoring full per-request server logging — the default is
 *  muted (see app.ts's LIFTR_LOG_VERBOSE handling) so a seed/dev run doesn't bloat the log file
 *  with a line per request — `--fresh` (dev-up.mjs only) to bypass the seed cache (see
 *  scripts/lib/seedCache.mjs) and force a full reseed even on a cache hit — and `--loggedout`
 *  (dev-up.mjs only) to skip the default auto-login and print a plain dashboard URL that lands on
 *  the login screen instead. */
export function parseArgs(argv) {
  const args = { id: "default", verbose: false, fresh: false, loggedout: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--id") {
      // Falling back to "default" here would stop and delete another session.
      if (argv[i + 1] === undefined || argv[i + 1].startsWith("-")) throw new Error("--id needs a name");
      args.id = argv[++i];
    } else if (argv[i].startsWith("--id=")) throw new Error(`write --id <name>, not ${argv[i]}`);
    else if (argv[i] === "--verbose") args.verbose = true;
    else if (argv[i] === "--fresh") args.fresh = true;
    else if (argv[i] === "--loggedout") args.loggedout = true;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(args.id)) {
    throw new Error(`--id must be alphanumeric/dash/underscore only, got: ${args.id}`);
  }
  return args;
}
