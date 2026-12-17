const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  dialog,
  ipcMain,
  net,
  protocol,
  shell,
} = require("electron");
const {
  createLevilNotesApi,
  registerIpcHandlers,
} = require("./api.cjs");
const { GitService } = require("./git.cjs");
const { SettingsStore, VaultService } = require("./vault.cjs");
const { UpdateService } = require("./update.cjs");
const { installWindowsUpdate } = require("./update-install.cjs");

protocol.registerSchemesAsPrivileged([
  {
    scheme: "notes-asset",
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);

let mainWindow = null;
let settingsStore = null;
let vaultService = null;
let gitService = null;
let updateService = null;

function sendVaultChanged(snapshot) {
  if (!mainWindow || mainWindow.isDestroyed()) {
    return;
  }
  mainWindow.webContents.send("vault:changed", snapshot);
}

/**
 * The editor debounces writes, so an update installer must wait for the
 * renderer to flush before it replaces the executable. The timeout keeps a
 * wedged renderer from blocking the installation forever.
 */
function flushRendererPendingSave(windowRef, timeoutMs = 1500) {
  if (!windowRef || windowRef.isDestroyed()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    windowRef.webContents
      .executeJavaScript(
        "window.__levilNotesHostFlushSave?.() ?? null",
        true,
      )
      .catch(() => null)
      .finally(() => {
        clearTimeout(timer);
        resolve();
      });
  });
}

async function createWindow() {
  const settings = settingsStore.get();
  mainWindow = new BrowserWindow({
    width: 1420,
    height: 900,
    minWidth: 1040,
    minHeight: 680,
    frame: false,
    show: false,
    backgroundColor: settings.background,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => {
    mainWindow?.show();
  });

  // The editor writes 650 ms after the last keystroke. Give the renderer a
  // chance to flush that buffer before the window disappears.
  const windowRef = mainWindow;
  let closeFlushed = false;
  mainWindow.on("close", (event) => {
    if (closeFlushed || windowRef.isDestroyed()) {
      return;
    }
    event.preventDefault();
    const finish = () => {
      if (closeFlushed) {
        return;
      }
      closeFlushed = true;
      if (!windowRef.isDestroyed()) {
        windowRef.close();
      }
    };
    void flushRendererPendingSave(windowRef).finally(finish);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    const devUrl = process.env.VITE_DEV_SERVER_URL;
    if (devUrl && url.startsWith(devUrl)) {
      return;
    }
    event.preventDefault();
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    await mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    await mainWindow.loadFile(path.join(__dirname, "..", "dist", "index.html"));
  }
}

function registerAssetProtocol() {
  protocol.handle("notes-asset", async (request) => {
    try {
      const url = new URL(request.url);
      const target =
        url.searchParams.get("target") ||
        decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const notePath = url.searchParams.get("note") || "";
      const absolutePath = await vaultService.resolveAsset(target, notePath);
      return net.fetch(pathToFileURL(absolutePath).toString());
    } catch {
      return new Response("Asset not found", { status: 404 });
    }
  });
}

function createDesktopApi() {
  const hostActions = {
    chooseVaultFolder: async () => {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: "打开或新建笔记库文件夹",
        properties: ["openDirectory", "createDirectory", "promptToCreate"],
      });
      return result.canceled ? null : result.filePaths[0] || null;
    },
    showInFolder: (relativePath) => {
      shell.showItemInFolder(vaultService.resolveInsideVault(relativePath));
    },
    readClipboardText: () => clipboard.readText(),
    // 剪贴板里的截图没有文件路径，只能由宿主读出字节交给渲染层。
    readClipboardImage: () => {
      const image = clipboard.readImage();
      return image.isEmpty() ? "" : image.toPNG().toString("base64");
    },
    writeClipboardText: (text) => clipboard.writeText(text),
    minimizeWindow: () => mainWindow?.minimize(),
    toggleMaximizeWindow: () => {
      if (!mainWindow) {
        return;
      }
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow.maximize();
      }
    },
    closeWindow: () => mainWindow?.close(),
    openPath: (target) => shell.openPath(target),
    quitApp: () => app.quit(),
    installUpdate: async (plan) => {
      if (process.platform !== "win32") {
        // The packaged macOS app installs through the native sidecar helper.
        return { opened: false };
      }
      await installWindowsUpdate({
        target: plan && plan.target,
        flush: () => flushRendererPendingSave(mainWindow),
        quit: () => app.quit(),
      });
      return { opened: true, installing: true };
    },
  };

  return createLevilNotesApi({
    vaultService,
    gitService,
    settingsStore,
    hostActions,
    updateService,
  });
}

function registerDesktopIpcHandlers() {
  registerIpcHandlers(ipcMain, createDesktopApi());
}

app.whenReady().then(async () => {
  settingsStore = new SettingsStore(
    path.join(app.getPath("userData"), "settings.json"),
  );
  await settingsStore.load();
  const fileOperations =
    process.platform === "darwin"
      ? require("../macos/sidecar/file-operations.cjs").requireNativeFileOperations(
          process.env.SPACENOTES_FS_HELPER ||
            path.join(__dirname, "..", "build", "macos", "space-notes-fs"),
        )
      : null;
  vaultService = new VaultService(settingsStore, sendVaultChanged, {
    trashItem: (absolutePath) => shell.trashItem(absolutePath),
    fileOperations,
  });
  gitService = new GitService(vaultService);
  updateService = new UpdateService({
    // 开发模式下 app.getVersion() 返回 Electron 版本，只有打包后才可信。
    currentVersion: app.isPackaged
      ? app.getVersion()
      : require("../package.json").version,
    platform: process.platform === "win32" ? "win" : "mac",
    arch: process.arch === "arm64" ? "arm64" : "x64",
    cacheDir: path.join(app.getPath("userData"), "updates"),
    // 允许指向自建更新镜像；默认走 GitHub 公共接口。
    apiBase: process.env.SPACENOTES_UPDATE_API_BASE || undefined,
    onChange: (state) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("update:changed", state);
      }
    },
  });

  // The packaged Windows build has no menu bar; keeping Electron's default
  // application menu would leave Reload (Ctrl+R), DevTools and page zoom
  // accelerators active, which can silently drop unsaved state.
  if (app.isPackaged) {
    Menu.setApplicationMenu(null);
  }

  registerAssetProtocol();
  registerDesktopIpcHandlers();
  await createWindow();

  app.on("activate", async () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      await createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
