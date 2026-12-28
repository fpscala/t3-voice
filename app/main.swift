// T3 Voice: a small floating window with one button. Talks to the chat that is open in T3 Code.
// This file owns the microphone, the speaker and the window; backend.mjs does the rest.
import AppKit
import AVFoundation
import Carbon
import CoreAudio
import SwiftUI

let logURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/T3Voice.log")
let logQueue = DispatchQueue(label: "log")
func note(_ s: String) {
    let line = "\(ISO8601DateFormatter().string(from: Date())) \(s.prefix(300))\n"
    logQueue.async {
        if let h = try? FileHandle(forWritingTo: logURL) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); try? h.close() }
        else { try? line.write(to: logURL, atomically: true, encoding: .utf8) }
    }
}

/// Helpers for reading the current macOS default audio input/output devices.
func defaultAudioDevice(_ sel: AudioObjectPropertySelector) -> AudioDeviceID {
    var a = AudioObjectPropertyAddress(mSelector: sel, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var d = AudioDeviceID(0), n = UInt32(MemoryLayout<AudioDeviceID>.size)
    AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &a, 0, nil, &n, &d); return d
}
func audioDeviceName(_ d: AudioDeviceID) -> String {
    var a = AudioObjectPropertyAddress(mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var s: Unmanaged<CFString>?, n = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
    guard AudioObjectGetPropertyData(d, &a, 0, nil, &n, &s) == noErr, let s else { return "" }
    return s.takeRetainedValue() as String
}
func defaultInputName() -> String { audioDeviceName(defaultAudioDevice(kAudioHardwarePropertyDefaultInputDevice)) }

/// True when sound goes to a Bluetooth headset that is also the microphone (AirPods): no echo to cancel there.
func onHeadset() -> Bool {
    func bluetooth(_ d: AudioDeviceID) -> Bool {
        var a = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyTransportType, mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
        var t = UInt32(0), n = UInt32(4); AudioObjectGetPropertyData(d, &a, 0, nil, &n, &t)
        return t == kAudioDeviceTransportTypeBluetooth || t == kAudioDeviceTransportTypeBluetoothLE
    }
    let i = defaultAudioDevice(kAudioHardwarePropertyDefaultInputDevice), o = defaultAudioDevice(kAudioHardwarePropertyDefaultOutputDevice)
    return bluetooth(o) && bluetooth(i) && audioDeviceName(i) == audioDeviceName(o)
}

// MARK: - audio in and out (one engine, so echo cancellation knows what we play)

final class Audio: NSObject, AVAudioPlayerDelegate {
    var onChunk: ((Data, Float) -> Void)?      // s16le 16 kHz mono, peak level (audio thread)
    var onPlayed: ((Int) -> Void)?
    var onProblem: ((String) -> Void)?
    var onEcho: ((Bool) -> Void)?
    var onHeadsetChange: ((Bool) -> Void)?
    var onMicNameChange: ((String) -> Void)?
    private var engine: AVAudioEngine?
    private var player = AVAudioPlayerNode()
    private var standalonePlayer: AVAudioPlayer?
    private var standaloneId: Int?
    private var observer: NSObjectProtocol?
    private var watchdog: Timer?
    private var wanted = false
    // Voice processing on macOS 26+ fails with CoreAudio -10875 on built-in/USB mics and poisons the output unit;
    // keep it off by default (backend.mjs gates mic input during playback when !echoSafe).
    private var voiceProcessingWorks = ProcessInfo.processInfo.environment["T3V_VP"] == "1"
    private var useVoiceProcessing: Bool { voiceProcessingWorks && !headset }
    private var headset = false
    private let lock = NSLock()
    private var lastSound = Date()

    func start() throws {
        wanted = true
        voiceProcessingWorks = ProcessInfo.processInfo.environment["T3V_VP"] == "1"
        headset = onHeadset()
        do { try open() } catch {
            guard useVoiceProcessing else { close(); throw error }
            note("voice processing failed: \(error.localizedDescription)"); voiceProcessingWorks = false
            close(); Thread.sleep(forTimeInterval: 0.25); try open()
        }
        watchdog?.invalidate()
        watchdog = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.check() }
    }

    func stop() { wanted = false; watchdog?.invalidate(); watchdog = nil; close() }

    private func touch() { lock.lock(); lastSound = Date(); lock.unlock() }

    private func open() throws {
        headset = onHeadset()
        let mic = defaultInputName()
        let e = AVAudioEngine()
        try listen(on: e)
        player = AVAudioPlayerNode()
        e.attach(player)
        e.connect(player, to: e.mainMixerNode, format: AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1))
        engine = e; touch()
        e.prepare(); try e.start()
        observer = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: e, queue: .main) { [weak self] _ in
            guard let self, self.wanted else { return }
            note("audio device changed"); self.reopen()
        }
        onEcho?(useVoiceProcessing || headset)
        onHeadsetChange?(headset)
        onMicNameChange?(mic)
        note("audio open: mic \"\(mic)\", echo cancellation \(useVoiceProcessing), headset \(headset)")
    }

    private func listen(on e: AVAudioEngine) throws {
        let input = e.inputNode
        if useVoiceProcessing {
            try input.setVoiceProcessingEnabled(true)
            if #available(macOS 14.0, *) {
                input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            }
        }
        let hw = input.outputFormat(forBus: 0)
        guard hw.sampleRate > 0, hw.channelCount > 0 else {
            throw NSError(domain: "audio", code: 1, userInfo: [NSLocalizedDescriptionKey: "Mikrofon topilmadi"])
        }
        // Voice processing can expose many channels; the clean voice is channel 0.
        let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: hw.sampleRate, channels: 1, interleaved: false)!
        let out16 = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
        guard let conv = AVAudioConverter(from: mono, to: out16) else {
            throw NSError(domain: "audio", code: 2, userInfo: [NSLocalizedDescriptionKey: "Ovoz formati mos kelmadi"])
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: hw) { [weak self] buf, _ in
            guard let self, let src = buf.floatChannelData, buf.frameLength > 0,
                  let one = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: buf.frameLength),
                  let out = AVAudioPCMBuffer(pcmFormat: out16, frameCapacity: AVAudioFrameCount(Double(buf.frameLength) * 16000 / hw.sampleRate) + 64)
            else { return }
            one.frameLength = buf.frameLength
            let step = buf.stride, n = Int(buf.frameLength), dst = one.floatChannelData![0]
            var peak: Float = 0
            for i in 0..<n { let v = src[0][i * step]; dst[i] = v; peak = max(peak, abs(v)) }
            if peak > 0 { self.touch() }                 // exact zeros mean a dead or blocked microphone
            var given = false
            conv.convert(to: out, error: nil) { _, st in
                if given { st.pointee = .noDataNow; return nil }
                given = true; st.pointee = .haveData; return one
            }
            if out.frameLength > 0 { self.onChunk?(Data(bytes: out.int16ChannelData![0], count: Int(out.frameLength) * 2), peak) }
        }
    }

    private func close() {
        if let o = observer { NotificationCenter.default.removeObserver(o) }; observer = nil
        if let e = engine { player.stop(); e.inputNode.removeTap(onBus: 0); e.stop(); e.reset() }
        engine = nil
    }

    private func reopen() {
        close()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            guard let self, self.wanted, self.engine == nil else { return }
            do { try self.open() } catch { note("reopen failed: \(error.localizedDescription)"); self.onProblem?("Mikrofon ochilmadi: \(error.localizedDescription)") }
        }
    }

    private func check() {
        lock.lock(); let quiet = Date().timeIntervalSince(lastSound); lock.unlock()
        guard wanted, quiet > 3 else { return }
        note("no sound for \(Int(quiet)) s"); touch()
        if useVoiceProcessing { voiceProcessingWorks = false } else { onProblem?("Mikrofondan ovoz kelmayapti") }
        reopen()
    }

    func play(_ path: String, id: Int) {
        let url = URL(fileURLWithPath: path)
        if let e = engine, e.isRunning {
            guard let f = try? AVAudioFile(forReading: url) else {
                note("cannot play \(id)"); onPlayed?(id); return
            }
            if f.processingFormat != player.outputFormat(forBus: 0) { e.connect(player, to: e.mainMixerNode, format: f.processingFormat) }
            player.scheduleFile(f, at: nil, completionCallbackType: .dataPlayedBack) { [weak self] _ in DispatchQueue.main.async { self?.onPlayed?(id) } }
            player.play()
            return
        }
        // Standalone read-aloud when the mic is off: play directly without opening the microphone or AirPods HFP.
        standalonePlayer?.stop(); standalonePlayer = nil; standaloneId = nil
        do {
            let p = try AVAudioPlayer(contentsOf: url)
            p.delegate = self
            standalonePlayer = p; standaloneId = id
            if !p.play() {
                standalonePlayer = nil; standaloneId = nil
                note("cannot play standalone \(id)"); onPlayed?(id)
            }
        } catch {
            note("cannot play standalone \(id): \(error.localizedDescription)"); onPlayed?(id)
        }
    }
    func stopPlay() {
        player.stop()
        standalonePlayer?.stop(); standalonePlayer = nil; standaloneId = nil
    }
    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let finishedId = standaloneId
        standalonePlayer = nil; standaloneId = nil
        if let finishedId { DispatchQueue.main.async { self.onPlayed?(finishedId) } }
    }
}

// MARK: - model

final class Model: ObservableObject {
    @Published var state = "idle"
    @Published var active = false
    @Published var chat: String?
    @Published var said = ""
    @Published var reply = ""
    @Published var problem = ""
    @Published var needsMicSettings = false
    @Published var level: Float = 0
    @Published var ready = false
    @Published var frontendConnected = false
    @Published var airpods = false
    @Published var micName = ""
    @Published private(set) var paused = false          // mic off and nothing read aloud
    @Published private(set) var micOff = false          // only the mic is off
    @Published var voice = UserDefaults.standard.string(forKey: "voice") ?? "m1" {      // f1 = woman, m1 = man
        didSet { UserDefaults.standard.set(voice, forKey: "voice"); tell(["t": "voice", "v": voice]) }
    }
    var onFrontendChange: ((Bool) -> Void)?
    var onShowPanel: (() -> Void)?
    var onUiChange: (() -> Void)?
    private var feed = ProcessInfo.processInfo.environment["T3V_FEED"].map { (try? Data(contentsOf: URL(fileURLWithPath: $0))) ?? Data() }  // tests: raw s16le 16 kHz instead of the microphone
    private let muteLock = NSLock()
    private var silent = false
    private var muteObserver: NSObjectProtocol?
    private var headsetReady = false                    // the system reports AirPods mute presses to us
    private let audio = Audio()
    private let memory = DispatchSource.makeMemoryPressureSource(eventMask: [.normal, .warning, .critical], queue: .main)
    private var proc: Process?
    private var pipeIn: FileHandle?
    private let writeQueue = DispatchQueue(label: "backend.stdin")
    private var buffer = Data()

    init() {
        memory.setEventHandler { [weak self] in
            guard let self else { return }
            self.tell(["t": "pressure", "v": !self.memory.data.contains(.normal)])
        }
        memory.resume()
        audio.onChunk = { [weak self] d, peak in
            guard let self else { return }
            var d = d
            self.muteLock.lock(); let silent = self.silent; self.muteLock.unlock()
            if self.feed != nil { let n = min(d.count, self.feed!.count); d = Data(self.feed!.prefix(n)) + Data(count: d.count - n); self.feed!.removeFirst(n) }
            if silent { return }
            var length = UInt32(d.count).bigEndian
            var packet = Data([0])
            withUnsafeBytes(of: &length) { packet.append(contentsOf: $0) }
            packet.append(d)
            self.write(packet)
            DispatchQueue.main.async { self.level = max(peak, self.level * 0.8) }
        }
        audio.onPlayed = { [weak self] id in self?.tell(["t": "played", "id": id]) }
        audio.onProblem = { [weak self] s in self?.problem = s; self?.syncUi() }
        audio.onEcho = { [weak self] v in self?.tell(["t": "echoSafe", "v": v]) }
        audio.onHeadsetChange = { [weak self] v in DispatchQueue.main.async { self?.airpods = v; self?.syncUi() } }
        audio.onMicNameChange = { [weak self] name in DispatchQueue.main.async { self?.micName = name; self?.onUiChange?() } }
        launchBackend()
    }

    private func launchBackend() {
        let info = Bundle.main.infoDictionary ?? [:], env = ProcessInfo.processInfo.environment
        let dir = info["T3VDir"] as? String ?? env["T3V_DIR"] ?? ""
        let p = Process(), i = Pipe(), o = Pipe(), er = Pipe()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "--no-warnings", "backend.mjs"]
        p.currentDirectoryURL = URL(fileURLWithPath: dir)
        p.environment = env.merging(["PATH": (info["T3VPath"] as? String ?? "") + ":/opt/homebrew/bin:/usr/bin:/bin"]) { $1 }
        p.standardInput = i; p.standardOutput = o; p.standardError = er
        o.fileHandleForReading.readabilityHandler = { [weak self] h in let d = h.availableData; if d.isEmpty { h.readabilityHandler = nil } else { DispatchQueue.main.async { self?.receive(d) } } }
        er.fileHandleForReading.readabilityHandler = { h in let d = h.availableData; if d.isEmpty { h.readabilityHandler = nil } else if env["T3V_LOG_TEXT"] == "1" { note("backend: " + String(decoding: d, as: UTF8.self)) } }
        p.terminationHandler = { [weak self] p in DispatchQueue.main.async {
            guard let self else { return }
            note("backend exited \(p.terminationStatus)")
            self.ready = false; self.buffer = Data(); self.finish()
            self.problem = "Ichki xizmat to‘xtadi, qayta ishga tushyapti…"
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) { self.launchBackend() }
        } }
        do { try p.run(); proc = p; pipeIn = i.fileHandleForWriting } catch { problem = "Ichki xizmat ishga tushmadi: \(error.localizedDescription)" }
    }

    private func tell(_ m: [String: Any]) {
        guard let d = try? JSONSerialization.data(withJSONObject: m) else { return }
        write(d + Data([10]))
    }

    private func write(_ data: Data) {
        writeQueue.async { [weak self] in try? self?.pipeIn?.write(contentsOf: data) }
    }

    func syncUi() {
        tell([
            "t": "ui",
            "active": active,
            "micOff": micOff,
            "paused": paused,
            "airpods": airpods,
            "needsMicSettings": needsMicSettings,
            "problem": problem,
        ])
        onUiChange?()
    }

    private func handleCmd(_ m: [String: Any]) {
        guard let action = m["action"] as? String else { return }
        switch action {
        case "start": start()
        case "stop": stop()
        case "toggle": toggle()
        case "toggleMic": toggleMic()
        case "togglePause": togglePause()
        case "interrupt": interrupt()
        case "setVoice":
            if let v = m["v"] as? String, (v == "f1" || v == "m1"), voice != v { voice = v }
        case "openMicSettings":
            NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")!)
        case "showPanel":
            onShowPanel?()
        default: break
        }
    }

    private func receive(_ d: Data) {
        buffer.append(d)
        while let nl = buffer.firstIndex(of: 10) {
            let line = Data(buffer[buffer.startIndex..<nl]); buffer = Data(buffer[(nl + 1)...])
            guard let m = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any], let t = m["t"] as? String else { continue }
            if ProcessInfo.processInfo.environment["T3V_LOG_TEXT"] == "1" || t == "metric" {
                note(String(decoding: line, as: UTF8.self))
            }
            let text = m["text"] as? String ?? ""
            switch t {
            case "ready": ready = true; problem = ""; tell(["t": "voice", "v": voice]); syncUi(); if CommandLine.arguments.contains("--start") { start() }
            case "state": state = m["s"] as? String ?? state; onUiChange?()
            case "target": chat = m["title"] as? String
            case "partial":
                if text.isEmpty { said = m["confirmed"] as? String ?? "" }
                else if active && !micOff && !paused { said = text }
            case "user": said = text; reply = ""; problem = ""
            case "agent": reply = text
            case "play": audio.play(m["file"] as? String ?? "", id: m["id"] as? Int ?? 0)
            case "stopPlay": audio.stopPlay()
            case "error": problem = text
            case "ended": finish(); if m["reason"] as? String == "idle" { problem = "Uzoq jimlikdan keyin suhbat tugadi"; syncUi() }
            case "frontend":
                let connected = m["connected"] as? Bool ?? false
                frontendConnected = connected
                onFrontendChange?(connected)
                onUiChange?()
            case "cmd": handleCmd(m)
            default: break
            }
        }
    }

    func toggle() { active ? stop() : start() }
    private func gate() { muteLock.lock(); silent = paused || micOff; muteLock.unlock() }
    private func setPaused(_ v: Bool) { paused = v; gate(); tell(["t": "pause", "v": v]); syncUi() }
    private func setMicOff(_ v: Bool) { micOff = v; if v { level = 0 }; gate(); tell(["t": "mic", "v": !v]); syncUi() }   // a sentence said before this is still sent
    func toggleMic() {
        guard active else { start(); return }
        let v = !micOff
        NSSound(named: v ? "Bottle" : "Tink")?.play()
        if !systemMute(v) { setMicOff(v); note("mic off \(v)") }      // otherwise headsetMute gets the change, same as an AirPods press
    }
    /// Mutes through the system, so a headset that reports mute presses (and the macOS mute indicator) stays in step.
    private func listenToHeadset(_ on: Bool) {
        guard #available(macOS 14, *) else { return }
        if let o = muteObserver { NotificationCenter.default.removeObserver(o); muteObserver = nil }
        do {
            try AVAudioApplication.shared.setInputMuteStateChangeHandler(on ? { [weak self] v in self?.headsetMute(v) ?? false } : nil)
            headsetReady = on
        } catch { headsetReady = false; note("headset mute unavailable: \(error.localizedDescription)") }
        // must come after AVAudioApplication.shared is first used, otherwise macOS does not notice the observer
        if on { muteObserver = NotificationCenter.default.addObserver(forName: AVAudioApplication.inputMuteStateChangeNotification, object: nil, queue: .main) { _ in } }
    }
    /// While the AirPods microphone is open macOS treats it as a phone call, and a press on the stem arrives as "hang up".
    /// No API reports that, but the Bluetooth service writes it to the system log, so it is read from there (needs an admin user).
    private var presses: Process?, lastPress = Date.distantPast
    private func listenToPresses(_ on: Bool) {
        presses?.terminationHandler = nil; try? (presses?.standardInput as? Pipe)?.fileHandleForWriting.close(); presses = nil
        guard on else { return }
        let p = Process(), i = Pipe(), o = Pipe()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")       // the shell stops the log reader when our end of stdin closes, even if we crash
        p.arguments = ["-c", "/usr/bin/log stream --style compact --predicate \"$1\" </dev/null & read -r _; kill $!", "sh",
                       ProcessInfo.processInfo.environment["T3V_PRESS"] ?? "process == \"bluetoothd\" AND eventMessage CONTAINS \"Received call hangup event\""]   // T3V_PRESS: tests
        p.standardInput = i; p.standardOutput = o; p.standardError = FileHandle.nullDevice
        o.fileHandleForReading.readabilityHandler = { [weak self] h in
            let d = h.availableData; if d.isEmpty { h.readabilityHandler = nil; return }
            guard String(decoding: d, as: UTF8.self).split(separator: "\n").contains(where: { $0.hasPrefix("20") }) else { return }   // log lines start with the date, the header does not
            DispatchQueue.main.async { self?.pressed() }
        }
        do { try p.run(); presses = p } catch { note("cannot watch AirPods presses: \(error.localizedDescription)") }
    }
    private func pressed() {
        guard active, onHeadset(), Date().timeIntervalSince(lastPress) > 0.4 else { return }
        lastPress = Date(); note("AirPods press"); toggleMic()
    }
    private func systemMute(_ v: Bool) -> Bool {
        guard #available(macOS 14, *), headsetReady else { return false }
        do { try AVAudioApplication.shared.setInputMuted(v); return true } catch { note("system mute failed: \(error.localizedDescription)"); return false }
    }
    private func headsetMute(_ v: Bool) -> Bool {               // any thread
        if v { muteLock.lock(); silent = true; muteLock.unlock() }
        DispatchQueue.main.async { if self.active, self.micOff != v { self.setMicOff(v); note("mic off \(v)") } else { self.gate() } }
        return true
    }
    func togglePause() {
        guard active else { start(); return }
        setPaused(!paused); NSSound(named: paused ? "Bottle" : "Tink")?.play()
        note("paused \(paused)")
    }
    func interrupt() { tell(["t": "interrupt"]) }

    func start() {
        guard !active, ready else { return }
        problem = ""; needsMicSettings = false
        AVCaptureDevice.requestAccess(for: .audio) { ok in DispatchQueue.main.async {
            guard ok else { self.needsMicSettings = true; self.problem = "Mikrofonga ruxsat berilmagan"; self.syncUi(); note("mic denied"); return }
            self.listenToHeadset(true)                          // before the microphone opens
            do { try self.audio.start() } catch { self.listenToHeadset(false); self.audio.stop(); self.problem = "Mikrofon ochilmadi: \(error.localizedDescription)"; self.syncUi(); note(self.problem); return }
            _ = self.systemMute(false)
            self.active = true; self.setPaused(false); self.setMicOff(false); self.listenToPresses(true); self.said = ""; self.reply = ""
            self.tell(["t": "start"]); NSSound(named: "Tink")?.play()
        } }
    }
    func stop() { tell(["t": "stop"]); finish() }
    private func finish() { if active { _ = systemMute(false); listenToHeadset(false); listenToPresses(false); audio.stop(); NSSound(named: "Pop")?.play() }; active = false; airpods = false; state = "idle"; level = 0; syncUi() }
    func quit() { proc?.terminationHandler = nil; proc?.terminate(); listenToPresses(false) }
}

// MARK: - window

struct Panel: View {
    @ObservedObject var m: Model
    private var label: String {
        if m.active && m.paused { return "To‘xtatib turilibdi" }
        switch m.state {
        case "listening" where m.micOff: return "Mikrofon o‘chiq"
        case "listening": return "Tinglayapman, gapiring"
        case "hearing": return "Eshityapman…"
        case "transcribing": return "Matnga aylantiryapman…"
        case "thinking": return "Agent ishlayapti…"
        case "speaking": return "Javob beryapti"
        default: return m.ready ? "Tayyor" : "Yuklanmoqda…"
        }
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                Text(m.chat ?? "T3’da chat ochilmagan").font(.system(size: 13, weight: .semibold)).lineLimit(1)
                Text(label).font(.system(size: 12)).foregroundStyle(.secondary)
            }
            if m.active {
                GeometryReader { g in
                    ZStack(alignment: .leading) {
                        Capsule().fill(.quaternary)
                        Capsule().fill(Color.green).frame(width: g.size.width * CGFloat(min(1, sqrt(m.level) * 1.4)))
                    }
                }.frame(height: 5)
            }
            if !m.said.isEmpty { Text("Siz: " + m.said).font(.system(size: 12)).lineLimit(3) }
            if !m.reply.isEmpty { Text(m.reply).font(.system(size: 12)).foregroundStyle(.secondary).lineLimit(5) }
            if !m.problem.isEmpty { Text(m.problem).font(.system(size: 12)).foregroundStyle(.red).lineLimit(3) }
            if m.needsMicSettings {
                Button("Mikrofon ruxsatini ochish") { NSWorkspace.shared.open(URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")!) }
            }
            Picker("Ovoz", selection: $m.voice) { Text("Ayol").tag("f1"); Text("Erkak").tag("m1") }.pickerStyle(.segmented)
            HStack {
                Button(action: m.toggle) {
                    Label(m.active ? "Suhbatni tugatish" : "Ovozli suhbatni boshlash", systemImage: m.active ? "stop.fill" : "mic.fill").frame(maxWidth: .infinity)
                }.controlSize(.large).buttonStyle(.borderedProminent).tint(m.active ? .red : .accentColor).disabled(!m.ready || (!m.active && m.chat == nil))
                if m.active {
                    let mt = m.micOff ? "Mikrofonni yoqish" : "Mikrofonni o‘chirish"
                    Button(action: m.toggleMic) { Image(systemName: m.micOff ? "mic.slash.fill" : "mic.fill").foregroundStyle(m.micOff ? .red : .primary) }.controlSize(.large).help(mt).accessibilityLabel(mt)
                    let t = m.paused ? "Davom ettirish" : "To‘xtatib turish"
                    Button(action: m.togglePause) { Image(systemName: m.paused ? "play.fill" : "pause.fill") }.controlSize(.large).help(t).accessibilityLabel(t)
                }
                if m.state == "speaking" { Button(action: m.interrupt) { Image(systemName: "speaker.slash.fill") }.controlSize(.large).help("Javobni to‘xtatish").accessibilityLabel("Javobni to‘xtatish") }
            }
            Text("⌥S: boshlash, tugatish\n⌥M: mikrofonni o‘chirish, yoqish\n⌥P: to‘xtatib turish, davom ettirish").font(.system(size: 11)).foregroundStyle(.secondary)
        }
        .padding(14).frame(width: 300, alignment: .leading).fixedSize(horizontal: false, vertical: true)
    }
}

final class Delegate: NSObject, NSApplicationDelegate {
    let model = Model()
    var panel: NSPanel!
    var statusItem: NSStatusItem!
    var statusLabelItem: NSMenuItem!
    var toggleMenuItem: NSMenuItem!
    var micMenuItem: NSMenuItem!
    var pauseMenuItem: NSMenuItem!
    var hot: EventHotKeyRef?, hotMic: EventHotKeyRef?, hotPause: EventHotKeyRef?

    func applicationDidFinishLaunching(_ n: Notification) {
        let host = NSHostingController(rootView: Panel(m: model))
        host.sizingOptions = [.preferredContentSize]
        panel = NSPanel(contentViewController: host)
        panel.styleMask = [.titled, .closable, .nonactivatingPanel, .utilityWindow]
        panel.title = "T3 Voice"
        panel.level = .floating; panel.hidesOnDeactivate = false; panel.isReleasedWhenClosed = false
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        if !panel.setFrameUsingName("T3Voice"), let v = NSScreen.main?.visibleFrame { panel.setFrameTopLeftPoint(NSPoint(x: v.maxX - 330, y: v.maxY - 20)) }
        panel.setFrameAutosaveName("T3Voice")
        panel.orderFrontRegardless()

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        let statusMenu = NSMenu()
        statusLabelItem = NSMenuItem(title: "T3 Voice tayyor", action: nil, keyEquivalent: "")
        statusLabelItem.isEnabled = false
        toggleMenuItem = NSMenuItem(title: "Ovozli suhbatni boshlash (⌥S)", action: #selector(menuToggle), keyEquivalent: "")
        micMenuItem = NSMenuItem(title: "Mikrofonni o‘chirish (⌥M)", action: #selector(menuMic), keyEquivalent: "")
        pauseMenuItem = NSMenuItem(title: "To‘xtatib turish (⌥P)", action: #selector(menuPause), keyEquivalent: "")
        let showItem = NSMenuItem(title: "Suzuvchi oynani ko‘rsatish", action: #selector(menuShowPanel), keyEquivalent: "")
        let quitItem = NSMenuItem(title: "T3 Voice’ni yopish", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        for it in [statusLabelItem!, NSMenuItem.separator(), toggleMenuItem!, micMenuItem!, pauseMenuItem!, NSMenuItem.separator(), showItem, quitItem] {
            if it.action != nil && it.target == nil && it != quitItem { it.target = self }
            statusMenu.addItem(it)
        }
        statusItem.menu = statusMenu
        updateStatusIcon()

        model.onFrontendChange = { [weak self] connected in
            guard let self else { return }
            if connected { self.panel.orderOut(nil) }
            self.updateStatusIcon()
        }
        model.onShowPanel = { [weak self] in self?.panel.orderFrontRegardless() }
        model.onUiChange = { [weak self] in self?.updateStatusIcon() }

        let menu = NSMenu(), item = NSMenuItem(), sub = NSMenu()
        sub.addItem(withTitle: "T3 Voice’ni yopish", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        item.submenu = sub; menu.addItem(item); NSApp.mainMenu = menu
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        InstallEventHandler(GetApplicationEventTarget(), { _, e, _ in
            var k = EventHotKeyID()
            GetEventParameter(e, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &k)
            let id = k.id
            DispatchQueue.main.async { (NSApp.delegate as? Delegate)?.hotkey(id) }; return noErr
        }, 1, &spec, nil, nil)
        let st = RegisterEventHotKey(UInt32(kVK_ANSI_S), UInt32(optionKey), EventHotKeyID(signature: 0x54335643, id: 1), GetApplicationEventTarget(), 0, &hot)
        let sm = RegisterEventHotKey(UInt32(kVK_ANSI_M), UInt32(optionKey), EventHotKeyID(signature: 0x54335643, id: 2), GetApplicationEventTarget(), 0, &hotMic)
        let sp = RegisterEventHotKey(UInt32(kVK_ANSI_P), UInt32(optionKey), EventHotKeyID(signature: 0x54335643, id: 3), GetApplicationEventTarget(), 0, &hotPause)
        note("app started, hotkey status \(st), mic \(sm), pause \(sp)")
    }
    private func updateStatusIcon() {
        let symbol = !model.active ? "waveform" : model.micOff ? "mic.slash.fill" : model.paused ? "pause.circle.fill" : "mic.fill"
        statusItem?.button?.image = NSImage(systemSymbolName: symbol, accessibilityDescription: "T3 Voice")
        let conn = model.frontendConnected ? "T3 Code ulangan" : "Alohida rejim"
        let micSuffix = model.active && !model.micName.isEmpty ? " (\(model.micName))" : ""
        statusLabelItem?.title = model.active ? "\(conn) · \(model.micOff ? "Mikrofon o‘chiq" : model.paused ? "Pauza" : "Faol")\(micSuffix)" : conn
        toggleMenuItem?.title = model.active ? "Suhbatni tugatish (⌥S)" : "Ovozli suhbatni boshlash (⌥S)"
        micMenuItem?.title = model.micOff ? "Mikrofonni yoqish (⌥M)" : "Mikrofonni o‘chirish (⌥M)"
        micMenuItem?.isEnabled = model.active
        pauseMenuItem?.title = model.paused ? "Davom ettirish (⌥P)" : "To‘xtatib turish (⌥P)"
        pauseMenuItem?.isEnabled = model.active
    }
    @objc func menuToggle() { model.toggle() }
    @objc func menuMic() { model.toggleMic() }
    @objc func menuPause() { model.togglePause() }
    @objc func menuShowPanel() { panel.orderFrontRegardless() }
    func hotkey(_ id: UInt32) {
        if !model.frontendConnected { panel.orderFrontRegardless() }
        id == 2 ? model.toggleMic() : id == 3 ? model.togglePause() : model.toggle()
    }
    func applicationShouldHandleReopen(_ a: NSApplication, hasVisibleWindows: Bool) -> Bool { panel.orderFrontRegardless(); return false }
    func applicationWillTerminate(_ n: Notification) { model.quit() }
}

signal(SIGPIPE, SIG_IGN)
let app = NSApplication.shared
let delegate = Delegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
