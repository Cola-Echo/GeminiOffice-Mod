using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// Native Win32 translucent top-of-screen HUD indicator for active Computer Use (CUA).
// Always click-through, non-activating, DPI-aware, capture-excluded (WDA_EXCLUDEFROMCAPTURE),
// and protected by 4-layer crash/orphan safety (stdin EOF, parent PID wait, TTL watchdog, stop-file poll).
internal static class CuaHudOverlay
{
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private const int MaxFrameBytes = 65536;
    private const string DefaultHudText = "AI正在控制电脑";
    private const string StopButtonText = "\u23F9 \u6025\u505C";
    private const string StopEventName = "Local\\GeminiOffice.StopEvent";
    private const string HudPropName = "GeminiOffice.CuaHud";
    private const int MaxLabelLength = 72;
    private const int DefaultTtlMs = 25000;
    private const int MinTtlMs = 500;
    private const int MaxTtlMs = 120000;
    private const int DefaultIdleExitMs = 60000;

    private static readonly object StdoutLock = new object();

    public static void Run(BinaryReader input, string[] args)
    {
        NativeMethods.TryEnablePerMonitorDpiV2();
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += delegate { };
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        int parentPid = ParseIntArg(args, "--parent-pid=", 0);
        string stopFile = ParseStringArg(args, "--stop-file=", DefaultStopFilePath());
        int idleExitMs = ParseIntArg(args, "--idle-exit-ms=", DefaultIdleExitMs);
        if (idleExitMs < 1000) idleExitMs = 1000;
        if (idleExitMs > 600000) idleExitMs = 600000;

        using (var output = new BinaryWriter(Console.OpenStandardOutput(), Utf8))
        using (var context = new ApplicationContext())
        using (var controller = new HudController(stopFile, idleExitMs, output, context))
        {
            StartParentWatcher(parentPid, controller);
            StartStdinReader(input, controller);
            controller.EmitReady();
            Application.Run(context);
        }
    }

    private static string DefaultStopFilePath()
    {
        try
        {
            string office = AppDomain.CurrentDomain.BaseDirectory;
            return Path.GetFullPath(Path.Combine(office, "..", "desktop-stop.txt"));
        }
        catch
        {
            return "";
        }
    }

    private static int ParseIntArg(string[] args, string prefix, int fallback)
    {
        if (args == null) return fallback;
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            int parsed;
            if (a != null && a.StartsWith(prefix, StringComparison.Ordinal) &&
                int.TryParse(a.Substring(prefix.Length), out parsed))
            {
                return parsed;
            }
        }
        return fallback;
    }

    private static string ParseStringArg(string[] args, string prefix, string fallback)
    {
        if (args == null) return fallback;
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            if (a != null && a.StartsWith(prefix, StringComparison.Ordinal))
            {
                return a.Substring(prefix.Length);
            }
        }
        return fallback;
    }

    private static void StartParentWatcher(int parentPid, HudController controller)
    {
        if (parentPid <= 0) return;
        var watcher = new Thread(delegate()
        {
            IntPtr hParent = IntPtr.Zero;
            try
            {
                hParent = NativeMethods.OpenProcess(NativeMethods.SYNCHRONIZE, false, (uint)parentPid);
                if (hParent != IntPtr.Zero)
                {
                    NativeMethods.WaitForSingleObject(hParent, NativeMethods.INFINITE);
                }
            }
            catch { }
            finally
            {
                if (hParent != IntPtr.Zero)
                {
                    try { NativeMethods.CloseHandle(hParent); } catch { }
                }
            }
            controller.RequestShutdownFromWorker("parent_exited");
        });
        watcher.IsBackground = true;
        watcher.Start();
    }

    private static void StartStdinReader(BinaryReader input, HudController controller)
    {
        var readerThread = new Thread(delegate()
        {
            var parser = new JavaScriptSerializer { MaxJsonLength = MaxFrameBytes };
            try
            {
                while (true)
                {
                    uint size = input.ReadUInt32();
                    if (size == 0 || size > MaxFrameBytes)
                    {
                        break;
                    }
                    byte[] data = input.ReadBytes((int)size);
                    if (data.Length != size)
                    {
                        break;
                    }
                    string text = Utf8.GetString(data);
                    Dictionary<string, object> msg = null;
                    try
                    {
                        msg = parser.Deserialize<Dictionary<string, object>>(text);
                    }
                    catch
                    {
                        msg = null;
                    }
                    if (msg != null)
                    {
                        controller.PostCommand(msg);
                    }
                }
            }
            catch (EndOfStreamException) { }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
            finally
            {
                controller.RequestShutdownFromWorker("stdin_eof");
            }
        });
        readerThread.IsBackground = true;
        readerThread.Start();
    }

    private static void WriteFrame(BinaryWriter output, object payload)
    {
        if (output == null) return;
        try
        {
            var serializer = new JavaScriptSerializer { MaxJsonLength = MaxFrameBytes };
            string json = serializer.Serialize(payload);
            byte[] bytes = Utf8.GetBytes(json);
            lock (StdoutLock)
            {
                output.Write(bytes.Length);
                output.Write(bytes);
                output.Flush();
            }
        }
        catch { }
    }

    private static string GetString(Dictionary<string, object> map, string key, string fallback)
    {
        object raw;
        if (map == null || !map.TryGetValue(key, out raw) || raw == null) return fallback;
        string s = Convert.ToString(raw);
        return string.IsNullOrWhiteSpace(s) ? fallback : s.Trim();
    }

    private static long GetLong(Dictionary<string, object> map, string key, long fallback)
    {
        object raw;
        if (map == null || !map.TryGetValue(key, out raw) || raw == null) return fallback;
        try
        {
            return Convert.ToInt64(raw);
        }
        catch
        {
            return fallback;
        }
    }

    private static int GetInt(Dictionary<string, object> map, string key, int fallback)
    {
        object raw;
        if (map == null || !map.TryGetValue(key, out raw) || raw == null) return fallback;
        try
        {
            return Convert.ToInt32(raw);
        }
        catch
        {
            return fallback;
        }
    }

    private sealed class HudController : IDisposable
    {
        private readonly string stopFile;
        private readonly int idleExitMs;
        private readonly BinaryWriter output;
        private readonly ApplicationContext context;
        private readonly HudForm form;
        private readonly System.Windows.Forms.Timer watchdogTimer;
        private readonly System.Windows.Forms.Timer pulseTimer;
        private readonly Stopwatch clock = Stopwatch.StartNew();

        private bool isVisible;
        private bool isShuttingDown;
        private string currentText = DefaultHudText;
        private IntPtr currentTargetHwnd = IntPtr.Zero;
        private long ttlDeadlineMs;
        private long hiddenSinceMs;
        private int pulseStep;
        private int shutdownStarted;
        private IntPtr stopEventHandle = IntPtr.Zero;

        public HudController(string stopFile, int idleExitMs, BinaryWriter output, ApplicationContext context)
        {
            this.stopFile = stopFile ?? "";
            this.idleExitMs = idleExitMs;
            this.output = output;
            this.context = context;
            this.hiddenSinceMs = clock.ElapsedMilliseconds;

            form = new HudForm(this);
            form.EnsureCreatedHidden();

            watchdogTimer = new System.Windows.Forms.Timer();
            watchdogTimer.Interval = 250;
            watchdogTimer.Tick += OnWatchdogTick;
            watchdogTimer.Start();

            pulseTimer = new System.Windows.Forms.Timer();
            pulseTimer.Interval = 700;
            pulseTimer.Tick += OnPulseTick;
        }

        public void EmitReady()
        {
            WriteFrame(output, new
            {
                @event = "ready",
                pid = Process.GetCurrentProcess().Id,
                hwnd = form.SafeHandleValue,
                capture_excluded = form.CaptureExcluded
            });
        }

        public void PostCommand(Dictionary<string, object> msg)
        {
            if (isShuttingDown) return;
            try
            {
                if (!form.IsDisposed && form.IsHandleCreated)
                {
                    form.BeginInvoke((MethodInvoker)delegate
                    {
                        try { HandleCommand(msg); } catch { }
                    });
                }
            }
            catch { }
        }

        public void RequestShutdownFromWorker(string reason)
        {
            if (Interlocked.Exchange(ref shutdownStarted, 1) != 0) return;
            try
            {
                if (!form.IsDisposed && form.IsHandleCreated)
                {
                    form.BeginInvoke((MethodInvoker)delegate
                    {
                        Shutdown(reason);
                    });
                }
            }
            catch { }

            Thread.Sleep(350);
            Environment.Exit(0);
        }

        private bool IsStopFilePresent()
        {
            if (string.IsNullOrEmpty(stopFile)) return false;
            try { return File.Exists(stopFile); } catch { return false; }
        }

        private static bool IsStopEventSignaled()
        {
            IntPtr h = IntPtr.Zero;
            try
            {
                h = NativeMethods.OpenEventW(NativeMethods.SYNCHRONIZE, false, StopEventName);
                if (h == IntPtr.Zero) return false;
                return NativeMethods.WaitForSingleObject(h, 0) == NativeMethods.WAIT_OBJECT_0;
            }
            catch
            {
                return false;
            }
            finally
            {
                if (h != IntPtr.Zero)
                {
                    try { NativeMethods.CloseHandle(h); } catch { }
                }
            }
        }

        private bool IsStopSignaled()
        {
            return IsStopEventSignaled() || IsStopFilePresent();
        }

        private void SignalNamedStopEvent()
        {
            try
            {
                if (stopEventHandle == IntPtr.Zero)
                {
                    stopEventHandle = NativeMethods.CreateEventW(IntPtr.Zero, true, false, StopEventName);
                }
                if (stopEventHandle != IntPtr.Zero)
                {
                    NativeMethods.SetEvent(stopEventHandle);
                }
            }
            catch { }
        }

        private void WriteStopFilesBestEffort(string reason)
        {
            if (string.IsNullOrEmpty(stopFile)) return;
            try
            {
                string dir = Path.GetDirectoryName(stopFile);
                if (!string.IsNullOrEmpty(dir))
                {
                    Directory.CreateDirectory(dir);
                }
                long nowMs = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
                string stopBody = string.Format("cua_hud:{0}:{1}:{2}\n", Process.GetCurrentProcess().Id, reason ?? "hud_stop", nowMs);
                WriteAtomicUtf8(stopFile, stopBody);
                if (!string.IsNullOrEmpty(dir))
                {
                    string genPath = Path.Combine(dir, "desktop-stop-generation.txt");
                    long nextGen = 1;
                    try
                    {
                        if (File.Exists(genPath))
                        {
                            string raw = File.ReadAllText(genPath, Utf8).Trim();
                            long prev;
                            if (long.TryParse(raw, out prev) && prev > 0) nextGen = prev + 1;
                        }
                    }
                    catch { }
                    WriteAtomicUtf8(genPath, nextGen.ToString() + "\n");
                }
            }
            catch { }
        }

        private static void WriteAtomicUtf8(string targetPath, string content)
        {
            string dir = Path.GetDirectoryName(targetPath);
            string tmp = Path.Combine(string.IsNullOrEmpty(dir) ? "." : dir, "." + Path.GetFileName(targetPath) + "." + Guid.NewGuid().ToString("N") + ".tmp");
            try
            {
                File.WriteAllText(tmp, content, Utf8);
                if (File.Exists(targetPath))
                {
                    try
                    {
                        File.Replace(tmp, targetPath, null);
                        return;
                    }
                    catch { }
                }
                try
                {
                    File.Move(tmp, targetPath);
                    return;
                }
                catch { }
                File.WriteAllText(targetPath, content, Utf8);
            }
            finally
            {
                try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
            }
        }

        public void TriggerEmergencyStop(string reason)
        {
            if (isShuttingDown) return;
            SignalNamedStopEvent();
            WriteStopFilesBestEffort(reason);
            WriteFrame(output, new
            {
                @event = "stop_clicked",
                reason = string.IsNullOrWhiteSpace(reason) ? "hud_stop_button" : reason,
                stop_event = StopEventName
            });
            HideInternal(string.IsNullOrWhiteSpace(reason) ? "hud_stop_button" : reason, true);
        }

        private static string ResolveLabel(Dictionary<string, object> msg, string fallback)
        {
            string explicitText = GetString(msg, "text", "");
            string app = GetString(msg, "app", "");
            string step = GetString(msg, "step", "");
            string label = explicitText;
            if ((!string.IsNullOrEmpty(app) || !string.IsNullOrEmpty(step)) &&
                (string.IsNullOrEmpty(label) || string.Equals(label, DefaultHudText, StringComparison.Ordinal)))
            {
                var sb = new StringBuilder("AI \u64CD\u4F5C\u4E2D");
                if (!string.IsNullOrEmpty(app)) { sb.Append(" \u00B7 "); sb.Append(app); }
                if (!string.IsNullOrEmpty(step)) { sb.Append(" \u00B7 "); sb.Append(step); }
                label = sb.ToString();
            }
            if (string.IsNullOrEmpty(label))
            {
                label = string.IsNullOrEmpty(fallback) ? DefaultHudText : fallback;
            }
            if (label.Length > MaxLabelLength)
            {
                label = label.Substring(0, MaxLabelLength);
            }
            return label;
        }

        private void HandleCommand(Dictionary<string, object> msg)
        {
            if (isShuttingDown) return;
            string op = GetString(msg, "op", "").ToLowerInvariant();
            if (op == "show")
            {
                if (IsStopSignaled())
                {
                    HideInternal("stop_file", true);
                    return;
                }
                string text = ResolveLabel(msg, DefaultHudText);
                long hwndVal = GetLong(msg, "target_hwnd", 0);
                int ttl = ClampTtl(GetInt(msg, "ttl_ms", DefaultTtlMs));
                currentText = text;
                currentTargetHwnd = hwndVal > 0 ? new IntPtr(hwndVal) : IntPtr.Zero;
                ttlDeadlineMs = clock.ElapsedMilliseconds + ttl;
                ShowInternal();
                WriteFrame(output, new
                {
                    @event = "state",
                    visible = true,
                    hwnd = form.SafeHandleValue,
                    capture_excluded = form.CaptureExcluded,
                    text = currentText
                });
                return;
            }
            if (op == "heartbeat")
            {
                if (IsStopSignaled())
                {
                    HideInternal("stop_file", true);
                    return;
                }
                if (!isVisible)
                {
                    WriteFrame(output, new
                    {
                        @event = "state",
                        visible = false,
                        reason = "not_visible"
                    });
                    return;
                }
                long hwndVal = GetLong(msg, "target_hwnd", 0);
                int ttl = ClampTtl(GetInt(msg, "ttl_ms", DefaultTtlMs));
                ttlDeadlineMs = clock.ElapsedMilliseconds + ttl;
                bool needsRedraw = false;
                if (msg.ContainsKey("text") || msg.ContainsKey("app") || msg.ContainsKey("step"))
                {
                    string nextText = ResolveLabel(msg, currentText);
                    if (!string.Equals(nextText, currentText, StringComparison.Ordinal))
                    {
                        currentText = nextText;
                        needsRedraw = true;
                    }
                }
                if (hwndVal > 0)
                {
                    IntPtr nextTarget = new IntPtr(hwndVal);
                    if (nextTarget != currentTargetHwnd)
                    {
                        currentTargetHwnd = nextTarget;
                        needsRedraw = true;
                    }
                }
                if (needsRedraw)
                {
                    form.RenderAndPosition(currentText, currentTargetHwnd, pulseStep, true);
                }
                return;
            }
            if (op == "hide")
            {
                string reason = GetString(msg, "reason", "hide");
                HideInternal(reason, true);
                return;
            }
            if (op == "ping")
            {
                WriteFrame(output, new
                {
                    @event = "pong",
                    visible = isVisible,
                    hwnd = form.SafeHandleValue,
                    capture_excluded = form.CaptureExcluded
                });
                return;
            }
            if (op == "shutdown")
            {
                Shutdown("command_shutdown");
            }
        }

        private static int ClampTtl(int ttlMs)
        {
            if (ttlMs < MinTtlMs) return MinTtlMs;
            if (ttlMs > MaxTtlMs) return MaxTtlMs;
            return ttlMs;
        }

        private void ShowInternal()
        {
            isVisible = true;
            form.RenderAndPosition(currentText, currentTargetHwnd, pulseStep, true);
            if (!pulseTimer.Enabled) pulseTimer.Start();
        }

        private void HideInternal(string reason, bool emitState)
        {
            bool wasVisible = isVisible;
            isVisible = false;
            hiddenSinceMs = clock.ElapsedMilliseconds;
            if (pulseTimer.Enabled) pulseTimer.Stop();
            form.HideOverlay();
            if (emitState || wasVisible)
            {
                WriteFrame(output, new
                {
                    @event = "state",
                    visible = false,
                    reason = reason
                });
            }
        }

        public void OnDisplayOrDpiChanged()
        {
            if (isVisible && !isShuttingDown)
            {
                form.RenderAndPosition(currentText, currentTargetHwnd, pulseStep, true);
            }
        }

        private void OnPulseTick(object sender, EventArgs e)
        {
            if (!isVisible || isShuttingDown) return;
            pulseStep = (pulseStep + 1) % 4;
            form.RenderAndPosition(currentText, currentTargetHwnd, pulseStep, false);
        }

        private void OnWatchdogTick(object sender, EventArgs e)
        {
            if (isShuttingDown) return;
            long now = clock.ElapsedMilliseconds;
            if (isVisible)
            {
                if (IsStopSignaled())
                {
                    HideInternal("stop_file", true);
                    return;
                }
                if (now >= ttlDeadlineMs)
                {
                    HideInternal("ttl_expired", true);
                    return;
                }
                form.EnsureTopMostNoActivate();
            }
            else if (now - hiddenSinceMs >= idleExitMs)
            {
                Shutdown("idle_timeout");
            }
        }

        public void Shutdown(string reason)
        {
            if (isShuttingDown) return;
            isShuttingDown = true;
            try { watchdogTimer.Stop(); } catch { }
            try { pulseTimer.Stop(); } catch { }
            try { form.HideOverlay(); } catch { }
            WriteFrame(output, new { @event = "shutdown", reason = reason });
            try { context.ExitThread(); } catch { }
        }

        public void Dispose()
        {
            try { watchdogTimer.Dispose(); } catch { }
            try { pulseTimer.Dispose(); } catch { }
            try { form.Dispose(); } catch { }
            if (stopEventHandle != IntPtr.Zero)
            {
                try { NativeMethods.CloseHandle(stopEventHandle); } catch { }
                stopEventHandle = IntPtr.Zero;
            }
        }
    }

    private sealed class StopButtonForm : Form
    {
        private readonly HudController owner;
        private bool captureExcluded;
        private bool mouseDownInside;
        private int lastX;
        private int lastY;
        private int lastW;
        private int lastH;

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.Style = unchecked((int)NativeMethods.WS_POPUP);
                // Compact right-edge clickable emergency-stop region ONLY: non-activating, capture-excluded,
                // while keeping the main HUD pill body completely click-through (WS_EX_TRANSPARENT).
                cp.ExStyle |= NativeMethods.WS_EX_LAYERED
                    | NativeMethods.WS_EX_NOACTIVATE
                    | NativeMethods.WS_EX_TOPMOST
                    | NativeMethods.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        public StopButtonForm(HudController owner)
        {
            this.owner = owner;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            Text = "";
            Size = new Size(1, 1);
            Location = new Point(-32000, -32000);
        }

        public void EnsureCreatedHidden()
        {
            if (!IsHandleCreated)
            {
                CreateHandle();
            }
            NativeMethods.ShowWindow(Handle, NativeMethods.SW_HIDE);
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeMethods.SetPropW(Handle, HudPropName, new IntPtr(1));
            ApplyCaptureExclusion();
        }

        private void ApplyCaptureExclusion()
        {
            if (!IsHandleCreated || IsDisposed) return;
            try
            {
                captureExcluded = NativeMethods.SetWindowDisplayAffinity(Handle, NativeMethods.WDA_EXCLUDEFROMCAPTURE);
            }
            catch
            {
                captureExcluded = false;
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_MOUSEACTIVATE)
            {
                m.Result = new IntPtr(NativeMethods.MA_NOACTIVATE);
                return;
            }
            if (m.Msg == NativeMethods.WM_NCACTIVATE)
            {
                m.Result = IntPtr.Zero;
                return;
            }
            if (m.Msg == NativeMethods.WM_LBUTTONDOWN)
            {
                mouseDownInside = true;
                m.Result = IntPtr.Zero;
                return;
            }
            if (m.Msg == NativeMethods.WM_LBUTTONUP)
            {
                bool trigger = mouseDownInside;
                mouseDownInside = false;
                m.Result = IntPtr.Zero;
                if (trigger)
                {
                    owner.TriggerEmergencyStop("hud_stop_button");
                }
                return;
            }
            base.WndProc(ref m);
        }

        public void HideButton()
        {
            mouseDownInside = false;
            if (IsHandleCreated && !IsDisposed)
            {
                NativeMethods.ShowWindow(Handle, NativeMethods.SW_HIDE);
            }
        }

        public void EnsureTopMostNoActivate()
        {
            if (!IsHandleCreated || IsDisposed || lastW <= 0 || lastH <= 0) return;
            NativeMethods.SetWindowPos(
                Handle,
                NativeMethods.HWND_TOPMOST,
                lastX,
                lastY,
                lastW,
                lastH,
                NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_NOMOVE | NativeMethods.SWP_NOSIZE | NativeMethods.SWP_NOOWNERZORDER);
        }

        public void RenderAndPosition(int x, int y, int width, int height, float scale, bool ensureShown)
        {
            if (!IsHandleCreated || IsDisposed || width <= 0 || height <= 0) return;
            if (!captureExcluded) ApplyCaptureExclusion();

            using (Bitmap surface = RenderStopButtonBitmap(width, height, scale))
            {
                lastX = x;
                lastY = y;
                lastW = width;
                lastH = height;
                CommitLayeredBitmapStatic(Handle, surface, x, y);
                if (ensureShown)
                {
                    NativeMethods.ShowWindow(Handle, NativeMethods.SW_SHOWNOACTIVATE);
                    NativeMethods.SetWindowPos(
                        Handle,
                        NativeMethods.HWND_TOPMOST,
                        x,
                        y,
                        width,
                        height,
                        NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW | NativeMethods.SWP_NOOWNERZORDER);
                }
            }
        }

        private static Bitmap RenderStopButtonBitmap(int w, int h, float scale)
        {
            var bmp = new Bitmap(w, h, PixelFormat.Format32bppPArgb);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.FromArgb(0, 0, 0, 0));
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

                RectangleF rect = new RectangleF(0.5f, 0.5f, Math.Max(1f, w - 1f), Math.Max(1f, h - 1f));
                float radius = rect.Height / 2.0f;
                using (GraphicsPath path = HudForm.CreatePillPath(rect, radius))
                {
                    using (var fill = new LinearGradientBrush(
                        rect,
                        Color.FromArgb(228, 220, 38, 38),
                        Color.FromArgb(224, 185, 28, 28),
                        LinearGradientMode.Vertical))
                    {
                        g.FillPath(fill, path);
                    }
                    using (var border = new Pen(Color.FromArgb(110, 254, 202, 202), Math.Max(1.0f, 1.0f * scale)))
                    {
                        g.DrawPath(border, path);
                    }
                }

                float fontSizePx = 11.5f * scale;
                FontFamily family = HudForm.ResolveFontFamily();
                using (var font = new Font(family, fontSizePx, FontStyle.Bold, GraphicsUnit.Pixel))
                using (var fmt = new StringFormat(StringFormat.GenericTypographic))
                using (var brush = new SolidBrush(Color.FromArgb(252, 255, 255, 255)))
                {
                    fmt.FormatFlags |= StringFormatFlags.NoWrap;
                    SizeF sz = g.MeasureString(StopButtonText, font, 500, fmt);
                    float tx = (w - sz.Width) / 2.0f;
                    float ty = (h - sz.Height) / 2.0f - (0.3f * scale);
                    g.DrawString(StopButtonText, font, brush, new PointF(tx, ty), fmt);
                }
            }
            return bmp;
        }
    }

    private sealed class HudForm : Form
    {
        private readonly HudController owner;
        private readonly StopButtonForm stopButton;
        private bool captureExcluded;
        private int lastX;
        private int lastY;
        private int lastW;
        private int lastH;

        public bool CaptureExcluded { get { return captureExcluded; } }

        public long SafeHandleValue
        {
            get { return IsHandleCreated && !IsDisposed ? Handle.ToInt64() : 0L; }
        }

        protected override bool ShowWithoutActivation
        {
            get { return true; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.Style = unchecked((int)NativeMethods.WS_POPUP);
                cp.ExStyle |= NativeMethods.WS_EX_LAYERED
                    | NativeMethods.WS_EX_TRANSPARENT
                    | NativeMethods.WS_EX_NOACTIVATE
                    | NativeMethods.WS_EX_TOPMOST
                    | NativeMethods.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        public HudForm(HudController owner)
        {
            this.owner = owner;
            this.stopButton = new StopButtonForm(owner);
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            StartPosition = FormStartPosition.Manual;
            // Empty window text ensures CUA window enumeration skips this overlay.
            Text = "";
            Size = new Size(1, 1);
            Location = new Point(-32000, -32000);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                try { stopButton.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }

        public void EnsureCreatedHidden()
        {
            if (!IsHandleCreated)
            {
                CreateHandle();
            }
            NativeMethods.ShowWindow(Handle, NativeMethods.SW_HIDE);
            stopButton.EnsureCreatedHidden();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            NativeMethods.SetPropW(Handle, HudPropName, new IntPtr(1));
            ApplyCaptureExclusion();
        }

        private void ApplyCaptureExclusion()
        {
            if (!IsHandleCreated || IsDisposed) return;
            try
            {
                // Strictly WDA_EXCLUDEFROMCAPTURE (0x11) only; never use black-box monitor affinity.
                captureExcluded = NativeMethods.SetWindowDisplayAffinity(Handle, NativeMethods.WDA_EXCLUDEFROMCAPTURE);
            }
            catch
            {
                captureExcluded = false;
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_MOUSEACTIVATE)
            {
                m.Result = new IntPtr(NativeMethods.MA_NOACTIVATE);
                return;
            }
            if (m.Msg == NativeMethods.WM_NCHITTEST)
            {
                m.Result = new IntPtr(NativeMethods.HTTRANSPARENT);
                return;
            }
            if (m.Msg == NativeMethods.WM_NCACTIVATE)
            {
                m.Result = IntPtr.Zero;
                return;
            }
            if (m.Msg == NativeMethods.WM_DPICHANGED || m.Msg == NativeMethods.WM_DISPLAYCHANGE)
            {
                base.WndProc(ref m);
                owner.OnDisplayOrDpiChanged();
                return;
            }
            base.WndProc(ref m);
        }

        public void HideOverlay()
        {
            stopButton.HideButton();
            if (IsHandleCreated && !IsDisposed)
            {
                NativeMethods.ShowWindow(Handle, NativeMethods.SW_HIDE);
            }
        }

        public void EnsureTopMostNoActivate()
        {
            if (!IsHandleCreated || IsDisposed || lastW <= 0 || lastH <= 0) return;
            NativeMethods.SetWindowPos(
                Handle,
                NativeMethods.HWND_TOPMOST,
                lastX,
                lastY,
                lastW,
                lastH,
                NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_NOMOVE | NativeMethods.SWP_NOSIZE | NativeMethods.SWP_NOOWNERZORDER);
            stopButton.EnsureTopMostNoActivate();
        }

        public void RenderAndPosition(string text, IntPtr targetHwnd, int pulseStep, bool ensureShown)
        {
            if (!IsHandleCreated || IsDisposed) return;
            if (!captureExcluded) ApplyCaptureExclusion();

            IntPtr hMonitor = ResolveMonitor(targetHwnd);
            Rectangle monitorRect;
            Rectangle workRect;
            if (!NativeMethods.TryGetMonitorRects(hMonitor, out monitorRect, out workRect))
            {
                Screen primary = Screen.PrimaryScreen;
                monitorRect = primary != null ? primary.Bounds : new Rectangle(0, 0, 1920, 1080);
                workRect = primary != null ? primary.WorkingArea : monitorRect;
            }

            float scale = ResolveDpiScale(hMonitor);
            Rectangle stopSlot;
            using (Bitmap surface = RenderPillBitmap(text, scale, pulseStep, out stopSlot))
            {
                int w = surface.Width;
                int h = surface.Height;
                int padTop = ScalePx(4f, scale);
                int topAnchor = Math.Max(monitorRect.Top, workRect.Top);
                int x = monitorRect.Left + (monitorRect.Width - w) / 2;
                int y = topAnchor + ScalePx(8f, scale) - padTop;
                if (y < monitorRect.Top) y = monitorRect.Top;

                lastX = x;
                lastY = y;
                lastW = w;
                lastH = h;

                CommitLayeredBitmap(surface, x, y);
                if (ensureShown)
                {
                    NativeMethods.ShowWindow(Handle, NativeMethods.SW_SHOWNOACTIVATE);
                    NativeMethods.SetWindowPos(
                        Handle,
                        NativeMethods.HWND_TOPMOST,
                        x,
                        y,
                        w,
                        h,
                        NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW | NativeMethods.SWP_NOOWNERZORDER);
                }
                stopButton.RenderAndPosition(
                    x + stopSlot.X,
                    y + stopSlot.Y,
                    stopSlot.Width,
                    stopSlot.Height,
                    scale,
                    ensureShown);
            }
        }

        private IntPtr ResolveMonitor(IntPtr targetHwnd)
        {
            if (targetHwnd != IntPtr.Zero && NativeMethods.IsWindow(targetHwnd))
            {
                IntPtr mon = NativeMethods.MonitorFromWindow(targetHwnd, NativeMethods.MONITOR_DEFAULTTONEAREST);
                if (mon != IntPtr.Zero) return mon;
            }
            NativeMethods.POINT origin = new NativeMethods.POINT { X = 0, Y = 0 };
            return NativeMethods.MonitorFromPoint(origin, NativeMethods.MONITOR_DEFAULTTOPRIMARY);
        }

        private float ResolveDpiScale(IntPtr hMonitor)
        {
            float scale;
            if (NativeMethods.TryGetMonitorDpiScale(hMonitor, out scale)) return scale;
            try
            {
                uint winDpi = NativeMethods.GetDpiForWindow(Handle);
                if (winDpi >= 96 && winDpi <= 480) return winDpi / 96.0f;
            }
            catch { }
            return 1.0f;
        }

        private static int ScalePx(float px, float scale)
        {
            return Math.Max(1, (int)Math.Round(px * scale));
        }

        private static Bitmap RenderPillBitmap(string text, float scale, int pulseStep, out Rectangle stopSlot)
        {
            string label = string.IsNullOrWhiteSpace(text) ? DefaultHudText : text;
            float fontSizePx = 13.5f * scale;
            int padX = ScalePx(8f, scale);
            int padTop = ScalePx(4f, scale);
            int padBottom = ScalePx(10f, scale);
            int leftPad = ScalePx(14f, scale);
            int rightPad = ScalePx(6f, scale);
            int dotSize = ScalePx(8f, scale);
            int dotGap = ScalePx(8f, scale);
            int sepGap = ScalePx(10f, scale);
            int stopBtnW = ScalePx(58f, scale);
            int stopBtnMarginY = ScalePx(5f, scale);

            FontFamily family = ResolveFontFamily();
            using (var font = new Font(family, fontSizePx, FontStyle.Regular, GraphicsUnit.Pixel))
            using (var measureBmp = new Bitmap(1, 1, PixelFormat.Format32bppPArgb))
            using (var measureG = Graphics.FromImage(measureBmp))
            using (var fmt = new StringFormat(StringFormat.GenericTypographic))
            {
                fmt.FormatFlags |= StringFormatFlags.MeasureTrailingSpaces | StringFormatFlags.NoWrap;
                measureG.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
                SizeF textSize = measureG.MeasureString(label, font, 2000, fmt);
                int textW = (int)Math.Ceiling(textSize.Width);
                int textH = (int)Math.Ceiling(textSize.Height);

                int pillH = Math.Max(ScalePx(34f, scale), textH + ScalePx(14f, scale));
                int pillW = Math.Max(ScalePx(210f, scale), leftPad + dotSize + dotGap + textW + sepGap + stopBtnW + rightPad);
                int bmpW = pillW + padX * 2;
                int bmpH = pillH + padTop + padBottom;

                int stopBtnH = Math.Max(ScalePx(22f, scale), pillH - stopBtnMarginY * 2);
                int stopBtnX = padX + pillW - rightPad - stopBtnW;
                int stopBtnY = padTop + (pillH - stopBtnH) / 2;
                stopSlot = new Rectangle(stopBtnX, stopBtnY, stopBtnW, stopBtnH);

                var bmp = new Bitmap(bmpW, bmpH, PixelFormat.Format32bppPArgb);
                using (Graphics g = Graphics.FromImage(bmp))
                {
                    g.Clear(Color.FromArgb(0, 0, 0, 0));
                    g.SmoothingMode = SmoothingMode.AntiAlias;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.CompositingQuality = CompositingQuality.HighQuality;
                    // AntiAliasGridFit avoids ClearType color/alpha fringing on 32bppPArgb surfaces.
                    g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;

                    RectangleF pillRect = new RectangleF(padX, padTop, pillW, pillH);
                    float radius = pillH / 2.0f;

                    // Soft translucent drop shadow beneath the capsule.
                    int[] shadowAlphas = new int[] { 12, 18, 24 };
                    float[] shadowExpand = new float[] { 3.0f * scale, 1.8f * scale, 0.8f * scale };
                    float[] shadowOffsetY = new float[] { 4.0f * scale, 2.8f * scale, 1.6f * scale };
                    for (int i = 0; i < shadowAlphas.Length; i++)
                    {
                        float ex = shadowExpand[i];
                        RectangleF sr = new RectangleF(
                            pillRect.X - ex,
                            pillRect.Y + shadowOffsetY[i] - ex * 0.5f,
                            pillRect.Width + ex * 2f,
                            pillRect.Height + ex);
                        using (GraphicsPath sp = CreatePillPath(sr, sr.Height / 2.0f))
                        using (var sb = new SolidBrush(Color.FromArgb(shadowAlphas[i], 0, 0, 0)))
                        {
                            g.FillPath(sb, sp);
                        }
                    }

                    // Translucent dark-slate pill fill (~78% opacity).
                    using (GraphicsPath pillPath = CreatePillPath(pillRect, radius))
                    {
                        using (var fill = new LinearGradientBrush(
                            pillRect,
                            Color.FromArgb(204, 24, 30, 42),
                            Color.FromArgb(196, 15, 20, 30),
                            LinearGradientMode.Vertical))
                        {
                            g.FillPath(fill, pillPath);
                        }

                        // Subtle translucent inner/edge hairline border.
                        RectangleF borderRect = new RectangleF(
                            pillRect.X + 0.5f,
                            pillRect.Y + 0.5f,
                            pillRect.Width - 1.0f,
                            pillRect.Height - 1.0f);
                        using (GraphicsPath borderPath = CreatePillPath(borderRect, Math.Max(1f, radius - 0.5f)))
                        using (var borderPen = new Pen(Color.FromArgb(52, 255, 255, 255), Math.Max(1.0f, 1.0f * scale)))
                        {
                            g.DrawPath(borderPen, borderPath);
                        }
                    }

                    // Subtle pulsing blue indicator dot on the left.
                    float dotX = pillRect.X + leftPad;
                    float dotY = pillRect.Y + (pillH - dotSize) / 2.0f;
                    int[] glowAlphas = new int[] { 70, 105, 130, 95 };
                    int glowAlpha = glowAlphas[pulseStep & 3];
                    float glowPad = 3.0f * scale;
                    using (var glowBrush = new SolidBrush(Color.FromArgb(glowAlpha, 96, 165, 250)))
                    {
                        g.FillEllipse(glowBrush, dotX - glowPad, dotY - glowPad, dotSize + glowPad * 2f, dotSize + glowPad * 2f);
                    }
                    using (var dotBrush = new SolidBrush(Color.FromArgb(245, 96, 165, 250)))
                    {
                        g.FillEllipse(dotBrush, dotX, dotY, dotSize, dotSize);
                    }

                    // Crisp label text ("AI正在控制电脑" or live step/app label).
                    float textX = dotX + dotSize + dotGap;
                    float textY = pillRect.Y + (pillH - textSize.Height) / 2.0f - (0.5f * scale);
                    using (var textBrush = new SolidBrush(Color.FromArgb(248, 248, 250, 252)))
                    {
                        g.DrawString(label, font, textBrush, new PointF(textX, textY), fmt);
                    }

                    // Subtle divider before right-edge emergency stop button.
                    float divX = stopBtnX - ScalePx(5f, scale);
                    using (var divPen = new Pen(Color.FromArgb(44, 255, 255, 255), Math.Max(1.0f, 1.0f * scale)))
                    {
                        g.DrawLine(divPen, divX, pillRect.Y + ScalePx(8f, scale), divX, pillRect.Bottom - ScalePx(8f, scale));
                    }
                }
                return bmp;
            }
        }

        internal static FontFamily ResolveFontFamily()
        {
            string[] preferred = new string[] { "Microsoft YaHei UI", "Microsoft YaHei", "Segoe UI" };
            for (int i = 0; i < preferred.Length; i++)
            {
                try
                {
                    return new FontFamily(preferred[i]);
                }
                catch { }
            }
            return SystemFonts.MessageBoxFont.FontFamily;
        }

        internal static GraphicsPath CreatePillPath(RectangleF rect, float radius)
        {
            float r = Math.Min(radius, Math.Min(rect.Width, rect.Height) / 2.0f);
            float d = r * 2.0f;
            var path = new GraphicsPath();
            if (d <= 0.5f)
            {
                path.AddRectangle(rect);
                return path;
            }
            path.AddArc(rect.X, rect.Y, d, d, 180f, 90f);
            path.AddArc(rect.Right - d, rect.Y, d, d, 270f, 90f);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0f, 90f);
            path.AddArc(rect.X, rect.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }

        private void CommitLayeredBitmap(Bitmap bitmap, int x, int y)
        {
            CommitLayeredBitmapStatic(Handle, bitmap, x, y);
        }
    }

    private static void CommitLayeredBitmapStatic(IntPtr hwnd, Bitmap bitmap, int x, int y)
    {
        IntPtr screenDc = NativeMethods.GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) return;
        IntPtr memDc = NativeMethods.CreateCompatibleDC(screenDc);
        if (memDc == IntPtr.Zero)
        {
            NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
            return;
        }

        IntPtr hBitmap = IntPtr.Zero;
        IntPtr oldBitmap = IntPtr.Zero;
        try
        {
            hBitmap = bitmap.GetHbitmap(Color.FromArgb(0));
            oldBitmap = NativeMethods.SelectObject(memDc, hBitmap);

            var size = new NativeMethods.SIZE { cx = bitmap.Width, cy = bitmap.Height };
            var srcPt = new NativeMethods.POINT { X = 0, Y = 0 };
            var dstPt = new NativeMethods.POINT { X = x, Y = y };
            var blend = new NativeMethods.BLENDFUNCTION
            {
                BlendOp = NativeMethods.AC_SRC_OVER,
                BlendFlags = 0,
                SourceConstantAlpha = 255,
                AlphaFormat = NativeMethods.AC_SRC_ALPHA
            };

            NativeMethods.UpdateLayeredWindow(
                hwnd,
                screenDc,
                ref dstPt,
                ref size,
                memDc,
                ref srcPt,
                0,
                ref blend,
                NativeMethods.ULW_ALPHA);
        }
        finally
        {
            if (oldBitmap != IntPtr.Zero) NativeMethods.SelectObject(memDc, oldBitmap);
            if (hBitmap != IntPtr.Zero) NativeMethods.DeleteObject(hBitmap);
            NativeMethods.DeleteDC(memDc);
            NativeMethods.ReleaseDC(IntPtr.Zero, screenDc);
        }
    }

    private static class NativeMethods
    {
        public const uint WS_POPUP = 0x80000000;
        public const int WS_EX_TOPMOST = 0x00000008;
        public const int WS_EX_TRANSPARENT = 0x00000020;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_LAYERED = 0x00080000;
        public const int WS_EX_NOACTIVATE = 0x08000000;

        public const int WM_MOUSEACTIVATE = 0x0021;
        public const int MA_NOACTIVATE = 3;
        public const int WM_NCHITTEST = 0x0084;
        public const int HTTRANSPARENT = -1;
        public const int WM_NCACTIVATE = 0x0086;
        public const int WM_LBUTTONDOWN = 0x0201;
        public const int WM_LBUTTONUP = 0x0202;
        public const int WM_DISPLAYCHANGE = 0x007E;
        public const int WM_DPICHANGED = 0x02E0;

        public const int SW_HIDE = 0;
        public const int SW_SHOWNOACTIVATE = 4;

        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public const uint SWP_NOSIZE = 0x0001;
        public const uint SWP_NOMOVE = 0x0002;
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;
        public const uint SWP_NOOWNERZORDER = 0x0200;

        public const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;

        public const uint ULW_ALPHA = 0x00000002;
        public const byte AC_SRC_OVER = 0x00;
        public const byte AC_SRC_ALPHA = 0x01;

        public const uint MONITOR_DEFAULTTOPRIMARY = 1;
        public const uint MONITOR_DEFAULTTONEAREST = 2;
        public const int MDT_EFFECTIVE_DPI = 0;

        public const uint SYNCHRONIZE = 0x00100000;
        public const uint WAIT_OBJECT_0 = 0x00000000;
        public const uint INFINITE = 0xFFFFFFFF;

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct SIZE
        {
            public int cx;
            public int cy;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MONITORINFO
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
        }

        [StructLayout(LayoutKind.Sequential, Pack = 1)]
        public struct BLENDFUNCTION
        {
            public byte BlendOp;
            public byte BlendFlags;
            public byte SourceConstantAlpha;
            public byte AlphaFormat;
        }

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowDisplayAffinity(IntPtr hWnd, uint dwAffinity);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetPropW(IntPtr hWnd, string lpString, IntPtr hData);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowPos(
            IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UpdateLayeredWindow(
            IntPtr hwnd,
            IntPtr hdcDst,
            ref POINT pptDst,
            ref SIZE psize,
            IntPtr hdcSrc,
            ref POINT pptSrc,
            int crKey,
            ref BLENDFUNCTION pblend,
            uint dwFlags);

        [DllImport("user32.dll")]
        public static extern IntPtr GetDC(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

        [DllImport("gdi32.dll", SetLastError = true)]
        public static extern IntPtr CreateCompatibleDC(IntPtr hdc);

        [DllImport("gdi32.dll", SetLastError = true)]
        public static extern bool DeleteDC(IntPtr hdc);

        [DllImport("gdi32.dll", SetLastError = true)]
        public static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);

        [DllImport("gdi32.dll", SetLastError = true)]
        public static extern bool DeleteObject(IntPtr hObject);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

        [DllImport("shcore.dll")]
        public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        [DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        private static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("shcore.dll")]
        private static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

        [DllImport("kernel32.dll")]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr CreateEventW(IntPtr lpEventAttributes, bool bManualReset, bool bInitialState, string lpName);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern IntPtr OpenEventW(uint dwDesiredAccess, bool bInheritHandle, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool SetEvent(IntPtr hEvent);

        public static bool TryGetMonitorRects(IntPtr hMonitor, out Rectangle monitorRect, out Rectangle workRect)
        {
            monitorRect = Rectangle.Empty;
            workRect = Rectangle.Empty;
            if (hMonitor == IntPtr.Zero) return false;
            try
            {
                var info = new MONITORINFO();
                info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (!GetMonitorInfoW(hMonitor, ref info)) return false;
                int mw = info.rcMonitor.Right - info.rcMonitor.Left;
                int mh = info.rcMonitor.Bottom - info.rcMonitor.Top;
                if (mw <= 0 || mh <= 0) return false;
                monitorRect = Rectangle.FromLTRB(info.rcMonitor.Left, info.rcMonitor.Top, info.rcMonitor.Right, info.rcMonitor.Bottom);
                workRect = Rectangle.FromLTRB(info.rcWork.Left, info.rcWork.Top, info.rcWork.Right, info.rcWork.Bottom);
                return true;
            }
            catch
            {
                return false;
            }
        }

        public static bool TryGetMonitorDpiScale(IntPtr hMonitor, out float scale)
        {
            scale = 1.0f;
            if (hMonitor == IntPtr.Zero) return false;
            try
            {
                uint dpiX;
                uint dpiY;
                if (GetDpiForMonitor(hMonitor, MDT_EFFECTIVE_DPI, out dpiX, out dpiY) == 0 && dpiX >= 96 && dpiX <= 480)
                {
                    scale = dpiX / 96.0f;
                    return true;
                }
            }
            catch { }
            return false;
        }

        public static void TryEnablePerMonitorDpiV2()
        {
            try
            {
                if (SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return;
            }
            catch { }
            try
            {
                SetProcessDpiAwareness(2);
                return;
            }
            catch { }
            try { SetProcessDPIAware(); } catch { }
        }
    }
}
