const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { createLevilNotesApi } = require("../../electron/api.cjs");
const {
  requireNativeFileOperations,
} = require("./file-operations.cjs");
const { GitService } = require("../../electron/git.cjs");
const {
  createEventBroadcaster,
  createSidecarServer,
} = require("./server.cjs");
const { SettingsStore, VaultService } = require("../../electron/vault.cjs");
const { UpdateService } = require("../../electron/update.cjs");

function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`缺少 sidecar 环境变量 ${name}。`);
  }
  return value;
}

function readLaunchTokens(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;
    const tokens = {};
    const finish = (callback) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
      stream.pause();
      callback();
    };
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 4096) {
        finish(() => reject(new Error("sidecar 启动令牌过长。")));
        return;
      }
      let newline;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        for (const [environmentName, key] of [
          ["SPACENOTES_TOKEN", "token"],
          ["SPACENOTES_INTERNAL_TOKEN", "internalToken"],
        ]) {
          const prefix = `${environmentName}=`;
          if (!line.startsWith(prefix)) {
            continue;
          }
          const value = line.slice(prefix.length);
          if (!value || value.length > 1024) {
            finish(() => reject(new Error("sidecar 启动令牌无效。")));
            return;
          }
          tokens[key] = value;
        }
        if (tokens.token && tokens.internalToken) {
          finish(() => resolve(tokens));
          return;
        }
      }
    };
    const onEnd = () => {
      finish(() => reject(new Error("sidecar 未收到启动令牌。")));
    };
    const onError = (error) => {
      finish(() => reject(error));
    };
    const timeout = setTimeout(() => {
      finish(() => reject(new Error("sidecar 启动令牌读取超时。")));
    }, 5000);
    stream.setEncoding("utf8");
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
    stream.resume();
  });
}

function reportLog(event, error) {
  process.stderr.write(
    `${JSON.stringify({
      type: "log",
      event,
      message: error instanceof Error ? error.message : String(error),
    })}\n`,
  );
}

/**
 * The sidecar is about to be terminated together with the old app. A detached
 * Node helper therefore performs the actual DMG replacement and relaunch.
 */
async function launchMacUpdateInstaller({ plan, settingsPath }) {
  if (process.platform !== "darwin") {
    throw new Error("当前平台不支持 macOS 更新安装。");
  }
  const appBundle = process.env.SPACENOTES_APP_BUNDLE;
  if (!appBundle) {
    throw new Error("缺少应用安装位置。");
  }
  const target = plan && plan.target;
  if (typeof target !== "string" || !target.toLowerCase().endsWith(".dmg")) {
    throw new Error("更新安装包无效。");
  }
  if (!fs.existsSync(target)) {
    throw new Error("更新安装包不存在。");
  }
  const installerScript = path.resolve(__dirname, "../scripts/install-macos.cjs");
  if (!fs.existsSync(installerScript)) {
    throw new Error("更新安装器缺失。");
  }

  const parentPid = Number(process.env.SPACENOTES_PARENT_PID || 0);
  const args = [
    installerScript,
    target,
    "--applications-dir",
    path.dirname(appBundle),
    "--relaunch",
    appBundle,
    "--log",
    path.join(path.dirname(settingsPath), "update-install.log"),
  ];
  if (Number.isInteger(parentPid) && parentPid > 0) {
    args.push("--wait-for-pid", String(parentPid));
  }

  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: { ...process.env },
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  child.unref();
  return { opened: true, installing: true };
}

async function main() {
  const { token, internalToken } = await readLaunchTokens();
  const settingsPath = requiredEnvironment("SPACENOTES_SETTINGS_PATH");
  const webRoot = path.resolve(
    requiredEnvironment("SPACENOTES_WEB_ROOT"),
  );
  const allowedOrigins = String(
    process.env.SPACENOTES_ALLOWED_ORIGINS || "",
  )
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const parentPID = Number(process.env.SPACENOTES_PARENT_PID || 0);
  const helperPath =
    process.env.SPACENOTES_FS_HELPER ||
    path.resolve(__dirname, "../../space-notes-fs");
  const fileOperations =
    process.platform === "darwin"
      ? requireNativeFileOperations(helperPath)
      : null;

  const settingsStore = new SettingsStore(settingsPath);
  await settingsStore.load();

  const broadcaster = createEventBroadcaster();
  const vaultService = new VaultService(
    settingsStore,
    (snapshot) => broadcaster.broadcast(snapshot),
    { fileOperations },
  );
  const gitService = new GitService(vaultService);
  const unsupportedHostAction = async () => {
    throw new Error("该动作由 macOS 原生宿主处理。");
  };
  const appVersion = String(process.env.SPACENOTES_APP_VERSION || "0.0.0");
  // 打开安装包/链接需要原生宿主（NSWorkspace），sidecar 只负责下载与状态。
  const updateService = new UpdateService({
    currentVersion: appVersion,
    platform: "mac",
    arch: process.arch === "arm64" ? "arm64" : "x64",
    cacheDir: path.join(path.dirname(settingsPath), "updates"),
    // 与 Electron 一致：允许指向自建更新镜像，默认走 GitHub 公共接口。
    apiBase: process.env.SPACENOTES_UPDATE_API_BASE || undefined,
    onChange: (state) => broadcaster.broadcastUpdate?.(state),
  });
  await updateService.restoreDownloaded();

  const sharedApi = createLevilNotesApi({
    vaultService,
    gitService,
    settingsStore,
    updateService,
    hostActions: {
      chooseVaultFolder: unsupportedHostAction,
      showInFolder: unsupportedHostAction,
      minimizeWindow: unsupportedHostAction,
      toggleMaximizeWindow: unsupportedHostAction,
      closeWindow: unsupportedHostAction,
      // 故意不提供 openPath：安装包由渲染层经宿主桥交给 NSWorkspace 打开。
      installUpdate: (plan) =>
        launchMacUpdateInstaller({ plan, settingsPath }),
    },
  });
  const api = sharedApi;
  const sidecar = createSidecarServer({
    api,
    vaultService,
    webRoot,
    token,
    internalToken,
    allowedOrigins,
    internalHandlers: {
      openVault: (rootPath) => vaultService.open(rootPath),
      refresh: () => vaultService.refreshIndex(),
    },
    broadcaster,
    logger: reportLog,
  });

  const address = await sidecar.listen();
  process.stdout.write(
    `${JSON.stringify({
      type: "ready",
      host: "127.0.0.1",
      port: address.port,
    })}\n`,
  );

  let stopping = false;
  const stop = async (exitCode = 0) => {
    if (stopping) {
      return;
    }
    stopping = true;
    try {
      await vaultService.closeWatcher();
      await sidecar.close();
    } catch (error) {
      reportLog("shutdown-error", error);
      exitCode = 1;
    }
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void stop(0));
  process.on("SIGTERM", () => void stop(0));
  process.on("uncaughtException", (error) => {
    reportLog("uncaught-exception", error);
    void stop(1);
  });
  process.on("unhandledRejection", (error) => {
    reportLog("unhandled-rejection", error);
    void stop(1);
  });

  if (Number.isInteger(parentPID) && parentPID > 0) {
    const parentMonitor = setInterval(() => {
      try {
        process.kill(parentPID, 0);
      } catch {
        void stop(0);
      }
    }, 1000);
    parentMonitor.unref();
  }
}

main().catch((error) => {
  reportLog("startup-error", error);
  process.exit(1);
});

module.exports = { launchMacUpdateInstaller, readLaunchTokens };
