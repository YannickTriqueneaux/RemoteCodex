param([switch]$ListWindows, [long]$WindowId, [ValidateSet(720, 1080, 1440)][int]$Height = 1440, [switch]$VideoInput)

$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using StringBuilder = System.Text.StringBuilder;
using System.Threading;

public static class ScreenCaptureFeed {
    private const int MaxWindowDimension = 16384;
    private const int MaxWindowPixels = 34000000;

    public class WindowChoice {
        public string id { get; set; }
        public string title { get; set; }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WindowBounds {
        public int Left, Top, Right, Bottom;
    }

    private delegate bool WindowCallback(IntPtr window, IntPtr state);

    [DllImport("user32.dll")]
    private static extern int GetSystemMetrics(int index);

    [DllImport("user32.dll")]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);

    [DllImport("user32.dll")]
    private static extern bool CloseDesktop(IntPtr desktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetUserObjectInformation(IntPtr handle, int index, StringBuilder value, int size, out int needed);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(WindowCallback callback, IntPtr state);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr window);

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr window, out WindowBounds bounds);

    [DllImport("user32.dll")]
    private static extern IntPtr GetShellWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr window, int flags);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder title, int capacity);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam,
        uint flags, uint timeout, out IntPtr result);

    [DllImport("user32.dll")]
    private static extern bool PrintWindow(IntPtr window, IntPtr dc, uint flags);

    private static bool IsInputDesktopAvailable() {
        const int desktopReadObjects = 0x0001;
        const int objectName = 2;
        IntPtr desktop = OpenInputDesktop(0, false, desktopReadObjects);
        if (desktop == IntPtr.Zero) return false;
        try {
            var name = new StringBuilder(128);
            int needed;
            return GetUserObjectInformation(desktop, objectName, name, name.Capacity * sizeof(char), out needed) &&
                string.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        } finally {
            CloseDesktop(desktop);
        }
    }

    private static bool HasVisiblePixels(Bitmap bitmap) {
        int stepX = Math.Max(1, bitmap.Width / 32);
        int stepY = Math.Max(1, bitmap.Height / 32);
        for (int y = 0; y < bitmap.Height; y += stepY) {
            for (int x = 0; x < bitmap.Width; x += stepX) {
                Color pixel = bitmap.GetPixel(x, y);
                if (pixel.R + pixel.G + pixel.B > 12) return true;
            }
        }
        return false;
    }

    private static bool GetVisibleBounds(IntPtr window, out Rectangle area) {
        const int cloakedAttribute = 14;
        WindowBounds bounds;
        int cloaked;
        area = Rectangle.Empty;
        if (!IsWindowVisible(window) || IsIconic(window) || !GetWindowRect(window, out bounds) ||
            (DwmGetWindowAttribute(window, cloakedAttribute, out cloaked, sizeof(int)) == 0 && cloaked != 0))
            return false;
        area = Rectangle.FromLTRB(bounds.Left, bounds.Top, bounds.Right, bounds.Bottom);
        return area.Width > 0 && area.Height > 0;
    }

    private static string WindowTitle(IntPtr window, IntPtr shell) {
        const int root = 2;
        if (window == shell || GetAncestor(window, root) != window) return "";
        var title = new StringBuilder(256);
        GetWindowText(window, title, title.Capacity);
        return title.ToString().Trim();
    }

    public static WindowChoice[] ListWindows() {
        if (!IsInputDesktopAvailable()) throw new InvalidOperationException("The input desktop is unavailable.");
        IntPtr shell = GetShellWindow();
        var windows = new List<WindowChoice>();
        EnumWindows((window, state) => {
            Rectangle area;
            if (GetVisibleBounds(window, out area) && area.Width >= 100 && area.Height >= 60) {
                string title = WindowTitle(window, shell);
                if (title.Length > 0) windows.Add(new WindowChoice { id = window.ToInt64().ToString(), title = title });
            }
            return windows.Count < 80;
        }, IntPtr.Zero);
        return windows.ToArray();
    }

    private static Bitmap CaptureWindow(IntPtr window, Rectangle area) {
        const uint abortIfHung = 0x0002;
        const uint renderFullContent = 2;
        IntPtr ignored;
        if (area.Width > MaxWindowDimension || area.Height > MaxWindowDimension ||
            (long)area.Width * area.Height > MaxWindowPixels ||
            SendMessageTimeout(window, 0, IntPtr.Zero, IntPtr.Zero, abortIfHung, 80, out ignored) == IntPtr.Zero)
            return null;
        var image = new Bitmap(area.Width, area.Height, PixelFormat.Format32bppRgb);
        bool copied = false;
        try {
            using (var graphics = Graphics.FromImage(image)) {
                IntPtr dc = graphics.GetHdc();
                try {
                    copied = PrintWindow(window, dc, renderFullContent);
                } finally {
                    graphics.ReleaseHdc(dc);
                }
            }
            return copied ? image : null;
        } finally {
            if (!copied) image.Dispose();
        }
    }

    private static void DrawWindows(Graphics canvas, Bitmap scaled, int width, int height) {
        var monitor = new Rectangle(0, 0, width, height);
        var windows = new List<IntPtr>();
        EnumWindows((window, state) => {
            windows.Add(window);
            return true;
        }, IntPtr.Zero);
        canvas.Clear(Color.FromArgb(20, 24, 30));
        bool hasContent = false;
        // EnumWindows returns front-to-back order. Paint the desktop and lower windows first.
        for (int i = windows.Count - 1; i >= 0; i--) {
            IntPtr window = windows[i];
            Rectangle area;
            if (!GetVisibleBounds(window, out area)) continue;
            var visible = Rectangle.Intersect(monitor, area);
            if (visible.Width <= 0 || visible.Height <= 0) continue;
            var destination = RectangleF.FromLTRB(
                visible.Left * scaled.Width / (float)width, visible.Top * scaled.Height / (float)height,
                visible.Right * scaled.Width / (float)width, visible.Bottom * scaled.Height / (float)height);
            using (var image = CaptureWindow(window, area)) {
                if (image == null || !HasVisiblePixels(image)) {
                    // Don't show pixels from lower windows through a window we couldn't capture.
                    canvas.FillRectangle(Brushes.Black, destination);
                    continue;
                }
                hasContent = true;
                visible.Offset(-area.Left, -area.Top);
                canvas.DrawImage(image, destination, visible, GraphicsUnit.Pixel);
            }
        }
        if (!hasContent) throw new InvalidOperationException("No visible windows could be captured.");
        using (var font = new Font("Segoe UI", 10f, FontStyle.Regular, GraphicsUnit.Point)) {
            const string label = "Bureau reconstitu\u00e9";
            SizeF size = canvas.MeasureString(label, font);
            canvas.FillRectangle(Brushes.Black, 8, 8, size.Width + 12, size.Height + 6);
            canvas.DrawString(label, font, Brushes.White, 14, 11);
        }
    }

    private static void WriteFrame(Stream output, Bitmap image, MemoryStream bytes, ImageCodecInfo jpeg, EncoderParameters options, bool videoInput) {
        if (!IsInputDesktopAvailable()) throw new InvalidOperationException("The input desktop is unavailable.");
        bytes.SetLength(0);
        image.Save(bytes, jpeg, options);
        int length = (int)bytes.Length;
        if (!videoInput) {
            byte[] header = BitConverter.GetBytes(length);
            output.Write(header, 0, header.Length);
        }
        output.Write(bytes.GetBuffer(), 0, length);
        output.Flush();
    }

    private static Size OutputSize(int width, int height, int maxHeight) {
        double maxWidth = maxHeight * 16.0 / 9;
        double scale = Math.Min(1, Math.Min(maxWidth / width, (double)maxHeight / height));
        return new Size(Math.Max(1, (int)(width * scale)), Math.Max(1, (int)(height * scale)));
    }

    private static void DrawFrame(Graphics canvas, Bitmap source, Size size) {
        if (source.Size == size) canvas.DrawImageUnscaled(source, 0, 0);
        else canvas.DrawImage(source, 0, 0, size.Width, size.Height);
    }

    public static void Run(Stream output, long windowId, int maxHeight, bool videoInput) {
        try { SetThreadDpiAwarenessContext(new IntPtr(-4)); }
        catch (EntryPointNotFoundException) { }
        ImageCodecInfo jpeg = Array.Find(ImageCodecInfo.GetImageEncoders(), codec => codec.FormatID == ImageFormat.Jpeg.Guid);
        var interpolation = maxHeight == 720 ? InterpolationMode.Bilinear : InterpolationMode.HighQualityBicubic;
        long quality = videoInput ? 92L : maxHeight == 720 ? 68L : maxHeight == 1080 ? 82L : 86L;
        using (var options = new EncoderParameters(1))
        using (var bytes = new MemoryStream()) {
            options.Param[0] = new EncoderParameter(Encoder.Quality, quality);
            var clock = Stopwatch.StartNew();
            if (windowId != 0) {
                var window = new IntPtr(windowId);
                IntPtr shell = GetShellWindow();
                while (true) {
                    long start = clock.ElapsedMilliseconds;
                    Rectangle area;
                    if (!IsInputDesktopAvailable() || !GetVisibleBounds(window, out area) || WindowTitle(window, shell).Length == 0)
                        throw new InvalidOperationException("The selected window is no longer available.");
                    using (var image = CaptureWindow(window, area)) {
                        if (image == null) throw new InvalidOperationException("The selected window cannot be captured.");
                        Size size = OutputSize(area.Width, area.Height, maxHeight);
                        using (var scaled = new Bitmap(size.Width, size.Height, PixelFormat.Format24bppRgb))
                        using (var canvas = Graphics.FromImage(scaled)) {
                            canvas.InterpolationMode = interpolation;
                            DrawFrame(canvas, image, size);
                            WriteFrame(output, scaled, bytes, jpeg, options, videoInput);
                        }
                    }
                    int remaining = (int)(200 - (clock.ElapsedMilliseconds - start));
                    if (remaining > 0) Thread.Sleep(remaining);
                }
            }
            while (true) {
                int width = GetSystemMetrics(0);
                int height = GetSystemMetrics(1);
                if (width < 1 || height < 1) throw new InvalidOperationException("No desktop display.");
                Size size = OutputSize(width, height, maxHeight);

                using (var screen = new Bitmap(width, height, PixelFormat.Format32bppRgb))
                using (var scaled = new Bitmap(size.Width, size.Height, PixelFormat.Format24bppRgb))
                using (var desktop = Graphics.FromImage(screen))
                using (var canvas = Graphics.FromImage(scaled)) {
                    canvas.InterpolationMode = interpolation;
                    bool useWindows = false;
                    long retryScreenAt = 0;
                    while (width == GetSystemMetrics(0) && height == GetSystemMetrics(1)) {
                        long start = clock.ElapsedMilliseconds;
                        if (!IsInputDesktopAvailable()) throw new InvalidOperationException("The input desktop is unavailable.");
                        if (!useWindows || start >= retryScreenAt) {
                            try {
                                desktop.CopyFromScreen(0, 0, 0, 0, screen.Size);
                                DrawFrame(canvas, screen, size);
                                useWindows = !HasVisiblePixels(scaled);
                            } catch (System.ComponentModel.Win32Exception) {
                                useWindows = true;
                            }
                            retryScreenAt = start + 5000;
                        }
                        if (useWindows) DrawWindows(canvas, scaled, width, height);
                        WriteFrame(output, scaled, bytes, jpeg, options, videoInput);
                        int interval = useWindows ? 350 : 100;
                        int remaining = (int)(interval - (clock.ElapsedMilliseconds - start));
                        if (remaining > 0) Thread.Sleep(remaining);
                    }
                }
            }
        }
    }
}
'@

if ($ListWindows) {
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    ConvertTo-Json -InputObject @([ScreenCaptureFeed]::ListWindows()) -Compress
} else {
    [ScreenCaptureFeed]::Run([Console]::OpenStandardOutput(), $WindowId, $Height, $VideoInput.IsPresent)
}
