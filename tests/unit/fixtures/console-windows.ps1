# 지금 보이는 최상위 창 중 콘솔 창(conhost, OpenConsole, Windows Terminal) 개수를 출력한다. tests/unit/e2e-harness.test.ts가 쓴다(Windows 전용).
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Win {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  public static List<uint> VisiblePids() {
    var r = new List<uint>();
    EnumWindows((h, l) => { if (IsWindowVisible(h)) { uint pid; GetWindowThreadProcessId(h, out pid); r.Add(pid); } return true; }, IntPtr.Zero);
    return r;
  }
}
'@
$names = @{}
Get-Process -Name conhost, OpenConsole, WindowsTerminal -ErrorAction SilentlyContinue | ForEach-Object { $names[[uint32]$_.Id] = $_.ProcessName }
@([Win]::VisiblePids() | Where-Object { $names.ContainsKey([uint32]$_) }).Count
