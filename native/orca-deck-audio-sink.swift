import AudioToolbox
import CoreAudio
import Darwin
import Foundation

struct AudioDeviceInfo: Codable {
    let id: UInt32
    let uid: String
    let name: String
    let outputChannels: Int
    let inputChannels: Int
    let sampleRate: Double
    let isVirtual: Bool
}

struct DefaultDeviceSummary: Codable {
    let id: UInt32
    let uid: String
    let name: String
}

struct SetDefaultInputResponse: Codable {
    let ok: Bool
    let defaultInput: DefaultDeviceSummary
    let defaultOutput: DefaultDeviceSummary?
}

struct DefaultsResponse: Codable {
    let defaultInput: DefaultDeviceSummary?
    let defaultOutput: DefaultDeviceSummary?
}

// MARK: - CoreAudio Queries

func getCFStringProperty(deviceID: AudioObjectID, selector: AudioObjectPropertySelector) -> String? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var cfValue: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    let status = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &cfValue)
    guard status == noErr, let unwrapped = cfValue?.takeRetainedValue() else {
        return nil
    }
    return unwrapped as String
}

func getChannelCount(deviceID: AudioDeviceID, scope: AudioObjectPropertyScope) -> Int {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyStreamConfiguration,
        mScope: scope,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(deviceID, &address, 0, nil, &size) == noErr, size > 0 else {
        return 0
    }
    let rawBuffer = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { rawBuffer.deallocate() }

    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, rawBuffer) == noErr else {
        return 0
    }
    let bufferListPtr = rawBuffer.assumingMemoryBound(to: AudioBufferList.self)
    let buffers = UnsafeMutableAudioBufferListPointer(bufferListPtr)
    var total = 0
    for buffer in buffers {
        total += Int(buffer.mNumberChannels)
    }
    return total
}

func getNominalSampleRate(deviceID: AudioDeviceID) -> Double {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyNominalSampleRate,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var rate: Float64 = 0
    var size = UInt32(MemoryLayout<Float64>.size)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &rate) == noErr, rate.isFinite else {
        return 0
    }
    return rate
}

func getTransportType(deviceID: AudioDeviceID) -> UInt32 {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyTransportType,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var transport: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    guard AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &transport) == noErr else {
        return 0
    }
    return transport
}

func getDefaultDeviceID(selector: AudioObjectPropertySelector) -> AudioDeviceID? {
    var address = AudioObjectPropertyAddress(
        mSelector: selector,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var deviceID = AudioDeviceID(0)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceID)
    guard status == noErr, deviceID != kAudioObjectUnknown else {
        return nil
    }
    return deviceID
}

func listAudioDevices() -> [AudioDeviceInfo] {
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDevices,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr, size > 0 else {
        return []
    }
    let count = Int(size) / MemoryLayout<AudioDeviceID>.size
    var deviceIDs = [AudioDeviceID](repeating: 0, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &deviceIDs) == noErr else {
        return []
    }

    var devices: [AudioDeviceInfo] = []
    devices.reserveCapacity(count)
    for deviceID in deviceIDs {
        let uid = getCFStringProperty(deviceID: deviceID, selector: kAudioDevicePropertyDeviceUID) ?? ""
        let name = getCFStringProperty(deviceID: deviceID, selector: kAudioObjectPropertyName) ?? ""
        let outCh = getChannelCount(deviceID: deviceID, scope: kAudioDevicePropertyScopeOutput)
        let inCh = getChannelCount(deviceID: deviceID, scope: kAudioDevicePropertyScopeInput)
        let rate = getNominalSampleRate(deviceID: deviceID)
        let transport = getTransportType(deviceID: deviceID)
        let isVirtual = (transport == kAudioDeviceTransportTypeVirtual)
        devices.append(AudioDeviceInfo(
            id: deviceID,
            uid: uid,
            name: name,
            outputChannels: outCh,
            inputChannels: inCh,
            sampleRate: rate,
            isVirtual: isVirtual
        ))
    }
    return devices
}

func findDevice(named query: String, devices: [AudioDeviceInfo], predicate: (AudioDeviceInfo) -> Bool) -> AudioDeviceInfo? {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let eligible = devices.filter(predicate)
    if let exact = eligible.first(where: { $0.name == trimmed }) {
        return exact
    }
    let lowered = trimmed.lowercased()
    if let ciExact = eligible.first(where: { $0.name.lowercased() == lowered }) {
        return ciExact
    }
    if let contains = eligible.first(where: { $0.name.lowercased().contains(lowered) }) {
        return contains
    }
    return nil
}

func summarizeDevice(_ deviceID: AudioDeviceID?, devices: [AudioDeviceInfo]) -> DefaultDeviceSummary? {
    guard let id = deviceID, let info = devices.first(where: { $0.id == id }) else {
        return nil
    }
    return DefaultDeviceSummary(id: info.id, uid: info.uid, name: info.name)
}

func setDefaultInputDevice(named query: String) -> Int32 {
    let devices = listAudioDevices()
    guard let target = findDevice(named: query, devices: devices, predicate: { $0.inputChannels > 0 }) else {
        fputs("Input audio device not found: \(query)\n", stderr)
        return 2
    }
    // Strictly modify ONLY kAudioHardwarePropertyDefaultInputDevice; never touch default output device.
    var address = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var deviceID = target.id
    let size = UInt32(MemoryLayout<AudioDeviceID>.size)
    let status = AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, size, &deviceID)
    guard status == noErr else {
        fputs("Failed to set default input device (OSStatus \(status))\n", stderr)
        return 3
    }
    let refreshed = listAudioDevices()
    let currentIn = summarizeDevice(getDefaultDeviceID(selector: kAudioHardwarePropertyDefaultInputDevice), devices: refreshed)
        ?? DefaultDeviceSummary(id: target.id, uid: target.uid, name: target.name)
    let currentOut = summarizeDevice(getDefaultDeviceID(selector: kAudioHardwarePropertyDefaultOutputDevice), devices: refreshed)
    let response = SetDefaultInputResponse(ok: true, defaultInput: currentIn, defaultOutput: currentOut)
    printJSON(response)
    return 0
}

func printJSON<T: Encodable>(_ value: T) {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    if let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) {
        print(text)
    }
}

// MARK: - Thread-Safe PCM Ring Buffer

final class PCMRingBuffer {
    private var storage: [Int16]
    private let capacitySamples: Int
    private let targetTrimSamples: Int
    private let prebufferSamples: Int
    private var readIndex = 0
    private var writeIndex = 0
    private var count = 0
    private var primed = false
    private var lock = os_unfair_lock_s()

    init(capacityFrames: Int, targetTrimFrames: Int, prebufferFrames: Int, channels: Int) {
        let cap = max(capacityFrames * channels, channels * 256)
        self.capacitySamples = cap
        self.targetTrimSamples = min(cap, max(targetTrimFrames * channels, channels * 128))
        self.prebufferSamples = min(cap, max(prebufferFrames * channels, channels * 64))
        self.storage = [Int16](repeating: 0, count: cap)
    }

    func write(_ samples: UnsafeBufferPointer<Int16>) {
        guard !samples.isEmpty else { return }
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }

        var srcOffset = 0
        var remaining = samples.count

        // If a single write exceeds capacity, keep only the newest tail.
        if remaining > capacitySamples {
            srcOffset = remaining - capacitySamples
            remaining = capacitySamples
            readIndex = 0
            writeIndex = 0
            count = 0
        }

        // If adding these samples would overflow capacity, drop oldest samples down to target low latency.
        if count + remaining > capacitySamples {
            let desiredAfterWrite = min(capacitySamples, max(targetTrimSamples, remaining))
            let keepExisting = max(0, desiredAfterWrite - remaining)
            let toDrop = max(0, count - keepExisting)
            if toDrop > 0 {
                readIndex = (readIndex + toDrop) % capacitySamples
                count -= toDrop
            }
        }

        let firstChunk = min(remaining, capacitySamples - writeIndex)
        for i in 0..<firstChunk {
            storage[writeIndex + i] = samples[srcOffset + i]
        }
        let secondChunk = remaining - firstChunk
        if secondChunk > 0 {
            for i in 0..<secondChunk {
                storage[i] = samples[srcOffset + firstChunk + i]
            }
        }
        writeIndex = (writeIndex + remaining) % capacitySamples
        count += remaining
        if count >= prebufferSamples {
            primed = true
        }
    }

    func read(into dest: UnsafeMutablePointer<Int16>, sampleCount: Int) {
        os_unfair_lock_lock(&lock)
        defer { os_unfair_lock_unlock(&lock) }

        guard primed, count > 0 else {
            dest.initialize(repeating: 0, count: sampleCount)
            return
        }

        let toRead = min(sampleCount, count)
        let firstChunk = min(toRead, capacitySamples - readIndex)
        for i in 0..<firstChunk {
            dest[i] = storage[readIndex + i]
        }
        let secondChunk = toRead - firstChunk
        if secondChunk > 0 {
            for i in 0..<secondChunk {
                dest[firstChunk + i] = storage[i]
            }
        }
        readIndex = (readIndex + toRead) % capacitySamples
        count -= toRead

        if toRead < sampleCount {
            // Underrun: fill remainder with silence and re-arm brief prebuffer to avoid stutter.
            (dest + toRead).initialize(repeating: 0, count: sampleCount - toRead)
            primed = false
        }
    }

    func reset() {
        os_unfair_lock_lock(&lock)
        readIndex = 0
        writeIndex = 0
        count = 0
        primed = false
        os_unfair_lock_unlock(&lock)
    }
}

// MARK: - Low-Latency AudioQueue Playback Bridge

final class AudioSinkEngine {
    private let ringBuffer: PCMRingBuffer
    private let outputChannels: Int
    private let framesPerBuffer: Int
    private var queue: AudioQueueRef?
    private var buffers: [AudioQueueBufferRef] = []
    private var stopped = false
    private var stopLock = os_unfair_lock_s()

    init(sampleRate: Double, outputChannels: Int) {
        self.outputChannels = outputChannels
        // 10ms per AudioQueue buffer (3 buffers = ~30ms hardware latency), 200ms ring capacity, ~30ms trim target
        self.framesPerBuffer = max(128, Int((sampleRate * 0.010).rounded()))
        let capacityFrames = max(framesPerBuffer * 8, Int((sampleRate * 0.200).rounded()))
        let targetTrimFrames = max(framesPerBuffer * 2, Int((sampleRate * 0.030).rounded()))
        let prebufferFrames = max(framesPerBuffer, Int((sampleRate * 0.020).rounded()))
        self.ringBuffer = PCMRingBuffer(
            capacityFrames: capacityFrames,
            targetTrimFrames: targetTrimFrames,
            prebufferFrames: prebufferFrames,
            channels: outputChannels
        )
    }

    func pushSamples(_ samples: UnsafeBufferPointer<Int16>) {
        ringBuffer.write(samples)
    }

    func start(deviceUID: String, sampleRate: Double) -> OSStatus {
        let bytesPerFrame = UInt32(outputChannels * MemoryLayout<Int16>.size)
        var asbd = AudioStreamBasicDescription(
            mSampleRate: sampleRate,
            mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
            mBytesPerPacket: bytesPerFrame,
            mFramesPerPacket: 1,
            mBytesPerFrame: bytesPerFrame,
            mChannelsPerFrame: UInt32(outputChannels),
            mBitsPerChannel: 16,
            mReserved: 0
        )

        var newQueue: AudioQueueRef?
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let createStatus = AudioQueueNewOutput(
            &asbd,
            audioQueueOutputCallback,
            selfPtr,
            nil,
            nil,
            0,
            &newQueue
        )
        guard createStatus == noErr, let q = newQueue else {
            return createStatus
        }
        self.queue = q

        // Bind strictly to the target virtual device UID without altering macOS default output device.
        var uidRef: CFString = deviceUID as CFString
        let setDevStatus = withUnsafePointer(to: &uidRef) { ptr in
            AudioQueueSetProperty(
                q,
                kAudioQueueProperty_CurrentDevice,
                ptr,
                UInt32(MemoryLayout<CFString>.size)
            )
        }
        if setDevStatus != noErr {
            AudioQueueDispose(q, true)
            self.queue = nil
            return setDevStatus
        }

        let bufferBytes = UInt32(framesPerBuffer * Int(bytesPerFrame))
        let bufferCount = 3
        buffers.reserveCapacity(bufferCount)
        for _ in 0..<bufferCount {
            var buf: AudioQueueBufferRef?
            let allocStatus = AudioQueueAllocateBuffer(q, bufferBytes, &buf)
            guard allocStatus == noErr, let allocated = buf else {
                stop()
                return allocStatus
            }
            allocated.pointee.mAudioDataByteSize = bufferBytes
            memset(allocated.pointee.mAudioData, 0, Int(bufferBytes))
            buffers.append(allocated)
            let enqStatus = AudioQueueEnqueueBuffer(q, allocated, 0, nil)
            if enqStatus != noErr {
                stop()
                return enqStatus
            }
        }

        let startStatus = AudioQueueStart(q, nil)
        if startStatus != noErr {
            stop()
            return startStatus
        }
        return noErr
    }

    fileprivate func fillAndReenqueue(queue: AudioQueueRef, buffer: AudioQueueBufferRef) {
        os_unfair_lock_lock(&stopLock)
        let isStopped = stopped
        os_unfair_lock_unlock(&stopLock)
        if isStopped {
            return
        }

        let sampleCount = framesPerBuffer * outputChannels
        let byteCount = sampleCount * MemoryLayout<Int16>.size
        let ptr = buffer.pointee.mAudioData.assumingMemoryBound(to: Int16.self)
        ringBuffer.read(into: ptr, sampleCount: sampleCount)
        buffer.pointee.mAudioDataByteSize = UInt32(byteCount)
        AudioQueueEnqueueBuffer(queue, buffer, 0, nil)
    }

    func stop() {
        os_unfair_lock_lock(&stopLock)
        if stopped {
            os_unfair_lock_unlock(&stopLock)
            return
        }
        stopped = true
        os_unfair_lock_unlock(&stopLock)

        ringBuffer.reset()
        if let q = queue {
            AudioQueueStop(q, true)
            AudioQueueDispose(q, true)
            queue = nil
        }
        buffers.removeAll()
    }
}

private func audioQueueOutputCallback(
    inUserData: UnsafeMutableRawPointer?,
    inAQ: AudioQueueRef,
    inBuffer: AudioQueueBufferRef
) {
    guard let userData = inUserData else { return }
    let engine = Unmanaged<AudioSinkEngine>.fromOpaque(userData).takeUnretainedValue()
    engine.fillAndReenqueue(queue: inAQ, buffer: inBuffer)
}

// MARK: - Stream Runner (stdin PCM Int16 LE -> CoreAudio)

func runAudioStream(deviceQuery: String, sampleRate: Int, inputChannels: Int) -> Int32 {
    guard (8000...96000).contains(sampleRate) else {
        fputs("Invalid --sample-rate \(sampleRate) (expected 8000..96000)\n", stderr)
        return 2
    }
    guard inputChannels == 1 || inputChannels == 2 else {
        fputs("Invalid --channels \(inputChannels) (expected 1 or 2)\n", stderr)
        return 2
    }

    let devices = listAudioDevices()
    guard let target = findDevice(named: deviceQuery, devices: devices, predicate: { $0.outputChannels > 0 }) else {
        fputs("Output audio device not found: \(deviceQuery)\n", stderr)
        return 2
    }

    // Match stereo when target supports >=2 channels so mono mic input duplicates cleanly to both L & R.
    let outputChannels = target.outputChannels >= 2 ? 2 : 1
    let engine = AudioSinkEngine(sampleRate: Double(sampleRate), outputChannels: outputChannels)
    let startStatus = engine.start(deviceUID: target.uid, sampleRate: Double(sampleRate))
    guard startStatus == noErr else {
        fputs("Failed to start CoreAudio sink for \(target.name) (OSStatus \(startStatus))\n", stderr)
        return 4
    }
    defer { engine.stop() }

    // Set up self-pipe for immediate, signal-safe shutdown on SIGINT / SIGTERM.
    var wakePipe: [Int32] = [-1, -1]
    guard pipe(&wakePipe) == 0 else {
        fputs("Failed to create signal wake pipe\n", stderr)
        return 5
    }
    let wakeReadFd = wakePipe[0]
    let wakeWriteFd = wakePipe[1]
    defer {
        close(wakeReadFd)
        close(wakeWriteFd)
    }

    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let sigQueue = DispatchQueue(label: "orca-deck.audio-sink.signals")
    let sigIntSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: sigQueue)
    let sigTermSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: sigQueue)
    let triggerWake: () -> Void = {
        var byte: UInt8 = 1
        _ = Darwin.write(wakeWriteFd, &byte, 1)
    }
    sigIntSource.setEventHandler(handler: triggerWake)
    sigTermSource.setEventHandler(handler: triggerWake)
    sigIntSource.resume()
    sigTermSource.resume()
    defer {
        sigIntSource.cancel()
        sigTermSource.cancel()
    }

    let inFrameBytes = inputChannels * MemoryLayout<Int16>.size
    var readBuf = [UInt8](repeating: 0, count: 4096)
    var carry = [UInt8]()
    carry.reserveCapacity(inFrameBytes)
    var converted = [Int16]()
    converted.reserveCapacity(2048 * outputChannels)

    var pollFds = [
        pollfd(fd: STDIN_FILENO, events: Int16(POLLIN), revents: 0),
        pollfd(fd: wakeReadFd, events: Int16(POLLIN), revents: 0)
    ]

    while true {
        pollFds[0].revents = 0
        pollFds[1].revents = 0
        let ready = poll(&pollFds, nfds_t(pollFds.count), -1)
        if ready < 0 {
            if errno == EINTR { continue }
            break
        }
        if (pollFds[1].revents & Int16(POLLIN)) != 0 {
            break
        }
        if (pollFds[0].revents & Int16(POLLIN | POLLHUP | POLLERR)) != 0 {
            let n = readBuf.withUnsafeMutableBytes { raw in
                Darwin.read(STDIN_FILENO, raw.baseAddress, raw.count)
            }
            if n < 0 {
                if errno == EINTR { continue }
                break
            }
            if n == 0 {
                break // EOF
            }

            let totalBytes = carry.count + n
            let usableBytes = totalBytes - (totalBytes % inFrameBytes)
            let frameCount = usableBytes / inFrameBytes

            if frameCount > 0 {
                var chunk = [UInt8]()
                if carry.isEmpty {
                    chunk.append(contentsOf: readBuf[0..<usableBytes])
                } else {
                    chunk.reserveCapacity(usableBytes)
                    chunk.append(contentsOf: carry)
                    chunk.append(contentsOf: readBuf[0..<(usableBytes - carry.count)])
                }

                converted.removeAll(keepingCapacity: true)
                if inputChannels == 1 && outputChannels == 2 {
                    for f in 0..<frameCount {
                        let off = f * 2
                        let sample = Int16(bitPattern: UInt16(chunk[off]) | (UInt16(chunk[off + 1]) << 8))
                        converted.append(sample)
                        converted.append(sample)
                    }
                } else if inputChannels == 2 && outputChannels == 1 {
                    for f in 0..<frameCount {
                        let off = f * 4
                        let l = Int32(Int16(bitPattern: UInt16(chunk[off]) | (UInt16(chunk[off + 1]) << 8)))
                        let r = Int32(Int16(bitPattern: UInt16(chunk[off + 2]) | (UInt16(chunk[off + 3]) << 8)))
                        converted.append(Int16((l + r) / 2))
                    }
                } else {
                    let sampleTotal = frameCount * outputChannels
                    for s in 0..<sampleTotal {
                        let off = s * 2
                        let sample = Int16(bitPattern: UInt16(chunk[off]) | (UInt16(chunk[off + 1]) << 8))
                        converted.append(sample)
                    }
                }

                converted.withUnsafeBufferPointer { ptr in
                    engine.pushSamples(ptr)
                }
            }

            let leftoverCount = totalBytes - usableBytes
            if leftoverCount > 0 {
                var nextCarry = [UInt8]()
                nextCarry.reserveCapacity(leftoverCount)
                if usableBytes < carry.count {
                    nextCarry.append(contentsOf: carry[usableBytes..<carry.count])
                    nextCarry.append(contentsOf: readBuf[0..<n])
                } else {
                    let startInRead = usableBytes - carry.count
                    nextCarry.append(contentsOf: readBuf[startInRead..<n])
                }
                carry = nextCarry
            } else {
                carry.removeAll(keepingCapacity: true)
            }
        }
    }

    return 0
}

// MARK: - CLI Entry Point

func printUsage() {
    let text = """
    Usage:
      orca-deck-audio-sink --list-devices
      orca-deck-audio-sink --get-defaults
      orca-deck-audio-sink --set-default-input <device-name>
      orca-deck-audio-sink --device <device-name> [--sample-rate <hz>] [--channels <1|2>]
    """
    fputs(text + "\n", stderr)
}

func main() -> Int32 {
    let args = Array(CommandLine.arguments.dropFirst())
    if args.isEmpty || args.contains("--help") || args.contains("-h") {
        printUsage()
        return args.isEmpty ? 2 : 0
    }

    if args.contains("--list-devices") {
        printJSON(listAudioDevices())
        return 0
    }

    if args.contains("--get-defaults") {
        let devices = listAudioDevices()
        let resp = DefaultsResponse(
            defaultInput: summarizeDevice(getDefaultDeviceID(selector: kAudioHardwarePropertyDefaultInputDevice), devices: devices),
            defaultOutput: summarizeDevice(getDefaultDeviceID(selector: kAudioHardwarePropertyDefaultOutputDevice), devices: devices)
        )
        printJSON(resp)
        return 0
    }

    var setDefaultInputName: String?
    var deviceName: String?
    var sampleRate = 48000
    var channels = 1

    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--set-default-input":
            guard i + 1 < args.count else {
                fputs("Missing value for --set-default-input\n", stderr)
                return 2
            }
            setDefaultInputName = args[i + 1]
            i += 2
        case "--device":
            guard i + 1 < args.count else {
                fputs("Missing value for --device\n", stderr)
                return 2
            }
            deviceName = args[i + 1]
            i += 2
        case "--sample-rate":
            guard i + 1 < args.count, let parsed = Int(args[i + 1]) else {
                fputs("Invalid --sample-rate\n", stderr)
                return 2
            }
            sampleRate = parsed
            i += 2
        case "--channels":
            guard i + 1 < args.count, let parsed = Int(args[i + 1]) else {
                fputs("Invalid --channels\n", stderr)
                return 2
            }
            channels = parsed
            i += 2
        default:
            fputs("Unknown argument: \(arg)\n", stderr)
            printUsage()
            return 2
        }
    }

    if let targetIn = setDefaultInputName {
        return setDefaultInputDevice(named: targetIn)
    }

    guard let targetOut = deviceName else {
        fputs("Missing --device <name>\n", stderr)
        printUsage()
        return 2
    }

    return runAudioStream(deviceQuery: targetOut, sampleRate: sampleRate, inputChannels: channels)
}

exit(main())
