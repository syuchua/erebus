import Foundation
import CoreGraphics
import ApplicationServices

// Persistent NDJSON stdin -> CoreGraphics mouse/keyboard injector for Erebus Remote Host (macOS).
// Zero external dependencies; compile once with: swiftc -O input/macos-input.swift -o bin/erebus-input-macos

let keyCodeMap: [String: CGKeyCode] = [
    "KeyA": 0, "KeyS": 1, "KeyD": 2, "KeyF": 3, "KeyH": 4, "KeyG": 5, "KeyZ": 6, "KeyX": 7,
    "KeyC": 8, "KeyV": 9, "KeyB": 11, "KeyQ": 12, "KeyW": 13, "KeyE": 14, "KeyR": 15,
    "KeyY": 16, "KeyT": 17, "Digit1": 18, "Digit2": 19, "Digit3": 20, "Digit4": 21,
    "Digit6": 22, "Digit5": 23, "Equal": 24, "Digit9": 25, "Digit7": 26, "Minus": 27,
    "Digit8": 28, "Digit0": 29, "BracketRight": 30, "KeyO": 31, "KeyU": 32, "BracketLeft": 33,
    "KeyI": 34, "KeyP": 35, "Enter": 36, "NumpadEnter": 76, "KeyL": 37, "KeyJ": 38, "Quote": 39,
    "KeyK": 40, "Semicolon": 41, "Backslash": 42, "Comma": 43, "Slash": 44, "KeyN": 45,
    "KeyM": 46, "Period": 47, "Tab": 48, "Space": 49, "Backquote": 50, "Backspace": 51,
    "Escape": 53, "MetaRight": 54, "MetaLeft": 55, "ShiftLeft": 56, "CapsLock": 57,
    "AltLeft": 58, "ControlLeft": 59, "ShiftRight": 60, "AltRight": 61, "ControlRight": 62,
    "F1": 122, "F2": 120, "F3": 99, "F4": 118, "F5": 96, "F6": 97, "F7": 98, "F8": 100,
    "F9": 101, "F10": 109, "F11": 103, "F12": 111,
    "Delete": 117, "Home": 115, "End": 119, "PageUp": 116, "PageDown": 121,
    "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126,
]

let keyNameFallback: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11,
    "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21,
    "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31,
    "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36, "return": 36, "l": 37, "j": 38, "'": 39,
    "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48,
    " ": 49, "space": 49, "`": 50, "backspace": 51, "escape": 53, "esc": 53, "delete": 117,
    "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
    "meta": 55, "command": 55, "cmd": 55, "shift": 56, "alt": 58, "option": 58, "control": 59, "ctrl": 59,
]

func screenBounds() -> CGRect {
    return CGDisplayBounds(CGMainDisplayID())
}

func normPoint(_ nx: Double, _ ny: Double) -> CGPoint {
    let b = screenBounds()
    let cx = max(0.0, min(1.0, nx))
    let cy = max(0.0, min(1.0, ny))
    return CGPoint(x: b.origin.x + cx * b.size.width, y: b.origin.y + cy * b.size.height)
}

func modifierFlags(_ obj: [String: Any]) -> CGEventFlags {
    var flags: CGEventFlags = []
    if (obj["ctrl"] as? Bool) == true { flags.insert(.maskControl) }
    if (obj["alt"] as? Bool) == true { flags.insert(.maskAlternate) }
    if (obj["shift"] as? Bool) == true { flags.insert(.maskShift) }
    if (obj["meta"] as? Bool) == true { flags.insert(.maskCommand) }
    return flags
}

func resolveKeyCode(code: String, key: String) -> CGKeyCode? {
    if let kc = keyCodeMap[code] { return kc }
    if let kc = keyNameFallback[key.lowercased()] { return kc }
    return nil
}

func postMouse(_ type: CGEventType, point: CGPoint, button: CGMouseButton, clickState: Int64 = 1) {
    guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else { return }
    ev.setIntegerValueField(.mouseEventClickState, value: clickState)
    ev.post(tap: .cghidEventTap)
}

func mapButton(_ name: String) -> (CGMouseButton, CGEventType, CGEventType, CGEventType) {
    switch name {
    case "right":
        return (.right, .rightMouseDown, .rightMouseUp, .rightMouseDragged)
    case "middle":
        return (.center, .otherMouseDown, .otherMouseUp, .otherMouseDragged)
    default:
        return (.left, .leftMouseDown, .leftMouseUp, .leftMouseDragged)
    }
}

func postUnicodeText(_ text: String) {
    let units = Array(text.utf16)
    let chunkSize = 16
    var offset = 0
    while offset < units.count {
        let end = min(offset + chunkSize, units.count)
        let slice = Array(units[offset..<end])
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
           let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: slice)
            down.post(tap: .cghidEventTap)
            up.post(tap: .cghidEventTap)
        }
        offset = end
    }
}

func postHotkey(_ keys: [String]) {
    var flags: CGEventFlags = []
    var mainKey: CGKeyCode? = nil
    for raw in keys {
        let lower = raw.lowercased()
        if lower == "meta" || lower == "cmd" || lower == "command" {
            flags.insert(.maskCommand)
        } else if lower == "ctrl" || lower == "control" {
            flags.insert(.maskControl)
        } else if lower == "alt" || lower == "option" {
            flags.insert(.maskAlternate)
        } else if lower == "shift" {
            flags.insert(.maskShift)
        } else if let kc = keyCodeMap[raw] ?? keyNameFallback[lower] {
            mainKey = kc
        }
    }
    guard let kc = mainKey else { return }
    if let down = CGEvent(keyboardEventSource: nil, virtualKey: kc, keyDown: true),
       let up = CGEvent(keyboardEventSource: nil, virtualKey: kc, keyDown: false) {
        down.flags = flags
        up.flags = flags
        down.post(tap: .cghidEventTap)
        usleep(12_000)
        up.post(tap: .cghidEventTap)
    }
}

let shouldPrompt = CommandLine.arguments.contains("--prompt")
let trusted: Bool
if shouldPrompt {
    let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    trusted = AXIsProcessTrustedWithOptions(opts)
} else {
    trusted = AXIsProcessTrusted()
}
let b = screenBounds()
let ready: [String: Any] = [
    "type": "ready",
    "platform": "macos",
    "trusted": trusted,
    "width": Int(b.size.width),
    "height": Int(b.size.height),
]
if let data = try? JSONSerialization.data(withJSONObject: ready),
   let line = String(data: data, encoding: .utf8) {
    print(line)
    fflush(stdout)
}
if shouldPrompt {
    exit(0)
}

var pressedButton: String? = nil

while let rawLine = readLine() {
    let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
          let kind = obj["kind"] as? String else { continue }

    switch kind {
    case "move":
        let pt = normPoint(obj["x"] as? Double ?? 0, obj["y"] as? Double ?? 0)
        if let btnName = pressedButton {
            let (btn, _, _, dragType) = mapButton(btnName)
            postMouse(dragType, point: pt, button: btn)
        } else {
            postMouse(.mouseMoved, point: pt, button: .left)
        }

    case "mousedown":
        let btnName = obj["button"] as? String ?? "left"
        let pt = normPoint(obj["x"] as? Double ?? 0, obj["y"] as? Double ?? 0)
        let (btn, downType, _, _) = mapButton(btnName)
        pressedButton = btnName
        postMouse(downType, point: pt, button: btn)

    case "mouseup":
        let btnName = obj["button"] as? String ?? "left"
        let pt = normPoint(obj["x"] as? Double ?? 0, obj["y"] as? Double ?? 0)
        let (btn, _, upType, _) = mapButton(btnName)
        pressedButton = nil
        postMouse(upType, point: pt, button: btn)

    case "click":
        let btnName = obj["button"] as? String ?? "left"
        let pt = normPoint(obj["x"] as? Double ?? 0, obj["y"] as? Double ?? 0)
        let (btn, downType, upType, _) = mapButton(btnName)
        postMouse(.mouseMoved, point: pt, button: .left)
        postMouse(downType, point: pt, button: btn, clickState: 1)
        usleep(12_000)
        postMouse(upType, point: pt, button: btn, clickState: 1)

    case "dblclick":
        let btnName = obj["button"] as? String ?? "left"
        let pt = normPoint(obj["x"] as? Double ?? 0, obj["y"] as? Double ?? 0)
        let (btn, downType, upType, _) = mapButton(btnName)
        postMouse(downType, point: pt, button: btn, clickState: 1)
        postMouse(upType, point: pt, button: btn, clickState: 1)
        usleep(20_000)
        postMouse(downType, point: pt, button: btn, clickState: 2)
        postMouse(upType, point: pt, button: btn, clickState: 2)

    case "wheel":
        let pt = normPoint(obj["x"] as? Double ?? 0.5, obj["y"] as? Double ?? 0.5)
        postMouse(.mouseMoved, point: pt, button: .left)
        let dy = -(Int32(obj["dy"] as? Double ?? 0) / 10)
        let dx = -(Int32(obj["dx"] as? Double ?? 0) / 10)
        let wheelY = dy == 0 ? ((obj["dy"] as? Double ?? 0) > 0 ? Int32(-2) : ((obj["dy"] as? Double ?? 0) < 0 ? Int32(2) : Int32(0))) : dy
        if let ev = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: wheelY, wheel2: dx, wheel3: 0) {
            ev.post(tap: .cghidEventTap)
        }

    case "keydown", "keyup":
        let isDown = kind == "keydown"
        let code = obj["code"] as? String ?? ""
        let key = obj["key"] as? String ?? ""
        if let kc = resolveKeyCode(code: code, key: key),
           let ev = CGEvent(keyboardEventSource: nil, virtualKey: kc, keyDown: isDown) {
            ev.flags = modifierFlags(obj)
            ev.post(tap: .cghidEventTap)
        } else if isDown && key.count == 1 {
            postUnicodeText(key)
        }

    case "text":
        if let text = obj["text"] as? String, !text.isEmpty {
            postUnicodeText(text)
        }

    case "hotkey":
        if let keys = obj["keys"] as? [String], !keys.isEmpty {
            postHotkey(keys)
        }

    default:
        break
    }
}
