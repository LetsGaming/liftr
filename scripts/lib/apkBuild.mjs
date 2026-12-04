/** Builds the Android APK, shared by build-apk.mjs and android-dev-up.mjs. */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withLiveReload } from "./androidPlan.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const clientDir = path.join(repoRoot, "packages", "client");
const androidDir = path.join(clientDir, "android");
const runtimeConfig = path.join(androidDir, "app", "src", "main", "assets", "capacitor.config.json");
/** Tracked files that `cap sync` regenerates from the installed plugin versions. */
const generatedFiles = [path.join(androidDir, "capacitor.settings.gradle"), path.join(androidDir, "app", "capacitor.build.gradle")];
const lockFile = path.join(androidDir, ".gradle", "liftr-apk-build.lock");

const LOCK_WAIT_MS = 30 * 60_000;

/** pnpm, npx and gradlew.bat are Windows batch files, which Node only starts through a shell.
 *  Every argument here is a constant. Only a full path is quoted: npx.cmd finds its own folder
 *  wrongly when cmd is given its bare name in quotes. */
function run(command, args, { cwd }) {
  return new Promise((resolve, reject) => {
    const child =
      process.platform === "win32"
        ? spawn([path.isAbsolute(command) ? `"${command}"` : command, ...args].join(" "), {
            cwd,
            stdio: "inherit",
            shell: true,
          })
        : spawn(command, args, { cwd, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${path.basename(command)} ${args.join(" ")} exited with code ${code}`)),
    );
  });
}

function holderIsAlive() {
  try {
    process.kill(Number(fs.readFileSync(lockFile, "utf8")), 0);
    return true;
  } catch {
    return false;
  }
}

/** All sessions share one Android project and one web build output, so only one builds at a time. */
async function acquireBuildLock(log) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  let announced = false;
  for (;;) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
      return () => fs.rmSync(lockFile, { force: true });
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    // A fresh lock can be empty for an instant, so only an old one counts as abandoned.
    const age = Date.now() - (fs.statSync(lockFile, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
    if (!holderIsAlive() && age > 2000) {
      fs.rmSync(lockFile, { force: true });
      continue;
    }
    if (Date.now() > deadline) throw new Error(`gave up waiting for another APK build (${lockFile})`);
    if (!announced) log("waiting for another APK build to finish...");
    announced = true;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

async function buildWeb(log) {
  log(`building @liftr/shared...`);
  await run("pnpm", ["--filter", "@liftr/shared", "build"], { cwd: repoRoot });

  log(`building client...`);
  await run("pnpm", ["--filter", "@liftr/client", "build"], { cwd: repoRoot });
}

/**
 * Returns the path of the built APK, or of its copy at `copyTo`. With `liveReloadUrl`, the app
 * loads its web content from that dev server, and the web build is only made if none exists.
 * `keepGeneratedFiles` puts the tracked files that the build regenerates back as they were.
 */
export async function buildApk({
  release = false,
  liveReloadUrl = null,
  copyTo = null,
  gradleArgs = [],
  keepGeneratedFiles = false,
  log,
}) {
  const releaseLock = await acquireBuildLock(log);
  let originals = [];
  const keep = (file) => originals.push([file, fs.readFileSync(file)]);
  const restore = () => {
    for (const [file, content] of originals) fs.writeFileSync(file, content);
    originals = [];
    releaseLock();
  };
  // Covers an interrupted build: the caller handles the signals and ends through process.exit().
  process.once("exit", restore);
  try {
    if (!liveReloadUrl || !fs.existsSync(path.join(clientDir, "dist", "index.html"))) await buildWeb(log);

    if (keepGeneratedFiles) generatedFiles.forEach(keep);
    log("syncing web assets into the Android project...");
    await run("npx", ["cap", "sync", "android"], { cwd: clientDir });

    if (liveReloadUrl) {
      keep(runtimeConfig);
      fs.writeFileSync(runtimeConfig, withLiveReload(fs.readFileSync(runtimeConfig, "utf8"), liveReloadUrl));
    }

    const gradleTask = release ? "assembleRelease" : "assembleDebug";
    log(`running ./gradlew ${gradleTask}...`);
    const gradlew = path.join(androidDir, process.platform === "win32" ? "gradlew.bat" : "gradlew");
    await run(gradlew, [gradleTask, ...gradleArgs], { cwd: androidDir });

    const outputDir = path.join(androidDir, "app", "build", "outputs", "apk", release ? "release" : "debug");
    const apk = fs.readdirSync(outputDir).find((f) => f.endsWith(".apk"));
    if (!apk) {
      throw new Error(`No APK found under ${outputDir}`);
    }
    const built = path.join(outputDir, apk);
    if (!copyTo) return built;
    fs.copyFileSync(built, copyTo);
    return copyTo;
  } finally {
    process.removeListener("exit", restore);
    restore();
  }
}
