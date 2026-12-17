import AppKit
import SpaceNotesCore
import WebKit

final class HostMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var window: NSWindow?
    private let clientProvider: () -> SidecarClient?
    private let documentPolicy: TrustedWebDocumentPolicy

    init(
        window: NSWindow,
        clientProvider: @escaping () -> SidecarClient?,
        documentPolicy: TrustedWebDocumentPolicy
    ) {
        self.window = window
        self.clientProvider = clientProvider
        self.documentPolicy = documentPolicy
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard
            message.frameInfo.isMainFrame,
            let currentURL = message.webView?.url,
            let frameURL = message.frameInfo.request.url,
            documentPolicy.isTrustedDocument(currentURL),
            documentPolicy.isTrustedDocument(frameURL),
            documentPolicy.isTrustedOrigin(
                scheme: message.frameInfo.securityOrigin.protocol,
                host: message.frameInfo.securityOrigin.host,
                port: message.frameInfo.securityOrigin.port
            )
        else {
            return
        }
        guard let request = BridgeRequest(body: message.body) else {
            return
        }
        if request.isNotification {
            handleNotification(request)
        } else {
            handleRequest(request)
        }
    }

    private func handleNotification(_ request: BridgeRequest) {
        if request.name == "bridgeDiagnostic" {
            let detail = request.arguments.first as? String ?? "unknown"
            appendDiagnostic("page-js=\(redacted(detail))")
            return
        }
        if request.name == "e2eProgress" {
            let detail = request.arguments.first as? String ?? "unknown"
            appendDiagnostic("e2e-step=\(redacted(detail))")
            return
        }
        guard request.name == "beginWindowDrag",
              let window,
              let event = NSApplication.shared.currentEvent
        else {
            return
        }
        window.performDrag(with: event)
    }

    private func redacted(_ value: String) -> String {
        var text = value
        if let token = clientProvider()?.token, !token.isEmpty {
            text = text.replacingOccurrences(of: token, with: "[redacted]")
        }
        text = text.replacingOccurrences(
            of: #"(?i)(token=)[^\s&]+"#,
            with: "$1[redacted]",
            options: .regularExpression
        )
        return text.replacingOccurrences(
            of: #"(?i)(Bearer\s+)\S+"#,
            with: "$1[redacted]",
            options: .regularExpression
        )
    }

    private func appendDiagnostic(_ message: String) {
        guard let support = FileManager.default.urls(
            for: .applicationSupportDirectory,
            in: .userDomainMask
        ).first else {
            return
        }
        let directory = support.appendingPathComponent(
            "Levil Notes",
            isDirectory: true
        )
        let file = directory.appendingPathComponent("diagnostics.log")
        do {
            try FileManager.default.createDirectory(
                at: directory,
                withIntermediateDirectories: true
            )
            let line = "\(ISO8601DateFormatter().string(from: Date())) \(message)\n"
            let handle = try FileHandle(forWritingTo: file)
            try handle.seekToEnd()
            try handle.write(contentsOf: Data(line.utf8))
            try handle.close()
        } catch {
            NSLog(
                "Levil Notes JavaScript diagnostic failed: %@",
                error.localizedDescription
            )
        }
    }

    private func handleRequest(_ request: BridgeRequest) {
        switch request.name {
        case "chooseVault":
            chooseVault(request)
        case "switchVault":
            guard let rootPath = request.arguments.first as? String else {
                reject(request, message: "笔记库路径无效。")
                return
            }
            switchVault(rootPath, request: request)
        case "trashNote":
            guard let path = request.arguments.first as? String else {
                reject(request, message: "文件路径无效。")
                return
            }
            trash(path, request: request)
        case "trashDirectory":
            guard let path = request.arguments.first as? String else {
                reject(request, message: "文件夹路径无效。")
                return
            }
            trash(path, request: request, requiresDirectory: true)
        case "showInFolder":
            guard let path = request.arguments.first as? String else {
                reject(request, message: "文件路径无效。")
                return
            }
            showInFolder(path, request: request)
        case "openPath":
            guard let target = request.arguments.first as? String else {
                reject(request, message: "目标无效。")
                return
            }
            openPath(target, request: request)
        case "readClipboardImage":
            // 剪贴板里的截图没有文件路径，只能读出位图再交给渲染层落盘。
            resolve(
                request,
                value: HostMessageHandler.clipboardImageBase64()
            )
        case "minimizeWindow":
            window?.performMiniaturize(nil)
            resolve(request, value: NSNull())
        case "toggleMaximizeWindow":
            window?.performZoom(nil)
            resolve(request, value: NSNull())
        case "closeWindow":
            window?.performClose(nil)
            resolve(request, value: NSNull())
        case "quitApp":
            // The update helper waits for this process to exit before it
            // replaces the bundle. Terminate through AppKit so pending edits
            // are flushed first by applicationShouldTerminate.
            resolve(request, value: NSNull())
            NSApplication.shared.terminate(nil)
        default:
            reject(request, message: "当前宿主不支持该操作。")
        }
    }

    /// 把剪贴板里的图片统一转成 PNG base64，空剪贴板返回空字符串。
    private static func clipboardImageBase64() -> String {
        let pasteboard = NSPasteboard.general
        let image: NSImage?
        if let png = pasteboard.data(forType: .png) {
            image = NSImage(data: png)
        } else if let tiff = pasteboard.data(forType: .tiff) {
            image = NSImage(data: tiff)
        } else {
            image = pasteboard
                .readObjects(
                    forClasses: [NSImage.self],
                    options: nil
                )?
                .first as? NSImage
        }
        guard
            let image,
            let tiff = image.tiffRepresentation,
            let bitmap = NSBitmapImageRep(data: tiff),
            let png = bitmap.representation(using: .png, properties: [:])
        else {
            return ""
        }
        return png.base64EncodedString()
    }

    /// Reopens a vault a tab came from. The renderer flushes unsaved edits
    /// before asking, because the sidecar can only have one vault open.
    private func switchVault(_ rootPath: String, request: BridgeRequest) {
        guard let client = clientProvider() else {
            reject(request, message: "后台服务不可用。")
            return
        }
        Task {
            do {
                let snapshot = try await client.internalCall(
                    method: "openVault",
                    arguments: [rootPath]
                )
                appendDiagnostic("host-switch-vault")
                resolve(request, value: snapshot ?? NSNull())
            } catch {
                reject(request, message: error.localizedDescription)
            }
        }
    }

    private func chooseVault(_ request: BridgeRequest) {
        guard let window, let client = clientProvider() else {
            reject(request, message: "主窗口不可用。")
            return
        }
        let panel = NSOpenPanel()
        panel.title = "打开或新建笔记库文件夹"
        panel.prompt = "打开"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.canCreateDirectories = true
        panel.allowsMultipleSelection = false
        panel.beginSheetModal(for: window) { [weak self] result in
            guard let self, result == .OK, let url = panel.url else {
                self?.resolve(request, value: NSNull())
                return
            }
            Task {
                do {
                    let snapshot = try await client.internalCall(
                        method: "openVault",
                        arguments: [url.path]
                    )
                    self.resolve(request, value: snapshot ?? NSNull())
                } catch {
                    self.reject(request, message: error.localizedDescription)
                }
            }
        }
    }

    private func trash(
        _ relativePath: String,
        request: BridgeRequest,
        requiresDirectory: Bool = false
    ) {
        guard let client = clientProvider() else {
            reject(request, message: "后台服务不可用。")
            return
        }
        appendDiagnostic("host-trash=start")
        Task {
            do {
                appendDiagnostic("host-trash=snapshot:start")
                let snapshot = try await client.snapshot()
                appendDiagnostic("host-trash=snapshot:done")
                guard let rootPath = snapshot["path"] as? String else {
                    throw SidecarClientError.server("请先打开一个笔记库。")
                }
                let root = URL(
                    fileURLWithPath: rootPath,
                    isDirectory: true
                )
                if requiresDirectory {
                    let target = try VaultPathGuard.resolve(
                        relativePath: relativePath,
                        in: root
                    )
                    var isDirectory: ObjCBool = false
                    guard
                        FileManager.default.fileExists(
                            atPath: target.path,
                            isDirectory: &isDirectory
                        ),
                        isDirectory.boolValue
                    else {
                        throw SidecarClientError.server("只能删除文件夹。")
                    }
                }
                appendDiagnostic("host-trash=move:start")
                try VaultPathGuard.moveToTrash(
                    relativePath: relativePath,
                    in: root
                )
                appendDiagnostic("host-trash=move:done")
                appendDiagnostic("host-trash=refresh:start")
                let refreshed = try await client.internalCall(method: "refresh")
                appendDiagnostic("host-trash=refresh:done")
                resolve(request, value: refreshed ?? NSNull())
            } catch {
                appendDiagnostic(
                    "host-trash=failed:\(redacted(error.localizedDescription))"
                )
                reject(request, message: error.localizedDescription)
            }
        }
    }

    /// 打开更新安装包（DMG）或发布页链接。只放行安装包后缀与 http(s) 链接，
    /// 避免渲染层借这个动作执行任意文件。
    private func openPath(_ target: String, request: BridgeRequest) {
        let trimmed = target.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            reject(request, message: "目标无效。")
            return
        }
        if let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(),
           scheme == "https" || scheme == "http" {
            NSWorkspace.shared.open(url)
            resolve(request, value: NSNull())
            return
        }
        let allowedExtensions: Set<String> = ["dmg", "exe", "pkg", "zip"]
        let fileURL = URL(fileURLWithPath: trimmed)
        let ext = fileURL.pathExtension.lowercased()
        guard allowedExtensions.contains(ext),
              FileManager.default.fileExists(atPath: fileURL.path)
        else {
            reject(request, message: "只能打开更新安装包。")
            return
        }
        NSWorkspace.shared.open(fileURL)
        resolve(request, value: NSNull())
    }

    private func showInFolder(_ relativePath: String, request: BridgeRequest) {
        guard let client = clientProvider() else {
            reject(request, message: "后台服务不可用。")
            return
        }
        Task {
            do {
                let snapshot = try await client.snapshot()
                guard let rootPath = snapshot["path"] as? String else {
                    throw SidecarClientError.server("请先打开一个笔记库。")
                }
                let target = try VaultPathGuard.resolve(
                    relativePath: relativePath,
                    in: URL(fileURLWithPath: rootPath, isDirectory: true)
                )
                guard FileManager.default.fileExists(atPath: target.path) else {
                    throw SidecarClientError.server("文件不存在。")
                }
                NSWorkspace.shared.activateFileViewerSelecting([target])
                resolve(request, value: NSNull())
            } catch {
                reject(request, message: error.localizedDescription)
            }
        }
    }

    private func resolve(_ request: BridgeRequest, value: Any) {
        guard let json = JavaScriptLiteralEncoder.encode(value) else {
            reject(request, message: "宿主返回了无效结果。")
            return
        }
        evaluate(
            "window.__levilNotesHostResolve(\(request.id), \(json));"
        )
    }

    private func reject(_ request: BridgeRequest, message: String) {
        guard let json = JavaScriptLiteralEncoder.encode(message) else {
            return
        }
        evaluate(
            "window.__levilNotesHostReject(\(request.id), \(json));"
        )
    }

    private func evaluate(_ script: String) {
        DispatchQueue.main.async { [weak window] in
            window?.contentView?.subviews
                .compactMap { $0 as? WKWebView }
                .first?
                .evaluateJavaScript(script)
        }
    }
}
