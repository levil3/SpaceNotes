# 发版规范（Release Guide）

本文件是发版的唯一检查清单。发版前逐条勾选；发布由 GitHub Actions 完成，
**测试不通过时不允许发布**。

## 0. 一句话原则

- 版本号只有一个源头：根 `package.json`。
- 版本号必须**四处同步**，否则 `macos/scripts/e2e-contract.test.mjs` 会失败，
  连带 macOS 构建失败、发布被门禁挡住。
- 发布只认“测试全绿 + tag 与版本一致”，失败就修，不要绕过。

## 1. 版本号：四处必须一致

升级版本时，根和 macOS sidecar 一起改（`npm version` 只改当前目录）：

```bash
VERSION=0.1.29   # 换成目标版本
npm version "$VERSION" --no-git-tag-version
(cd macos/sidecar && npm version "$VERSION" --no-git-tag-version)
```

检查四个位置一致：

```bash
node -p 'require("./package.json").version'
node -p 'require("./package-lock.json").version'
node -p 'require("./macos/sidecar/package.json").version'
node -p 'require("./macos/sidecar/package-lock.json").version'
```

> 教训：v0.1.27 发布失败，就是因为根升到 0.1.27、sidecar 还停在 0.1.26，
> `e2e-contract` 报 `expected '0.1.26' to be '0.1.27'`。推送前先跑一次：
> `npx vitest run macos/scripts/e2e-contract.test.mjs`。

## 2. 发版前本地检查（全部通过才推送 tag）

```bash
npx tsc --noEmit
npx vitest run src electron macos/bridge macos/scripts macos/sidecar --exclude 'build/**'
npm run build:web
cd macos && swift build && cd ..
```

关于测试命令：

- CI 是干净检出，直接 `npm test` 即可；本地 `build/` 下可能有其它项目的构建产物
  （例如 `build/macos/dmg-stage/.../XXX.app`），会被 vitest 当成测试目录扫描并报
  “No test suite found”。本地验证时加 `--exclude 'build/**'`，或先清理 `build/`。
- 不要为了让检查通过而跳过/删除测试，也不要新增 `@ts-ignore` 或空 `catch`。

## 3. 提交与打标签

- 代码改动和版本号分开提交，沿用现有风格：
  - `feat(模块): ...` / `fix(模块): ...`
  - `chore(版本发布): 版本号推至 vX.Y.Z`
- tag 必须与 `package.json` 版本完全一致（`release.yml` 的 `validate-version`
  会校验，不一致直接失败）：

```bash
git tag -a "v$VERSION" -m "v$VERSION"
git push origin main
git push origin "v$VERSION"
```

- **失败后不要移动或强推已发布的 tag**。修好问题后发一个新的 patch 版本
  （v0.1.27 失败未发布，即用 v0.1.28 取代），保持历史可追溯。

## 4. 发布门禁（不允许失败仍发布）

`.github/workflows/release.yml` 中 `Publish` 任务 `needs: [windows, macos]`：
任一平台构建或测试失败，发布任务都不会执行，也就不会产生 Release。
不要手工上传资产或修改工作流绕过该门禁。

发布后核对：

```bash
gh release view "v$VERSION" --repo levil3/SpaceNotes \
  --json tagName,isDraft,assets --jq '{tagName,isDraft,assets:[.assets[].name]}'
gh release list --repo levil3/SpaceNotes --limit 3
```

应看到 arm64/x64 `.dmg`、对应 `.sha256`、Windows `.exe`，且 `isDraft=false`、
标记为 Latest。

## 5. 本地安装验证（dogfood）

```bash
bash macos/scripts/build-macos.sh --arch arm64
# 先退出正在运行的应用（否则替换 /Applications 里的包会有风险）
npm run install:macos -- "build/macos/Levil Notes $VERSION-arm64.dmg"
open "/Applications/Levil Notes.app"
```

确认 `/Applications/Levil Notes.app` 的 `CFBundleShortVersionString` 等于新版本，
应用启动诊断正常（`~/Library/Application Support/Levil Notes/diagnostics.log`
里有 `hasAppShell:true`、`hasBridge:true`）。

## 6. 更新检测机制约定

- 检查新版本时优先走 GitHub API；返回 403/429/5xx 或网络异常时，必须回退到
  `https://github.com/<owner>/<repo>/releases/...` 网页端解析，不能因为 API 限流
  就报“检查更新失败”。
- 下载完整性仍以同名 `.sha256` 校验；没有摘要时要在界面上标明“已跳过校验”。
- 改动更新逻辑必须补测试（`electron/update.test.mjs`），覆盖限流回退、摘要校验、
  下载失败提示等路径。

> 教训：v0.1.26 曾因 `api.github.com` 免费额度被限流，设置页直接显示
> “检查更新失败：GitHub 接口触发限流”。现在由网页端回退兜底，且失败原因会
> 明确显示在弹窗和设置页；不要退回只调 API 的实现。

## 7. 常见失败对照

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `e2e-contract` 报 `expected 'x' to be 'y'` | 四处版本号不一致 | 按第 1 节同步后重跑 |
| `npm test` 报 `No test suite found ... build/...` | 本地 `build/` 有其它项目残留 | 本地加 `--exclude 'build/**'` 或清理 `build/` |
| macOS 构建 `Run application tests` 失败 | 测试未过（含上面的版本不一致） | 修测试，禁止绕过 |
| 设置页“GitHub 接口触发限流” | 只调用了 API | 检查网页端回退是否生效 |
| 发布任务未执行 | 上游 windows/macos 有失败 | 定位失败平台，修复后发新 patch 版本 |
