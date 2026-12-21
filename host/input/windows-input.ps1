# Persistent NDJSON stdin -> Win32 mouse/keyboard injector for Erebus Remote Host (Windows).
# Zero external dependencies; invoked by host/src/input.mjs via powershell.exe -NoProfile -File.

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class ErebusWinInput {
    [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const uint KEYEVENTF_KEYUP = 0x0002;
}
"@
Add-Type -AssemblyName System.Windows.Forms

$w = [ErebusWinInput]::GetSystemMetrics(0)
$h = [ErebusWinInput]::GetSystemMetrics(1)
Write-Output (@{ type = "ready"; platform = "windows"; trusted = $true; width = $w; height = $h } | ConvertTo-Json -Compress)

$vkMap = @{
    "Escape" = 0x1B; "Tab" = 0x09; "Enter" = 0x0D; "Backspace" = 0x08; "Space" = 0x20;
    "Delete" = 0x2E; "Home" = 0x24; "End" = 0x23; "PageUp" = 0x21; "PageDown" = 0x22;
    "ArrowLeft" = 0x25; "ArrowUp" = 0x26; "ArrowRight" = 0x27; "ArrowDown" = 0x28;
    "MetaLeft" = 0x5B; "MetaRight" = 0x5C; "ControlLeft" = 0x11; "ControlRight" = 0x11;
    "AltLeft" = 0x12; "AltRight" = 0x12; "ShiftLeft" = 0x10; "ShiftRight" = 0x10;
}

function Get-Vk([string]$code, [string]$key) {
    if ($vkMap.ContainsKey($code)) { return [byte]$vkMap[$code] }
    if ($code -match '^Key([A-Z])$') { return [byte][char]$Matches[1] }
    if ($code -match '^Digit([0-9])$') { return [byte][char]$Matches[1] }
    if ($key.Length -eq 1) {
        $u = $key.ToUpper()
        if ($u -match '^[A-Z0-9]$') { return [byte][char]$u }
    }
    return $null
}

while ($null -ne ($line = [Console]::In.ReadLine())) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
        $ev = $line | ConvertFrom-Json
        $w = [ErebusWinInput]::GetSystemMetrics(0)
        $h = [ErebusWinInput]::GetSystemMetrics(1)
        $px = [int][Math]::Round([Math]::Max(0, [Math]::Min(1, [double]($ev.x))) * $w)
        $py = [int][Math]::Round([Math]::Max(0, [Math]::Min(1, [double]($ev.y))) * $h)

        switch ($ev.kind) {
            "move" { [ErebusWinInput]::SetCursorPos($px, $py) | Out-Null }
            "mousedown" {
                [ErebusWinInput]::SetCursorPos($px, $py) | Out-Null
                $f = if ($ev.button -eq "right") { 0x0008 } elseif ($ev.button -eq "middle") { 0x0020 } else { 0x0002 }
                [ErebusWinInput]::mouse_event($f, 0, 0, 0, [UIntPtr]::Zero)
            }
            "mouseup" {
                [ErebusWinInput]::SetCursorPos($px, $py) | Out-Null
                $f = if ($ev.button -eq "right") { 0x0010 } elseif ($ev.button -eq "middle") { 0x0040 } else { 0x0004 }
                [ErebusWinInput]::mouse_event($f, 0, 0, 0, [UIntPtr]::Zero)
            }
            "click" {
                [ErebusWinInput]::SetCursorPos($px, $py) | Out-Null
                $d = if ($ev.button -eq "right") { 0x0008 } elseif ($ev.button -eq "middle") { 0x0020 } else { 0x0002 }
                $u = if ($ev.button -eq "right") { 0x0010 } elseif ($ev.button -eq "middle") { 0x0040 } else { 0x0004 }
                [ErebusWinInput]::mouse_event($d, 0, 0, 0, [UIntPtr]::Zero)
                [ErebusWinInput]::mouse_event($u, 0, 0, 0, [UIntPtr]::Zero)
            }
            "wheel" {
                [ErebusWinInput]::SetCursorPos($px, $py) | Out-Null
                $delta = [int](-1 * [double]($ev.dy))
                [ErebusWinInput]::mouse_event(0x0800, 0, 0, $delta, [UIntPtr]::Zero)
            }
            "keydown" {
                $vk = Get-Vk ([string]$ev.code) ([string]$ev.key)
                if ($null -ne $vk) { [ErebusWinInput]::keybd_event($vk, 0, 0, [UIntPtr]::Zero) }
            }
            "keyup" {
                $vk = Get-Vk ([string]$ev.code) ([string]$ev.key)
                if ($null -ne $vk) { [ErebusWinInput]::keybd_event($vk, 0, 0x0002, [UIntPtr]::Zero) }
            }
            "text" {
                if ($ev.text) {
                    $escaped = [System.Text.RegularExpressions.Regex]::Replace([string]$ev.text, '([+^%~(){}\[\]])', '{$1}')
                    [System.Windows.Forms.SendKeys]::SendWait($escaped)
                }
            }
        }
    } catch {}
}
