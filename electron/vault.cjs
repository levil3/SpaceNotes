const fs = require("node:fs/promises");
const fsConstants = require("node:fs").constants;
const path = require("node:path");
const chokidar = require("chokidar");

const O_NOFOLLOW = fsConstants.O_NOFOLLOW || 0;

const DEFAULT_SETTINGS = {
  appearanceRevision: 5,
  themeMode: "light",
  accent: "#4b708b",
  background: "#ffffff",
  textColor: "#222222",
  editorFontSize: 15,
  editorLineHeight: 1.8,
  contentWidth: 1200,
  sidebarWidth: 320,
  sidebarCollapsed: false,
  showHiddenFiles: false,
  recentVault: "",
  autoCheckUpdates: true,
  skippedUpdateVersion: "",
  lastUpdateCheckAt: 0,
};

const ALWAYS_SKIPPED_DIRECTORIES = new Set([".git"]);
const NON_RECURSIVE_DIRECTORIES = new Set([
  ".obsidian",
  ".idea",
  ".vscode",
  "node_modules",
  "dist",
  "release",
]);
const IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".webp",
]);

// Pasted images land in an `attachments` subfolder next to the note, which is
// what Obsidian does with its default "subfolder under current folder" setting.
const ATTACHMENT_DIRECTORY = "attachments";
const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;

function attachmentTimestamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "-",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function noteRelativeTarget(notePath, relativePath) {
  const directory = notePath ? path.posix.dirname(notePath) : "";
  if (!directory || directory === ".") {
    return relativePath;
  }
  const prefix = `${directory}/`;
  return relativePath.startsWith(prefix)
    ? relativePath.slice(prefix.length)
    : relativePath;
}

/**
 * Persists user-facing preferences outside the note vault so switching between
 * Markdown editors never rewrites the user's existing workspace.
 */
class SettingsStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.settings = { ...DEFAULT_SETTINGS };
  }

  async load() {
    try {
      const content = await fs.readFile(this.filePath, "utf8");
      const saved = JSON.parse(content);
      this.settings = { ...DEFAULT_SETTINGS, ...saved };

      // Revision 2 tightens the default writing layout without overwriting a
      // user's explicitly customized widths or line height.
      if (Number(saved.appearanceRevision || 0) < 2) {
        if (this.settings.contentWidth === 860) {
          this.settings.contentWidth = 1120;
        }
        if (this.settings.sidebarWidth === 284) {
          this.settings.sidebarWidth = 320;
        }
        if (this.settings.editorLineHeight === 1.9) {
          this.settings.editorLineHeight = 1.8;
        }
        this.settings.appearanceRevision = 2;
      }

      // Revision 3 replaces the original purple default with the neutral,
      // Typora-like document palette. Custom color schemes stay untouched.
      if (Number(saved.appearanceRevision || 0) < 3) {
        const usesOriginalPalette =
          saved.background === "#ffffff" &&
          saved.textColor === "#30343a" &&
          saved.accent === "#6c59c6";
        if (usesOriginalPalette) {
          this.settings.background = "#ffffff";
          this.settings.textColor = "#333333";
          this.settings.accent = "#4b708b";
        }
        this.settings.appearanceRevision = 3;
      }

      // Revision 4 matches Obsidian's wider writing canvas while preserving
      // any reading width that the user has already customized.
      if (Number(saved.appearanceRevision || 0) < 4) {
        if (this.settings.contentWidth === 1120) {
          this.settings.contentWidth = 1200;
        }
        this.settings.appearanceRevision = 4;
      }

      // Revision 5 deepens the old default text color to Obsidian's #222222.
      // Keep custom palettes intact by migrating only the untouched default.
      if (Number(saved.appearanceRevision || 0) < 5) {
        const usesOldDefaultText =
          this.settings.background === "#ffffff" &&
          this.settings.textColor === "#333333" &&
          this.settings.accent === "#4b708b";
        if (usesOldDefaultText) {
          this.settings.textColor = "#222222";
        }
        this.settings.appearanceRevision = 5;
      }
    } catch {
      this.settings = { ...DEFAULT_SETTINGS };
    }
    return this.settings;
  }

  get() {
    return { ...this.settings };
  }

  async save(updates) {
    this.settings = { ...this.settings, ...updates };
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    await fs.writeFile(
      this.filePath,
      JSON.stringify(this.settings, null, 2),
      "utf8",
    );
    return this.get();
  }
}

function toPosixPath(value) {
  return value.split(path.sep).join("/");
}

function isHiddenRelativePath(value) {
  return toPosixPath(value)
    .split("/")
    .some((segment) => segment.startsWith("."));
}

function normalizeLinkTarget(value) {
  return value
    .trim()
    .replace(/\\/g, "/")
    .replace(/\.md$/i, "")
    .split("#")[0]
    .toLowerCase();
}

function extractFrontmatterTitle(content, fallback) {
  if (!content.startsWith("---")) {
    return fallback;
  }

  const end = content.indexOf("\n---", 3);
  if (end === -1) {
    return fallback;
  }

  const frontmatter = content.slice(3, end);
  const titleMatch = frontmatter.match(/^\s*title\s*:\s*["']?(.+?)["']?\s*$/im);
  return titleMatch?.[1]?.trim() || fallback;
}

function extractHeadings(content) {
  const headings = [];
  let insideFence = false;
  let fenceMarker = "";

  content.split(/\r?\n/).forEach((line, index) => {
    const fence = line.match(/^\s*(```+|~~~+)/);
    if (fence) {
      if (!insideFence) {
        insideFence = true;
        fenceMarker = fence[1][0];
      } else if (fence[1][0] === fenceMarker) {
        insideFence = false;
      }
      return;
    }

    if (insideFence) {
      return;
    }

    const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      headings.push({
        level: heading[1].length,
        text: heading[2].trim(),
        line: index + 1,
      });
    }
  });

  return headings;
}

/**
 * Drops fenced code blocks so link/tag examples inside ``` fences do not
 * invent backlinks or tags. Heading extraction already skips fences.
 */
function stripFencedCode(content) {
  const kept = [];
  let insideFence = false;
  let fenceMarker = "";
  for (const line of content.split(/\r?\n/)) {
    const fence = line.match(/^\s*(```+|~~~+)/);
    if (fence) {
      if (!insideFence) {
        insideFence = true;
        fenceMarker = fence[1][0];
      } else if (fence[1][0] === fenceMarker) {
        insideFence = false;
      }
      continue;
    }
    if (!insideFence) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

function extractLinks(content) {
  const links = new Set();
  const wikiPattern = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  const markdownPattern = /\[[^\]]*\]\(([^)#]+\.md)(?:#[^)]+)?\)/gi;
  const searchable = stripFencedCode(content);

  for (const match of searchable.matchAll(wikiPattern)) {
    links.add(normalizeLinkTarget(match[1]));
  }
  for (const match of searchable.matchAll(markdownPattern)) {
    links.add(normalizeLinkTarget(match[1]));
  }
  return links;
}

function extractTags(content) {
  const tags = new Set();
  const inlinePattern = /(^|\s)#([\p{L}\p{N}_/-]+)/gu;
  for (const match of stripFencedCode(content).matchAll(inlinePattern)) {
    const tag = match[2].trim();
    if (tag && !/^\d+$/.test(tag)) {
      tags.add(tag);
    }
  }

  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (frontmatter) {
    const tagsLevel = frontmatter[1].match(/^\s*tags\s*:\s*(.+)$/im);
    if (tagsLevel) {
      tagsLevel[1]
        .replace(/^\[|\]$/g, "")
        .split(",")
        .map((tag) => tag.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean)
        .forEach((tag) => tags.add(tag.replace(/^#/, "")));
    }
  }
  return [...tags];
}

function searchText(haystack, query, mode) {
  const normalizedHaystack = haystack.toLocaleLowerCase();
  const normalizedQuery = query.toLocaleLowerCase().trim();
  if (!normalizedQuery) {
    return false;
  }

  if (mode === "exact") {
    return normalizedHaystack.includes(normalizedQuery);
  }

  return normalizedQuery
    .split(/\s+/)
    .filter(Boolean)
    .every((token) => normalizedHaystack.includes(token));
}

function createSearchSnippet(content, query) {
  const normalizedQuery = query.toLocaleLowerCase().split(/\s+/)[0] || "";
  const lower = content.toLocaleLowerCase();
  const index = normalizedQuery ? lower.indexOf(normalizedQuery) : -1;

  if (index === -1) {
    return content.replace(/\s+/g, " ").slice(0, 150);
  }

  const start = Math.max(0, index - 55);
  const end = Math.min(content.length, index + normalizedQuery.length + 100);
  return `${start > 0 ? "..." : ""}${content.slice(start, end).replace(/\s+/g, " ")}${end < content.length ? "..." : ""}`;
}

function vaultPathOutsideError() {
  const error = new Error("文件路径超出当前笔记库。");
  error.code = "VAULT_PATH_OUTSIDE";
  return error;
}

const DIRECTORY_MUTATION_RETRY_ATTEMPTS = 8;
const DIRECTORY_MUTATION_RETRY_DELAY_MS = 100;

function isRetryableDirectoryMutationError(error) {
  const code = error && error.code;
  return code === "EPERM" || code === "EBUSY";
}

/**
 * Windows releases the handle it holds on a watched directory only some time
 * after the watcher was closed, so the first rename or trash of that
 * directory still fails with EPERM. Retry a few times before giving up.
 */
async function withDirectoryMutationRetry(operation) {
  let lastError;
  for (
    let attempt = 1;
    attempt <= DIRECTORY_MUTATION_RETRY_ATTEMPTS;
    attempt += 1
  ) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isRetryableDirectoryMutationError(error)) {
        throw error;
      }
      if (attempt === DIRECTORY_MUTATION_RETRY_ATTEMPTS) {
        break;
      }
      await new Promise((resolve) =>
        setTimeout(resolve, DIRECTORY_MUTATION_RETRY_DELAY_MS * attempt),
      );
    }
  }
  throw lastError;
}

/**
 * Owns the Markdown index and is the only process allowed to touch vault files.
 * Renderer requests never receive unrestricted filesystem access.
 */
class VaultService {
  constructor(settingsStore, onVaultChanged, platformActions = {}) {
    this.settingsStore = settingsStore;
    this.onVaultChanged = onVaultChanged;
    this.trashItem = platformActions.trashItem || null;
    this.fileOperations = platformActions.fileOperations || null;
    this.vaultPath = "";
    this.documents = new Map();
    this.directories = new Set();
    this.assets = new Map();
    this.watcher = null;
    this.refreshTimer = null;
  }

  async open(rootPath) {
    const resolved = path.resolve(rootPath);
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) {
      throw new Error("选择的路径不是文件夹。");
    }
    const canonicalRoot = await fs.realpath(resolved);

    await this.closeWatcher();
    this.vaultPath = canonicalRoot;
    await this.rebuildIndex();
    await this.startWatcher();
    await this.settingsStore.save({ recentVault: resolved });
    return this.snapshot("opened");
  }

  async restore() {
    const recentVault = this.settingsStore.get().recentVault;
    if (!recentVault) {
      return null;
    }

    try {
      return await this.open(recentVault);
    } catch {
      await this.settingsStore.save({ recentVault: "" });
      return null;
    }
  }

  getVaultPath() {
    return this.vaultPath;
  }

  assertVaultReady() {
    if (!this.vaultPath) {
      throw new Error("请先打开一个笔记库。");
    }
  }

  resolveInsideVault(relativePath) {
    this.assertVaultReady();
    const resolved = path.resolve(this.vaultPath, relativePath);
    const rootWithSeparator = `${path.resolve(this.vaultPath)}${path.sep}`;
    if (resolved !== path.resolve(this.vaultPath) && !resolved.startsWith(rootWithSeparator)) {
      throw new Error("文件路径超出当前笔记库。");
    }
    return resolved;
  }

  async assertRealPathInsideVault(absolutePath, allowRoot = false) {
    const vaultRealPath = await fs.realpath(this.vaultPath);
    const relative = path.relative(vaultRealPath, absolutePath);
    const outside =
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative) ||
      (!allowRoot && !relative);
    if (outside) {
      const error = new Error("文件路径超出当前笔记库。");
      error.code = "VAULT_PATH_OUTSIDE";
      throw error;
    }
  }

  async resolveExistingPathInsideVault(relativePath) {
    const absolutePath = this.resolveInsideVault(relativePath);
    const realPath = await fs.realpath(absolutePath);
    await this.assertRealPathInsideVault(realPath);
    return realPath;
  }

  async resolveExistingEntryInsideVault(relativePath) {
    const absolutePath = this.resolveInsideVault(relativePath);
    const realPath = await fs.realpath(absolutePath);
    await this.assertRealPathInsideVault(realPath);
    return absolutePath;
  }

  async resolveMutationDestinationInsideVault(relativePath) {
    const absolutePath = this.resolveInsideVault(relativePath);
    const parentRealPath = await fs.realpath(path.dirname(absolutePath));
    await this.assertRealPathInsideVault(parentRealPath, true);
    return absolutePath;
  }

  async resolveWritablePathInsideVault(relativePath) {
    const absolutePath = this.resolveInsideVault(relativePath);
    try {
      return await this.resolveExistingPathInsideVault(relativePath);
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }

    let pathEntryExists = false;
    try {
      await fs.lstat(absolutePath);
      pathEntryExists = true;
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    if (pathEntryExists) {
      // realpath() returns ENOENT for a dangling symlink. Writing through it
      // would create the target outside the vault, so reject the entry itself.
      const error = new Error("文件路径超出当前笔记库。");
      error.code = "VAULT_PATH_OUTSIDE";
      throw error;
    }

    let ancestor = path.dirname(absolutePath);
    while (true) {
      try {
        await fs.lstat(ancestor);
        break;
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw error;
        }
        const parent = path.dirname(ancestor);
        if (parent === ancestor) {
          throw new Error("文件路径超出当前笔记库。");
        }
        ancestor = parent;
      }
    }

    let ancestorRealPath;
    try {
      ancestorRealPath = await fs.realpath(ancestor);
    } catch (error) {
      if (error.code === "ENOENT") {
        const pathError = new Error("文件路径超出当前笔记库。");
        pathError.code = "VAULT_PATH_OUTSIDE";
        throw pathError;
      }
      throw error;
    }
    await this.assertRealPathInsideVault(ancestorRealPath, true);
    const canonicalPath = path.resolve(
      ancestorRealPath,
      path.relative(ancestor, absolutePath),
    );
    await this.assertRealPathInsideVault(canonicalPath);
    return canonicalPath;
  }

  async entryExists(absolutePath) {
    try {
      await fs.lstat(absolutePath);
      return true;
    } catch (error) {
      if (error.code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  mapNoFollowOpenError(error) {
    if (error?.code === "ELOOP" || error?.code === "EMLINK") {
      return vaultPathOutsideError();
    }
    return error;
  }

  async openNoFollow(absolutePath, flags, mode) {
    try {
      return await fs.open(absolutePath, flags | O_NOFOLLOW, mode);
    } catch (error) {
      throw this.mapNoFollowOpenError(error);
    }
  }

  relativePathForFileOperations(absolutePath) {
    const relative = path.relative(this.vaultPath, absolutePath);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw vaultPathOutsideError();
    }
    return toPosixPath(relative);
  }

  async assertOpenedFileInsideVault(absolutePath, handle) {
    const [openedStat, entryStat, realPath] = await Promise.all([
      handle.stat(),
      fs.lstat(absolutePath),
      fs.realpath(absolutePath),
    ]);
    if (entryStat.isSymbolicLink() || !openedStat.isFile()) {
      throw vaultPathOutsideError();
    }
    await this.assertRealPathInsideVault(realPath);
    if (
      Number.isFinite(openedStat.dev) &&
      Number.isFinite(openedStat.ino) &&
      Number.isFinite(entryStat.dev) &&
      Number.isFinite(entryStat.ino) &&
      (openedStat.dev !== entryStat.dev || openedStat.ino !== entryStat.ino)
    ) {
      throw vaultPathOutsideError();
    }
    return { openedStat, realPath };
  }

  async readFileNoFollow(absolutePath) {
    if (this.fileOperations) {
      const relativePath =
        this.relativePathForFileOperations(absolutePath);
      const [content, stat] = await Promise.all([
        this.fileOperations.read(this.vaultPath, relativePath),
        this.fileOperations.stat(this.vaultPath, relativePath),
      ]);
      return {
        content,
        stat,
        path: absolutePath,
      };
    }
    const handle = await this.openNoFollow(
      absolutePath,
      fsConstants.O_RDONLY,
    );
    try {
      const { openedStat, realPath } =
        await this.assertOpenedFileInsideVault(absolutePath, handle);
      return {
        content: await handle.readFile(),
        stat: openedStat,
        path: realPath,
      };
    } finally {
      await handle.close();
    }
  }

  async writeFileNoFollow(
    absolutePath,
    content,
    { exclusive = false } = {},
  ) {
    if (this.fileOperations) {
      const relativePath =
        this.relativePathForFileOperations(absolutePath);
      return this.fileOperations.write(
        this.vaultPath,
        relativePath,
        content,
        exclusive ? "exclusive" : "existing",
      );
    }
    let handle;
    try {
      handle = await this.openNoFollow(
        absolutePath,
        fsConstants.O_WRONLY |
          (exclusive
            ? fsConstants.O_CREAT | fsConstants.O_EXCL
            : 0),
        0o666,
      );
    } catch (error) {
      if (exclusive || error.code !== "ENOENT") {
        throw error;
      }
      handle = await this.openNoFollow(
        absolutePath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
        0o666,
      );
    }
    try {
      await this.assertOpenedFileInsideVault(absolutePath, handle);
      await handle.truncate(0);
      await handle.writeFile(content, "utf8");
      return await handle.stat();
    } finally {
      await handle.close();
    }
  }

  async readResolvedFile(absolutePath) {
    return this.readFileNoFollow(absolutePath);
  }

  async rebuildIndex() {
    const nextDocuments = new Map();
    const nextAssets = new Map();
    const nextDirectories = new Set();
    await this.walkDirectory(
      this.vaultPath,
      nextDocuments,
      nextAssets,
      nextDirectories,
    );
    this.documents = nextDocuments;
    this.directories = nextDirectories;
    this.assets = nextAssets;
  }

  async refreshIndex() {
    await this.rebuildIndex();
    const next = this.snapshot("visibility-change");
    this.onVaultChanged?.(next);
    return next;
  }

  async walkDirectory(
    currentDirectory,
    target,
    assetTarget,
    directoryTarget,
  ) {
    let entries;
    try {
      entries = await fs.readdir(currentDirectory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") {
        return;
      }
      throw error;
    }
    const showHiddenFiles = Boolean(
      this.settingsStore.get().showHiddenFiles,
    );

    for (const entry of entries) {
      if (ALWAYS_SKIPPED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      if (!showHiddenFiles && entry.name.startsWith(".")) {
        continue;
      }

      const absolutePath = path.join(currentDirectory, entry.name);
      if (entry.isDirectory()) {
        const relativeDirectory = toPosixPath(
          path.relative(this.vaultPath, absolutePath),
        );
        directoryTarget.add(relativeDirectory);

        // Configuration and dependency folders stay visible for Git actions,
        // but their internals are not useful in the note tree.
        if (!NON_RECURSIVE_DIRECTORIES.has(entry.name)) {
          await this.walkDirectory(
            absolutePath,
            target,
            assetTarget,
            directoryTarget,
          );
        }
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const extension = path.extname(entry.name).toLowerCase();
      const relativePath = toPosixPath(path.relative(this.vaultPath, absolutePath));
      if (IMAGE_EXTENSIONS.has(extension)) {
        const assetKey = entry.name.toLocaleLowerCase();
        const matches = assetTarget.get(assetKey) || [];
        matches.push(relativePath);
        assetTarget.set(assetKey, matches);
        continue;
      }

      if (extension !== ".md") {
        continue;
      }

      try {
        const { content, stat } = await this.readFileNoFollow(absolutePath);
        target.set(
          relativePath,
          this.createIndexRecord(relativePath, content.toString("utf8"), stat),
        );
      } catch {
        // An editor may be writing a file while indexing; it will be retried on the next event.
      }
    }
  }

  async resolveAsset(target, notePath = "") {
    this.assertVaultReady();
    const normalizedTarget = String(target || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (!normalizedTarget || /^[a-z]:\//i.test(normalizedTarget)) {
      throw new Error("图片路径无效。");
    }

    const candidates = [normalizedTarget];
    if (notePath) {
      candidates.push(
        path.posix.join(path.posix.dirname(notePath), normalizedTarget),
      );
    }

    // Existing Markdown vaults often contain both note-relative and vault-relative paths.
    for (const candidate of candidates) {
      try {
        const absolutePath = this.resolveInsideVault(candidate);
        const stat = await fs.stat(absolutePath);
        if (stat.isFile()) {
          return await this.resolveRealPathInsideVault(absolutePath);
        }
      } catch (error) {
        if (error.code === "ASSET_PATH_OUTSIDE") {
          throw error;
        }
        // Try the next common Markdown path convention.
      }
    }

    // Older notes may contain stale relative segments but a unique attachment
    // filename. Falling back by filename keeps those images readable.
    const assetKey = path.posix.basename(normalizedTarget).toLocaleLowerCase();
    for (const relativePath of this.assets.get(assetKey) || []) {
      const absolutePath = this.resolveInsideVault(relativePath);
      try {
        if ((await fs.stat(absolutePath)).isFile()) {
          return await this.resolveRealPathInsideVault(absolutePath);
        }
      } catch (error) {
        if (error.code === "ASSET_PATH_OUTSIDE") {
          throw error;
        }
        // Ignore stale index entries; the watcher will refresh the asset list.
      }
    }

    throw new Error("图片不存在。");
  }

  async resolveRealPathInsideVault(absolutePath) {
    const assetRealPath = await fs.realpath(absolutePath);
    try {
      await this.assertRealPathInsideVault(assetRealPath);
    } catch {
      const error = new Error("图片路径超出当前笔记库。");
      error.code = "ASSET_PATH_OUTSIDE";
      throw error;
    }
    return assetRealPath;
  }

  createIndexRecord(relativePath, content, stat) {
    const fileName = path.basename(relativePath, ".md");
    return {
      path: relativePath,
      title: extractFrontmatterTitle(content, fileName),
      content,
      modifiedAt: stat.mtimeMs,
      size: stat.size,
      headings: extractHeadings(content),
      tags: extractTags(content),
      links: [...extractLinks(content)],
    };
  }

  async startWatcher() {
    this.watcher = chokidar.watch(this.vaultPath, {
      followSymlinks: false,
      ignored: (watchedPath, stats) => {
        const relative = path.relative(this.vaultPath, watchedPath);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          return true;
        }
        if (!relative) {
          return false;
        }

        // `followSymlinks: false` makes Chokidar lstat entries, so symlinks,
        // sockets, FIFOs and devices are neither directories nor regular
        // files. Never hand them to fs.watch: sockets error out, FIFOs can
        // block, and a directory symlink would pull its whole target in.
        if (stats && !stats.isDirectory() && !stats.isFile()) {
          return true;
        }

        const segments = toPosixPath(relative).split("/").filter(Boolean);
        if (segments.includes(".git")) {
          return true;
        }

        if (
          !this.settingsStore.get().showHiddenFiles &&
          segments.some((segment) => segment.startsWith("."))
        ) {
          return true;
        }

        // Configuration and dependency folders remain visible themselves,
        // while their internals do not cause repeated note index rebuilds.
        return segments.some(
          (segment, index) =>
            index < segments.length - 1 &&
            NON_RECURSIVE_DIRECTORIES.has(segment),
        );
      },
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 180,
        pollInterval: 60,
      },
    });

    this.watcher.on("error", (error) => {
      // An unwatchable entry or a transient EMFILE/EPERM must not turn into
      // an uncaught EventEmitter error and take down the whole application.
      console.warn("Vault watcher error:", error?.message || error);
    });

    const schedule = async (relativePath) => {
      if (
        relativePath &&
        isHiddenRelativePath(relativePath) &&
        !this.settingsStore.get().showHiddenFiles
      ) {
        return;
      }

      if (relativePath && path.extname(relativePath).toLowerCase() === ".md") {
        const normalized = toPosixPath(relativePath);
        try {
          const absolute =
            await this.resolveExistingPathInsideVault(normalized);
          const { content, stat } = await this.readFileNoFollow(absolute);
          this.documents.set(
            normalized,
            this.createIndexRecord(
              normalized,
              content.toString("utf8"),
              stat,
            ),
          );
        } catch {
          this.documents.delete(normalized);
        }
      } else {
        await this.rebuildIndex();
      }

      if (this.refreshTimer) {
        clearTimeout(this.refreshTimer);
      }
      this.refreshTimer = setTimeout(() => {
        this.onVaultChanged?.(this.snapshot("external-change"));
      }, 120);
    };

    this.watcher.on("add", (absolute) => {
      schedule(toPosixPath(path.relative(this.vaultPath, absolute)));
    });
    this.watcher.on("change", (absolute) => {
      schedule(toPosixPath(path.relative(this.vaultPath, absolute)));
    });
    this.watcher.on("unlink", (absolute) => {
      schedule(toPosixPath(path.relative(this.vaultPath, absolute)));
    });
    this.watcher.on("addDir", () => schedule(""));
    this.watcher.on("unlinkDir", () => schedule(""));
  }

  async closeWatcher() {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
  }

  async restartWatcher() {
    if (!this.vaultPath) {
      return;
    }
    await this.closeWatcher();
    await this.startWatcher();
  }

  /**
   * Windows does not allow watched directories to be renamed or moved to the
   * trash while Chokidar holds their handles. Pause the watcher only around the
   * directory mutation, then restore it even when the mutation fails.
   */
  async withDirectoryWatcherPaused(action) {
    const restartWatcher = Boolean(this.watcher);
    await this.closeWatcher();
    try {
      return await action();
    } finally {
      if (restartWatcher && this.vaultPath) {
        await this.startWatcher();
      }
    }
  }

  snapshot(reason = "updated") {
    if (!this.vaultPath) {
      return null;
    }
    return {
      path: this.vaultPath,
      name: path.basename(this.vaultPath),
      reason,
      files: [...this.documents.values()]
        .map(({ content, headings, links, ...file }) => file)
        .sort((left, right) =>
          left.path.localeCompare(right.path, "zh-CN", { numeric: true }),
        ),
      directories: [...this.directories].sort((left, right) =>
        left.localeCompare(right, "zh-CN", { numeric: true }),
      ),
    };
  }

  async readNote(relativePath) {
    const absolute = await this.resolveExistingPathInsideVault(relativePath);
    const { content } = await this.readFileNoFollow(absolute);
    return {
      path: relativePath,
      content: content.toString("utf8"),
    };
  }

  async writeNote(relativePath, content) {
    const absolute = await this.resolveWritablePathInsideVault(relativePath);
    const stat = await this.writeFileNoFollow(absolute, content);
    this.documents.set(
      relativePath,
      this.createIndexRecord(relativePath, content, stat),
    );
    this.onVaultChanged?.(this.snapshot("saved"));
    return { modifiedAt: stat.mtimeMs };
  }

  async createNote(parentPath, title) {
    const safeTitle = title.trim().replace(/[<>:"/\\|?*]/g, "-");
    if (!safeTitle) {
      throw new Error("笔记名称不能为空。");
    }

    const prefix = parentPath ? `${parentPath.replace(/\/$/, "")}/` : "";
    let relativePath = `${prefix}${safeTitle}.md`;
    let suffix = 2;
    while (
      this.documents.has(relativePath) ||
      (await this.entryExists(this.resolveInsideVault(relativePath)))
    ) {
      relativePath = `${prefix}${safeTitle} ${suffix}.md`;
      suffix += 1;
    }

    let absolute = await this.resolveWritablePathInsideVault(relativePath);
    const parentDirectory = path.resolve(path.dirname(absolute));
    if (this.fileOperations) {
      if (parentDirectory !== path.resolve(this.vaultPath)) {
        await this.fileOperations.mkdir(
          this.vaultPath,
          this.relativePathForFileOperations(parentDirectory),
        );
      }
    } else {
      await fs.mkdir(parentDirectory, { recursive: true });
    }
    absolute = await this.resolveWritablePathInsideVault(relativePath);
    const content = `# ${safeTitle}\n\n`;
    const stat = await this.writeFileNoFollow(absolute, content, {
      exclusive: true,
    });
    this.documents.set(
      relativePath,
      this.createIndexRecord(relativePath, content, stat),
    );
    this.onVaultChanged?.(this.snapshot("created"));
    return { path: relativePath, content };
  }

  /**
   * Stores a pasted or dropped image next to the note and returns the path the
   * Markdown should reference. The renderer only ever hands over bytes, so the
   * note text never has to embed a data URL and the vault stays portable.
   */
  async saveAttachment(notePath, payload) {
    this.assertVaultReady();
    const name = typeof payload?.name === "string" ? payload.name : "";
    const data = typeof payload?.data === "string" ? payload.data : "";
    if (!data) {
      throw new Error("图片内容为空。");
    }

    let extension = path
      .extname(name || String(payload?.extension || ""))
      .toLowerCase();
    if (!IMAGE_EXTENSIONS.has(extension)) {
      extension = ".png";
    }

    const bytes = Buffer.from(data, "base64");
    if (bytes.length === 0) {
      throw new Error("图片内容为空。");
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new Error("图片过大，请压缩后再粘贴。");
    }

    const noteDirectory = notePath ? path.posix.dirname(notePath) : "";
    const directory = noteDirectory === "." ? "" : noteDirectory;
    const prefix = directory ? `${directory}/` : "";
    const baseName = `pasted-${attachmentTimestamp(new Date())}`;

    let relativePath = `${prefix}${ATTACHMENT_DIRECTORY}/${baseName}${extension}`;
    let suffix = 2;
    while (
      await this.entryExists(this.resolveInsideVault(relativePath))
    ) {
      relativePath = `${prefix}${ATTACHMENT_DIRECTORY}/${baseName}-${suffix}${extension}`;
      suffix += 1;
    }

    const absolute = await this.resolveWritablePathInsideVault(relativePath);
    const parentDirectory = path.resolve(path.dirname(absolute));
    if (this.fileOperations) {
      if (parentDirectory !== path.resolve(this.vaultPath)) {
        await this.fileOperations.mkdir(
          this.vaultPath,
          this.relativePathForFileOperations(parentDirectory),
        );
      }
    } else {
      await fs.mkdir(parentDirectory, { recursive: true });
    }
    await this.writeFileNoFollow(
      await this.resolveWritablePathInsideVault(relativePath),
      bytes,
      { exclusive: true },
    );

    const fileName = relativePath.split("/").pop().toLocaleLowerCase();
    this.assets.set(fileName, [...(this.assets.get(fileName) || []), relativePath]);
    this.onVaultChanged?.(this.snapshot("attachment"));

    return {
      path: relativePath,
      target: noteRelativeTarget(notePath, relativePath),
    };
  }

  /**
   * Renames one directory without moving it across parents. The source must be
   * a real directory inside the vault, and the index is rebuilt immediately so
   * every note below the folder gets its new path before the renderer updates.
   */
  async renameDirectory(relativePath, nextName) {
    const safeName = nextName.trim().replace(/[<>:"/\\|?*]/g, "-");
    if (!safeName || safeName === "." || safeName === "..") {
      throw new Error("文件夹名称不能为空。");
    }
    if (!relativePath || relativePath === ".") {
      throw new Error("不能重命名笔记库根目录。");
    }

    const source = await this.resolveExistingEntryInsideVault(relativePath);
    const sourceStatus = await fs.lstat(source);
    if (!sourceStatus.isDirectory()) {
      throw new Error("只能重命名文件夹。");
    }

    const nextRelative = toPosixPath(
      path.join(path.dirname(relativePath), safeName),
    );
    const destination =
      await this.resolveMutationDestinationInsideVault(nextRelative);
    if (source === destination) {
      return { path: relativePath };
    }

    const destinationStatus = await fs
      .lstat(destination)
      .catch((error) => {
        if (error.code === "ENOENT") {
          return null;
        }
        throw error;
      });
    if (destinationStatus) {
      if (
        sourceStatus.dev !== destinationStatus.dev ||
        sourceStatus.ino !== destinationStatus.ino
      ) {
        throw new Error("同名文件夹已存在。");
      }
    }

    await this.withDirectoryWatcherPaused(async () => {
      if (this.fileOperations) {
        await this.fileOperations.rename(
          this.vaultPath,
          this.relativePathForFileOperations(source),
          this.relativePathForFileOperations(destination),
        );
      } else {
        await withDirectoryMutationRetry(() =>
          fs.rename(source, destination),
        );
      }

      await this.resolveExistingEntryInsideVault(nextRelative);
      await this.rebuildIndex();
    });
    this.onVaultChanged?.(this.snapshot("renamed"));
    return { path: nextRelative };
  }

  async trashNote(relativePath) {
    if (typeof this.trashItem !== "function") {
      throw new Error("当前宿主不支持将笔记移入废纸篓。");
    }
    const absolute = await this.resolveExistingEntryInsideVault(relativePath);
    await this.trashItem(absolute);
    this.documents.delete(relativePath);
    this.onVaultChanged?.(this.snapshot("trashed"));
  }

  async trashDirectory(relativePath) {
    if (typeof this.trashItem !== "function") {
      throw new Error("当前宿主不支持将文件夹移入废纸篓。");
    }
    if (!relativePath || relativePath === ".") {
      throw new Error("不能删除笔记库根目录。");
    }

    const absolute = await this.resolveExistingEntryInsideVault(relativePath);
    const status = await fs.lstat(absolute);
    if (!status.isDirectory()) {
      throw new Error("只能删除文件夹。");
    }

    await this.withDirectoryWatcherPaused(async () => {
      await withDirectoryMutationRetry(() => this.trashItem(absolute));
      await this.rebuildIndex();
    });
    this.onVaultChanged?.(this.snapshot("trashed"));
  }

  async renameNote(relativePath, nextTitle) {
    const safeTitle = nextTitle.trim().replace(/[<>:"/\\|?*]/g, "-");
    if (!safeTitle) {
      throw new Error("笔记名称不能为空。");
    }
    const source = await this.resolveExistingEntryInsideVault(relativePath);
    const nextRelative = toPosixPath(
      path.join(path.dirname(relativePath), `${safeTitle}.md`),
    );
    const destination =
      await this.resolveMutationDestinationInsideVault(nextRelative);
    if (source === destination) {
      return { path: relativePath };
    }
    const destinationStatus = await fs
      .lstat(destination)
      .catch((error) => {
        if (error.code === "ENOENT") {
          return null;
        }
        throw error;
      });
    if (destinationStatus) {
      const sourceStatus = await fs.lstat(source);
      if (
        sourceStatus.dev !== destinationStatus.dev ||
        sourceStatus.ino !== destinationStatus.ino
      ) {
        throw new Error("同名笔记已存在。");
      }
    }
    if (this.fileOperations) {
      await this.fileOperations.rename(
        this.vaultPath,
        this.relativePathForFileOperations(source),
        this.relativePathForFileOperations(destination),
      );
    } else {
      await fs.rename(source, destination);
    }
    const resolvedDestination =
      await this.resolveExistingPathInsideVault(nextRelative);
    const { content, stat } =
      await this.readFileNoFollow(resolvedDestination);
    this.documents.delete(relativePath);
    this.documents.set(
      nextRelative,
      this.createIndexRecord(
        nextRelative,
        content.toString("utf8"),
        stat,
      ),
    );
    this.onVaultChanged?.(this.snapshot("renamed"));
    return { path: nextRelative };
  }

  search(query, scope = "all", mode = "smart") {
    const results = [];
    for (const document of this.documents.values()) {
      if (!query.trim()) {
        continue;
      }

      const titleText = `${document.title} ${document.path}`;
      const titleMatches = searchText(titleText, query, mode);
      const contentMatches = searchText(document.content, query, mode);

      if (
        (scope === "title" && !titleMatches) ||
        (scope === "content" && !contentMatches) ||
        (scope === "all" && !titleMatches && !contentMatches)
      ) {
        continue;
      }

      results.push({
        path: document.path,
        title: document.title,
        matchKind:
          scope === "title"
            ? "title"
            : scope === "content"
              ? "content"
              : titleMatches
                ? "title"
                : "content",
        snippet: contentMatches
          ? createSearchSnippet(document.content, query)
          : document.path,
        modifiedAt: document.modifiedAt,
      });
    }

    return results
      .sort((left, right) => right.modifiedAt - left.modifiedAt)
      .slice(0, 100);
  }

  outline(relativePath) {
    return this.documents.get(relativePath)?.headings || [];
  }

  backlinks(relativePath) {
    const target = this.documents.get(relativePath);
    if (!target) {
      return [];
    }
    const targetNames = new Set([
      normalizeLinkTarget(relativePath),
      normalizeLinkTarget(target.title),
      normalizeLinkTarget(path.basename(relativePath, ".md")),
    ]);

    return [...this.documents.values()]
      .filter((document) => document.path !== relativePath)
      .filter((document) =>
        document.links.some((link) => targetNames.has(link)),
      )
      .map((document) => ({
        path: document.path,
        title: document.title,
        snippet: createSearchSnippet(document.content, target.title),
      }));
  }

  tags() {
    const counts = new Map();
    for (const document of this.documents.values()) {
      for (const tag of document.tags) {
        counts.set(tag, (counts.get(tag) || 0) + 1);
      }
    }
    return [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag));
  }
}

module.exports = {
  DEFAULT_SETTINGS,
  SettingsStore,
  VaultService,
  extractHeadings,
  extractLinks,
  extractTags,
  searchText,
};
