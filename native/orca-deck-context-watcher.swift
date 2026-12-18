import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// MARK: - Event Serialization

struct PermissionEvent: Encodable {
    let type = "permission"
    let accessibility: Bool
}

struct LockedEvent: Encodable {
    let type: String
}

struct InactiveEvent: Encodable {
    let type = "inactive"
    let reason: String
}

struct ContextEvent: Encodable {
    let type = "context"
    let sourceKind: String
    let bundleId: String
    let windowTitle: String
    let url: String?
}

private let jsonEncoder: JSONEncoder = {
    let enc = JSONEncoder()
    enc.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return enc
}()

private func emitJSON<T: Encodable>(_ event: T) {
    guard let data = try? jsonEncoder.encode(event),
          let line = String(data: data, encoding: .utf8) else {
        return
    }
    fputs(line + "\n", stdout)
    fflush(stdout)
}

// MARK: - App Whitelist Classification

enum WhitelistTarget: Equatable {
    case chrome
    case orcaChrome
    case larkDoc

    static func classify(bundleId: String) -> WhitelistTarget? {
        let lower = bundleId.lowercased()
        if bundleId == "com.google.Chrome" || lower == "com.google.chrome" {
            return .chrome
        }
        if lower == "orca-chrome" || lower.hasSuffix(".orca-chrome") || lower.contains("orca-chrome") {
            return .orcaChrome
        }
        if lower == "com.electron.lark" || lower == "com.bytedance.lark" || lower.hasPrefix("com.electron.lark.") {
            return .larkDoc
        }
        // Strictly ignore chat apps (e.g. WeWorkMac) and all other non-whitelisted apps.
        return nil
    }
}

private func isLarkMainWindowTitle(_ title: String) -> Bool {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return true }
    let lower = trimmed.lowercased()
    return lower == "飞书" || lower == "lark" || lower == "feishu"
}

private func looksLikeChromeIncognitoTitle(_ title: String) -> Bool {
    let lower = title.lowercased()
    return lower.contains("(incognito)") || lower.contains("（无痕）") || lower.contains("无痕模式")
}

// MARK: - Front Window & Chrome Inspection

private func readAXFocusedWindowTitle(pid: pid_t) -> String? {
    guard AXIsProcessTrusted() else { return nil }
    let appElement = AXUIElementCreateApplication(pid)
    var focusedWindow: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow)
    guard err == .success, let windowRef = focusedWindow else { return nil }
    // AXUIElement is a CFTypeRef
    let windowElement = windowRef as! AXUIElement
    var titleValue: CFTypeRef?
    let titleErr = AXUIElementCopyAttributeValue(windowElement, kAXTitleAttribute as CFString, &titleValue)
    guard titleErr == .success, let title = titleValue as? String else { return nil }
    return title
}

private func readCGFrontWindowTitle(pid: pid_t) -> String? {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let infoList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for info in infoList {
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid else {
            continue
        }
        let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        if let name = info[kCGWindowName as String] as? String {
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
    }
    return nil
}

private enum ChromeProbeResult {
    case incognito
    case tab(title: String, url: String?)
    case unavailable
}

private let chromeAppleScript: NSAppleScript? = {
    let source = """
    tell application id "com.google.Chrome"
        if (count of windows) is 0 then return "__EMPTY__"
        set w to front window
        set m to mode of w
        if m is "incognito" then return "__INCOGNITO__"
        set t to active tab of w
        return (URL of t) & linefeed & (title of t)
    end tell
    """
    return NSAppleScript(source: source)
}()

private func probeFrontChromeTab(pid: pid_t) -> ChromeProbeResult {
    // Only invoked when Google Chrome is ALREADY frontmost — never wakes a closed browser.
    if let script = chromeAppleScript {
        var errorDict: NSDictionary?
        let result = script.executeAndReturnError(&errorDict)
        if errorDict == nil, let raw = result.stringValue {
            if raw == "__INCOGNITO__" {
                return .incognito
            }
            if raw == "__EMPTY__" {
                return .unavailable
            }
            let parts = raw.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
            let url = parts.first.map(String.init)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let title = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
            if looksLikeChromeIncognitoTitle(title) {
                return .incognito
            }
            if !url.isEmpty || !title.isEmpty {
                return .tab(title: title, url: url.isEmpty ? nil : url)
            }
        }
    }

    // Best-effort title fallback when Automation permission is unavailable.
    if let title = readAXFocusedWindowTitle(pid: pid) ?? readCGFrontWindowTitle(pid: pid) {
        if looksLikeChromeIncognitoTitle(title) {
            return .incognito
        }
        return .tab(title: title, url: nil)
    }
    return .unavailable
}

// MARK: - Watcher Coordinator

final class ContextWatcher: NSObject {
    private var axObserver: AXObserver?
    private var observedPid: pid_t = 0
    private var observedWindow: AXUIElement?
    private var chromeRefreshTimer: Timer?

    private var screenLocked = false
    private var lastAccessibility: Bool?
    private var lastEmittedSignature: String = ""
    private var activeBundleId: String = ""
    private var activePid: pid_t = 0
    private var activeTarget: WhitelistTarget?

    func start() {
        checkAndEmitPermission()

        let wsCenter = NSWorkspace.shared.notificationCenter
        wsCenter.addObserver(
            self,
            selector: #selector(handleAppActivated(_:)),
            name: NSWorkspace.didActivateApplicationNotification,
            object: nil
        )

        let distCenter = DistributedNotificationCenter.default()
        distCenter.addObserver(
            self,
            selector: #selector(handleScreenLocked(_:)),
            name: NSNotification.Name("com.apple.screenIsLocked"),
            object: nil
        )
        distCenter.addObserver(
            self,
            selector: #selector(handleScreenUnlocked(_:)),
            name: NSNotification.Name("com.apple.screenIsUnlocked"),
            object: nil
        )

        if let front = NSWorkspace.shared.frontmostApplication {
            handleFrontApplication(front)
        } else {
            emitInactive(reason: "none")
        }
    }

    func stop() {
        stopChromeTimer()
        detachAXObserver()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        DistributedNotificationCenter.default().removeObserver(self)
    }

    private func checkAndEmitPermission() {
        let trusted = AXIsProcessTrusted()
        if lastAccessibility != trusted {
            lastAccessibility = trusted
            emitJSON(PermissionEvent(accessibility: trusted))
        }
    }

    @objc private func handleScreenLocked(_ notification: Notification) {
        screenLocked = true
        stopChromeTimer()
        detachAXObserver()
        lastEmittedSignature = "locked"
        emitJSON(LockedEvent(type: "locked"))
    }

    @objc private func handleScreenUnlocked(_ notification: Notification) {
        screenLocked = false
        lastEmittedSignature = ""
        emitJSON(LockedEvent(type: "unlocked"))
        checkAndEmitPermission()
        if let front = NSWorkspace.shared.frontmostApplication {
            handleFrontApplication(front)
        }
    }

    @objc private func handleAppActivated(_ notification: Notification) {
        guard !screenLocked else { return }
        checkAndEmitPermission()
        guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
            return
        }
        handleFrontApplication(app)
    }

    private func handleFrontApplication(_ app: NSRunningApplication) {
        guard !screenLocked else { return }
        let bundleId = app.bundleIdentifier ?? ""
        let pid = app.processIdentifier
        let target = WhitelistTarget.classify(bundleId: bundleId)

        activeBundleId = bundleId
        activePid = pid
        activeTarget = target

        stopChromeTimer()
        detachAXObserver()

        guard let target else {
            emitInactive(reason: "other-app")
            return
        }

        switch target {
        case .orcaChrome:
            // Zero-permission local DB & optional state file mode.
            emitContext(sourceKind: "orca-chrome", bundleId: bundleId, windowTitle: "", url: nil)

        case .chrome:
            attachAXObserver(pid: pid)
            evaluateActiveTarget()
            startChromeTimer()

        case .larkDoc:
            attachAXObserver(pid: pid)
            evaluateActiveTarget()
        }
    }

    private func startChromeTimer() {
        stopChromeTimer()
        // Low-frequency fallback verification ONLY while Google Chrome is frontmost,
        // catching in-window tab switches when AX permission is not yet granted.
        chromeRefreshTimer = Timer.scheduledTimer(withTimeInterval: 3.5, repeats: true) { [weak self] _ in
            guard let self, !self.screenLocked, self.activeTarget == .chrome else { return }
            self.evaluateActiveTarget()
        }
    }

    private func stopChromeTimer() {
        chromeRefreshTimer?.invalidate()
        chromeRefreshTimer = nil
    }

    private func detachAXObserver() {
        if let observer = axObserver {
            let appEl = AXUIElementCreateApplication(observedPid)
            AXObserverRemoveNotification(observer, appEl, kAXFocusedWindowChangedNotification as CFString)
            AXObserverRemoveNotification(observer, appEl, kAXMainWindowChangedNotification as CFString)
            if let win = observedWindow {
                AXObserverRemoveNotification(observer, win, kAXTitleChangedNotification as CFString)
            }
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        }
        axObserver = nil
        observedWindow = nil
        observedPid = 0
    }

    private func attachAXObserver(pid: pid_t) {
        guard AXIsProcessTrusted(), pid > 0 else { return }
        var observer: AXObserver?
        let callback: AXObserverCallback = { _, _, notification, refcon in
            guard let refcon else { return }
            let watcher = Unmanaged<ContextWatcher>.fromOpaque(refcon).takeUnretainedValue()
            let notifName = notification as String
            if notifName == (kAXFocusedWindowChangedNotification as String) || notifName == (kAXMainWindowChangedNotification as String) {
                watcher.rebindWindowTitleObserver()
            }
            watcher.evaluateActiveTarget()
        }
        let err = AXObserverCreate(pid, callback, &observer)
        guard err == .success, let observer else { return }

        let refcon = Unmanaged.passUnretained(self).toOpaque()
        let appEl = AXUIElementCreateApplication(pid)
        AXObserverAddNotification(observer, appEl, kAXFocusedWindowChangedNotification as CFString, refcon)
        AXObserverAddNotification(observer, appEl, kAXMainWindowChangedNotification as CFString, refcon)
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)

        axObserver = observer
        observedPid = pid
        rebindWindowTitleObserver()
    }

    private func rebindWindowTitleObserver() {
        guard let observer = axObserver, observedPid > 0 else { return }
        if let prevWin = observedWindow {
            AXObserverRemoveNotification(observer, prevWin, kAXTitleChangedNotification as CFString)
            observedWindow = nil
        }
        let appEl = AXUIElementCreateApplication(observedPid)
        var focusedWindow: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedWindow)
        guard err == .success, let winRef = focusedWindow else { return }
        let winEl = winRef as! AXUIElement
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        AXObserverAddNotification(observer, winEl, kAXTitleChangedNotification as CFString, refcon)
        observedWindow = winEl
    }

    fileprivate func evaluateActiveTarget() {
        guard !screenLocked, let target = activeTarget else { return }

        switch target {
        case .orcaChrome:
            emitContext(sourceKind: "orca-chrome", bundleId: activeBundleId, windowTitle: "", url: nil)

        case .chrome:
            switch probeFrontChromeTab(pid: activePid) {
            case .incognito:
                emitInactive(reason: "incognito")
            case let .tab(title, url):
                emitContext(sourceKind: "chrome", bundleId: activeBundleId, windowTitle: title, url: url)
            case .unavailable:
                emitInactive(reason: "chrome-unavailable")
            }

        case .larkDoc:
            let title = readAXFocusedWindowTitle(pid: activePid) ?? readCGFrontWindowTitle(pid: activePid) ?? ""
            if isLarkMainWindowTitle(title) {
                emitInactive(reason: "lark-main-window")
            } else {
                emitContext(sourceKind: "lark-doc", bundleId: activeBundleId, windowTitle: title, url: nil)
            }
        }
    }

    private func emitInactive(reason: String) {
        let sig = "inactive|\(reason)"
        if sig == lastEmittedSignature { return }
        lastEmittedSignature = sig
        emitJSON(InactiveEvent(reason: reason))
    }

    private func emitContext(sourceKind: String, bundleId: String, windowTitle: String, url: String?) {
        let sig = "context|\(sourceKind)|\(bundleId)|\(windowTitle)|\(url ?? "")"
        if sig == lastEmittedSignature { return }
        lastEmittedSignature = sig
        emitJSON(ContextEvent(sourceKind: sourceKind, bundleId: bundleId, windowTitle: windowTitle, url: url))
    }
}

// MARK: - Entrypoint

if CommandLine.arguments.contains("--check-permission") {
    emitJSON(PermissionEvent(accessibility: AXIsProcessTrusted()))
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let watcher = ContextWatcher()

// Handle SIGTERM / SIGINT cleanly
signal(SIGTERM, SIG_IGN)
signal(SIGINT, SIG_IGN)

let shutdown = {
    watcher.stop()
    exit(0)
}

let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigTermSource.setEventHandler(handler: shutdown)
sigTermSource.resume()

let sigIntSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigIntSource.setEventHandler(handler: shutdown)
sigIntSource.resume()

// Clean exit when parent closes stdin
let stdinSource = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
stdinSource.setEventHandler {
    var buf = [UInt8](repeating: 0, count: 256)
    let count = read(STDIN_FILENO, &buf, buf.count)
    if count <= 0 {
        shutdown()
    }
}
stdinSource.resume()

watcher.start()
RunLoop.main.run()
