using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Media;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

// Native non-activating bottom-right desktop toast notifier for Gemini Office.
// Speaks 4-byte little-endian length-prefixed UTF-8 JSON over stdin/stdout.
internal static class ToastNotifier
{
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private const int MaxFrameBytes = 262144;
    private const int MaxVisibleCards = 3;
    private const int MaxInfoAutoCloseMs = 7000;
    private const int DefaultAutoCloseMs = 7000;
    private const string WindowTitlePrefix = "GeminiOfficeToast_";

    private static readonly object StdoutLock = new object();

    public static void Run(Dictionary<string, object> input, string[] args)
    {
        using (var reader = new BinaryReader(Console.OpenStandardInput(), Utf8))
        {
            Run(reader, args, input);
        }
    }

    public static void Run(BinaryReader input, string[] args)
    {
        Run(input, args, null);
    }

    public static void Run(BinaryReader input, string[] args, Dictionary<string, object> initialMessage)
    {
        NativeMethods.TryEnablePerMonitorDpiV2();
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += delegate { };
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        int browserPid = ResolveBrowserPid(args);
        IntPtr browserParentHwnd = ResolveParentWindow(args);
        using (var output = new BinaryWriter(Console.OpenStandardOutput(), Utf8))
        using (var context = new ApplicationContext())
        using (var dispatcher = new UiDispatcher())
        using (var manager = new ToastManager(browserPid, browserParentHwnd, output, context))
        {
            if (initialMessage != null && initialMessage.ContainsKey("op"))
            {
                manager.HandleCommand(initialMessage);
            }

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
                            Dictionary<string, object> captured = msg;
                            try
                            {
                                dispatcher.BeginInvoke((MethodInvoker)delegate
                                {
                                    try { manager.HandleCommand(captured); } catch { }
                                });
                            }
                            catch
                            {
                                break;
                            }
                        }
                    }
                }
                catch (EndOfStreamException) { }
                catch (IOException) { }
                catch (ObjectDisposedException) { }
                finally
                {
                    try
                    {
                        if (!dispatcher.IsDisposed && dispatcher.IsHandleCreated)
                        {
                            dispatcher.BeginInvoke((MethodInvoker)delegate
                            {
                                manager.Shutdown();
                            });
                        }
                    }
                    catch { }

                    // Guarantee prompt exit if the UI thread is already tearing down.
                    Thread.Sleep(600);
                    Environment.Exit(0);
                }
            });
            readerThread.IsBackground = true;
            readerThread.Start();

            Application.Run(context);
        }
    }

    internal sealed class MultiplexedNotifier : IDisposable
    {
        private readonly ManualResetEventSlim ready = new ManualResetEventSlim(false);
        private readonly Thread uiThread;
        private readonly Action<string> emitFrame;
        private UiDispatcher dispatcher;
        private ToastManager manager;
        private int disposed;

        public MultiplexedNotifier(string[] args, Action<string> emitFrame)
        {
            this.emitFrame = emitFrame;
            int browserPid = ResolveBrowserPid(args);
            IntPtr browserParentHwnd = ResolveParentWindow(args);
            uiThread = new Thread(delegate()
            {
                try
                {
                    NativeMethods.TryEnablePerMonitorDpiV2();
                    Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                    Application.ThreadException += delegate { };
                    Application.EnableVisualStyles();
                    using (var context = new ApplicationContext())
                    using (var disp = new UiDispatcher())
                    using (var mgr = new ToastManager(browserPid, browserParentHwnd, null, context, emitFrame))
                    {
                        dispatcher = disp;
                        manager = mgr;
                        ready.Set();
                        Application.Run(context);
                    }
                }
                catch
                {
                    ready.Set();
                }
                finally
                {
                    dispatcher = null;
                    manager = null;
                }
            });
            uiThread.SetApartmentState(ApartmentState.STA);
            uiThread.IsBackground = true;
            uiThread.Start();
        }

        public void Enqueue(Dictionary<string, object> msg)
        {
            if (Volatile.Read(ref disposed) != 0 || msg == null) return;
            if (!ready.Wait(3000)) { DeliveryError(msg); return; }
            var disp = dispatcher;
            var mgr = manager;
            if (disp == null || mgr == null || disp.IsDisposed || !disp.IsHandleCreated) { DeliveryError(msg); return; }
            try
            {
                disp.BeginInvoke((MethodInvoker)delegate
                {
                    try { mgr.HandleCommand(msg); } catch { DeliveryError(msg); }
                });
            }
            catch { DeliveryError(msg); }
        }

        private void DeliveryError(Dictionary<string, object> msg)
        {
            if (GetString(msg, "op") != "show") return;
            try { emitFrame(new JavaScriptSerializer().Serialize(new {
                channel = "notifier", @event = "delivery_error", id = GetString(msg, "id")
            })); } catch { }
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            try { ready.Wait(500); } catch { }
            var disp = dispatcher;
            var mgr = manager;
            if (disp != null && mgr != null && !disp.IsDisposed && disp.IsHandleCreated)
            {
                try
                {
                    disp.BeginInvoke((MethodInvoker)delegate
                    {
                        try { mgr.Shutdown(); } catch { }
                    });
                }
                catch { }
            }
            try { uiThread.Join(600); } catch { }
            ready.Dispose();
        }
    }

    private static IntPtr ResolveParentWindow(string[] args)
    {
        if (args != null)
        {
            const string prefix = "--parent-window=";
            for (int i = 0; i < args.Length; i++)
            {
                string arg = args[i];
                long hwndVal;
                if (arg != null && arg.StartsWith(prefix, StringComparison.Ordinal) &&
                    long.TryParse(arg.Substring(prefix.Length), out hwndVal) && hwndVal != 0)
                {
                    return new IntPtr(hwndVal);
                }
            }
        }
        return IntPtr.Zero;
    }

    private static int ResolveBrowserPid(string[] args)
    {
        int pid;
        if (ProjectFolderHost.TryGetBrowserParentPid(args, out pid) && pid > 0)
        {
            return pid;
        }
        IntPtr parentHwnd = ResolveParentWindow(args);
        if (parentHwnd != IntPtr.Zero)
        {
            uint winPid;
            NativeMethods.GetWindowThreadProcessId(parentHwnd, out winPid);
            if (winPid > 0 && winPid <= int.MaxValue)
            {
                return (int)winPid;
            }
        }
        return 0;
    }

    private sealed class UiDispatcher : Control
    {
        public UiDispatcher()
        {
            CreateHandle();
        }
    }

    private sealed class ToastItem
    {
        public string Id;
        public string Level;
        public string Title;
        public string Body;
        public string Meta;
        public int AutoCloseMs;
        public string PrimaryLabel;
        public string SecondaryLabel;
        public bool Sound;
        public bool Once;
        public string OnceKey;
        public bool CheckForegroundIfSuppress;
        public bool? BrowserFocusedOnTab;
        public int? TabId;
        public int? WindowId;
        public int Priority;
        public long Order;
    }

    private sealed class ToastManager : IDisposable
    {
        private readonly int browserPid;
        private readonly string browserImagePath;
        private readonly int browserSessionId;
        private readonly IntPtr browserParentHwnd;
        private readonly int selfPid;
        private readonly BinaryWriter output;
        private readonly Action<string> emitJson;
        private readonly ApplicationContext appContext;
        private readonly JavaScriptSerializer serializer = new JavaScriptSerializer();
        private readonly List<ToastForm> visibleCards = new List<ToastForm>();
        private readonly List<ToastItem> overflowQueue = new List<ToastItem>();
        private readonly System.Windows.Forms.Timer tickTimer;
        private long lastTickTimestamp;
        private long orderCounter;
        private bool shuttingDown;
        private bool inLayout;
        private DateTime nextReceiptCleanupUtc;

        public ToastManager(int browserPid, IntPtr browserParentHwnd, BinaryWriter output, ApplicationContext appContext, Action<string> emitJson = null)
        {
            this.browserPid = browserPid;
            this.browserParentHwnd = browserParentHwnd;
            using (var selfProc = Process.GetCurrentProcess()) { this.selfPid = selfProc.Id; }
            string imgPath = null;
            int sessId = -1;
            if (browserPid > 0)
            {
                try
                {
                    using (var bp = Process.GetProcessById(browserPid))
                    {
                        imgPath = bp.MainModule != null ? bp.MainModule.FileName : null;
                        sessId = bp.SessionId;
                    }
                }
                catch { }
            }
            this.browserImagePath = imgPath;
            this.browserSessionId = sessId;
            this.output = output;
            this.emitJson = emitJson;
            this.appContext = appContext;
            this.tickTimer = new System.Windows.Forms.Timer { Interval = 40 };
            this.tickTimer.Tick += OnTimerTick;
        }

        public void HandleCommand(Dictionary<string, object> msg)
        {
            if (shuttingDown || msg == null) return;
            string op = GetString(msg, "op");
            if (op == "show")
            {
                Present(ParseItem(msg), false);
            }
            else if (op == "dismiss")
            {
                HandleDismiss(GetString(msg, "id"));
            }
            else if (op == "dismiss_tab")
            {
                HandleDismissTab(GetNullableInt(msg, "tabId"));
            }
            else if (op == "close_all")
            {
                HandleCloseAll();
            }
        }

        private void Present(ToastItem item, bool fromQueue)
        {
            if (!item.Once) { ShowItem(item, null, fromQueue); return; }
            string dedupSource = !string.IsNullOrWhiteSpace(item.OnceKey) ? item.OnceKey : item.Id;
            string digest;
            using (var sha = SHA256.Create())
                digest = BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(dedupSource))).Replace("-", "");
            try
            {
                var folder = Directory.CreateDirectory(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "office-jobs", ".toast-receipts"));
                var path = Path.Combine(folder.FullName, digest + ".shown");
                using (var gate = new Mutex(false, @"Local\GeminiOfficeToast-" + digest))
                {
                    bool acquired;
                    try { acquired = gate.WaitOne(0); } catch (AbandonedMutexException) { acquired = true; }
                    if (!acquired) { EmitEvent("queued", item.Id); return; }
                    try
                    {
                        var cutoff = DateTime.UtcNow.AddDays(-1);
                        if (File.Exists(path) && File.GetLastWriteTimeUtc(path) >= cutoff)
                        {
                            Emit(new Dictionary<string, object> {{"event","shown"},{"id",item.Id},{"replayed",true}});
                            if (visibleCards.Count == 0 && overflowQueue.Count == 0) EmitEmpty();
                            return;
                        }
                        ShowItem(item, path, fromQueue);
                        if (DateTime.UtcNow >= nextReceiptCleanupUtc)
                        {
                            nextReceiptCleanupUtc = DateTime.UtcNow.AddHours(12);
                            foreach (var old in folder.EnumerateFiles("*.shown"))
                                if (old.LastWriteTimeUtc < cutoff) { try { old.Delete(); } catch (IOException) {} }
                        }
                    }
                    finally { gate.ReleaseMutex(); }
                }
            }
            catch (IOException) { EmitEvent("delivery_error", item.Id); }
            catch (UnauthorizedAccessException) { EmitEvent("delivery_error", item.Id); }
        }

        private void AcknowledgeVisible(ToastForm card, string receipt)
        {
            if (!card.IsHandleCreated || !NativeMethods.IsWindowVisible(card.Handle))
            {
                EmitEvent("delivery_error", card.Item.Id);
                return;
            }
            if (receipt != null) File.WriteAllText(receipt, DateTime.UtcNow.ToString("o"), Utf8);
            EmitEvent("shown", card.Item.Id);
        }

        private void ShowItem(ToastItem item, string receipt, bool fromQueue)
        {
            // Honor caller-provided browserFocusedOnTab (from chrome.windows.getLastFocused) directly;
            // never bypass focus suppression via GetIdleMs().
            bool isFocused = item.BrowserFocusedOnTab.HasValue
                ? item.BrowserFocusedOnTab.Value
                : IsBrowserForeground();
            if (item.CheckForegroundIfSuppress && isFocused)
            {
                EmitEvent("suppressed_foreground", item.Id);
                if (visibleCards.Count == 0 && overflowQueue.Count == 0)
                {
                    EmitEmpty();
                }
                return;
            }

            bool darkTheme = IsWindowsDarkTheme();

            // Update existing visible card in place (dedup without flicker or chime spam).
            for (int i = 0; i < visibleCards.Count; i++)
            {
                if (string.Equals(visibleCards[i].Item.Id, item.Id, StringComparison.Ordinal))
                {
                    int oldPriority = visibleCards[i].Item.Priority;
                    visibleCards[i].UpdateContent(item, darkTheme);
                    LayoutAll();
                    EnsureTimerRunning();
                    AcknowledgeVisible(visibleCards[i], receipt);
                    if (item.Sound && item.Priority > oldPriority)
                    {
                        ChimePlayer.PlayAsync(item.Level);
                    }
                    return;
                }
            }

            // Update existing queued item in place.
            for (int i = 0; i < overflowQueue.Count; i++)
            {
                if (string.Equals(overflowQueue[i].Id, item.Id, StringComparison.Ordinal))
                {
                    overflowQueue[i] = item;
                    UpdateOverflowBadges();
                    EmitEvent("queued", item.Id);
                    return;
                }
            }

            // Enforce max 3 visible cards: evict oldest info before warn/urgent; never evict urgent/warn cards.
            if (visibleCards.Count >= MaxVisibleCards)
            {
                ToastForm victim = FindEvictionVictim(item);
                if (victim != null)
                {
                    string victimId = victim.Item.Id;
                    visibleCards.Remove(victim);
                    victim.DismissQuietly();
                    EmitDismiss(victimId, "replaced");
                }
                else
                {
                    overflowQueue.Add(item);
                    EmitEvent("queued", item.Id);
                    UpdateOverflowBadges();
                    if (item.Sound && item.Priority > 0)
                    {
                        ChimePlayer.PlayAsync(item.Level);
                    }
                    return;
                }
            }

            ToastForm card = new ToastForm(this, item, darkTheme);
            visibleCards.Add(card);
            UpdateOverflowBadges();
            LayoutAll();
            EnsureTimerRunning();
            AcknowledgeVisible(card, receipt);
            if (item.Sound && !fromQueue)
            {
                ChimePlayer.PlayAsync(item.Level);
            }
        }

        private ToastForm FindEvictionVictim(ToastItem incoming)
        {
            // Never evict warn/urgent cards; evict the oldest info card if one is visible.
            ToastForm oldestInfo = null;
            for (int i = 0; i < visibleCards.Count; i++)
            {
                ToastForm c = visibleCards[i];
                if (c.Item.Priority == 0)
                {
                    if (oldestInfo == null || c.Item.Order < oldestInfo.Item.Order)
                    {
                        oldestInfo = c;
                    }
                }
            }
            return oldestInfo;
        }

        private void HandleDismiss(string id)
        {
            if (string.IsNullOrEmpty(id)) return;
            bool changed = false;

            for (int i = visibleCards.Count - 1; i >= 0; i--)
            {
                if (string.Equals(visibleCards[i].Item.Id, id, StringComparison.Ordinal))
                {
                    ToastForm card = visibleCards[i];
                    visibleCards.RemoveAt(i);
                    card.DismissQuietly();
                    changed = true;
                }
            }

            for (int i = overflowQueue.Count - 1; i >= 0; i--)
            {
                if (string.Equals(overflowQueue[i].Id, id, StringComparison.Ordinal))
                {
                    overflowQueue.RemoveAt(i);
                    changed = true;
                }
            }

            if (changed)
            {
                PromoteAndReflow();
            }
        }

        private void HandleDismissTab(int? tabId)
        {
            if (!tabId.HasValue) return;
            int target = tabId.Value;
            bool changed = false;

            for (int i = visibleCards.Count - 1; i >= 0; i--)
            {
                if (visibleCards[i].Item.TabId.HasValue && visibleCards[i].Item.TabId.Value == target)
                {
                    ToastForm card = visibleCards[i];
                    visibleCards.RemoveAt(i);
                    card.DismissQuietly();
                    changed = true;
                }
            }

            for (int i = overflowQueue.Count - 1; i >= 0; i--)
            {
                if (overflowQueue[i].TabId.HasValue && overflowQueue[i].TabId.Value == target)
                {
                    overflowQueue.RemoveAt(i);
                    changed = true;
                }
            }

            if (changed)
            {
                PromoteAndReflow();
            }
        }

        private void HandleCloseAll()
        {
            bool hadAny = visibleCards.Count > 0 || overflowQueue.Count > 0;
            for (int i = visibleCards.Count - 1; i >= 0; i--)
            {
                visibleCards[i].DismissQuietly();
            }
            visibleCards.Clear();
            overflowQueue.Clear();
            tickTimer.Stop();
            if (hadAny)
            {
                EmitEmpty();
            }
        }

        public void OnCardActionClicked(ToastForm card, string button)
        {
            if (shuttingDown || card == null) return;
            ToastItem item = card.Item;

            if (browserPid > 0)
            {
                try { NativeMethods.AllowSetForegroundWindow((uint)browserPid); }
                catch { }
            }
            // Grant foreground handoff to ASFW_ANY as well so multi-process Chrome / PWA windows
            // can rise cleanly when chrome.windows.update(focused: true) runs after a user click.
            try { NativeMethods.AllowSetForegroundWindow(NativeMethods.ASFW_ANY); }
            catch { }

            var payload = new Dictionary<string, object>();
            payload["event"] = "click";
            payload["id"] = item.Id;
            payload["tabId"] = item.TabId.HasValue ? (object)item.TabId.Value : null;
            payload["windowId"] = item.WindowId.HasValue ? (object)item.WindowId.Value : null;
            payload["button"] = button;
            Emit(payload);

            visibleCards.Remove(card);
            card.DismissQuietly();
            PromoteAndReflow();
        }

        public void OnCardCloseClicked(ToastForm card)
        {
            if (shuttingDown || card == null) return;
            string id = card.Item.Id;
            visibleCards.Remove(card);
            card.DismissQuietly();
            EmitDismiss(id, "user");
            PromoteAndReflow();
        }

        public void OnCardMuteClicked(ToastForm card)
        {
            if (shuttingDown || card == null) return;
            string id = card.Item.Id;

            var mutePayload = new Dictionary<string, object>();
            mutePayload["event"] = "mute";
            mutePayload["minutes"] = 30;
            Emit(mutePayload);

            visibleCards.Remove(card);
            card.DismissQuietly();
            EmitDismiss(id, "user");
            PromoteAndReflow();
        }

        private void OnTimerTick(object sender, EventArgs e)
        {
            if (shuttingDown) return;
            long now = Stopwatch.GetTimestamp();
            double deltaMs = lastTickTimestamp > 0
                ? (now - lastTickTimestamp) * 1000.0 / Stopwatch.Frequency
                : 40.0;
            lastTickTimestamp = now;
            if (deltaMs < 0 || deltaMs > 500) deltaMs = 40.0;

            List<ToastForm> expired = null;
            bool anyTimed = false;

            for (int i = 0; i < visibleCards.Count; i++)
            {
                ToastForm card = visibleCards[i];
                if (card.Item.AutoCloseMs <= 0) continue;
                anyTimed = true;
                if (card.AdvanceAutoClose(deltaMs))
                {
                    if (expired == null) expired = new List<ToastForm>();
                    expired.Add(card);
                }
            }

            if (expired != null)
            {
                for (int i = 0; i < expired.Count; i++)
                {
                    ToastForm card = expired[i];
                    if (visibleCards.Remove(card))
                    {
                        string id = card.Item.Id;
                        card.DismissQuietly();
                        EmitDismiss(id, "timeout");
                    }
                }
                PromoteAndReflow();
            }
            else if (!anyTimed)
            {
                tickTimer.Stop();
            }
        }

        private void PromoteAndReflow()
        {
            while (visibleCards.Count < MaxVisibleCards && overflowQueue.Count > 0)
            {
                int bestIdx = 0;
                for (int i = 1; i < overflowQueue.Count; i++)
                {
                    if (overflowQueue[i].Priority > overflowQueue[bestIdx].Priority ||
                        (overflowQueue[i].Priority == overflowQueue[bestIdx].Priority &&
                         overflowQueue[i].Order < overflowQueue[bestIdx].Order))
                    {
                        bestIdx = i;
                    }
                }
                ToastItem next = overflowQueue[bestIdx];
                overflowQueue.RemoveAt(bestIdx);
                Present(next, true);
            }

            UpdateOverflowBadges();
            LayoutAll();
            EnsureTimerRunning();

            if (visibleCards.Count == 0 && overflowQueue.Count == 0)
            {
                tickTimer.Stop();
                EmitEmpty();
            }
        }

        private void UpdateOverflowBadges()
        {
            int count = overflowQueue.Count;
            for (int i = 0; i < visibleCards.Count; i++)
            {
                visibleCards[i].SetOverflowCount(i == 0 ? count : 0);
            }
        }

        public void OnCardDpiChanged()
        {
            if (shuttingDown || inLayout) return;
            LayoutAll();
        }

        private IntPtr FindVisibleWindowForPid(int pid)
        {
            if (pid <= 0) return IntPtr.Zero;
            IntPtr best = IntPtr.Zero;
            long bestArea = 0;
            NativeMethods.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                if (!NativeMethods.IsWindowVisible(hwnd) || NativeMethods.IsIconic(hwnd)) return true;
                uint winPid;
                NativeMethods.GetWindowThreadProcessId(hwnd, out winPid);
                if (!IsSameBrowserProcess((int)winPid)) return true;
                NativeMethods.RECT rect;
                if (!NativeMethods.GetWindowRect(hwnd, out rect)) return true;
                long w = (long)rect.Right - rect.Left;
                long h = (long)rect.Bottom - rect.Top;
                if (w <= 0 || h <= 0) return true;
                long area = w * h;
                if (area > bestArea)
                {
                    bestArea = area;
                    best = hwnd;
                }
                return true;
            }, IntPtr.Zero);
            return best;
        }

        private void ResolveTargetMonitor(out Rectangle workArea, out float monitorScale)
        {
            workArea = Screen.PrimaryScreen.WorkingArea;
            monitorScale = visibleCards.Count > 0 ? visibleCards[0].DpiScale : 1.0f;

            IntPtr targetHwnd = IntPtr.Zero;
            IntPtr fg = NativeMethods.GetForegroundWindow();
            if (fg != IntPtr.Zero && NativeMethods.IsWindow(fg) &&
                NativeMethods.IsWindowVisible(fg) && !NativeMethods.IsIconic(fg))
            {
                uint fgPid;
                NativeMethods.GetWindowThreadProcessId(fg, out fgPid);
                if (fgPid != 0 && (int)fgPid != selfPid)
                {
                    NativeMethods.RECT fgRect;
                    if (NativeMethods.GetWindowRect(fg, out fgRect) &&
                        fgRect.Right > fgRect.Left && fgRect.Bottom > fgRect.Top)
                    {
                        targetHwnd = fg;
                    }
                }
            }

            if (targetHwnd == IntPtr.Zero && browserParentHwnd != IntPtr.Zero &&
                NativeMethods.IsWindow(browserParentHwnd) && !NativeMethods.IsIconic(browserParentHwnd))
            {
                targetHwnd = browserParentHwnd;
            }

            if (targetHwnd == IntPtr.Zero && browserPid > 0)
            {
                targetHwnd = FindVisibleWindowForPid(browserPid);
            }

            IntPtr hMonitor = IntPtr.Zero;
            if (targetHwnd != IntPtr.Zero)
            {
                try
                {
                    hMonitor = NativeMethods.MonitorFromWindow(targetHwnd, NativeMethods.MONITOR_DEFAULTTONEAREST);
                }
                catch
                {
                    hMonitor = IntPtr.Zero;
                }
            }

            if (hMonitor != IntPtr.Zero)
            {
                Rectangle monWork;
                if (NativeMethods.TryGetMonitorWorkArea(hMonitor, out monWork))
                {
                    workArea = monWork;
                }
                else
                {
                    try
                    {
                        Screen scr = Screen.FromHandle(targetHwnd);
                        if (scr != null && scr.WorkingArea.Width > 0 && scr.WorkingArea.Height > 0)
                        {
                            workArea = scr.WorkingArea;
                        }
                    }
                    catch { }
                }

                float monScale;
                if (NativeMethods.TryGetMonitorDpiScale(hMonitor, out monScale))
                {
                    monitorScale = monScale;
                }
            }
        }

        private void LayoutAll()
        {
            if (visibleCards.Count == 0 || inLayout) return;
            inLayout = true;
            try
            {
                Rectangle workArea;
                float scale;
                ResolveTargetMonitor(out workArea, out scale);

                for (int i = 0; i < visibleCards.Count; i++)
                {
                    visibleCards[i].UpdateDpiScale(scale);
                }

                int margin = Math.Max(8, (int)Math.Round(16 * scale));
                int gap = Math.Max(6, (int)Math.Round(10 * scale));
                int cardWidth = visibleCards[0].Width;
                int x = workArea.Right - margin - cardWidth;
                if (x < workArea.Left + margin) x = workArea.Left + margin;

                int bottomY = workArea.Bottom - margin;

                // Avoid overlapping visible toast windows owned by another browser profile instance.
                int? foreignTop = FindLowestForeignToastTop(workArea, x, cardWidth, margin);
                if (foreignTop.HasValue && foreignTop.Value - gap < bottomY)
                {
                    int totalHeight = 0;
                    for (int i = 0; i < visibleCards.Count; i++)
                    {
                        totalHeight += visibleCards[i].Height + (i > 0 ? gap : 0);
                    }
                    if (foreignTop.Value - gap - totalHeight >= workArea.Top + margin)
                    {
                        bottomY = foreignTop.Value - gap;
                    }
                }

                int cursorY = bottomY;
                for (int i = 0; i < visibleCards.Count; i++)
                {
                    ToastForm card = visibleCards[i];
                    int y = cursorY - card.Height;
                    if (y < workArea.Top + margin) y = workArea.Top + margin;
                    card.PositionNoActivate(x, y);
                    cursorY = y - gap;
                }
            }
            finally
            {
                inLayout = false;
            }
        }

        private int? FindLowestForeignToastTop(Rectangle workArea, int columnX, int columnWidth, int margin)
        {
            int? highestObstacleTop = null;
            int columnRight = columnX + columnWidth;

            NativeMethods.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam)
            {
                if (!NativeMethods.IsWindowVisible(hwnd)) return true;
                uint pid;
                NativeMethods.GetWindowThreadProcessId(hwnd, out pid);
                if ((int)pid == selfPid) return true;

                int titleLen = NativeMethods.GetWindowTextLengthW(hwnd);
                if (titleLen < WindowTitlePrefix.Length) return true;
                var sb = new StringBuilder(titleLen + 1);
                NativeMethods.GetWindowTextW(hwnd, sb, sb.Capacity);
                if (!sb.ToString().StartsWith(WindowTitlePrefix, StringComparison.Ordinal)) return true;

                NativeMethods.RECT rect;
                if (!NativeMethods.GetWindowRect(hwnd, out rect)) return true;
                bool horizontalOverlap = rect.Right > columnX - margin && rect.Left < columnRight + margin;
                bool insideWorkArea = rect.Bottom <= workArea.Bottom + margin && rect.Top >= workArea.Top;
                if (horizontalOverlap && insideWorkArea)
                {
                    if (!highestObstacleTop.HasValue || rect.Top < highestObstacleTop.Value)
                    {
                        highestObstacleTop = rect.Top;
                    }
                }
                return true;
            }, IntPtr.Zero);

            return highestObstacleTop;
        }

        private void EnsureTimerRunning()
        {
            bool needTimer = false;
            for (int i = 0; i < visibleCards.Count; i++)
            {
                if (visibleCards[i].Item.AutoCloseMs > 0)
                {
                    needTimer = true;
                    break;
                }
            }
            if (needTimer && !tickTimer.Enabled)
            {
                lastTickTimestamp = Stopwatch.GetTimestamp();
                tickTimer.Start();
            }
            else if (!needTimer && tickTimer.Enabled)
            {
                tickTimer.Stop();
            }
        }

        private ToastItem ParseItem(Dictionary<string, object> msg)
        {
            string rawLevel = (GetString(msg, "level") ?? "info").Trim().ToLowerInvariant();
            string level;
            int priority;
            if (rawLevel == "urgent")
            {
                level = "urgent";
                priority = 2;
            }
            else if (rawLevel == "warn" || rawLevel == "warning" || rawLevel == "intervention")
            {
                level = "warn";
                priority = 1;
            }
            else
            {
                level = "info";
                priority = 0;
            }

            string id = GetString(msg, "id");
            if (string.IsNullOrWhiteSpace(id))
            {
                id = "toast-" + (++orderCounter);
            }

            int? rawAutoClose = GetNullableInt(msg, "autoCloseMs");
            int autoCloseMs;
            if (level == "info")
            {
                // Info (blue) cards always auto-dismiss within <= 7000ms.
                autoCloseMs = (rawAutoClose.HasValue && rawAutoClose.Value > 0)
                    ? Math.Min(MaxInfoAutoCloseMs, rawAutoClose.Value)
                    : DefaultAutoCloseMs;
            }
            else
            {
                // Urgent (red) and warn (yellow) cards support sticky autoCloseMs == 0 until handled/focused.
                autoCloseMs = rawAutoClose.HasValue
                    ? Math.Max(0, rawAutoClose.Value)
                    : 0;
            }

            string receiptId = GetString(msg, "receipt_id") ?? GetString(msg, "receiptId");
            string onceKey = GetString(msg, "once_key") ?? GetString(msg, "onceKey");
            string dedupKey = !string.IsNullOrWhiteSpace(onceKey)
                ? onceKey.Trim()
                : (!string.IsNullOrWhiteSpace(receiptId) ? receiptId.Trim() : null);
            bool onceRequested = GetBool(msg, "once", false) || !string.IsNullOrEmpty(dedupKey);

            return new ToastItem
            {
                Id = id,
                Level = level,
                Priority = priority,
                Title = CleanSingleLine(GetString(msg, "title"), level == "info" ? "任务已完成" : "需要人工介入"),
                Body = CleanMultiLine(GetString(msg, "body")),
                Meta = CleanSingleLine(GetString(msg, "meta"), ""),
                AutoCloseMs = autoCloseMs,
                PrimaryLabel = CleanSingleLine(GetString(msg, "primaryLabel"), ""),
                SecondaryLabel = CleanSingleLine(GetString(msg, "secondaryLabel"), ""),
                Sound = GetBool(msg, "sound", false),
                Once = onceRequested,
                OnceKey = !string.IsNullOrEmpty(dedupKey) ? dedupKey : id,
                CheckForegroundIfSuppress = GetBool(msg, "checkForegroundIfSuppress", false),
                BrowserFocusedOnTab = GetNullableBool(msg, "browserFocusedOnTab"),
                TabId = GetNullableInt(msg, "tabId"),
                WindowId = GetNullableInt(msg, "windowId"),
                Order = ++orderCounter
            };
        }

        private bool IsSameBrowserProcess(int candidatePid)
        {
            if (candidatePid <= 0) return false;
            if (browserPid > 0 && candidatePid == browserPid) return true;
            if (string.IsNullOrEmpty(browserImagePath) || browserSessionId < 0) return false;
            try
            {
                using (var proc = Process.GetProcessById(candidatePid))
                {
                    if (proc.SessionId != browserSessionId) return false;
                    string candidatePath = proc.MainModule != null ? proc.MainModule.FileName : null;
                    return !string.IsNullOrEmpty(candidatePath) &&
                           string.Equals(candidatePath, browserImagePath, StringComparison.OrdinalIgnoreCase);
                }
            }
            catch
            {
                return false;
            }
        }

        private bool IsBrowserForeground()
        {
            if (browserPid <= 0 && browserParentHwnd == IntPtr.Zero) return false;
            IntPtr fg = NativeMethods.GetForegroundWindow();
            if (fg == IntPtr.Zero) return false;
            if (browserParentHwnd != IntPtr.Zero && fg == browserParentHwnd) return true;
            uint fgPid;
            NativeMethods.GetWindowThreadProcessId(fg, out fgPid);
            if (fgPid == 0) return false;
            return IsSameBrowserProcess((int)fgPid);
        }

        private static bool IsWindowsDarkTheme()
        {
            try
            {
                object val = Registry.GetValue(
                    @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                    "AppsUseLightTheme",
                    1);
                if (val is int) return ((int)val) == 0;
                if (val != null)
                {
                    int parsed;
                    if (int.TryParse(val.ToString(), out parsed)) return parsed == 0;
                }
            }
            catch { }
            return false;
        }

        private void EmitEvent(string eventName, string id)
        {
            var dict = new Dictionary<string, object>();
            dict["event"] = eventName;
            dict["id"] = id;
            Emit(dict);
        }

        private void EmitDismiss(string id, string reason)
        {
            var dict = new Dictionary<string, object>();
            dict["event"] = "dismiss";
            dict["id"] = id;
            dict["reason"] = reason;
            Emit(dict);
        }

        private void EmitEmpty()
        {
            var dict = new Dictionary<string, object>();
            dict["event"] = "empty";
            Emit(dict);
        }

        private void Emit(Dictionary<string, object> payload)
        {
            try
            {
                if (emitJson != null)
                {
                    payload["channel"] = "notifier";
                    emitJson(serializer.Serialize(payload));
                    return;
                }
                if (output == null) return;
                byte[] bytes = Utf8.GetBytes(serializer.Serialize(payload));
                lock (StdoutLock)
                {
                    output.Write(bytes.Length);
                    output.Write(bytes);
                    output.Flush();
                }
            }
            catch { }
        }

        public void Shutdown()
        {
            if (shuttingDown) return;
            shuttingDown = true;
            tickTimer.Stop();
            for (int i = visibleCards.Count - 1; i >= 0; i--)
            {
                visibleCards[i].DismissQuietly();
            }
            visibleCards.Clear();
            overflowQueue.Clear();
            appContext.ExitThread();
        }

        public void Dispose()
        {
            tickTimer.Dispose();
            for (int i = visibleCards.Count - 1; i >= 0; i--)
            {
                visibleCards[i].DismissQuietly();
            }
            visibleCards.Clear();
        }
    }

    private enum HitZone
    {
        None,
        Body,
        Close,
        Mute,
        Primary,
        Secondary
    }

    private sealed class ToastForm : Form
    {
        private readonly ToastManager manager;
        private ToastItem item;
        private bool darkTheme;
        private bool shownOnce;
        private bool dwmRounded;
        private float dpiScale = 1.0f;
        private double elapsedMs;
        private bool isHovered;
        private bool activatingForClick;
        private int overflowCount;
        private HitZone hoverZone = HitZone.None;
        private HitZone pressedZone = HitZone.None;

        private Font titleFont;
        private Font bodyFont;
        private Font metaFont;
        private Font buttonFont;
        private Font smallFont;

        private Rectangle accentRect;
        private Rectangle titleRect;
        private Rectangle bodyRect;
        private Rectangle metaRect;
        private Rectangle closeRect;
        private Rectangle muteRect;
        private Rectangle primaryRect;
        private Rectangle secondaryRect;
        private Rectangle overflowRect;
        private Rectangle progressRect;

        public ToastItem Item { get { return item; } }
        public float DpiScale { get { return dpiScale; } }

        public ToastForm(ToastManager manager, ToastItem item, bool darkTheme)
        {
            this.manager = manager;
            this.item = item;
            this.darkTheme = darkTheme;

            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
            ControlBox = false;
            MinimizeBox = false;
            MaximizeBox = false;
            AutoScaleMode = AutoScaleMode.None;
            Text = WindowTitlePrefix + item.Id;

            SetStyle(ControlStyles.AllPaintingInWmPaint |
                     ControlStyles.UserPaint |
                     ControlStyles.OptimizedDoubleBuffer |
                     ControlStyles.ResizeRedraw, true);
            SetStyle(ControlStyles.Selectable, false);

            // Force HWND creation without activating or displaying the window.
            IntPtr h = Handle;
            dpiScale = ReadWindowDpiScale(h);
            InitFonts();
            RecalculateLayout();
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
                cp.ExStyle |= NativeMethods.WS_EX_NOACTIVATE
                           |  NativeMethods.WS_EX_TOPMOST
                           |  NativeMethods.WS_EX_TOOLWINDOW;
                return cp;
            }
        }

        private bool IsActionClickZoneAtCursor()
        {
            Point screenPt;
            if (!NativeMethods.TryGetCursorPos(out screenPt)) return false;
            Point clientPt = PointToClient(screenPt);
            HitZone zone = HitTest(clientPt);
            return zone == HitZone.Body || zone == HitZone.Primary || zone == HitZone.Secondary;
        }

        private void SetNoActivateStyle(bool noActivate)
        {
            if (!IsHandleCreated) return;
            try
            {
                int ex = NativeMethods.GetWindowLong(Handle, NativeMethods.GWL_EXSTYLE);
                int updated = noActivate
                    ? (ex | NativeMethods.WS_EX_NOACTIVATE)
                    : (ex & ~NativeMethods.WS_EX_NOACTIVATE);
                if (updated != ex)
                {
                    NativeMethods.SetWindowLong(Handle, NativeMethods.GWL_EXSTYLE, updated);
                }
            }
            catch { }
        }

        protected override void OnDeactivate(EventArgs e)
        {
            base.OnDeactivate(e);
            if (activatingForClick)
            {
                activatingForClick = false;
                SetNoActivateStyle(true);
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeMethods.WM_MOUSEACTIVATE)
            {
                int mouseMsg = (int)(((long)m.LParam >> 16) & 0xFFFF);
                if (mouseMsg == NativeMethods.WM_LBUTTONDOWN && IsActionClickZoneAtCursor())
                {
                    activatingForClick = true;
                    SetNoActivateStyle(false);
                    m.Result = new IntPtr(NativeMethods.MA_ACTIVATE);
                    return;
                }
                activatingForClick = false;
                SetNoActivateStyle(true);
                m.Result = new IntPtr(NativeMethods.MA_NOACTIVATE);
                return;
            }
            if (m.Msg == NativeMethods.WM_NCACTIVATE && m.WParam != IntPtr.Zero && !activatingForClick)
            {
                m.WParam = IntPtr.Zero;
            }
            if (m.Msg == NativeMethods.WM_DPICHANGED)
            {
                int newDpi = (int)((long)m.WParam & 0xFFFF);
                if (newDpi >= 96 && newDpi <= 480)
                {
                    if (UpdateDpiScale(newDpi / 96.0f))
                    {
                        manager.OnCardDpiChanged();
                    }
                }
                m.Result = IntPtr.Zero;
                return;
            }
            base.WndProc(ref m);
        }

        public bool UpdateDpiScale(float newScale)
        {
            if (newScale < 0.75f || newScale > 5.0f) return false;
            if (Math.Abs(newScale - dpiScale) <= 0.01f) return false;
            dpiScale = newScale;
            InitFonts();
            RecalculateLayout();
            Invalidate();
            return true;
        }

        public void UpdateContent(ToastItem updated, bool isDark)
        {
            item = updated;
            darkTheme = isDark;
            elapsedMs = 0;
            Text = WindowTitlePrefix + item.Id;
            RecalculateLayout();
            ApplyDwmAttributes();
            Invalidate();
        }

        public void SetOverflowCount(int count)
        {
            if (overflowCount == count) return;
            overflowCount = count;
            RecalculateLayout();
            Invalidate();
        }

        public void PositionNoActivate(int x, int y)
        {
            IntPtr h = Handle;
            if (!shownOnce)
            {
                ApplyDwmAttributes();
                NativeMethods.SetWindowPos(h, NativeMethods.HWND_TOPMOST, x, y, Width, Height,
                    NativeMethods.SWP_NOACTIVATE);
                NativeMethods.ShowWindow(h, NativeMethods.SW_SHOWNOACTIVATE);
                NativeMethods.SetWindowPos(h, NativeMethods.HWND_TOPMOST, x, y, Width, Height,
                    NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW);
                shownOnce = true;
            }
            else
            {
                NativeMethods.SetWindowPos(h, NativeMethods.HWND_TOPMOST, x, y, Width, Height,
                    NativeMethods.SWP_NOACTIVATE | NativeMethods.SWP_SHOWWINDOW);
            }
            Invalidate();
        }

        public void DismissQuietly()
        {
            if (IsDisposed) return;
            try
            {
                if (IsHandleCreated)
                {
                    NativeMethods.ShowWindow(Handle, NativeMethods.SW_HIDE);
                }
            }
            catch { }
            Dispose();
        }

        public bool AdvanceAutoClose(double deltaMs)
        {
            if (item.AutoCloseMs <= 0) return false;
            Point cursorPos;
            bool pointerInside = isHovered || (NativeMethods.TryGetCursorPos(out cursorPos) && Bounds.Contains(cursorPos));
            if (pointerInside) return false;

            elapsedMs += deltaMs;
            if (progressRect.Width > 0 && progressRect.Height > 0)
            {
                Invalidate(progressRect);
            }
            return elapsedMs >= item.AutoCloseMs;
        }

        private int S(int logicalPx)
        {
            return (int)Math.Round(logicalPx * dpiScale);
        }

        private void DisposeFonts()
        {
            if (titleFont != null) { titleFont.Dispose(); titleFont = null; }
            if (bodyFont != null) { bodyFont.Dispose(); bodyFont = null; }
            if (metaFont != null) { metaFont.Dispose(); metaFont = null; }
            if (buttonFont != null) { buttonFont.Dispose(); buttonFont = null; }
            if (smallFont != null) { smallFont.Dispose(); smallFont = null; }
        }

        private void InitFonts()
        {
            DisposeFonts();
            // Use GraphicsUnit.Pixel scaled by per-monitor dpiScale (1 pt = 96/72 px at 100% DPI)
            // so fonts match S(logicalPx) layout boxes accurately across mixed-DPI monitors.
            float pxPerPt = (96.0f / 72.0f) * dpiScale;
            string family = "Microsoft YaHei UI";
            titleFont = new Font(family, 9.5f * pxPerPt, FontStyle.Bold, GraphicsUnit.Pixel);
            bodyFont = new Font(family, 8.75f * pxPerPt, FontStyle.Regular, GraphicsUnit.Pixel);
            metaFont = new Font(family, 8.0f * pxPerPt, FontStyle.Regular, GraphicsUnit.Pixel);
            buttonFont = new Font(family, 8.25f * pxPerPt, FontStyle.Bold, GraphicsUnit.Pixel);
            smallFont = new Font(family, 7.75f * pxPerPt, FontStyle.Regular, GraphicsUnit.Pixel);
        }

        private void ApplyDwmAttributes()
        {
            if (!IsHandleCreated) return;
            try
            {
                int darkMode = darkTheme ? 1 : 0;
                NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_USE_IMMERSIVE_DARK_MODE, ref darkMode, sizeof(int));
            }
            catch { }
            try
            {
                int corner = NativeMethods.DWMWCP_ROUND;
                int hr = NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int));
                dwmRounded = (hr == 0);
            }
            catch
            {
                dwmRounded = false;
            }
            try
            {
                Color border = CardBorder;
                int colorRef = border.R | (border.G << 8) | (border.B << 16);
                NativeMethods.DwmSetWindowAttribute(Handle, NativeMethods.DWMWA_BORDER_COLOR, ref colorRef, sizeof(int));
            }
            catch { }
        }

        private void RecalculateLayout()
        {
            int width = S(360);
            int accentW = Math.Max(3, S(4));
            int padLeft = accentW + S(12);
            int padRight = S(12);
            int padTop = S(12);
            int padBottom = S(12);
            int contentW = width - padLeft - padRight;

            int closeSize = S(24);
            int muteW = S(38);
            int muteH = S(22);
            int headerH = S(24);

            closeRect = new Rectangle(width - padRight - closeSize, padTop - S(2), closeSize, closeSize);
            muteRect = new Rectangle(closeRect.Left - S(4) - muteW, padTop - S(1), muteW, muteH);

            int dotOffset = S(14);
            int titleW = Math.Max(S(60), muteRect.Left - S(6) - (padLeft + dotOffset));
            titleRect = new Rectangle(padLeft + dotOffset, padTop, titleW, headerH);

            int y = padTop + headerH + S(4);

            if (!string.IsNullOrEmpty(item.Body))
            {
                TextFormatFlags bodyFlags = TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl;
                Size measured = TextRenderer.MeasureText(item.Body, bodyFont, new Size(contentW, S(200)), bodyFlags);
                int lineH = TextRenderer.MeasureText("测试Ag", bodyFont).Height;
                int maxBodyH = Math.Max(lineH, lineH * 3 + S(4));
                int bodyH = Math.Min(maxBodyH, Math.Max(lineH, measured.Height));
                bodyRect = new Rectangle(padLeft, y, contentW, bodyH);
                y += bodyH + S(6);
            }
            else
            {
                bodyRect = Rectangle.Empty;
            }

            if (!string.IsNullOrEmpty(item.Meta))
            {
                int metaH = TextRenderer.MeasureText("测试Ag", metaFont).Height + S(2);
                metaRect = new Rectangle(padLeft, y, contentW, metaH);
                y += metaH + S(8);
            }
            else
            {
                metaRect = Rectangle.Empty;
            }

            bool hasPrimary = !string.IsNullOrEmpty(item.PrimaryLabel);
            bool hasSecondary = !string.IsNullOrEmpty(item.SecondaryLabel);
            bool hasOverflow = overflowCount > 0;

            primaryRect = Rectangle.Empty;
            secondaryRect = Rectangle.Empty;
            overflowRect = Rectangle.Empty;

            if (hasPrimary || hasSecondary || hasOverflow)
            {
                int btnH = S(26);
                int btnX = padLeft;
                int rightEdge = width - padRight;

                if (hasOverflow)
                {
                    string ovText = "+" + overflowCount + " 项待处理";
                    Size ovSz = TextRenderer.MeasureText(ovText, smallFont);
                    int ovW = ovSz.Width + S(12);
                    int ovH = S(20);
                    overflowRect = new Rectangle(width - padRight - ovW, y + (btnH - ovH) / 2, ovW, ovH);
                    rightEdge = Math.Max(padLeft, overflowRect.Left - S(8));
                }

                if (hasPrimary)
                {
                    Size sz = TextRenderer.MeasureText(item.PrimaryLabel, buttonFont);
                    int maxPrimaryW = Math.Max(S(68), Math.Min(S(180), rightEdge - btnX));
                    int btnW = Math.Min(maxPrimaryW, Math.Max(S(68), sz.Width + S(20)));
                    if (btnX + btnW <= rightEdge || !hasOverflow)
                    {
                        primaryRect = new Rectangle(btnX, y, btnW, btnH);
                        btnX += btnW + S(8);
                    }
                }

                if (hasSecondary)
                {
                    Size sz = TextRenderer.MeasureText(item.SecondaryLabel, smallFont);
                    int btnW = Math.Min(S(130), Math.Max(S(56), sz.Width + S(18)));
                    if (btnX + btnW <= rightEdge)
                    {
                        secondaryRect = new Rectangle(btnX, y, btnW, btnH);
                    }
                }

                y += btnH + S(4);
            }

            int progH = item.AutoCloseMs > 0 ? Math.Max(2, S(3)) : 0;
            int totalH = Math.Max(S(78), y + padBottom + progH);

            accentRect = new Rectangle(0, 0, accentW, totalH);
            progressRect = progH > 0
                ? new Rectangle(accentW, totalH - progH, width - accentW, progH)
                : Rectangle.Empty;

            Size = new Size(width, totalH);
        }

        private HitZone HitTest(Point pt)
        {
            if (closeRect.Contains(pt)) return HitZone.Close;
            if (muteRect.Contains(pt)) return HitZone.Mute;
            if (!primaryRect.IsEmpty && primaryRect.Contains(pt)) return HitZone.Primary;
            if (!secondaryRect.IsEmpty && secondaryRect.Contains(pt)) return HitZone.Secondary;
            if (ClientRectangle.Contains(pt)) return HitZone.Body;
            return HitZone.None;
        }

        protected override void OnMouseEnter(EventArgs e)
        {
            base.OnMouseEnter(e);
            isHovered = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            isHovered = true;
            HitZone next = HitTest(e.Location);
            if (next != hoverZone)
            {
                hoverZone = next;
                Cursor = (next != HitZone.None) ? Cursors.Hand : Cursors.Default;
                Invalidate();
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            isHovered = false;
            if (hoverZone != HitZone.None)
            {
                hoverZone = HitZone.None;
                Cursor = Cursors.Default;
                Invalidate();
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button == MouseButtons.Left)
            {
                pressedZone = HitTest(e.Location);
            }
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (e.Button != MouseButtons.Left) return;
            HitZone zone = HitTest(e.Location);
            HitZone down = pressedZone;
            pressedZone = HitZone.None;

            if (zone == HitZone.None || down == HitZone.None || down != zone)
            {
                if (activatingForClick)
                {
                    activatingForClick = false;
                    SetNoActivateStyle(true);
                }
                return;
            }

            if (zone == HitZone.Close)
            {
                if (activatingForClick)
                {
                    activatingForClick = false;
                    SetNoActivateStyle(true);
                }
                manager.OnCardCloseClicked(this);
            }
            else if (zone == HitZone.Mute)
            {
                if (activatingForClick)
                {
                    activatingForClick = false;
                    SetNoActivateStyle(true);
                }
                manager.OnCardMuteClicked(this);
            }
            else if (zone == HitZone.Primary)
            {
                manager.OnCardActionClicked(this, "primary");
            }
            else if (zone == HitZone.Secondary)
            {
                manager.OnCardActionClicked(this, "secondary");
            }
            else
            {
                manager.OnCardActionClicked(this, "body");
            }
        }

        private Color CardBorder
        {
            get
            {
                if (item != null && item.Level == "urgent")
                    return darkTheme ? Color.FromArgb(0xEF, 0x44, 0x44) : Color.FromArgb(0xDC, 0x26, 0x26);
                if (item != null && item.Level == "info")
                    return darkTheme ? Color.FromArgb(0x37, 0x55, 0x78) : Color.FromArgb(0xAD, 0xC8, 0xE9);
                if (item != null && item.Level == "warn")
                    return darkTheme ? Color.FromArgb(0xB4, 0x53, 0x09) : Color.FromArgb(0xF5, 0x9E, 0x0B);
                return darkTheme ? Color.FromArgb(0x38, 0x3C, 0x45) : Color.FromArgb(0xDA, 0xDC, 0xE0);
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            Color bg = darkTheme ? Color.FromArgb(0x1E, 0x20, 0x25) : Color.FromArgb(0xFF, 0xFF, 0xFF);
            Color border = CardBorder;
            Color secBorder = darkTheme ? Color.FromArgb(0x38, 0x3C, 0x45) : Color.FromArgb(0xDA, 0xDC, 0xE0);
            Color titleColor = darkTheme ? Color.FromArgb(0xE8, 0xEA, 0xED) : Color.FromArgb(0x20, 0x21, 0x24);
            Color bodyColor = darkTheme ? Color.FromArgb(0xBD, 0xC1, 0xC6) : Color.FromArgb(0x3C, 0x40, 0x43);
            Color metaColor = darkTheme ? Color.FromArgb(0x9A, 0xA0, 0xA6) : Color.FromArgb(0x5F, 0x63, 0x68);
            Color subtleHover = darkTheme ? Color.FromArgb(0x30, 0x34, 0x3D) : Color.FromArgb(0xF1, 0xF3, 0xF4);
            Color secBg = darkTheme ? Color.FromArgb(0x2A, 0x2D, 0x34) : Color.FromArgb(0xF1, 0xF3, 0xF4);
            Color secHover = darkTheme ? Color.FromArgb(0x36, 0x3A, 0x44) : Color.FromArgb(0xE8, 0xEA, 0xED);
            Color progTrack = darkTheme ? Color.FromArgb(0x2C, 0x30, 0x38) : Color.FromArgb(0xEA, 0xEC, 0xEF);

            Color accent;
            Color accentHover;
            if (item.Level == "urgent")
            {
                accent = Color.FromArgb(0xD9, 0x30, 0x25);
                accentHover = Color.FromArgb(0xC5, 0x22, 0x1F);
            }
            else if (item.Level == "warn")
            {
                accent = Color.FromArgb(0xD9, 0x77, 0x06);
                accentHover = Color.FromArgb(0xB4, 0x53, 0x09);
            }
            else
            {
                bg = darkTheme ? Color.FromArgb(0x14, 0x29, 0x42) : Color.FromArgb(0xEA, 0xF3, 0xFF);
                progTrack = darkTheme ? Color.FromArgb(0x2C, 0x47, 0x67) : Color.FromArgb(0xCC, 0xDF, 0xF9);
                accent = Color.FromArgb(0x22, 0x5B, 0xBD);
                accentHover = Color.FromArgb(0x19, 0x49, 0x9C);
            }

            // Card background
            using (var bgBrush = new SolidBrush(bg))
            {
                g.FillRectangle(bgBrush, ClientRectangle);
            }

            // Left 4px accent bar
            using (var accentBrush = new SolidBrush(accent))
            {
                g.FillRectangle(accentBrush, accentRect);
            }

            // Status dot left of title
            int dotSize = Math.Max(6, S(7));
            int dotX = accentRect.Right + S(12);
            int dotY = titleRect.Top + (titleRect.Height - dotSize) / 2 - S(1);
            using (var dotBrush = new SolidBrush(accent))
            {
                g.FillEllipse(dotBrush, dotX, dotY, dotSize, dotSize);
            }

            // Title
            TextRenderer.DrawText(g, item.Title, titleFont, titleRect, titleColor,
                TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);

            // Subtle mute 30m button
            if (hoverZone == HitZone.Mute)
            {
                FillRoundedRect(g, subtleHover, muteRect, S(5));
            }
            TextRenderer.DrawText(g, "静音", smallFont, muteRect, hoverZone == HitZone.Mute ? titleColor : metaColor,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);

            // Crisp vector close 'x' button
            if (hoverZone == HitZone.Close)
            {
                FillRoundedRect(g, subtleHover, closeRect, S(5));
            }
            int xPad = S(7);
            using (var xPen = new Pen(hoverZone == HitZone.Close ? titleColor : metaColor, Math.Max(1.3f, 1.5f * dpiScale)))
            {
                xPen.StartCap = LineCap.Round;
                xPen.EndCap = LineCap.Round;
                g.DrawLine(xPen, closeRect.Left + xPad, closeRect.Top + xPad, closeRect.Right - xPad, closeRect.Bottom - xPad);
                g.DrawLine(xPen, closeRect.Right - xPad, closeRect.Top + xPad, closeRect.Left + xPad, closeRect.Bottom - xPad);
            }

            // Body text
            if (!bodyRect.IsEmpty && !string.IsNullOrEmpty(item.Body))
            {
                TextRenderer.DrawText(g, item.Body, bodyFont, bodyRect, bodyColor,
                    TextFormatFlags.Left | TextFormatFlags.Top | TextFormatFlags.WordBreak |
                    TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.TextBoxControl);
            }

            // Meta line
            if (!metaRect.IsEmpty && !string.IsNullOrEmpty(item.Meta))
            {
                TextRenderer.DrawText(g, item.Meta, metaFont, metaRect, metaColor,
                    TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
            }

            // Primary action button
            if (!primaryRect.IsEmpty)
            {
                FillRoundedRect(g, hoverZone == HitZone.Primary ? accentHover : accent, primaryRect, S(6));
                TextRenderer.DrawText(g, item.PrimaryLabel, buttonFont, primaryRect, Color.White,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
            }

            // Secondary action button
            if (!secondaryRect.IsEmpty)
            {
                FillRoundedRect(g, hoverZone == HitZone.Secondary ? secHover : secBg, secondaryRect, S(6));
                DrawRoundedRectBorder(g, secBorder, secondaryRect, S(6));
                TextRenderer.DrawText(g, item.SecondaryLabel, smallFont, secondaryRect, titleColor,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
            }

            // Overflow badge (+N 项待处理)
            if (!overflowRect.IsEmpty && overflowCount > 0)
            {
                Color ovBg = darkTheme ? Color.FromArgb(0x3A, 0x2E, 0x1E) : Color.FromArgb(0xFE, 0xF3, 0xC7);
                Color ovFg = darkTheme ? Color.FromArgb(0xFB, 0xBF, 0x24) : Color.FromArgb(0xB4, 0x53, 0x09);
                FillRoundedRect(g, ovBg, overflowRect, S(5));
                TextRenderer.DrawText(g, "+" + overflowCount + " 项待处理", smallFont, overflowRect, ovFg,
                    TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix | TextFormatFlags.SingleLine);
            }

            // Slim auto-close progress bar
            if (!progressRect.IsEmpty && item.AutoCloseMs > 0)
            {
                using (var trackBrush = new SolidBrush(progTrack))
                {
                    g.FillRectangle(trackBrush, progressRect);
                }
                double frac = 1.0 - (elapsedMs / item.AutoCloseMs);
                if (frac < 0.0) frac = 0.0;
                if (frac > 1.0) frac = 1.0;
                int fillW = (int)Math.Round(progressRect.Width * frac);
                if (fillW > 0)
                {
                    Color fillColor = isHovered ? Color.FromArgb(160, accent) : accent;
                    using (var fillBrush = new SolidBrush(fillColor))
                    {
                        g.FillRectangle(fillBrush, progressRect.Left, progressRect.Top, fillW, progressRect.Height);
                    }
                }
            }

            // Crisp outer 1px border (fallback when Win11 DWM rounded border is unavailable)
            if (!dwmRounded)
            {
                using (var borderPen = new Pen(border, 1.0f))
                {
                    g.DrawRectangle(borderPen, 0, 0, Width - 1, Height - 1);
                }
            }
        }

        private static void FillRoundedRect(Graphics g, Color color, Rectangle rect, int radius)
        {
            using (var path = CreateRoundedPath(rect, radius))
            using (var brush = new SolidBrush(color))
            {
                g.FillPath(brush, path);
            }
        }

        private static void DrawRoundedRectBorder(Graphics g, Color color, Rectangle rect, int radius)
        {
            Rectangle inset = new Rectangle(rect.X, rect.Y, rect.Width - 1, rect.Height - 1);
            using (var path = CreateRoundedPath(inset, radius))
            using (var pen = new Pen(color, 1.0f))
            {
                g.DrawPath(pen, path);
            }
        }

        private static GraphicsPath CreateRoundedPath(Rectangle rect, int radius)
        {
            GraphicsPath path = new GraphicsPath();
            int d = Math.Min(radius * 2, Math.Min(rect.Width, rect.Height));
            if (d <= 0)
            {
                path.AddRectangle(rect);
                return path;
            }
            path.AddArc(rect.X, rect.Y, d, d, 180, 90);
            path.AddArc(rect.Right - d, rect.Y, d, d, 270, 90);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
            path.AddArc(rect.X, rect.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        private static float ReadWindowDpiScale(IntPtr hwnd)
        {
            try
            {
                uint dpi = NativeMethods.GetDpiForWindow(hwnd);
                if (dpi >= 96 && dpi <= 480) return dpi / 96.0f;
            }
            catch { }
            try
            {
                using (Graphics g = Graphics.FromHwnd(hwnd))
                {
                    if (g.DpiX >= 96.0f && g.DpiX <= 480.0f) return g.DpiX / 96.0f;
                }
            }
            catch { }
            return 1.0f;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (titleFont != null) { titleFont.Dispose(); titleFont = null; }
                if (bodyFont != null) { bodyFont.Dispose(); bodyFont = null; }
                if (metaFont != null) { metaFont.Dispose(); metaFont = null; }
                if (buttonFont != null) { buttonFont.Dispose(); buttonFont = null; }
                if (smallFont != null) { smallFont.Dispose(); smallFont = null; }
            }
            base.Dispose(disposing);
        }
    }

    // In-memory 16-bit 44.1kHz mono PCM chime synthesizer & async player.
    // Produces a single crisp, warm bell/marimba ding (no harsh system beeps, no external WAV files).
    private static class ChimePlayer
    {
        private const int SampleRate = 44100;
        private static readonly object PlayLock = new object();
        private static SoundPlayer infoPlayer;
        private static SoundPlayer urgentPlayer;
        private static long lastPlayTimestamp;
        private static bool lastPlayUrgent;

        public static void PlayAsync(string level)
        {
            bool urgent = (level == "warn" || level == "urgent");
            long now = Stopwatch.GetTimestamp();
            long minInterval = Stopwatch.Frequency / 5; // 200ms burst coalesce
            if (lastPlayTimestamp != 0 && (now - lastPlayTimestamp) < minInterval && (!urgent || lastPlayUrgent))
            {
                return;
            }
            lastPlayTimestamp = now;
            lastPlayUrgent = urgent;

            ThreadPool.QueueUserWorkItem(delegate
            {
                try
                {
                    lock (PlayLock)
                    {
                        SoundPlayer player = GetOrCreatePlayer(urgent);
                        player.Play();
                    }
                }
                catch { }
            });
        }

        private static SoundPlayer GetOrCreatePlayer(bool urgent)
        {
            if (urgent)
            {
                if (urgentPlayer == null)
                {
                    byte[] wav = SynthesizeSingleChime(
                        durationMs: 250,
                        amplitude: 0.26,
                        f0: 783.99, w0: 0.68, tau0: 0.075,   // G5 fundamental
                        f1: 1174.66, w1: 0.22, tau1: 0.050,  // D6 gentle fifth overtone
                        f2: 1567.98, w2: 0.10, tau2: 0.035); // G6 subtle shimmer
                    var sp = new SoundPlayer(new MemoryStream(wav, false));
                    sp.Load();
                    urgentPlayer = sp;
                }
                return urgentPlayer;
            }

            if (infoPlayer == null)
            {
                byte[] wav = SynthesizeSingleChime(
                    durationMs: 600,
                    amplitude: 0.23,
                    f0: 783.99, w0: 0.78, tau0: 0.154,  // G5 bell with a soft tail
                    f1: 1567.98, w1: 0.17, tau1: 0.092,
                    f2: 2351.97, w2: 0.05, tau2: 0.048);
                var sp = new SoundPlayer(new MemoryStream(wav, false));
                sp.Load();
                infoPlayer = sp;
            }
            return infoPlayer;
        }

        private static byte[] SynthesizeSingleChime(
            int durationMs, double amplitude,
            double f0, double w0, double tau0,
            double f1, double w1, double tau1,
            double f2, double w2, double tau2)
        {
            int sampleCount = (SampleRate * durationMs) / 1000;
            int dataBytes = sampleCount * 2;
            byte[] wav = new byte[44 + dataBytes];

            // RIFF/WAVE PCM header (16-bit mono 44100 Hz)
            WriteAscii(wav, 0, "RIFF");
            WriteInt32(wav, 4, 36 + dataBytes);
            WriteAscii(wav, 8, "WAVE");
            WriteAscii(wav, 12, "fmt ");
            WriteInt32(wav, 16, 16);
            WriteInt16(wav, 20, 1);              // PCM
            WriteInt16(wav, 22, 1);              // Mono
            WriteInt32(wav, 24, SampleRate);
            WriteInt32(wav, 28, SampleRate * 2); // ByteRate
            WriteInt16(wav, 32, 2);              // BlockAlign
            WriteInt16(wav, 34, 16);             // BitsPerSample
            WriteAscii(wav, 36, "data");
            WriteInt32(wav, 40, dataBytes);

            double attackSec = 0.008;
            double releaseSec = 0.012;
            double totalSec = (double)sampleCount / SampleRate;
            double twoPi = 2.0 * Math.PI;

            for (int i = 0; i < sampleCount; i++)
            {
                double t = (double)i / SampleRate;

                // Smooth raised-cosine attack (8ms) and tail fade-out (12ms) prevent clicks.
                double env = 1.0;
                if (t < attackSec)
                {
                    env *= 0.5 * (1.0 - Math.Cos(Math.PI * t / attackSec));
                }
                double remaining = totalSec - t;
                if (remaining < releaseSec)
                {
                    env *= 0.5 * (1.0 - Math.Cos(Math.PI * remaining / releaseSec));
                }

                double s =
                    w0 * Math.Exp(-t / tau0) * Math.Sin(twoPi * f0 * t) +
                    w1 * Math.Exp(-t / tau1) * Math.Sin(twoPi * f1 * t) +
                    w2 * Math.Exp(-t / tau2) * Math.Sin(twoPi * f2 * t);

                double sample = s * env * amplitude;
                if (sample > 0.98) sample = 0.98;
                if (sample < -0.98) sample = -0.98;
                short pcm = (short)Math.Round(sample * 32767.0);
                int offset = 44 + i * 2;
                wav[offset] = (byte)(pcm & 0xFF);
                wav[offset + 1] = (byte)((pcm >> 8) & 0xFF);
            }

            return wav;
        }

        private static void WriteAscii(byte[] buf, int offset, string text)
        {
            for (int i = 0; i < text.Length; i++) buf[offset + i] = (byte)text[i];
        }

        private static void WriteInt16(byte[] buf, int offset, short value)
        {
            buf[offset] = (byte)(value & 0xFF);
            buf[offset + 1] = (byte)((value >> 8) & 0xFF);
        }

        private static void WriteInt32(byte[] buf, int offset, int value)
        {
            buf[offset] = (byte)(value & 0xFF);
            buf[offset + 1] = (byte)((value >> 8) & 0xFF);
            buf[offset + 2] = (byte)((value >> 16) & 0xFF);
            buf[offset + 3] = (byte)((value >> 24) & 0xFF);
        }
    }

    private static string GetString(Dictionary<string, object> dict, string key)
    {
        object val;
        if (dict == null || !dict.TryGetValue(key, out val) || val == null) return null;
        return Convert.ToString(val);
    }

    private static bool GetBool(Dictionary<string, object> dict, string key, bool fallback)
    {
        object val;
        if (dict == null || !dict.TryGetValue(key, out val) || val == null) return fallback;
        if (val is bool) return (bool)val;
        bool parsed;
        if (bool.TryParse(Convert.ToString(val), out parsed)) return parsed;
        return fallback;
    }

    private static bool? GetNullableBool(Dictionary<string, object> dict, string key)
    {
        object val;
        if (dict == null || !dict.TryGetValue(key, out val) || val == null) return null;
        if (val is bool) return (bool)val;
        bool parsed;
        if (bool.TryParse(Convert.ToString(val), out parsed)) return parsed;
        return null;
    }

    private static int ClampLongToInt(long value)
    {
        if (value > int.MaxValue) return int.MaxValue;
        if (value < int.MinValue) return int.MinValue;
        return (int)value;
    }

    private static int? GetNullableInt(Dictionary<string, object> dict, string key)
    {
        object val;
        if (dict == null || !dict.TryGetValue(key, out val) || val == null) return null;
        if (val is int) return (int)val;
        if (val is long) return ClampLongToInt((long)val);
        if (val is decimal)
        {
            decimal d = (decimal)val;
            if (d > int.MaxValue) return int.MaxValue;
            if (d < int.MinValue) return int.MinValue;
            return (int)d;
        }
        if (val is double)
        {
            double d = (double)val;
            if (double.IsNaN(d) || double.IsInfinity(d)) return null;
            if (d >= int.MaxValue) return int.MaxValue;
            if (d <= int.MinValue) return int.MinValue;
            return (int)d;
        }
        long parsedLong;
        if (long.TryParse(Convert.ToString(val), out parsedLong)) return ClampLongToInt(parsedLong);
        return null;
    }

    private static string CleanSingleLine(string text, string fallback)
    {
        if (string.IsNullOrWhiteSpace(text)) return fallback;
        string cleaned = text.Replace("\0", "").Replace("\r", " ").Replace("\n", " ").Trim();
        return cleaned.Length > 0 ? cleaned : fallback;
    }

    private static string CleanMultiLine(string text)
    {
        if (string.IsNullOrWhiteSpace(text)) return "";
        string cleaned = text.Replace("\0", "").Replace("\r\n", "\n").Replace("\r", "\n").Trim();
        if (cleaned.Length > 360) cleaned = cleaned.Substring(0, 360) + "…";
        return cleaned;
    }

    private static class NativeMethods
    {
        public const int GWL_EXSTYLE = -20;
        public const int WS_EX_TOPMOST = 0x00000008;
        public const int WS_EX_TOOLWINDOW = 0x00000080;
        public const int WS_EX_NOACTIVATE = 0x08000000;

        public const int WM_MOUSEACTIVATE = 0x0021;
        public const int WM_NCACTIVATE = 0x0086;
        public const int WM_LBUTTONDOWN = 0x0201;
        public const int WM_DPICHANGED = 0x02E0;
        public const int MA_ACTIVATE = 1;
        public const int MA_NOACTIVATE = 3;
        public const uint ASFW_ANY = 0xFFFFFFFFu;

        public const uint MONITOR_DEFAULTTOPRIMARY = 1;
        public const uint MONITOR_DEFAULTTONEAREST = 2;
        public const int MDT_EFFECTIVE_DPI = 0;

        public const int SW_HIDE = 0;
        public const int SW_SHOWNOACTIVATE = 4;

        public static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
        public const uint SWP_NOACTIVATE = 0x0010;
        public const uint SWP_SHOWWINDOW = 0x0040;

        public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        public const int DWMWA_BORDER_COLOR = 34;
        public const int DWMWCP_ROUND = 2;

        [StructLayout(LayoutKind.Sequential)]
        public struct LASTINPUTINFO
        {
            public uint cbSize;
            public uint dwTime;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X;
            public int Y;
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

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("shcore.dll")]
        public static extern int SetProcessDpiAwareness(int awareness);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll")]
        public static extern uint GetDpiForWindow(IntPtr hwnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetWindowPos(
            IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        [DllImport("user32.dll")]
        public static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll")]
        public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

        [DllImport("kernel32.dll")]
        public static extern uint GetTickCount();

        [DllImport("user32.dll")]
        public static extern bool AllowSetForegroundWindow(uint dwProcessId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern int GetWindowLong(IntPtr hWnd, int nIndex);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

        [DllImport("dwmapi.dll")]
        public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("user32.dll")]
        public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool IsIconic(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFO lpmi);

        [DllImport("shcore.dll")]
        public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextLengthW(IntPtr hWnd);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

        [DllImport("user32.dll")]
        public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

        [DllImport("user32.dll")]
        private static extern bool GetCursorPos(out POINT lpPoint);

        public static bool TryGetMonitorWorkArea(IntPtr hMonitor, out Rectangle workArea)
        {
            workArea = Rectangle.Empty;
            if (hMonitor == IntPtr.Zero) return false;
            try
            {
                MONITORINFO info = new MONITORINFO();
                info.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
                if (!GetMonitorInfoW(hMonitor, ref info)) return false;
                int w = info.rcWork.Right - info.rcWork.Left;
                int h = info.rcWork.Bottom - info.rcWork.Top;
                if (w <= 0 || h <= 0) return false;
                workArea = Rectangle.FromLTRB(info.rcWork.Left, info.rcWork.Top, info.rcWork.Right, info.rcWork.Bottom);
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

        public static bool TryGetCursorPos(out Point pt)
        {
            POINT raw;
            if (GetCursorPos(out raw))
            {
                pt = new Point(raw.X, raw.Y);
                return true;
            }
            pt = Point.Empty;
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

        public static uint GetIdleMs()
        {
            LASTINPUTINFO info = new LASTINPUTINFO();
            info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
            if (!GetLastInputInfo(ref info)) return uint.MaxValue;
            uint now = GetTickCount();
            return unchecked(now - info.dwTime);
        }
    }
}
