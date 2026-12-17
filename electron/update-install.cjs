/**
 * Windows in-app update installation.
 *
 * The NSIS installer is built as an assisted installer (`oneClick: false`).
 * `/S` makes it silent, `--updated` skips the wizard pages and preserves user
 * data, and `--force-run` starts the freshly installed application again.
 */
const { spawn } = require("node:child_process");

const WINDOWS_INSTALLER_ARGS = Object.freeze([
  "/S",
  "--updated",
  "--force-run",
]);

async function installWindowsUpdate({
  target,
  flush = async () => {},
  spawnImpl = spawn,
  quit = () => {},
  quitDelayMs = 300,
  schedule = setTimeout,
}) {
  if (
    typeof target !== "string" ||
    !target.toLowerCase().endsWith(".exe")
  ) {
    throw new Error("Windows 更新安装包无效。");
  }

  await flush();

  const child = spawnImpl(target, [...WINDOWS_INSTALLER_ARGS], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref?.();

  // Let the launcher return to the renderer before Electron exits. The
  // installer has its own app-running check and waits for the process to end.
  schedule(() => {
    try {
      quit();
    } catch {
      // The installer can still finish replacing the bundle.
    }
  }, quitDelayMs);

  return { opened: true };
}

module.exports = {
  WINDOWS_INSTALLER_ARGS,
  installWindowsUpdate,
};
