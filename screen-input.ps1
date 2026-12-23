$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ScreenInput {
    [StructLayout(LayoutKind.Sequential)]
    private struct MouseInput {
        public int X, Y;
        public uint Data, Flags, Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KeyInput {
        public ushort Key, Character;
        public uint Flags, Time;
        public UIntPtr ExtraInfo;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct InputData {
        [FieldOffset(0)] public MouseInput Mouse;
        [FieldOffset(0)] public KeyInput Keyboard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Input {
        public uint Type;
        public InputData Data;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X, Y; }

    [DllImport("user32.dll")]
    private static extern bool GetCursorPos(out Point point);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    private static extern uint SendInput(uint count, Input[] input, int size);

    [DllImport("user32.dll")]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr desktop, int index, StringBuilder value, int size, out int needed);

    public static bool IsUserDesktop() {
        IntPtr desktop = OpenInputDesktop(0, false, 0x0001);
        if (desktop == IntPtr.Zero) return false;
        try {
            int needed;
            var name = new StringBuilder(128);
            return GetUserObjectInformation(desktop, 2, name, name.Capacity * sizeof(char), out needed) &&
                String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        } finally {
            CloseDesktop(desktop);
        }
    }

    public static double[] Position() {
        IntPtr previous = IntPtr.Zero;
        try { previous = SetThreadDpiAwarenessContext(new IntPtr(-4)); }
        catch (EntryPointNotFoundException) { }
        try {
            Point point;
            int width = GetSystemMetrics(0), height = GetSystemMetrics(1);
            if (width < 1 || height < 1 || !GetCursorPos(out point)) return null;
            return new[] { (Math.Max(0, Math.Min(point.X, width - 1)) + 0.5) / width,
                (Math.Max(0, Math.Min(point.Y, height - 1)) + 0.5) / height };
        } finally {
            if (previous != IntPtr.Zero) SetThreadDpiAwarenessContext(previous);
        }
    }

    private static Input Mouse(int x, int y, uint flags) {
        return new Input { Data = new InputData { Mouse = new MouseInput { X = x, Y = y, Flags = flags } } };
    }

    private static Input Key(ushort key, ushort character, uint flags) {
        return new Input { Type = 1, Data = new InputData { Keyboard = new KeyInput { Key = key, Character = character, Flags = flags } } };
    }

    private static bool Send(Input[] inputs) {
        return IsUserDesktop() && SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(Input))) == inputs.Length;
    }

    public static bool Pointer(double x, double y, bool click) {
        // Absolute coordinates are relative to the primary screen without MOUSEEVENTF_VIRTUALDESK.
        Input move = Mouse((int)Math.Round(x * 65535), (int)Math.Round(y * 65535), 0x8001);
        return Send(click ? new[] { move, Mouse(0, 0, 0x0002), Mouse(0, 0, 0x0004) } : new[] { move });
    }

    public static bool Text(string text) {
        var inputs = new Input[text.Length * 2];
        for (int index = 0; index < text.Length; index++) {
            inputs[index * 2] = Key(0, text[index], 0x0004);
            inputs[index * 2 + 1] = Key(0, text[index], 0x0006);
        }
        return Send(inputs);
    }

    public static bool Press(ushort key) {
        return Send(new[] { Key(key, 0, 0), Key(key, 0, 0x0002) });
    }
}
'@

$utf8 = [Text.UTF8Encoding]::new($false)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$writer = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
$writer.AutoFlush = $true
try {
    while ($null -ne ($line = $reader.ReadLine())) {
        try {
            $request = ConvertFrom-Json -InputObject $line
            if ($request.action -ceq 'position') {
                if (-not [ScreenInput]::IsUserDesktop()) { $writer.WriteLine('locked'); continue }
                $position = [ScreenInput]::Position()
                $writer.WriteLine($(if ($position) { ConvertTo-Json -InputObject $position -Compress } else { 'blocked' }))
                continue
            }
            $ok = switch -Exact ($request.action) {
                'text' { [ScreenInput]::Text($request.text) }
                'backspace' { [ScreenInput]::Press(0x08) }
                'enter' { [ScreenInput]::Press(0x0D) }
                'move' { [ScreenInput]::Pointer($request.x, $request.y, $false) }
                'click' { [ScreenInput]::Pointer($request.x, $request.y, $true) }
                default { $false }
            }
            $writer.WriteLine($(if ($ok) { 'ok' } else { 'blocked' }))
        } catch {
            $writer.WriteLine('blocked')
        }
    }
} finally {
    $writer.Dispose()
    $reader.Dispose()
}
