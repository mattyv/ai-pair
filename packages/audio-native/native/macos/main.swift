import AudioToolbox
import CoreAudio
import Darwin
import Foundation

// Wire protocol v1: one process owns one exact output, never a fallback route.
private let maxLine = 2_600_000
private let maxWav = 1_948_844
private let maxDevices = 64

private func validWav(_ data: Data) -> Bool {
  guard data.count >= 46, data.count <= maxWav else { return false }
  func word(_ offset: Int, _ count: Int) -> UInt32 {
    var value: UInt32 = 0
    for index in 0..<count { value |= UInt32(data[offset + index]) << (8 * index) }
    return value
  }
  return data.prefix(4) == Data("RIFF".utf8) && data[8..<16] == Data("WAVEfmt ".utf8)
    && data[36..<40] == Data("data".utf8) && word(4, 4) == UInt32(data.count - 8)
    && word(16, 4) == 16 && word(20, 2) == 1 && word(22, 2) == 1
    && word(24, 4) == 24_000 && word(28, 4) == 48_000 && word(32, 2) == 2
    && word(34, 2) == 16 && word(40, 4) == UInt32(data.count - 44)
    && (data.count - 44) % 2 == 0
}
private var eventSequence = 0
private let outputLock = NSLock()

private func event(_ name: String) {
  outputLock.lock()
  defer { outputLock.unlock() }
  let line = "{\"version\":1,\"sequence\":\(eventSequence),\"type\":\"\(name)\"}\n"
  eventSequence += 1
  FileHandle.standardOutput.write(Data(line.utf8))
}

private func propertyString(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector) -> String? {
  var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var result: CFString = "" as CFString
  var size = UInt32(MemoryLayout<CFString>.size)
  guard AudioObjectGetPropertyData(object, &address, 0, nil, &size, &result) == noErr else { return nil }
  return result as String
}

private func outputs() -> ([(String, String, AudioDeviceID)], String?)? {
  var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var size: UInt32 = 0
  let system = AudioObjectID(kAudioObjectSystemObject)
  guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr else { return nil }
  var ids = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
  guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &ids) == noErr else { return nil }
  var defaultAddress = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
  var defaultDevice: AudioDeviceID = 0
  var defaultSize = UInt32(MemoryLayout<AudioDeviceID>.size)
  let gotDefault = AudioObjectGetPropertyData(system, &defaultAddress, 0, nil, &defaultSize, &defaultDevice) == noErr
  var devices: [(String, String, AudioDeviceID)] = []
  var defaultID: String?
  for device in ids {
    var streams = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
    var streamSize: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &streamSize) == noErr, streamSize > 0,
      let uid = propertyString(device, kAudioDevicePropertyDeviceUID), !uid.isEmpty, uid.utf8.count <= 512,
      let label = propertyString(device, kAudioObjectPropertyName), label.utf8.count <= 256 else { continue }
    if gotDefault && device == defaultDevice { defaultID = uid }
    if devices.count < maxDevices { devices.append((uid, label, device)) }
  }
  if let id = defaultID, !devices.contains(where: { $0.0 == id }) { defaultID = nil }
  return (devices, defaultID)
}

private func list() -> Never {
  guard let (devices, defaultID) = outputs() else { exit(1) }
  let entries = devices.map { ["id": $0.0, "label": $0.1] }
  let value: [String: Any] = ["version": 1, "devices": entries, "defaultId": defaultID as Any? ?? NSNull()]
  guard let data = try? JSONSerialization.data(withJSONObject: value), data.count <= 65_535 else { exit(1) }
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data([10]))
  exit(0)
}

// Strict, bounded line framing; the reader stays running while playback is paused.
private func lines(_ receive: (Data) -> Bool) -> Bool {
  var pending = Data()
  var buffer = [UInt8](repeating: 0, count: 4096)
  while true {
    let count = buffer.withUnsafeMutableBytes { bytes in
      Darwin.read(STDIN_FILENO, bytes.baseAddress, bytes.count)
    }
    if count == 0 { return pending.isEmpty }
    if count < 0 {
      if errno == EINTR { continue }
      return false
    }
    for byte in buffer.prefix(count) {
      if byte == 10 {
        if !receive(pending) { return false }
        pending.removeAll(keepingCapacity: true)
      } else {
        if pending.count >= maxLine { return false }
        pending.append(byte)
      }
    }
  }
}

private final class Player {
  private var queue: AudioQueueRef?
  private var selectedUID: String?
  private var sequence = 0
  private var playing = false
  private var paused = false
  private var draining = false
  private var terminal = false
  private let control = DispatchQueue(label: "ai.pair.audio.control")

  private func finish(_ outcome: String) {
    guard !terminal else { return }
    terminal = true
    let current = queue
    queue = nil
    if let current {
      _ = AudioQueueStop(current, true)
      guard AudioQueueDispose(current, true) == noErr else {
        event("failed")
        exit(1)
      }
    }
    event(outcome)
    event("retired")
    exit(outcome == "failed" ? 1 : 0)
  }

  func stop() { control.sync { finish("canceled") } }
  func fail() { control.sync { finish("failed") } }

  func receive(_ data: Data) -> Bool { control.sync { handle(data) } }

  private func bufferConsumed(_ callbackQueue: AudioQueueRef) {
    control.async {
      guard !self.terminal, self.queue == callbackQueue else { return }
      self.draining = true
      if self.playing && !self.paused && AudioQueueStop(callbackQueue, false) != noErr { self.finish("failed") }
    }
  }

  private func handle(_ data: Data) -> Bool {
    guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      let version = json["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version.intValue == 1, version.doubleValue == 1,
      let ordinal = json["sequence"] as? NSNumber, CFGetTypeID(ordinal) != CFBooleanGetTypeID(),
      ordinal.doubleValue == Double(sequence), ordinal.intValue == sequence,
      let type = json["type"] as? String else { finish("failed"); return false }
    sequence += 1
    switch type {
    case "open":
      guard sequence == 1, json.count == 4, let uid = json["id"] as? String,
        let (devices, _) = outputs(), let selected = devices.first(where: { $0.0 == uid }) else { finish("failed"); return false }
      selectedUID = uid
      var format = AudioStreamBasicDescription(mSampleRate: 24_000, mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked,
        mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2, mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
      var created: AudioQueueRef?
      let context = Unmanaged.passUnretained(self).toOpaque()
      guard AudioQueueNewOutput(&format, { context, queue, _ in
        guard let context else { return }
        let player = Unmanaged<Player>.fromOpaque(context).takeUnretainedValue()
        player.bufferConsumed(queue)
      }, context, nil, nil, 0, &created) == noErr, let created else { finish("failed"); return false }
      queue = created
      var device = uid as CFString
      guard AudioQueueSetProperty(created, kAudioQueueProperty_CurrentDevice, &device, UInt32(MemoryLayout<CFString>.size)) == noErr else { finish("failed"); return false }
      var aliveAddress = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsAlive, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      guard AudioObjectAddPropertyListener(selected.2, &aliveAddress, { device, _, _, context in
        guard let context else { return noErr }
        let player = Unmanaged<Player>.fromOpaque(context).takeUnretainedValue()
        player.control.async {
          guard !player.terminal else { return }
          var alive: UInt32 = 0
          var size = UInt32(MemoryLayout<UInt32>.size)
          var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceIsAlive, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
          let status = AudioObjectGetPropertyData(device, &address, 0, nil, &size, &alive)
          if status != noErr || alive == 0 { player.finish("failed") }
        }
        return noErr
      }, context) == noErr else { finish("failed"); return false }
      guard AudioQueueAddPropertyListener(created, kAudioQueueProperty_CurrentDevice, { context, queue, _ in
        guard let context else { return }
        let player = Unmanaged<Player>.fromOpaque(context).takeUnretainedValue()
        player.control.async {
          guard !player.terminal, player.queue == queue else { return }
          var uid: CFString = "" as CFString
          var size = UInt32(MemoryLayout<CFString>.size)
          let status = AudioQueueGetProperty(queue, kAudioQueueProperty_CurrentDevice, &uid, &size)
          if status != noErr || (uid as String) != player.selectedUID { player.finish("failed") }
        }
      }, context) == noErr else { finish("failed"); return false }
      guard AudioQueueAddPropertyListener(created, kAudioQueueProperty_IsRunning, { context, queue, _ in
        guard let context else { return }
        let player = Unmanaged<Player>.fromOpaque(context).takeUnretainedValue()
        player.control.async {
          guard !player.terminal, player.queue == queue else { return }
          var running: UInt32 = 1
          var size = UInt32(MemoryLayout<UInt32>.size)
          let status = AudioQueueGetProperty(queue, kAudioQueueProperty_IsRunning, &running, &size)
          if status != noErr { player.finish("failed"); return }
          if running == 0 && player.playing && player.draining && !player.paused { player.finish("ended") }
        }
      }, context) == noErr else { finish("failed"); return false }
      event("ready")
    case "play":
      guard sequence == 2, json.count == 4, let encoded = json["wav"] as? String,
        encoded.utf8.count <= 2_598_460, let wav = Data(base64Encoded: encoded), validWav(wav),
        let queue else { finish("failed"); return false }
      let pcm = wav.dropFirst(44)
      guard !pcm.isEmpty else { finish("failed"); return false }
      var buffer: AudioQueueBufferRef?
      guard AudioQueueAllocateBuffer(queue, UInt32(pcm.count), &buffer) == noErr, let buffer else { finish("failed"); return false }
      pcm.withUnsafeBytes { bytes in if let base = bytes.baseAddress { buffer.pointee.mAudioData.copyMemory(from: base, byteCount: pcm.count) } }
      buffer.pointee.mAudioDataByteSize = UInt32(pcm.count)
      guard AudioQueueEnqueueBuffer(queue, buffer, 0, nil) == noErr, AudioQueueStart(queue, nil) == noErr else { finish("failed"); return false }
      event("started")
      playing = true
      let shouldDrain = draining && !paused
      if shouldDrain && AudioQueueStop(queue, false) != noErr { finish("failed"); return false }
    case "pause":
      guard json.count == 3, let queue else { finish("failed"); return false }
      let validPause = playing && !paused && !terminal
      if validPause { paused = true }
      guard validPause, AudioQueuePause(queue) == noErr else { finish("failed"); return false }
      event("paused")
    case "resume":
      guard json.count == 3, let queue else { finish("failed"); return false }
      let validResume = playing && paused && !terminal
      guard validResume, AudioQueueStart(queue, nil) == noErr else { finish("failed"); return false }
      paused = false
      let shouldDrain = draining
      event("resumed")
      if shouldDrain && AudioQueueStop(queue, false) != noErr { finish("failed"); return false }
    case "stop":
      guard json.count == 3 else { finish("failed"); return false }
      finish("canceled")
    default:
      finish("failed")
      return false
    }
    return true
  }
}

// Combines a bounded snapshot without assuming that missing controls mean silence.
private func muteDecision(masterMute: UInt32?, masterVolume: Float32?, failed: Bool,
  channelCount: Int?, channels: [(mute: UInt32?, volume: Float32?)]) -> Bool? {
  if masterMute != nil && masterMute != 0 { return true }
  if let masterVolume, masterVolume.isFinite && masterVolume <= 0 { return true }
  guard !failed, let count = channelCount, count >= 0, count <= 32, count == channels.count else { return nil }
  var foundChannel = false
  var audibleChannel = false
  var missingChannel = false
  var unknownChannel = false
  for channel in channels {
    if channel.mute != nil || channel.volume != nil {
      foundChannel = true
      if channel.mute == nil || channel.mute == 0 {
        if let volume = channel.volume, !volume.isFinite { unknownChannel = true }
        else if channel.volume.map({ $0 > 0 }) ?? true { audibleChannel = true }
      }
    } else {
      missingChannel = true
    }
  }
  if foundChannel {
    if missingChannel || unknownChannel { return nil }
    if !audibleChannel { return true }
    if let masterVolume, !masterVolume.isFinite { return nil }
    return false
  }
  if let masterVolume, !masterVolume.isFinite { return nil }
  if masterMute != nil || masterVolume != nil { return false }
  return nil
}

#if MUTE_TEST
private func testMuteDecisions() -> Never {
  typealias Channel = (mute: UInt32?, volume: Float32?)
  let tests: [(UInt32?, Float32?, Bool, Int?, [Channel], Bool?)] = [
    (1, nil, true, nil, [], true),
    (nil, 0, true, nil, [], true),
    (0, 1, false, 2, [(0, 0), (0, 1)], false),
    (nil, nil, false, 2, [(1, nil), (0, 0)], true),
    (nil, nil, false, 2, [(0, 0), (nil, nil)], nil),
    (0, 1, false, 2, [(nil, nil), (nil, nil)], false),
    (nil, nil, false, 0, [], nil),
    (0, 1, true, 1, [(0, 1)], nil),
    (0, 1, false, nil, [], nil),
    (0, 1, false, 33, [], nil),
    (0, 1, false, 2, [(0, 0)], nil),
    (0, .nan, false, 1, [(0, 1)], nil),
    (0, 1, false, 1, [(0, .nan)], nil),
    (0, 1, false, 1, [(1, .nan)], true),
    (1, .nan, false, 1, [(0, 1)], true),
    (0, .infinity, false, 1, [(0, 1)], nil),
  ]
  for (index, test) in tests.enumerated() {
    guard muteDecision(masterMute: test.0, masterVolume: test.1, failed: test.2,
      channelCount: test.3, channels: test.4) == test.5 else {
      fputs("mute decision case \(index) failed\n", stderr)
      exit(1)
    }
  }
  print("mute decisions passed")
  exit(0)
}
#endif

// A monitor owns only CoreAudio property listeners; it never opens an audio stream.
private final class OutputMonitor {
  private let control = DispatchQueue(label: "ai.pair.audio.monitor")
  private var sequence = 0
  private var opened = false
  private var terminal = false
  private var selectedUID: String?
  private var generation = 0
  private var deviceListeners: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []
  private var systemListeners: [(AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []
  private var lastState: Bool??

  private func emitState(_ muted: Bool?) {
    if let lastState, lastState == muted { return }
    lastState = .some(muted)
    outputLock.lock()
    defer { outputLock.unlock() }
    let value = muted.map { $0 ? "true" : "false" } ?? "null"
    let line = "{\"version\":1,\"sequence\":\(eventSequence),\"type\":\"state\",\"muted\":\(value)}\n"
    eventSequence += 1
    FileHandle.standardOutput.write(Data(line.utf8))
  }

  private func removeDeviceListeners() -> Bool {
    generation += 1
    var remaining: [(AudioObjectID, AudioObjectPropertyAddress, AudioObjectPropertyListenerBlock)] = []
    for (device, var address, block) in deviceListeners {
      if AudioObjectRemovePropertyListenerBlock(device, &address, control, block) != noErr { remaining.append((device, address, block)) }
    }
    deviceListeners = remaining
    return remaining.isEmpty
  }

  private func finish(_ failed: Bool) {
    guard !terminal else { return }
    terminal = true
    var success = removeDeviceListeners()
    for (var address, block) in systemListeners {
      if AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address, control, block) != noErr { success = false }
    }
    systemListeners.removeAll()
    if failed || !success { event("failed") }
    if success { event("retired") }
    exit(failed || !success ? 1 : 0)
  }

  // Unknown channel layouts and failed reads cannot establish an audible route.
  private func channelCount(_ device: AudioDeviceID) -> Int? {
    var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size) == noErr,
      size >= MemoryLayout<AudioBufferList>.size, size <= 65_536 else { return nil }
    let storage = UnsafeMutableRawPointer.allocate(byteCount: Int(size), alignment: MemoryLayout<AudioBufferList>.alignment)
    defer { storage.deallocate() }
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, storage) == noErr else { return nil }
    let list = storage.assumingMemoryBound(to: AudioBufferList.self)
    let buffers = UnsafeMutableAudioBufferListPointer(list)
    guard let offset = MemoryLayout<AudioBufferList>.offset(of: \.mBuffers),
      Int(size) >= offset, buffers.count <= (Int(size) - offset) / MemoryLayout<AudioBuffer>.stride else { return nil }
    return buffers.reduce(0) { $0 + Int($1.mNumberChannels) }
  }

  private func read<T>(_ device: AudioDeviceID, _ selector: AudioObjectPropertySelector, _ element: AudioObjectPropertyElement, _ initial: T, _ failed: inout Bool) -> T? {
    var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioDevicePropertyScopeOutput, mElement: element)
    guard AudioObjectHasProperty(device, &address) else { return nil }
    var value = initial
    var size = UInt32(MemoryLayout<T>.size)
    guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr else { failed = true; return nil }
    return value
  }

  private func snapshot(_ device: AudioDeviceID) -> Bool? {
    var failed = false
    let masterMute = read(device, kAudioDevicePropertyMute, 0, 0 as UInt32, &failed)
    let masterVolume = read(device, kAudioDevicePropertyVolumeScalar, 0, 0 as Float32, &failed)
    let count = channelCount(device)
    var channels: [(mute: UInt32?, volume: Float32?)] = []
    if let count, count > 0, count <= 32 {
      for channel in 1...count {
        let element = AudioObjectPropertyElement(channel)
        let mute = read(device, kAudioDevicePropertyMute, element, 0 as UInt32, &failed)
        let volume = read(device, kAudioDevicePropertyVolumeScalar, element, 0 as Float32, &failed)
        channels.append((mute, volume))
      }
    }
    return muteDecision(masterMute: masterMute, masterVolume: masterVolume, failed: failed,
      channelCount: count, channels: channels)
  }

  private func bind() {
    guard !terminal, removeDeviceListeners() else { finish(true); return }
    guard let (devices, defaultID) = outputs(), let uid = selectedUID ?? defaultID,
      let device = devices.first(where: { $0.0 == uid })?.2 else { emitState(nil); return }
    let currentGeneration = generation
    var layoutAddress = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreamConfiguration, mScope: kAudioDevicePropertyScopeOutput, mElement: kAudioObjectPropertyElementMain)
    let layoutBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
      guard let self, !self.terminal, self.generation == currentGeneration else { return }
      self.bind()
    }
    guard AudioObjectAddPropertyListenerBlock(device, &layoutAddress, control, layoutBlock) == noErr else { finish(true); return }
    deviceListeners.append((device, layoutAddress, layoutBlock))
    for selector in [kAudioDevicePropertyMute, kAudioDevicePropertyVolumeScalar] {
      for element in 0...32 {
        var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioDevicePropertyScopeOutput, mElement: AudioObjectPropertyElement(element))
        guard AudioObjectHasProperty(device, &address) else { continue }
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
          guard let self, !self.terminal, self.generation == currentGeneration else { return }
          self.emitState(self.snapshot(device))
        }
        guard AudioObjectAddPropertyListenerBlock(device, &address, control, block) == noErr else { finish(true); return }
        deviceListeners.append((device, address, block))
      }
    }
    emitState(snapshot(device))
  }

  private func start() -> Bool {
    let system = AudioObjectID(kAudioObjectSystemObject)
    let selectors = selectedUID == nil
      ? [kAudioHardwarePropertyDevices, kAudioHardwarePropertyDefaultOutputDevice]
      : [kAudioHardwarePropertyDevices]
    for selector in selectors {
      var address = AudioObjectPropertyAddress(mSelector: selector, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
      let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in self?.bind() }
      guard AudioObjectAddPropertyListenerBlock(system, &address, control, block) == noErr else { return false }
      systemListeners.append((address, block))
    }
    bind()
    return true
  }

  func receive(_ data: Data) -> Bool {
    control.sync {
      guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let version = json["version"] as? NSNumber, CFGetTypeID(version) != CFBooleanGetTypeID(), version.doubleValue == 1,
        let ordinal = json["sequence"] as? NSNumber, CFGetTypeID(ordinal) != CFBooleanGetTypeID(), ordinal.doubleValue == Double(sequence),
        let type = json["type"] as? String else { finish(true); return false }
      sequence += 1
      if !opened {
        guard type == "monitor", json.count == 4, let id = json["id"],
          id is NSNull || (id is String && !(id as? String ?? "").isEmpty && (id as? String ?? "").utf8.count <= 512) else { finish(true); return false }
        selectedUID = id as? String
        opened = true
        guard start() else { finish(true); return false }
      } else {
        guard type == "stop", json.count == 3 else { finish(true); return false }
        finish(false)
      }
      return true
    }
  }

  func end(_ valid: Bool) { control.sync { finish(!valid || !opened) } }
}

#if MUTE_TEST
if CommandLine.arguments == [CommandLine.arguments[0], "--test-mute-decisions"] { testMuteDecisions() }
#endif
if CommandLine.arguments == [CommandLine.arguments[0], "--list"] { list() }
if CommandLine.arguments == [CommandLine.arguments[0], "--monitor"] {
  let monitor = OutputMonitor()
  monitor.end(lines({ monitor.receive($0) }))
}
if CommandLine.arguments == [CommandLine.arguments[0], "--play"] {
  let player = Player()
  if lines({ player.receive($0) }) { player.stop() } else { player.fail() }
}
exit(1)
