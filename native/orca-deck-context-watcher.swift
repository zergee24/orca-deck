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

private func cgWindowWidth(_ info: [String: Any]) -> Double {
    if let bounds = info[kCGWindowBounds as String] as? [String: Any] {
        if let w = bounds["Width"] as? Double { return w }
        if let w = bounds["Width"] as? CGFloat { return Double(w) }
        if let w = bounds["Width"] as? NSNumber { return w.doubleValue }
    }
    return 0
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
        // Ignore tiny helper overlay windows (e.g. Chrome 66x20 "Window" tooltip/drag host).
        if cgWindowWidth(info) <= 200 { continue }
        if let name = info[kCGWindowName as String] as? String {
            let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
        }
    }
    return nil
}

private func canReadAnyCGWindowTitle(preferredPid: pid_t? = nil) -> Bool {
    if let pid = preferredPid, pid > 0, readCGFrontWindowTitle(pid: pid) != nil {
        return true
    }
    let selfPid = getpid()
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let infoList = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else {
        return false
    }
    for info in infoList {
        guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int32, ownerPid != selfPid else {
            continue
        }
        let layer = (info[kCGWindowLayer as String] as? Int) ?? 0
        if layer != 0 { continue }
        if cgWindowWidth(info) <= 200 { continue }
        if let name = info[kCGWindowName as String] as? String,
           !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
    }
    return false
}

private func readAXFocusedWindowTitle(pid: pid_t) -> String? {
    guard AXIsProcessTrusted() else { return nil }
    let appElement = AXUIElementCreateApplication(pid)
    var focusedWindow: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedWindow)
    guard err == .success, let windowRef = focusedWindow else { return nil }
    let windowElement = windowRef as! AXUIElement
    var titleValue: CFTypeRef?
    let titleErr = AXUIElementCopyAttributeValue(windowElement, kAXTitleAttribute as CFString, &titleValue)
    guard titleErr == .success, let title = titleValue as? String else { return nil }
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
}

private enum ChromeAppleScriptOutcome {
    case incognito
    case tab(title: String, url: String?)
    case denied
    case failed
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

private func runChromeAppleScriptEnhancement() -> ChromeAppleScriptOutcome {
    guard let script = chromeAppleScript else { return .failed }
    var errorDict: NSDictionary?
    let result = script.executeAndReturnError(&errorDict)
    if let err = errorDict {
        if let code = err[NSAppleScript.errorNumber] as? Int,
           (code == -1743 || code == -1744) {
            // Automation permission denied — stop calling AppleScript to avoid prompt/TCC spam.
            return .denied
        }
        return .failed
    }
    guard let raw = result.stringValue else { return .failed }
    if raw == "__INCOGNITO__" {
        return .incognito
    }
    if raw == "__EMPTY__" {
        return .failed
    }
    let parts = raw.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false)
    let url = parts.first.map(String.init)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let title = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
    if looksLikeChromeIncognitoTitle(title) {
        return .incognito
    }
    if url.isEmpty && title.isEmpty {
        return .failed
    }
    return .tab(title: title, url: url.isEmpty ? nil : url)
}

// MARK: - Watcher Coordinator

final class ContextWatcher: NSObject {
    private var axObserver: AXObserver?
    private var observedPid: pid_t = 0
    private var observedWindow: AXUIElement?
    private var frontWindowTimer: Timer?

    private var screenLocked = false
    private var lastTitleCaptureAvailable: Bool?
    private var lastEmittedSignature: String = ""
    private var activeBundleId: String = ""
    private var activePid: pid_t = 0
    private var activeTarget: WhitelistTarget?

    // Enhancement cache so we don't re-run NSAppleScript every 1.0s when the tab title is unchanged
    // or after Automation permission (-1743) is denied.
    private var chromeAppleScriptDenied = false
    private var lastChromeCgTitle: String?
    private var cachedChromeUrl: String?
    private var cachedChromeIncognito = false

    func start() {
        updatePermissionState(preferredPid: nil)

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
        stopFrontWindowTimer()
        detachAXObserver()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        DistributedNotificationCenter.default().removeObserver(self)
    }

    private func emitPermissionAvailable(_ available: Bool) {
        if lastTitleCaptureAvailable != available {
            lastTitleCaptureAvailable = available
            emitJSON(PermissionEvent(accessibility: available))
        }
    }

    private func updatePermissionState(preferredPid: pid_t?) {
        let available = AXIsProcessTrusted() || canReadAnyCGWindowTitle(preferredPid: preferredPid)
        emitPermissionAvailable(available)
    }

    @objc private func handleScreenLocked(_ notification: Notification) {
        screenLocked = true
        stopFrontWindowTimer()
        detachAXObserver()
        resetChromeTabCache()
        lastEmittedSignature = "locked"
        emitJSON(LockedEvent(type: "locked"))
    }

    @objc private func handleScreenUnlocked(_ notification: Notification) {
        screenLocked = false
        lastEmittedSignature = ""
        resetChromeTabCache()
        emitJSON(LockedEvent(type: "unlocked"))
        updatePermissionState(preferredPid: nil)
        if let front = NSWorkspace.shared.frontmostApplication {
            handleFrontApplication(front)
        }
    }

    @objc private func handleAppActivated(_ notification: Notification) {
        guard !screenLocked else { return }
        guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
            return
        }
        handleFrontApplication(app)
    }

    private func resetChromeTabCache() {
        lastChromeCgTitle = nil
        cachedChromeUrl = nil
        cachedChromeIncognito = false
    }

    private func handleFrontApplication(_ app: NSRunningApplication) {
        guard !screenLocked else { return }
        let bundleId = app.bundleIdentifier ?? ""
        let pid = app.processIdentifier
        let target = WhitelistTarget.classify(bundleId: bundleId)

        activeBundleId = bundleId
        activePid = pid
        activeTarget = target

        stopFrontWindowTimer()
        detachAXObserver()
        resetChromeTabCache()

        guard let target else {
            emitInactive(reason: "other-app")
            return
        }

        switch target {
        case .orcaChrome:
            evaluateActiveTarget(allowAppleScript: false)
            startFrontWindowTimer()

        case .chrome:
            attachAXObserver(pid: pid)
            evaluateActiveTarget(allowAppleScript: true)
            startFrontWindowTimer()

        case .larkDoc:
            attachAXObserver(pid: pid)
            evaluateActiveTarget(allowAppleScript: false)
            startFrontWindowTimer()
        }
    }

    private func startFrontWindowTimer() {
        stopFrontWindowTimer()
        // Lightweight pure-memory 1.0s CGWindowList scan ONLY while a whitelisted app is frontmost
        // (0 subprocesses, 0 osascript) — catches in-window browser/doc tab switches without AX.
        frontWindowTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self, !self.screenLocked, self.activeTarget != nil else { return }
            self.evaluateActiveTarget(allowAppleScript: false)
        }
    }

    private func stopFrontWindowTimer() {
        frontWindowTimer?.invalidate()
        frontWindowTimer = nil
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
            watcher.evaluateActiveTarget(allowAppleScript: true)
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

    fileprivate func evaluateActiveTarget(allowAppleScript: Bool) {
        guard !screenLocked, let target = activeTarget else { return }

        switch target {
        case .orcaChrome:
            // Zero-permission local DB & active-context mode; still pass CG title if available.
            let cgTitle = readCGFrontWindowTitle(pid: activePid) ?? ""
            emitContext(sourceKind: "orca-chrome", bundleId: activeBundleId, windowTitle: cgTitle, url: nil)

        case .chrome:
            // Primary zero-permission source: CGWindowListCopyWindowInfo (with AX fallback).
            let primaryTitle = readCGFrontWindowTitle(pid: activePid) ?? readAXFocusedWindowTitle(pid: activePid)
            let titleChanged = primaryTitle != lastChromeCgTitle
            lastChromeCgTitle = primaryTitle

            if let t = primaryTitle {
                emitPermissionAvailable(true)
                if looksLikeChromeIncognitoTitle(t) {
                    cachedChromeIncognito = true
                    cachedChromeUrl = nil
                    emitInactive(reason: "incognito")
                    return
                }
            }

            // Optional AppleScript enhancement ONLY on activation or tab title change,
            // and never after Automation permission (-1743) is denied.
            let shouldEnrich = !chromeAppleScriptDenied && (allowAppleScript || titleChanged || primaryTitle == nil)
            if shouldEnrich {
                switch runChromeAppleScriptEnhancement() {
                case .incognito:
                    cachedChromeIncognito = true
                    cachedChromeUrl = nil
                    emitInactive(reason: "incognito")
                    return
                case let .tab(scriptTitle, scriptUrl):
                    cachedChromeIncognito = false
                    cachedChromeUrl = scriptUrl
                    let resolvedTitle = !scriptTitle.isEmpty ? scriptTitle : (primaryTitle ?? "")
                    if looksLikeChromeIncognitoTitle(resolvedTitle) {
                        cachedChromeIncognito = true
                        cachedChromeUrl = nil
                        emitInactive(reason: "incognito")
                        return
                    }
                    if !resolvedTitle.isEmpty || scriptUrl != nil {
                        emitPermissionAvailable(true)
                        emitContext(sourceKind: "chrome", bundleId: activeBundleId, windowTitle: resolvedTitle, url: scriptUrl)
                        return
                    }
                case .denied:
                    chromeAppleScriptDenied = true
                    cachedChromeIncognito = false
                    cachedChromeUrl = nil
                case .failed:
                    cachedChromeIncognito = false
                    cachedChromeUrl = nil
                }
            } else if cachedChromeIncognito {
                emitInactive(reason: "incognito")
                return
            }

            // Graceful degradation: ALWAYS emit CGWindowList/AX title even when AppleScript fails/denied.
            if let resolvedTitle = primaryTitle, !resolvedTitle.isEmpty {
                emitContext(sourceKind: "chrome", bundleId: activeBundleId, windowTitle: resolvedTitle, url: cachedChromeUrl)
            } else {
                updatePermissionState(preferredPid: activePid)
                emitInactive(reason: "chrome-unavailable")
            }

        case .larkDoc:
            // Primary zero-permission source: CGWindowListCopyWindowInfo (with AX fallback).
            let rawTitle = readCGFrontWindowTitle(pid: activePid) ?? readAXFocusedWindowTitle(pid: activePid)
            guard let title = rawTitle, !title.isEmpty else {
                updatePermissionState(preferredPid: activePid)
                emitInactive(reason: "lark-unavailable")
                return
            }
            emitPermissionAvailable(true)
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
    let available = AXIsProcessTrusted() || canReadAnyCGWindowTitle()
    emitJSON(PermissionEvent(accessibility: available))
    exit(0)
}

if CommandLine.arguments.contains("--probe-once") {
    let apps = NSWorkspace.shared.runningApplications
    for app in apps {
        guard let bundleId = app.bundleIdentifier,
              let target = WhitelistTarget.classify(bundleId: bundleId) else {
            continue
        }
        let pid = app.processIdentifier
        let title = readCGFrontWindowTitle(pid: pid) ?? readAXFocusedWindowTitle(pid: pid) ?? ""
        let kind: String
        switch target {
        case .chrome: kind = "chrome"
        case .orcaChrome: kind = "orca-chrome"
        case .larkDoc: kind = "lark-doc"
        }
        emitJSON(ContextEvent(sourceKind: kind, bundleId: bundleId, windowTitle: title, url: nil))
    }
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
