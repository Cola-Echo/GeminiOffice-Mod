using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using System.Threading;
using System.Threading.Tasks;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

// Native messages use fixed local handlers. The caller cannot choose a program.
internal static class ProjectFolderHost
{
    [ThreadStatic] private static JavaScriptSerializer parser;
    private static JavaScriptSerializer Json {get {return parser ?? (parser=new JavaScriptSerializer {MaxJsonLength=BrowserPipe.ExecutorLimit});}}
    private const int NativeReplyLimit=1000000;
    internal const int NativeChunkThreshold=750000;
    internal const int NativeChunkBytes=512*1024;
    internal const int NativeChunkMaxFrameBytes=900000;
    internal const int NativeMaxChunkedReplyBytes=18*1024*1024;
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    private sealed class FolderRequest
    {
        public string operation { get; set; }
        public string id { get; set; }
        public string payload { get; set; }
        public string review_kind { get; set; }
        public string surface { get; set; }
        public string origin { get; set; }
        public string summary { get; set; }
        public string path { get; set; }
        public string linked { get; set; }
        public string[] documents { get; set; }
        public string[] named_inputs { get; set; }
        public string[] named_outputs { get; set; }
        public string version { get; set; }
        public string browser_instance { get; set; }
        public string browser_brand { get; set; }
        public string update_request { get; set; }
        public string ticket { get; set; }
        public string request_id { get; set; }
        public string run_id { get; set; }
        public string run_ref { get; set; }
        public string chat_session_id { get; set; }
        public int? chat_tab_id { get; set; }
        public int? timeout_ms { get; set; }
        public string root { get; set; }
        public string approval_id { get; set; }
        public string review_id { get; set; }
        public long hwnd { get; set; }
        public string[] allowed_origins { get; set; }
        public string mode { get; set; }
        public Dictionary<string, object> overrides { get; set; }
        public string updated_by { get; set; }
        public string autonomous_acknowledged_at { get; set; }
        public bool? acknowledged { get; set; }
        public bool? acknowledge_autonomous { get; set; }
        public string[] lan_allowlist { get; set; }
        public string tool_view_mode { get; set; }
        public bool? autoExecute { get; set; }
        public bool? autoInsert { get; set; }
        public bool? autoSubmit { get; set; }
        public string toolProvider { get; set; }
        public string pageMode { get; set; }
        public int? toolCount { get; set; }
        public int? contextLimit { get; set; }
        public bool? contextAuto { get; set; }
        public bool? contextSemantic { get; set; }
    }

    private sealed class Owner : IWin32Window
    {
        public IntPtr Handle { get; private set; }
        public Owner(long handle) { Handle = new IntPtr(handle); }
    }

    private static int visualStylesEnabled;

    private static void EnsureVisualStyles()
    {
        if (Interlocked.CompareExchange(ref visualStylesEnabled, 1, 0) == 0)
        {
            Application.EnableVisualStyles();
        }
    }

    private static string ChooseFolder(string[] args, bool linked = false)
    {
        string selected = null;
        Exception uiError = null;
        var sta = new Thread(delegate()
        {
            try
            {
                EnsureVisualStyles();
                using (var picker = new FolderBrowserDialog())
                {
                    picker.Description = linked ? "选择此项目可读取和写入的协作文件夹" : "选择 Gemini 项目使用的本机文件夹";
                    picker.ShowNewFolderButton = false;
                    if (args != null)
                    {
                        foreach (var arg in args)
                        {
                            const string prefix = "--parent-window=";
                            long handle;
                            if (arg != null && arg.StartsWith(prefix) && long.TryParse(arg.Substring(prefix.Length), out handle) && handle != 0)
                            {
                                selected = picker.ShowDialog(new Owner(handle)) == DialogResult.OK ? picker.SelectedPath : null;
                                return;
                            }
                        }
                    }
                    // A background service worker can receive a zero parent handle.
                    using (var owner = new Form { TopMost = true, ShowInTaskbar = false, Opacity = 0 })
                        selected = picker.ShowDialog(owner) == DialogResult.OK ? picker.SelectedPath : null;
                }
            }
            catch (Exception ex)
            {
                uiError = ex;
            }
        });
        sta.SetApartmentState(ApartmentState.STA);
        sta.Start();
        sta.Join();
        if (uiError != null) throw uiError;
        return selected;
    }

    private static readonly object atomicWriteLock = new object();
    private static string WriteGateName(string file)
    {
        using (var sha = SHA256.Create())
        {
            var raw = sha.ComputeHash(Utf8.GetBytes(Path.GetFullPath(file).ToUpperInvariant()));
            return @"Local\GeminiOffice-Write-" + BitConverter.ToString(raw, 0, 10).Replace("-", "");
        }
    }

    private static void AtomicText(string file, string value)
    {
        AtomicText(file, value, Utf8);
    }

    private static string ReadTextSharedWithRetry(string path)
    {
        for (int attempt = 0; attempt < 6; attempt++)
        {
            try
            {
                using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                using (var reader = new StreamReader(fs, Utf8, true))
                {
                    string text = reader.ReadToEnd();
                    if (text != null && text.Length > 0 && text[0] == '\uFEFF') text = text.Substring(1);
                    return text;
                }
            }
            catch (Exception ex)
            {
                if (!(ex is IOException || ex is UnauthorizedAccessException) || attempt == 5) throw;
                Thread.Sleep(25 * (attempt + 1));
            }
        }
        return "";
    }

    private static void AtomicText(string file, string value, Encoding encoding)
    {
        lock (atomicWriteLock)
        using (var gate = new Mutex(false, WriteGateName(file)))
        {
            bool held = false;
            try
            {
                try { held = gate.WaitOne(4000); } catch (AbandonedMutexException) { held = true; }
                if (!held) throw new IOException("等待本机文件写入锁超时");
                var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
                try
                {
                    File.WriteAllText(temp, value, encoding);
                    for (int attempt = 0; attempt < 8; attempt++)
                    {
                        try
                        {
                            if (File.Exists(file))
                            {
                                try
                                {
                                    File.Replace(temp, file, null);
                                }
                                catch (FileNotFoundException)
                                {
                                    File.Move(temp, file);
                                }
                            }
                            else
                            {
                                File.Move(temp, file);
                            }
                            return;
                        }
                        catch (Exception ex)
                        {
                            if (!(ex is IOException || ex is UnauthorizedAccessException) || attempt == 7) throw;
                            Thread.Sleep(25 * (attempt + 1));
                        }
                    }
                }
                finally
                {
                    try { if (File.Exists(temp)) File.Delete(temp); } catch {}
                }
            }
            finally
            {
                if (held) { try { gate.ReleaseMutex(); } catch {} }
            }
        }
    }

    private static readonly string[] PolicyOverrideKeys = new string[]
    {
        "confirm_destructive",
        "confirm_finance",
        "confirm_program_exec",
        "allow_protected_read",
        "allow_protected_write",
        "taint_downgrade",
        "require_pre_submit_check",
        "allow_ext_mcp_sensitive"
    };

    internal sealed class PolicyV2State
    {
        public int SchemaVersion = 2;
        public string Mode = "supervised";
        public string AccessMode = "background";
        public string LegacyAccessMode = "background";
        public bool LegacyKnown;
        public string UpdatedAt;
        public string UpdatedBy = "migration";
        public string AutonomousAcknowledgedAt;
        public Dictionary<string, bool> Overrides;
        public List<string> LanAllowlist = new List<string>();
        public bool? LanAllowlistLocked;
        public string ToolViewMode = "tier1";
        public bool Corrupt;

        public Dictionary<string, object> ToPolicyV2Dictionary()
        {
            var ov = new Dictionary<string, object>(PolicyOverrideKeys.Length, StringComparer.Ordinal);
            var src = Overrides ?? DefaultPolicyOverrides(Mode);
            for (int i = 0; i < PolicyOverrideKeys.Length; i++)
            {
                string k = PolicyOverrideKeys[i];
                bool val;
                ov[k] = src.TryGetValue(k, out val) && val;
            }
            var policy = new Dictionary<string, object>(StringComparer.Ordinal)
            {
                { "schema_version", 2 },
                { "mode", Mode },
                { "updated_at", !String.IsNullOrEmpty(UpdatedAt) ? UpdatedAt : DateTime.UtcNow.ToString("o") },
                { "updated_by", !String.IsNullOrEmpty(UpdatedBy) ? UpdatedBy : "migration" },
                { "autonomous_acknowledged_at", AutonomousAcknowledgedAt },
                { "overrides", ov },
                { "lan_allowlist", LanAllowlist != null ? LanAllowlist.ToArray() : new string[0] },
                { "tool_view_mode", !String.IsNullOrEmpty(ToolViewMode) ? ToolViewMode : "tier1" }
            };
            if (LanAllowlistLocked.HasValue) policy["lan_allowlist_locked"] = LanAllowlistLocked.Value;
            return policy;
        }
    }

    internal static Dictionary<string, bool> DefaultPolicyOverrides(string v2Mode)
    {
        if (String.Equals(v2Mode, "autonomous", StringComparison.Ordinal))
        {
            return new Dictionary<string, bool>(StringComparer.Ordinal)
            {
                { "confirm_destructive", false },
                { "confirm_finance", false },
                { "confirm_program_exec", true },
                { "allow_protected_read", false },
                { "allow_protected_write", false },
                { "taint_downgrade", true },
                { "require_pre_submit_check", false },
                { "allow_ext_mcp_sensitive", false }
            };
        }
        return new Dictionary<string, bool>(StringComparer.Ordinal)
        {
            { "confirm_destructive", true },
            { "confirm_finance", true },
            { "confirm_program_exec", true },
            { "allow_protected_read", false },
            { "allow_protected_write", false },
            { "taint_downgrade", true },
            { "require_pre_submit_check", true },
            { "allow_ext_mcp_sensitive", false }
        };
    }

    private static void MergePolicyOverrides(string mode, Dictionary<string, bool> values, Dictionary<string, object> raw)
    {
        if (mode == "readonly" || raw == null) return;
        foreach (string key in new[] { "confirm_finance", "confirm_destructive", "require_pre_submit_check" })
        {
            object value;
            if (raw.TryGetValue(key, out value) && value is bool) values[key] = (bool)value;
        }
    }

    private static List<string> ExtractStringList(object raw)
    {
        var list = new List<string>();
        var arr = raw as System.Collections.IEnumerable;
        if (arr == null || raw is string) return list;
        foreach (object item in arr)
        {
            string s = item as string;
            if (!String.IsNullOrWhiteSpace(s))
                list.Add(s.Trim());
        }
        return list;
    }

    internal static PolicyV2State ReadEffectivePolicyV2(string rootOverride = null)
    {
        string root = !String.IsNullOrEmpty(rootOverride)
            ? rootOverride
            : Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
        string modeFile = Path.Combine(root, "desktop-access.txt");
        string policyFile = Path.Combine(root, "runtime-policy.json");

        string legacyAccess = "background";
        bool legacyKnown = false;
        if (File.Exists(modeFile))
        {
            try
            {
                string rawLegacy = (ReadTextSharedWithRetry(modeFile) ?? "").Trim();
                if (rawLegacy == "trusted") { legacyAccess = "full"; legacyKnown = true; }
                else if (rawLegacy == "autonomous" || rawLegacy == "full" || rawLegacy == "background" || rawLegacy == "readonly")
                {
                    legacyAccess = rawLegacy;
                    legacyKnown = true;
                }
                else
                {
                    legacyAccess = "readonly";
                    legacyKnown = false;
                }
            }
            catch
            {
                legacyAccess = "readonly";
                legacyKnown = false;
            }
        }

        string initialV2 = legacyAccess == "autonomous" ? "autonomous" : (legacyAccess == "readonly" ? "readonly" : "supervised");
        var state = new PolicyV2State
        {
            SchemaVersion = 2,
            Mode = initialV2,
            AccessMode = legacyAccess,
            LegacyAccessMode = legacyAccess,
            LegacyKnown = legacyKnown,
            UpdatedAt = DateTime.UtcNow.ToString("o"),
            UpdatedBy = "migration",
            AutonomousAcknowledgedAt = null,
            Overrides = DefaultPolicyOverrides(initialV2),
            LanAllowlist = new List<string>(),
            ToolViewMode = "tier1",
            Corrupt = false
        };

        if (!File.Exists(policyFile))
        {
            return state;
        }

        try
        {
            string rawPolicy = ReadTextSharedWithRetry(policyFile);
            if (String.IsNullOrWhiteSpace(rawPolicy)) throw new InvalidDataException("empty runtime-policy.json");
            object rawObj = Json.DeserializeObject(rawPolicy);
            var dict = rawObj as Dictionary<string, object>;
            if (dict == null) throw new InvalidDataException("runtime-policy.json root is not an object");

            object lanObj;
            if (dict.TryGetValue("lan_allowlist_locked", out lanObj) && lanObj is bool)
                state.LanAllowlistLocked = (bool)lanObj;
            if (dict.TryGetValue("lan_allowlist", out lanObj) && lanObj != null)
                state.LanAllowlist = ExtractStringList(lanObj);

            object viewObj;
            if (dict.TryGetValue("tool_view_mode", out viewObj) && viewObj is string && !String.IsNullOrWhiteSpace((string)viewObj))
                state.ToolViewMode = ((string)viewObj).Trim();

            object ackObj;
            if (dict.TryGetValue("autonomous_acknowledged_at", out ackObj) && ackObj is string && !String.IsNullOrWhiteSpace((string)ackObj))
                state.AutonomousAcknowledgedAt = ((string)ackObj).Trim();

            object updAtObj;
            if (dict.TryGetValue("updated_at", out updAtObj) && updAtObj is string && !String.IsNullOrWhiteSpace((string)updAtObj))
                state.UpdatedAt = ((string)updAtObj).Trim();

            object updByObj;
            if (dict.TryGetValue("updated_by", out updByObj) && updByObj is string && !String.IsNullOrWhiteSpace((string)updByObj))
                state.UpdatedBy = ((string)updByObj).Trim();

            int schemaVer = 0;
            object verObj;
            if (dict.TryGetValue("schema_version", out verObj) && verObj != null)
            {
                try { schemaVer = Convert.ToInt32(verObj, System.Globalization.CultureInfo.InvariantCulture); }
                catch { schemaVer = 0; }
            }

            string em = "";
            object modeObj;
            if (dict.TryGetValue("mode", out modeObj) && modeObj != null)
            {
                if (!(modeObj is string)) throw new InvalidDataException("policy mode must be string");
                em = ((string)modeObj).Trim();
            }

            if (schemaVer >= 2)
            {
                if (em == "autonomous")
                {
                    state.Mode = "autonomous";
                    state.AccessMode = "autonomous";
                }
                else if (em == "supervised")
                {
                    state.Mode = "supervised";
                    state.AccessMode = legacyKnown && legacyAccess == "background" ? "background" : "full";
                }
                else if (em == "full" || em == "trusted")
                {
                    state.Mode = "supervised";
                    state.AccessMode = "full";
                }
                else if (em == "background")
                {
                    state.Mode = "supervised";
                    state.AccessMode = "background";
                }
                else if (em == "readonly" || em == "read_only_validation")
                {
                    state.Mode = "readonly";
                    state.AccessMode = "readonly";
                }
                else
                {
                    throw new InvalidDataException("invalid v2 policy mode");
                }

            }
            else
            {
                // Lossless v1 migration: when schema_version < 2 and mode is "normal"/"standard"/missing,
                // inherit mode from desktop-access.txt (e.g., autonomous -> v2 autonomous).
                if (em == "read_only_validation" || em == "readonly" || legacyAccess == "readonly")
                {
                    state.Mode = "readonly";
                    state.AccessMode = "readonly";
                }
                else if (em == "autonomous" && !legacyKnown)
                {
                    state.Mode = "autonomous";
                    state.AccessMode = "autonomous";
                }
                else if (em == "" || em == "normal" || em == "standard" || em == "autonomous" || em == "unrestricted")
                {
                    state.Mode = legacyAccess == "autonomous" ? "autonomous" : (legacyAccess == "readonly" ? "readonly" : "supervised");
                    state.AccessMode = legacyAccess;
                }
                else if (em == "full" || em == "trusted" || em == "supervised")
                {
                    state.Mode = "supervised";
                    state.AccessMode = legacyKnown && legacyAccess == "background" ? "background" : "full";
                }
                else if (em == "background" || em == "parallel" || em == "handoff")
                {
                    state.Mode = "supervised";
                    state.AccessMode = "background";
                }
                else
                {
                    throw new InvalidDataException("invalid v1 policy mode");
                }
                state.UpdatedBy = "migration";
            }
            state.Overrides = DefaultPolicyOverrides(state.Mode);
            object ovObj;
            if (dict.TryGetValue("overrides", out ovObj))
                MergePolicyOverrides(state.Mode, state.Overrides, ovObj as Dictionary<string, object>);
        }
        catch
        {
            state.Corrupt = true;
            state.Mode = "readonly";
            state.AccessMode = "readonly";
            state.Overrides = DefaultPolicyOverrides("readonly");
        }

        return state;
    }

    private sealed class DesktopState
    {
        public bool ok { get { return true; } }
        public string access_mode { get; set; }
        public bool desktop_stopped { get; set; }
        public string desktop_mode { get; set; }
        public long? desktop_handoff_until { get; set; }
        public Dictionary<string, object> policy_v2 { get; set; }
        public Dictionary<string, bool> policy_overrides { get; set; }
        public bool policy_corrupt { get; set; }
        public string autonomous_acknowledged_at { get; set; }
    }

    private static DesktopState DesktopMode(string operation, FolderRequest request = null)
    {
        var root = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, ".."));
        var modeFile = Path.Combine(root, "desktop-access.txt");
        var policyFile = Path.Combine(root, "runtime-policy.json");
        var timerFile = Path.Combine(root, "desktop-handoff.txt");
        var stopFile = Path.Combine(root, "desktop-stop.txt");
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), until = 0;
        PolicyV2State effective;

        using (var gate = new Mutex(false, @"Local\GeminiOffice-DesktopHandoff"))
        {
            try { if (!gate.WaitOne(3000)) throw new IOException("权限正在更新"); } catch (AbandonedMutexException) { }
            try
            {
                if (File.Exists(timerFile)) long.TryParse(ReadTextSharedWithRetry(timerFile).Trim(), out until);

                if (operation == "desktop_resume")
                {
                    if (File.Exists(stopFile)) AtomicText(Path.Combine(root, "desktop-stop-generation.txt"), now.ToString(System.Globalization.CultureInfo.InvariantCulture));
                    ResetDesktopStopEvent();
                    if (File.Exists(stopFile)) File.Delete(stopFile);
                    effective = ReadEffectivePolicyV2(root);
                }
                else if (operation == "desktop_status")
                {
                    effective = ReadEffectivePolicyV2(root);
                }
                else
                {
                    PolicyV2State prev = ReadEffectivePolicyV2(root);
                    string targetV2Mode;
                    string mirrorAccess;
                    bool isHandoff = false;

                    if (operation == "set_desktop_mode" || operation == "set_policy_v2")
                    {
                        string reqMode = request != null && !String.IsNullOrWhiteSpace(request.mode) ? request.mode.Trim().ToLowerInvariant() : "";
                        if (String.IsNullOrEmpty(reqMode) && operation == "set_policy_v2")
                        {
                            targetV2Mode = !prev.Corrupt && !String.IsNullOrEmpty(prev.Mode) ? prev.Mode : "supervised";
                            mirrorAccess = targetV2Mode == "autonomous" ? "autonomous" : (targetV2Mode == "readonly" ? "readonly" : (prev.AccessMode == "background" ? "background" : "full"));
                        }
                        else if (reqMode == "autonomous") { targetV2Mode = "autonomous"; mirrorAccess = "autonomous"; }
                        else if (reqMode == "supervised" || reqMode == "full" || reqMode == "trusted") { targetV2Mode = "supervised"; mirrorAccess = "full"; }
                        else if (reqMode == "background" || reqMode == "parallel") { targetV2Mode = "supervised"; mirrorAccess = "background"; }
                        else if (reqMode == "readonly" || reqMode == "read_only_validation") { targetV2Mode = "readonly"; mirrorAccess = "readonly"; }
                        else throw new ArgumentException("不支持的桌面权限模式");
                    }
                    else if (operation == "repair_policy")
                    {
                        string reqMode = request != null && !String.IsNullOrWhiteSpace(request.mode) ? request.mode.Trim().ToLowerInvariant() : "";
                        if (reqMode == "autonomous") { targetV2Mode = "autonomous"; mirrorAccess = "autonomous"; }
                        else if (reqMode == "supervised" || reqMode == "full" || reqMode == "trusted") { targetV2Mode = "supervised"; mirrorAccess = "full"; }
                        else if (reqMode == "background" || reqMode == "parallel") { targetV2Mode = "supervised"; mirrorAccess = "background"; }
                        else if (reqMode == "readonly" || reqMode == "read_only_validation") { targetV2Mode = "readonly"; mirrorAccess = "readonly"; }
                        else { targetV2Mode = prev.Mode; mirrorAccess = prev.AccessMode; }
                    }
                    else if (operation == "desktop_autonomous") { targetV2Mode = "autonomous"; mirrorAccess = "autonomous"; }
                    else if (operation == "desktop_full" || operation == "desktop_supervised") { targetV2Mode = "supervised"; mirrorAccess = "full"; }
                    else if (operation == "desktop_readonly") { targetV2Mode = "readonly"; mirrorAccess = "readonly"; }
                    else if (operation == "desktop_handoff") { targetV2Mode = "supervised"; mirrorAccess = "background"; isHandoff = true; }
                    else { targetV2Mode = "supervised"; mirrorAccess = "background"; }

                    string nowIso = DateTime.UtcNow.ToString("o");
                    string ackAt = prev.AutonomousAcknowledgedAt;
                    if (request != null && !String.IsNullOrWhiteSpace(request.autonomous_acknowledged_at))
                    {
                        ackAt = request.autonomous_acknowledged_at.Trim();
                    }
                    else if (targetV2Mode == "autonomous" &&
                             ((request != null && (request.acknowledged == true || request.acknowledge_autonomous == true)) ||
                              operation == "desktop_autonomous"))
                    {
                        if (String.IsNullOrEmpty(ackAt)) ackAt = nowIso;
                    }

                    var overrides = (!prev.Corrupt &&
                                     String.Equals(targetV2Mode, prev.Mode, StringComparison.Ordinal) &&
                                     prev.Overrides != null)
                        ? new Dictionary<string, bool>(prev.Overrides, StringComparer.Ordinal)
                        : DefaultPolicyOverrides(targetV2Mode);
                    if (request != null) MergePolicyOverrides(targetV2Mode, overrides, request.overrides);

                    string updatedBy = "workspace_panel";
                    if (request != null && !String.IsNullOrWhiteSpace(request.updated_by))
                    {
                        string candBy = request.updated_by.Trim();
                        if (candBy == "workspace_panel" || candBy == "cli" || candBy == "migration")
                            updatedBy = candBy;
                    }

                    var lanList = prev.LanAllowlist != null ? new List<string>(prev.LanAllowlist) : new List<string>();
                    if (request != null && request.lan_allowlist != null)
                    {
                        lanList.Clear();
                        for (int i = 0; i < request.lan_allowlist.Length; i++)
                        {
                            if (!String.IsNullOrWhiteSpace(request.lan_allowlist[i]))
                                lanList.Add(request.lan_allowlist[i].Trim());
                        }
                    }

                    string toolView = !String.IsNullOrEmpty(prev.ToolViewMode) ? prev.ToolViewMode : "tier1";
                    if (request != null && !String.IsNullOrWhiteSpace(request.tool_view_mode))
                        toolView = request.tool_view_mode.Trim();

                    effective = new PolicyV2State
                    {
                        SchemaVersion = 2,
                        Mode = targetV2Mode,
                        AccessMode = mirrorAccess,
                        LegacyAccessMode = mirrorAccess,
                        LegacyKnown = true,
                        UpdatedAt = nowIso,
                        UpdatedBy = updatedBy,
                        AutonomousAcknowledgedAt = ackAt,
                        Overrides = overrides,
                        LanAllowlist = lanList,
                        LanAllowlistLocked = prev.LanAllowlistLocked,
                        ToolViewMode = toolView,
                        Corrupt = false
                    };

                    until = isHandoff ? now + 15 * 60000L : 0;
                    AtomicText(policyFile, Json.Serialize(effective.ToPolicyV2Dictionary()), Utf8);
                    AtomicText(modeFile, mirrorAccess, Utf8);
                    AtomicText(timerFile, until.ToString(System.Globalization.CultureInfo.InvariantCulture), Encoding.ASCII);
                }
            }
            finally { gate.ReleaseMutex(); }
        }

        string mode = effective.AccessMode;
        if (effective.Corrupt || effective.Mode == "readonly")
        {
            mode = "readonly";
            until = 0;
        }
        return new DesktopState
        {
            access_mode = mode,
            desktop_stopped = File.Exists(stopFile),
            desktop_mode = (mode == "autonomous" || mode == "full") ? "full" : (mode != "readonly" && until > now ? "handoff" : "parallel"),
            desktop_handoff_until = until > now ? (long?)until : null,
            policy_v2 = effective.ToPolicyV2Dictionary(),
            policy_overrides = new Dictionary<string, bool>(effective.Overrides, StringComparer.Ordinal),
            policy_corrupt = effective.Corrupt,
            autonomous_acknowledged_at = effective.AutonomousAcknowledgedAt
        };
    }

    internal static string LocalFileLaunchError()
    {
        var state = DesktopMode("desktop_status");
        if (state.desktop_stopped) return "桌面操作已急停";
        if (state.access_mode != "autonomous" && state.access_mode != "full" && state.access_mode != "background")
            return "当前桌面权限不允许打开或定位本机文件";
        return null;
    }

    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationProcess(IntPtr process,int kind,[Out] IntPtr[] info,int size,out int returned);

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfo {
        public int size;
        public IntPtr reserved,desktop,title;
        public int x,y,width,height,columns,rows,fill,flags;
        public short show,reservedSize;
        public IntPtr reservedData,input,output,error;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInfo {public IntPtr process,thread;public uint pid,tid;}
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
    private static extern bool CreateProcessW(string program,StringBuilder command,IntPtr processAttrs,IntPtr threadAttrs,
        bool inherit,uint flags,IntPtr environment,string cwd,ref StartupInfo startup,out ProcessInfo result);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern IntPtr OpenEventW(uint access, bool inheritHandle, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool ResetEvent(IntPtr handle);

    private static void ResetDesktopStopEvent()
    {
        IntPtr handle = OpenEventW(0x0002, false, @"Local\GeminiOffice.StopEvent");
        if (handle == IntPtr.Zero)
        {
            int error = Marshal.GetLastWin32Error();
            if (error == 2) return; // No daemon or HUD has created the event.
            throw new System.ComponentModel.Win32Exception(error);
        }
        try
        {
            if (!ResetEvent(handle)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        }
        finally { CloseHandle(handle); }
    }

    private static readonly object projectNodeLock=new object();
    private static string cachedNodeFile,cachedNodePath;
    private static DateTime cachedNodeMtime;
    internal static string ReadProjectNode(string file)
    {
        lock (projectNodeLock) {
            DateTime mtime=File.GetLastWriteTimeUtc(file);
            if(file!=cachedNodeFile || mtime!=cachedNodeMtime) {
                string node=File.ReadAllText(file,Utf8).Trim();
                cachedNodePath=node;
                cachedNodeFile=file;
                cachedNodeMtime=mtime;
            }
            return cachedNodePath;
        }
    }
    private static void StartExecutor()
    {
        string office=AppDomain.CurrentDomain.BaseDirectory,root=Path.GetFullPath(Path.Combine(office,".."));
        string node=ReadProjectNode(Path.Combine(office,"project-node.txt"));
        string script=Path.Combine(root,"cua-v2","executor-server.mjs");
        var startup=new StartupInfo {size=Marshal.SizeOf(typeof(StartupInfo))};
        ProcessInfo child;
        // A long-lived service must never inherit the browser's native framing handles.
        if(!CreateProcessW(node,new StringBuilder("\""+node+"\" \""+script+"\""),IntPtr.Zero,IntPtr.Zero,false,
                           0x08000000,IntPtr.Zero,root,ref startup,out child))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        CloseHandle(child.thread);CloseHandle(child.process);
    }

    private static readonly object stdoutLock = new object();
    private static readonly object browserParentCacheLock = new object();
    private static bool browserParentVerified;
    private static int cachedBrowserParentPid;

    internal static bool TryGetBrowserParentPid(string[] args, out int browserPid)
    {
        lock (browserParentCacheLock)
        {
            if (browserParentVerified && cachedBrowserParentPid > 0)
            {
                browserPid = cachedBrowserParentPid;
                return true;
            }
        }
        browserPid = 0;
        try {
            string office=AppDomain.CurrentDomain.BaseDirectory;
            string manifestPath=Path.Combine(office,"com.gemini_office.folders.json");
            if(!File.Exists(manifestPath)) return false;
            var manifest=Json.Deserialize<FolderRequest>(File.ReadAllText(manifestPath));
            if(manifest==null || manifest.allowed_origins==null || args==null || !Array.Exists(args,a=>Array.IndexOf(manifest.allowed_origins,a)>=0)) return false;
            var browserNames=new HashSet<string>(StringComparer.OrdinalIgnoreCase){
                "msedge.exe","chrome.exe","brave.exe","vivaldi.exe","opera.exe","chromium.exe"
            };
            string tempDir=Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\')+"\\";
            string roamingDir=Path.GetFullPath(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)).TrimEnd('\\')+"\\";
            using(var own=Process.GetCurrentProcess()) {
                int pid=own.Id;
                for(int depth=0;depth<3;depth++) {
                    using(var child=Process.GetProcessById(pid)) {
                        var info=new IntPtr[6];int length;
                        if(NtQueryInformationProcess(child.Handle,0,info,6*IntPtr.Size,out length)!=0) return false;
                        pid=info[5].ToInt32();
                        using(var parent=Process.GetProcessById(pid)) {
                            if(parent.StartTime>child.StartTime || parent.SessionId!=own.SessionId) return false;
                            string path=parent.MainModule.FileName;
                            foreach(string baseDir in new[]{Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)})
                                foreach(string app in new[]{@"Microsoft\Edge\Application\msedge.exe",@"Microsoft\Edge Beta\Application\msedge.exe",
                                    @"Microsoft\Edge Dev\Application\msedge.exe",@"Google\Chrome\Application\chrome.exe",
                                    @"Google\Chrome Beta\Application\chrome.exe",@"Google\Chrome Dev\Application\chrome.exe",
                                    @"Google\Chrome SxS\Application\chrome.exe",
                                    @"BraveSoftware\Brave-Browser\Application\brave.exe",@"Vivaldi\Application\vivaldi.exe",
                                    @"Programs\Opera\opera.exe",@"Opera\opera.exe"})
                                    if(String.Equals(path,Path.Combine(baseDir,app),StringComparison.OrdinalIgnoreCase)) {
                                        browserPid=parent.Id;
                                        lock (browserParentCacheLock) { browserParentVerified=true; cachedBrowserParentPid=browserPid; }
                                        return true;
                                    }
                            string fileName=Path.GetFileName(path);
                            string fullPath=Path.GetFullPath(path);
                            if(browserNames.Contains(fileName) &&
                               !fullPath.StartsWith(tempDir,StringComparison.OrdinalIgnoreCase) &&
                               !fullPath.StartsWith(roamingDir,StringComparison.OrdinalIgnoreCase) &&
                               File.Exists(fullPath)) {
                                browserPid=parent.Id;
                                lock (browserParentCacheLock) { browserParentVerified=true; cachedBrowserParentPid=browserPid; }
                                return true;
                            }
                            if(!String.Equals(path,Path.Combine(Environment.SystemDirectory,"cmd.exe"),StringComparison.OrdinalIgnoreCase)) return false;
                        }
                    }
                }
            }
        } catch {
            browserPid = 0;
        }
        return false;
    }

    private static bool BrowserParent(string[] args)
    {
        int browserPid;
        return TryGetBrowserParentPid(args, out browserPid);
    }

    private static string CancelWindow(FolderRequest request)
    {
        if(request.hwnd<=0 || !Regex.IsMatch(request.request_id ?? "",@"\A[\w-]{1,80}\z")) throw new ArgumentException("原请求编号无效");
        string hash=request.ticket;
        if(!Regex.IsMatch(hash ?? "",@"\A[a-f0-9]{64}\z")) throw new ArgumentException("窗口与原请求不匹配");
        var root=Environment.GetEnvironmentVariable("GEMINI_OFFICE_STATE") ?? Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"..","office-jobs");
        string file=Path.Combine(root,".window-actions",hash+".json");
        var record=Json.Deserialize<Dictionary<string,object>>(File.ReadAllText(file,Utf8));
        if(!Object.Equals(record["request_id"],request.request_id) || Convert.ToInt64(record["hwnd"])!=request.hwnd)
            throw new ArgumentException("窗口或原请求编号与回执不一致");
        string prefix=request.hwnd.ToString(System.Globalization.CultureInfo.InvariantCulture)+"/";
        object owner;
        using(var sha=SHA256.Create()) {
            Func<string,string> digest=s=>BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(prefix+s))).Replace("-","").ToLowerInvariant();
            if(digest(request.request_id)!=hash && (!record.TryGetValue("writer_session",out owner) ||
                !(owner is string) || digest((string)owner+"/"+request.request_id)!=hash))
                throw new ArgumentException("窗口与原请求不匹配");
        }
        object ticket;
        if(!record.TryGetValue("resume_ticket",out ticket) || !Object.Equals(ticket,hash)) return Json.Serialize(record);
        using(File.Open(Path.ChangeExtension(file,".cancel"),FileMode.OpenOrCreate,FileAccess.Write,FileShare.ReadWrite)) {}
        return Json.Serialize(new {ok=false,phase="stopped",hwnd=request.hwnd,request_id=request.request_id,next="原请求已停止。"});
    }

    private static string TransportFailure(string method,string message,string code)
    {
        bool uncertain=code=="uncertain";
        var info=new Dictionary<string,object> {
            {"ok",false},{"transport_error",code},{"status",uncertain?"needs_verification":"not_dispatched"},
            {"error",uncertain?"请求已发出，执行结果待核对。请使用原编号查状态。":"请求尚未派发，本机执行通道暂不可用。"}
        };
        var rootRequest=Json.Deserialize<Dictionary<string,object>>(message);
        Dictionary<string,object> argRequest=null;
        object argsObj;
        if(rootRequest!=null && rootRequest.TryGetValue("arguments",out argsObj) && argsObj is Dictionary<string,object>)
            argRequest=(Dictionary<string,object>)argsObj;
        foreach (string key in new[]{"request_id","run_id","job_id","session_id","hwnd","chat_session_id","chat_tab_id"}) {
            object value=null;
            bool found=(argRequest!=null && argRequest.TryGetValue(key,out value)) ||
                       (rootRequest!=null && rootRequest.TryGetValue(key,out value));
            if(found && ((value is string && ((string)value).Length<=200) ||
                value is int || value is long))info[key]=value;
        }
        if(method=="native_call")info["content"]=new[]{Json.Serialize(info)};
        return Json.Serialize(info);
    }

    internal static string BuildExecutorPayload(string id, string method, string message)
    {
        int? timeoutMs = BrowserPipe.TryExtractTopLevelTimeoutMs(message);
        string action;
        if (!timeoutMs.HasValue && method == "native_media" &&
            BrowserPipe.TryRawMember(message, "action", out action) && action == "\"pick\"")
            timeoutMs = 185000;
        long? deadlineMs = BrowserPipe.TryExtractTopLevelDeadlineMs(message);
        int? effectiveTimeout = timeoutMs;
        long? effectiveDeadline = deadlineMs;
        if (deadlineMs.HasValue)
        {
            int remMs;
            if (BrowserPipe.TryComputeDeadlineRemainingMs(deadlineMs.Value, out remMs))
            {
                effectiveTimeout = timeoutMs.HasValue ? Math.Min(timeoutMs.Value, remMs) : remMs;
            }
            if (timeoutMs.HasValue)
            {
                long byTimeout = BrowserPipe.CurrentUnixTimeMilliseconds() + (long)timeoutMs.Value;
                effectiveDeadline = Math.Min(deadlineMs.Value, byTimeout);
            }
        }
        string timeoutPart = effectiveTimeout.HasValue
            ? ",\"timeout_ms\":" + effectiveTimeout.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
            : "";
        string deadlinePart = effectiveDeadline.HasValue
            ? ",\"deadline_ms\":" + effectiveDeadline.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)
            : "";
        // Forward raw JSON message verbatim as "args" so chat_session_id, chat_tab_id, run_id,
        // timeout_ms, deadline_ms, and all caller fields reach executor-server intact without re-serialization loss.
        string quotedId = Json.Serialize(id);
        return "{\"id\":" + quotedId + ",\"req_id\":" + quotedId + ",\"method\":" + Json.Serialize(method) + timeoutPart + deadlinePart + ",\"args\":" + message + "}";
    }

    private static async Task<string> ExecutorCallAsync(string message, string method, string callerReqId = null)
    {
        string id = (!String.IsNullOrEmpty(callerReqId) && callerReqId.Length <= 120)
            ? callerReqId
            : null;
        if (String.IsNullOrEmpty(id))
        {
            string rawReqId, parsedReqId;
            if (BrowserPipe.TryRawMember(message, "req_id", out rawReqId) &&
                BrowserPipe.TryUnquoteJsonString(rawReqId, out parsedReqId) &&
                !String.IsNullOrEmpty(parsedReqId) && parsedReqId.Length <= 120)
            {
                id = parsedReqId;
            }
            else
            {
                id = Guid.NewGuid().ToString("D");
            }
        }
        string payload = BuildExecutorPayload(id, method, message);
        bool started = false;
        for (;;)
        {
            string wire = await BrowserPipe.ExecutorRequestWithMuxAsync(payload).ConfigureAwait(false);
            if (!BrowserPipe.IsValidJson(wire)) return TransportFailure(method, message, "uncertain");
            string rawError;
            if (!BrowserPipe.TryRawMember(wire, "transport_error", out rawError))
            {
                string rawId, received = null, rawResult;
                bool hasId = (BrowserPipe.TryRawMember(wire, "req_id", out rawId) || BrowserPipe.TryRawMember(wire, "id", out rawId)) &&
                             BrowserPipe.TryUnquoteJsonString(rawId, out received);
                if (!hasId ||
                    !String.Equals(received, id, StringComparison.Ordinal) ||
                    !BrowserPipe.TryRawMember(wire, "result", out rawResult))
                    return TransportFailure(method, message, "uncertain");
                return rawResult;
            }
            string errorCode;
            if (!BrowserPipe.TryUnquoteJsonString(rawError, out errorCode)) errorCode = rawError;
            if (!String.Equals(errorCode, "no_owner", StringComparison.Ordinal))
                return TransportFailure(method, message, errorCode);
            if (started || !BrowserPipe.EnsureExecutorOwner(StartExecutor, 10000))
                return TransportFailure(method, message, "no_owner");
            BrowserPipe.ResetMuxCooldown();
            WakeEventPump();
            started = true;
        }
    }

    private static string ExecutorCall(string message, string method, string callerReqId = null)
    {
        return ExecutorCallAsync(message, method, callerReqId).GetAwaiter().GetResult();
    }

    private static string ComputeAuditRunRef(string runId)
    {
        if (String.IsNullOrWhiteSpace(runId)) return null;
        using (var sha = SHA256.Create())
        {
            byte[] hash = sha.ComputeHash(Utf8.GetBytes(runId.Trim()));
            return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant().Substring(0, 24);
        }
    }

    private static string ResolveApprovalRunRef(string explicitRunRef, string explicitRunId, string ticketId, bool isCommandReview)
    {
        if (!String.IsNullOrWhiteSpace(explicitRunRef) && Regex.IsMatch(explicitRunRef.Trim(), @"\A[a-f0-9]{24}\z"))
            return explicitRunRef.Trim();
        if (!String.IsNullOrWhiteSpace(explicitRunId))
            return ComputeAuditRunRef(explicitRunId);
        if (!String.IsNullOrWhiteSpace(ticketId) && Regex.IsMatch(ticketId.Trim(), @"\A[a-f0-9]{64}\z"))
        {
            try
            {
                string stateRoot = Environment.GetEnvironmentVariable("GEMINI_OFFICE_STATE")
                    ?? Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "office-jobs");
                string sub = isCommandReview ? ".command-reviews" : ".program-review";
                string ticketFile = Path.Combine(stateRoot, sub, ticketId.Trim() + ".json");
                if (File.Exists(ticketFile))
                {
                    var doc = Json.Deserialize<Dictionary<string, object>>(ReadTextSharedWithRetry(ticketFile));
                    if (doc != null)
                    {
                        object runObj;
                        if (doc.TryGetValue("run_id", out runObj) && runObj is string && !String.IsNullOrWhiteSpace((string)runObj))
                            return ComputeAuditRunRef((string)runObj);
                        object specObj;
                        if (doc.TryGetValue("spec", out specObj) && specObj is Dictionary<string, object>)
                        {
                            var spec = (Dictionary<string, object>)specObj;
                            if (spec.TryGetValue("run_id", out runObj) && runObj is string && !String.IsNullOrWhiteSpace((string)runObj))
                                return ComputeAuditRunRef((string)runObj);
                        }
                    }
                }
            }
            catch { }
        }
        return null;
    }

    internal static string EnrichApprovalMessageWithRunRef(string message)
    {
        return EnrichApprovalMessageWithRunRef(message, null);
    }

    private static string EnrichApprovalMessageWithRunRef(string message, FolderRequest request)
    {
        try
        {
            var dict = Json.Deserialize<Dictionary<string, object>>(message);
            if (dict == null) return message;
            object rawRunRefObj, rawRunIdObj, rawApprovalObj;
            string explicitRunRef = (dict.TryGetValue("run_ref", out rawRunRefObj) ? rawRunRefObj as string : null)
                ?? (request != null ? request.run_ref : null);
            string explicitRunId = (dict.TryGetValue("run_id", out rawRunIdObj) ? rawRunIdObj as string : null)
                ?? (request != null ? request.run_id : null);
            string approvalId = (dict.TryGetValue("approval_id", out rawApprovalObj) ? rawApprovalObj as string : null)
                ?? (request != null ? request.approval_id : null);
            string runRef = ResolveApprovalRunRef(explicitRunRef, explicitRunId, approvalId, false);
            if (!String.IsNullOrEmpty(runRef))
            {
                dict["run_ref"] = runRef;
                return Json.Serialize(dict);
            }
        }
        catch { }
        return message;
    }

    internal static object ResolvePtyApproval(object notice,string key,string id)
    {
        var data=notice as Dictionary<string,object>;
        object marker,owner,observed,phase,run;
        if(data==null || !data.TryGetValue("pty_resume",out marker))return notice;
        var ticket=marker as Dictionary<string,object>;
        if(ticket==null || ticket.Count!=2 || !ticket.TryGetValue(key,out observed) || !Object.Equals(observed,id) ||
           !Regex.IsMatch(id ?? "",@"\A[a-f0-9]{64}\z") || !ticket.TryGetValue("owner",out owner) ||
           !Regex.IsMatch(owner as string ?? "",@"\A[a-f0-9]{64}\z") || !data.TryGetValue("phase",out phase) || !Object.Equals(phase,"approved"))
            throw new InvalidDataException("原终端审批回执无法核对");
        try {
            return Json.DeserializeObject(BrowserPipe.ApprovedPtyRequest((string)owner,Json.Serialize(new Dictionary<string,object>{{key,id}})));
        } catch(Exception ex) {
            data.TryGetValue("run_id",out run);
            return new {ok=false,phase="needs_review",run_id=run,error="原终端恢复结果待核对。"+ex.GetBaseException().Message};
        }
    }

    private static string BrowserReview(FolderRequest request,string[] args)
    {
        if(!BrowserParent(args) || request.id==null || !Regex.IsMatch(request.id,"^[a-f0-9]{64}$"))
            throw new ArgumentException("无法核对浏览器复核来源");
        bool desktop=request.surface=="desktop",command=request.surface=="command",managed=desktop || request.surface=="work" || command;
        Func<string,object> localDecision=choice=>{
            if(command) {
                string cmdRunRef = ResolveApprovalRunRef(request.run_ref, request.run_id, request.id, true);
                var cmdPayload = new Dictionary<string, object> {
                    { "operation", "command_review" },
                    { "id", request.id },
                    { "decision", choice }
                };
                if (!String.IsNullOrEmpty(cmdRunRef)) cmdPayload["run_ref"] = cmdRunRef;
                if (!String.IsNullOrWhiteSpace(request.run_id)) cmdPayload["run_id"] = request.run_id.Trim();
                object commandNotice=Json.DeserializeObject(RunOneShotHelper("job_approval.py",Json.Serialize(cmdPayload),35000,"命令操作复核"));
                return choice=="continue"?ResolvePtyApproval(commandNotice,"review_id",request.id):commandNotice;
            }
            return Json.DeserializeObject(ExecutorCall(Json.Serialize(new {id=request.id,decision=choice}),desktop?"window_review":"work_review"));
        };
        string eventName=@"Local\GeminiOfficeReview-"+request.id;
        if(request.operation=="browser_review_target" || request.operation=="browser_review_status" || request.operation=="browser_review_cancel"){
            if(!managed)throw new ArgumentException("请选择原窗口、命令或专用工作页");
            if(command && request.operation=="browser_review_target") return Json.Serialize(new {ok=true,surface="command"});
            return Json.Serialize(localDecision(request.operation=="browser_review_target"?"open":request.operation=="browser_review_cancel"?"cancel":"status"));
        }
        if(request.operation=="browser_review_close") {
            try {using(var existing=EventWaitHandle.OpenExisting(eventName)) existing.Set();}
            catch(WaitHandleCannotBeOpenedException) {}
            return Json.Serialize(new {ok=true});
        }
        Uri site=null;
        if(managed) {
            var record=localDecision("status") as Dictionary<string,object>;
            if(record==null || !record.ContainsKey("review_id") || !Object.Equals(record["review_id"],request.id) ||
                !record.ContainsKey("surface") || !Object.Equals(record["surface"],request.surface))
                throw new ArgumentException("原目标复核回执无效");
            request.origin=record["origin"] as string;request.summary=record["summary"] as string;
            object statusObj;
            record.TryGetValue("status",out statusObj);
            request.review_kind=Object.Equals(statusObj,"needs_user_login")?"login":
                Object.Equals(statusObj,"needs_destructive_confirmation")?"destructive":"finance";
        }
        if(((desktop || command) ? String.IsNullOrWhiteSpace(request.origin) || request.origin.Length>180 :
            !Uri.TryCreate(request.origin,UriKind.Absolute,out site) || !(site.Scheme=="http" || site.Scheme=="https") ||
            site.UserInfo.Length!=0 || site.GetLeftPart(UriPartial.Authority)!=request.origin) ||
            !(request.review_kind=="login" || request.review_kind=="finance" || request.review_kind=="destructive"))
            throw new ArgumentException("浏览器复核对象无效");
        bool login=request.review_kind=="login",destructive=request.review_kind=="destructive",created;
        string decision="cancel";
        bool alreadyOpen=false;
        Exception uiError=null;
        var sta=new Thread(()=>{
            try {
                EnsureVisualStyles();
                using(var dismiss=new EventWaitHandle(false,EventResetMode.ManualReset,eventName,out created))
                using(var form=new Form()) using(var timer=new System.Windows.Forms.Timer()) {
                    if(!created){alreadyOpen=true;return;}
                    form.Text=login?"Gemini 本地办公 · 需要登录":destructive?"Gemini 本地办公 · 高危操作确认":"Gemini 本地办公 · 资金操作确认";
                    form.Width=520;form.Height=248;form.TopMost=true;form.StartPosition=FormStartPosition.CenterScreen;
                    form.MinimizeBox=false;form.MaximizeBox=false;form.FormBorderStyle=FormBorderStyle.FixedDialog;
                    var label=new Label{Left=18,Top=16,Width=470,Height=116,AutoEllipsis=true,UseMnemonic=false};
                    string summary=(request.summary ?? "").Replace("\0","");
                    string header=(desktop || command)?request.origin:site.Authority;
                    string instruction=login?(desktop?"请在原窗口完成身份验证。":"请在原页面完成身份验证。"):
                        destructive?"请核对以下不可逆删除或系统级操作。":"请核对以下资金操作。";
                    label.Text=header+Environment.NewLine+instruction+Environment.NewLine+
                        summary.Substring(0,Math.Min(360,summary.Length));
                    var cancel=new Button{Left=command?170:158,Top=142,Width=88,Height=34,Text="取消"};
                    var accept=new Button{Left=command?276:264,Top=142,Width=204,Height=34,
                        Text=login?"我已完成登录，继续":destructive?"确认执行高危操作":"确认本次资金操作"};
                    cancel.Click+=(s,e)=>{decision="cancel";form.Close();};
                    accept.Click+=(s,e)=>{decision="continue";form.Close();};
                    if(!command) {
                        var open=new Button{Left=18,Top=142,Width=124,Height=34,Text=desktop?"打开原窗口":"打开原页面"};
                        open.Click+=(s,e)=>{
                            // Bring target to front while keeping this confirmation dialog alive.
                            form.TopMost=false;
                            if(managed) {
                                Task.Run(()=>{try{localDecision("open");}catch{}});
                            } else if(!persistent) {
                                try {
                                    var frameBytes=Utf8.GetBytes(Json.Serialize(new {ok=true,id=request.id,decision="open",keep_open=true}));
                                    lock(stdoutLock) {
                                        var stream=Console.OpenStandardOutput();
                                        var lenBytes=BitConverter.GetBytes(frameBytes.Length);
                                        stream.Write(lenBytes,0,4);stream.Write(frameBytes,0,frameBytes.Length);stream.Flush();
                                    }
                                } catch {}
                            }
                            var restoreTop=new System.Windows.Forms.Timer{Interval=1400};
                            restoreTop.Tick+=(ts,te)=>{restoreTop.Stop();restoreTop.Dispose();if(!form.IsDisposed)form.TopMost=true;};
                            restoreTop.Start();
                        };
                        form.Controls.Add(open);
                    }
                    form.Controls.AddRange(new Control[]{label,cancel,accept});form.CancelButton=cancel;
                    // Enter never silently authorizes a payment or destructive command.
                    form.ActiveControl=cancel;
                    DateTime end=DateTime.UtcNow.AddMinutes(5);
                    timer.Interval=250;timer.Tick+=(s,e)=>{if(dismiss.WaitOne(0)||DateTime.UtcNow>=end){decision="dismissed";form.Close();}};
                    timer.Start();form.ShowDialog();
                }
            } catch(Exception ex) {uiError=ex;}
        });
        sta.SetApartmentState(ApartmentState.STA);
        sta.Start();
        sta.Join();
        if(uiError!=null) throw uiError;
        if(alreadyOpen) return Json.Serialize(new {ok=true,id=request.id,decision="already_open"});
        object result=managed && (decision=="continue" || decision=="cancel")?localDecision(decision):null;
        return Json.Serialize(new {ok=true,id=request.id,decision,result});
    }

    internal const int MaxDataPlaneConcurrency = 128;
    internal const int MaxDataPlaneQueuedWaiters = 256;

    internal static bool IsSwarmOperation(string operation)
    {
        if (String.IsNullOrEmpty(operation)) return false;
        switch (operation)
        {
            case "swarm_create":
            case "swarm_spawn":
            case "swarm_status":
            case "swarm_post":
            case "swarm_read":
            case "swarm_wait":
            case "swarm_post_and_wait":
            case "swarm_claim_files":
            case "swarm_merge":
            case "swarm_kill":
            case "swarm_register_tab":
            case "swarm_tab_closed":
            case "swarm_heartbeat":
            case "swarm_list":
            case "swarm_user_post":
            case "swarm_soft_stop_member":
            case "swarm_respawn_member":
            case "swarm_get_overview":
                return true;
            default:
                return false;
        }
    }

    internal static bool IsExecutorRoutedOperation(string operation)
    {
        return operation == "native_catalog" || operation == "native_call" || operation == "native_chunk" || operation == "native_media" || operation == "cancel_rpc" ||
               operation == "native_archive_receipt" || operation == "execute_wave" ||
               operation == "native_subscribe" || operation == "watch_start" || operation == "watch_status" ||
               operation == "watch_cancel" || operation == "watch_extend" || operation == "watch_list" ||
               operation == "run_journal" || operation == "sync_run_journal" || operation == "cua_hud" ||
               operation == "workspace_registry" || operation == "capsule_save" || operation == "capsule_load" ||
               operation == "turn_telemetry" || operation == "soft_stop_run" ||
               operation == "repair_policy" || operation == "set_policy_v2" || operation == "get_policy_v2" ||
               IsSwarmOperation(operation);
    }

    internal static bool IsControlPlaneOperation(string operation)
    {
        if (String.IsNullOrEmpty(operation)) return false;
        if (IsSwarmOperation(operation)) return true;
        switch (operation)
        {
            case "cancel_rpc":
            case "run_journal":
            case "sync_run_journal":
            case "cua_hud":
            case "watch_cancel":
            case "watch_status":
            case "watch_list":
            case "watch_extend":
            case "window_wait_cancel":
            case "window_wait_status":
            case "native_catalog":
            case "native_subscribe":
            case "soft_stop_run":
            case "desktop_status":
            case "desktop_resume":
            case "desktop_autonomous":
            case "desktop_full":
            case "desktop_supervised":
            case "desktop_parallel":
            case "desktop_handoff":
            case "desktop_readonly":
            case "set_desktop_mode":
            case "repair_policy":
            case "set_policy_v2":
            case "get_policy_v2":
            case "describe":
            case "stat_local_paths":
            case "companion_loaded":
            case "companion_page_ready":
            case "program_approval_status":
            case "browser_review_close":
            case "browser_review_status":
            case "browser_review_cancel":
            case "turn_telemetry":
            case "workspace_registry":
                return true;
            default:
                return false;
        }
    }

    internal static int ResolveDataQueueWaitTimeoutMs(string payloadJson)
    {
        long? deadlineMs = BrowserPipe.TryExtractTopLevelDeadlineMs(payloadJson);
        if (deadlineMs.HasValue)
        {
            long delta = deadlineMs.Value - BrowserPipe.CurrentUnixTimeMilliseconds();
            if (delta <= 0) return 0;
            return delta > int.MaxValue ? int.MaxValue : (int)delta;
        }
        int? timeoutMs = BrowserPipe.TryExtractTopLevelTimeoutMs(payloadJson);
        if (timeoutMs.HasValue && timeoutMs.Value > 0) return timeoutMs.Value;
        return 150000;
    }

    private static bool IsLocalPolicyOperation(string operation)
    {
        return operation == "desktop_status" || operation == "desktop_resume" || operation == "desktop_handoff" ||
               operation == "desktop_parallel" || operation == "desktop_full" || operation == "desktop_supervised" ||
               operation == "desktop_autonomous" || operation == "desktop_readonly" ||
               operation == "set_desktop_mode" || operation == "repair_policy" || operation == "set_policy_v2";
    }

    internal static bool ShouldRebindBrowserBridge(string currentInstance, string incomingInstance)
    {
        string normIncoming = NormalizeBrowserInstance(incomingInstance);
        if (String.IsNullOrEmpty(normIncoming)) return false;
        string normCurrent = NormalizeBrowserInstance(currentInstance);
        return !String.Equals(normCurrent, normIncoming, StringComparison.Ordinal);
    }

    private static void RecordBrowserInstanceFromRawJson(string message)
    {
        string rawInst, inst;
        if (BrowserPipe.TryRawMember(message, "browser_instance", out rawInst) &&
            BrowserPipe.TryUnquoteJsonString(rawInst, out inst) &&
            !String.IsNullOrEmpty(inst))
        {
            RecordHostBrowserInstance(inst);
        }
    }

    internal static bool TryParseHelperEnvelope(string rawText, out string callId, out string payloadJson, out string op)
    {
        callId = null;
        payloadJson = null;
        op = null;
        if (String.IsNullOrEmpty(rawText)) return false;
        string rawId;
        if (!BrowserPipe.TryRawMember(rawText, "id", out rawId) ||
            !BrowserPipe.TryUnquoteJsonString(rawId, out callId) ||
            String.IsNullOrEmpty(callId) || callId.Length > 120)
        {
            callId = null;
            return false;
        }
        string rawPayload;
        if (!BrowserPipe.TryRawMember(rawText, "payload", out rawPayload) || String.IsNullOrEmpty(rawPayload))
            return false;
        if (rawPayload[0] == '"')
        {
            if (!BrowserPipe.TryUnquoteJsonString(rawPayload, out payloadJson)) return false;
        }
        else if (rawPayload[0] == '{')
        {
            payloadJson = rawPayload;
        }
        else
        {
            return false;
        }
        if (!BrowserPipe.IsValidJson(payloadJson)) return false;
        string rawOp;
        if (BrowserPipe.TryRawMember(payloadJson, "operation", out rawOp))
        {
            string parsedOp;
            if (BrowserPipe.TryUnquoteJsonString(rawOp, out parsedOp)) op = parsedOp;
        }
        if(op==null) {
            try { var decoded=Json.Deserialize<FolderRequest>(payloadJson);if(decoded==null)return false;op=decoded.operation; }
            catch (ArgumentException) {return false;}
            catch (InvalidOperationException) {return false;}
        }
        return true;
    }

    private static async Task<string> HandleAsync(string message, string[] args, string knownOp = null, string callerReqId = null, bool scopedCancel = false)
    {
        string operation = knownOp;
        if (operation == null)
        {
            string rawOp, parsedOp;
            if (BrowserPipe.TryRawMember(message, "operation", out rawOp) &&
                BrowserPipe.TryUnquoteJsonString(rawOp, out parsedOp))
                operation = parsedOp;
        }
        if (IsLocalPolicyOperation(operation))
        {
            RecordBrowserInstanceFromRawJson(message);
            var policyReq = Json.Deserialize<FolderRequest>(message);
            return Json.Serialize(DesktopMode(operation, policyReq));
        }
        if (IsExecutorRoutedOperation(operation))
        {
            if (operation=="cancel_rpc" && !scopedCancel) throw new ArgumentException("取消请求与原调用不匹配");
            RecordBrowserInstanceFromRawJson(message);
            if (!BrowserParent(args)) throw new ArgumentException("无法核对原生引擎的浏览器来源");
            return await DispatchExecutorOperationAsync(message, operation, callerReqId).ConfigureAwait(false);
        }
        if (operation == "window_handoff" || operation == "window_background_resume")
        {
            RecordBrowserInstanceFromRawJson(message);
            if (operation == "window_handoff" && !BrowserParent(args)) throw new ArgumentException("无法核对浏览器交还来源");
            return await ExecutorCallAsync(message, "window_continuation", callerReqId).ConfigureAwait(false);
        }
        return Handle(message, args);
    }

    private static Task<string> DispatchExecutorOperationAsync(string message, string operation, string callerReqId)
    {
        if (operation == "native_subscribe" || operation == "watch_start" || operation == "workspace_registry" ||
            operation == "native_media" || operation == "native_call" || operation == "execute_wave" || IsSwarmOperation(operation))
            WakeEventPump();
        string method = operation == "sync_run_journal" ? "run_journal" : operation;
        return ExecutorCallAsync(message, method, callerReqId);
    }

    private static string Handle(string message, string[] args)
    {
        var request = Json.Deserialize<FolderRequest>(message);
        if (request != null && !String.IsNullOrEmpty(request.browser_instance))
            RecordHostBrowserInstance(request.browser_instance);
        string path;
        var operation = request.operation;
        if(operation=="browser_review_dialog" || operation=="browser_review_close" || operation=="browser_review_target" ||
           operation=="browser_review_status" || operation=="browser_review_cancel")return BrowserReview(request,args);
        if (IsLocalPolicyOperation(operation))
            return Json.Serialize(DesktopMode(operation, request));
        if (operation == "read_local_image" || operation == "open_local_file" || operation == "stat_local_paths")
        {
            var mediaInput = Json.Deserialize<Dictionary<string, object>>(message);
            if (operation == "read_local_image") return LocalMediaHost.ReadImage(mediaInput);
            if (operation == "open_local_file")
                return LocalMediaHost.OpenFile(mediaInput, LocalFileLaunchError, info => { using (Process.Start(info)) {} });
            return LocalMediaHost.StatPaths(mediaInput);
        }
        if(operation=="window_wait_cancel") return CancelWindow(request);
        if (operation == "window_wait_status")
            return RunHelper("window_handoff.py",message,35000,"原窗口任务续作");
        if (operation == "companion_loaded" || operation == "companion_page_ready")
        {
            var office = AppDomain.CurrentDomain.BaseDirectory;
            var manifestPath = Path.Combine(office, "..", "auto-insert", "manifest.json");
            var actual = Json.Deserialize<FolderRequest>(File.ReadAllText(manifestPath, Utf8)).version;
            Version parsed;
            if (request.version != actual || !Version.TryParse(actual, out parsed))
                throw new ArgumentException("浏览器版本与已安装文件不一致");
            var destination = Path.Combine(office, operation == "companion_loaded" ? "companion-loaded.json" : "companion-page-ready.json");
            var utc = DateTime.UtcNow.ToString("o");
            var brand = request.browser_brand;
            Guid instance;
            bool scoped = Guid.TryParseExact(request.browser_instance, "D", out instance);
            if (scoped) {
                int pid;
                if (!TryGetBrowserParentPid(args, out pid)) throw new ArgumentException("无法核对版本回执的浏览器来源");
                using (var browser=Process.GetProcessById(pid)) {
                    var name=browser.ProcessName.ToLowerInvariant();
                    brand=name=="msedge"?"edge":name;
                }
            }
            var ack = new {version=actual, utc, request.browser_instance, browser_brand=brand, request.update_request,
                request.autoExecute, request.autoInsert, request.autoSubmit, request.contextLimit, request.contextAuto, request.contextSemantic,
                request.toolProvider, request.pageMode, request.toolCount};
            string encoded = Json.Serialize(ack);
            if (scoped) {
                var receipts = Path.Combine(office, "companion-receipts");
                Directory.CreateDirectory(receipts);
                var kind = operation == "companion_loaded" ? "-loaded.json" : "-page.json";
                AtomicText(Path.Combine(receipts, instance.ToString("D") + kind), encoded, Utf8);
                if (Regex.IsMatch(request.update_request ?? "", "^[a-f0-9]{32}$"))
                    AtomicText(Path.Combine(receipts, request.update_request + kind), encoded, Utf8);
            }
            AtomicText(destination, encoded, Utf8);
            return Json.Serialize(new {ok=true, version=actual});
        }
        if(operation=="approve_program") {
            if(!BrowserParent(args))throw new ArgumentException("无法核对浏览器程序批准来源");
            string enrichedMsg = EnrichApprovalMessageWithRunRef(message, request);
            string raw=RunHelper("job_approval.py",enrichedMsg,60000,"本地程序确认",approvalHelper);
            var result=Json.Deserialize<Dictionary<string,object>>(raw);
            object resume;
            if(result!=null && result.TryGetValue("resume",out resume)){
                result["resume"]=ResolvePtyApproval(resume,"approval_id",request.approval_id);
                return Json.Serialize(result);
            }
            return raw;
        }
        if (operation == "program_approval_status")
            return RunHelper("job_approval.py", message, 10000, "查询程序审批状态");
        if (operation == "deny_program" || operation == "cancel_program")
        {
            string enrichedMsg = EnrichApprovalMessageWithRunRef(message, request);
            return RunHelper("job_approval.py", enrichedMsg, 10000, "本地程序确认");
        }
        if (operation == "program_reviews" || operation == "program_review" ||
            operation == "forget_program" || operation == "untrust_project")
            return RunHelper("job_approval.py", message, 10000, "本地程序确认");
        if (operation == "quick_office")
            return RunHelper("quick_office.py", message, 90000, "本机办公处理", quickOfficeHelper);
        if (operation == "skill_library" || operation == "global_skills" || operation == "save_skill" || operation == "delete_skill" ||
            (operation == "skill_documents" && request.path == ""))
            return RunHelper("project_space.py", message, 12000, "读取项目技能");
        if (operation == "choose" || operation == "choose_bind")
        {
            path = ChooseFolder(args);
            if (path == null) return Json.Serialize(new { ok = true, cancelled = true });
        }
        else if (operation == "describe" || operation == "bind" || operation == "skill_documents" || operation == "named_inputs" || operation == "choose_link" || operation == "remove_link") path = request.path;
        else throw new ArgumentException("不支持的项目文件夹操作");
        if (String.IsNullOrWhiteSpace(path) || path.Length > 32767)
            throw new ArgumentException("项目文件夹路径无效");

        object query = new { path = path, bind = operation == "bind" || operation == "choose_bind" };
        if (operation == "skill_documents")
            query = new { path = path, documents = request.documents };
        if (operation == "named_inputs")
            query = new { path = path, named_inputs = request.named_inputs, named_outputs=request.named_outputs };
        if (operation == "choose_link") {
            var selected = ChooseFolder(args, true);
            if (selected == null) return Json.Serialize(new {ok=true, cancelled=true});
            query = new {path=path, add_link=selected};
        }
        if (operation == "remove_link")
            query = new {path=path, remove_link=request.linked};
        return RunHelper("project_space.py", Json.Serialize(query), 12000, "读取项目文件夹");
    }

    internal sealed class DirectPythonSpec
    {
        public string Executable;
        public string OriginalPython;
        public bool IsDirectVenv;
        public string VenvRoot;
        public string SitePackages;
    }

    private sealed class CachedDirectPython
    {
        public DirectPythonSpec Spec;
        public string CfgPath;
        public long CfgWriteTicks;
    }

    private static readonly object directPythonCacheLock = new object();
    private static readonly Dictionary<string, CachedDirectPython> directPythonCache =
        new Dictionary<string, CachedDirectPython>(StringComparer.OrdinalIgnoreCase);

    private static string FindPyvenvCfg(string exePath)
    {
        try
        {
            string dir = Path.GetDirectoryName(exePath);
            if (String.IsNullOrEmpty(dir)) return null;
            string parent = Path.GetDirectoryName(dir);
            if (!String.IsNullOrEmpty(parent))
            {
                string upper = Path.Combine(parent, "pyvenv.cfg");
                if (File.Exists(upper)) return upper;
            }
            string same = Path.Combine(dir, "pyvenv.cfg");
            if (File.Exists(same)) return same;
        }
        catch { }
        return null;
    }

    private static Dictionary<string, string> ParsePyvenvCfg(string cfgPath)
    {
        var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        try
        {
            string[] lines = File.ReadAllLines(cfgPath, Utf8);
            for (int i = 0; i < lines.Length; i++)
            {
                string line = (lines[i] ?? "").Trim();
                if (line.Length == 0 || line[0] == '#') continue;
                int eq = line.IndexOf('=');
                if (eq <= 0) continue;
                string k = line.Substring(0, eq).Trim().ToLowerInvariant();
                string v = line.Substring(eq + 1).Trim();
                map[k] = v;
            }
        }
        catch { }
        return map;
    }

    internal static DirectPythonSpec ResolveDirectPython(string pythonExe)
    {
        var fallback = new DirectPythonSpec
        {
            Executable = pythonExe,
            OriginalPython = pythonExe,
            IsDirectVenv = false,
            VenvRoot = null,
            SitePackages = null
        };
        if (String.IsNullOrWhiteSpace(pythonExe)) return fallback;
        string disable = Environment.GetEnvironmentVariable("GEMINI_OFFICE_DISABLE_DIRECT_PYTHON");
        if (disable != null && disable.Trim() == "1") return fallback;
        string resolvedOrig;
        try
        {
            resolvedOrig = Path.GetFullPath(pythonExe.Trim().TrimStart('\uFEFF'));
            if (!File.Exists(resolvedOrig)) return fallback;
        }
        catch { return fallback; }

        fallback.Executable = resolvedOrig;
        fallback.OriginalPython = resolvedOrig;

        lock (directPythonCacheLock)
        {
            CachedDirectPython cached;
            if (directPythonCache.TryGetValue(resolvedOrig, out cached) && cached != null)
            {
                try
                {
                    if (cached.CfgPath == null)
                    {
                        if (FindPyvenvCfg(resolvedOrig) == null) return cached.Spec;
                    }
                    else if (File.Exists(cached.CfgPath) &&
                             File.GetLastWriteTimeUtc(cached.CfgPath).Ticks == cached.CfgWriteTicks &&
                             File.Exists(cached.Spec.Executable))
                    {
                        return cached.Spec;
                    }
                }
                catch { }
            }
        }

        string cur = resolvedOrig;
        string outerCfgPath = null;
        long outerCfgTicks = 0;
        string outerVenvRoot = null;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        seen.Add(cur);

        for (int hop = 0; hop < 3; hop++)
        {
            string cfgPath = FindPyvenvCfg(cur);
            if (cfgPath == null) break;
            if (outerCfgPath == null)
            {
                outerCfgPath = cfgPath;
                try { outerCfgTicks = File.GetLastWriteTimeUtc(cfgPath).Ticks; } catch { outerCfgTicks = 0; }
                outerVenvRoot = Path.GetDirectoryName(cfgPath);
            }
            var cfg = ParsePyvenvCfg(cfgPath);
            var candidates = new List<string>(3);
            string cfgExe;
            if (cfg.TryGetValue("executable", out cfgExe) && !String.IsNullOrWhiteSpace(cfgExe))
                candidates.Add(cfgExe);
            string cfgHome;
            if (cfg.TryGetValue("home", out cfgHome) && !String.IsNullOrWhiteSpace(cfgHome))
            {
                string leaf = Path.GetFileName(cur);
                if (!String.IsNullOrEmpty(leaf)) candidates.Add(Path.Combine(cfgHome, leaf));
                if (!String.Equals(leaf, "python.exe", StringComparison.OrdinalIgnoreCase))
                    candidates.Add(Path.Combine(cfgHome, "python.exe"));
            }
            string nextExe = null;
            for (int i = 0; i < candidates.Count; i++)
            {
                string cand = candidates[i];
                try
                {
                    if (!File.Exists(cand)) continue;
                    string resolvedCand = Path.GetFullPath(cand);
                    if (!seen.Contains(resolvedCand))
                    {
                        seen.Add(resolvedCand);
                        nextExe = resolvedCand;
                        break;
                    }
                }
                catch { }
            }
            if (nextExe == null) break;
            cur = nextExe;
        }

        DirectPythonSpec spec;
        if (!String.IsNullOrEmpty(outerVenvRoot) && !String.Equals(cur, resolvedOrig, StringComparison.OrdinalIgnoreCase))
        {
            string sitePkg = Path.Combine(outerVenvRoot, "Lib", "site-packages");
            spec = new DirectPythonSpec
            {
                Executable = cur,
                OriginalPython = resolvedOrig,
                IsDirectVenv = true,
                VenvRoot = outerVenvRoot,
                SitePackages = Directory.Exists(sitePkg) ? sitePkg : null
            };
        }
        else
        {
            spec = fallback;
            outerCfgPath = null;
            outerCfgTicks = 0;
        }

        lock (directPythonCacheLock)
        {
            if (directPythonCache.Count >= 32) directPythonCache.Clear();
            directPythonCache[resolvedOrig] = new CachedDirectPython
            {
                Spec = spec,
                CfgPath = outerCfgPath,
                CfgWriteTicks = outerCfgTicks
            };
        }
        return spec;
    }

    internal static void ApplyDirectPython(ProcessStartInfo start, DirectPythonSpec spec)
    {
        if (start == null || spec == null) return;
        start.FileName = spec.Executable;
        if (!spec.IsDirectVenv) return;
        start.EnvironmentVariables["__PYVENV_LAUNCHER__"] = spec.OriginalPython;
        if (!String.IsNullOrEmpty(spec.VenvRoot))
            start.EnvironmentVariables["VIRTUAL_ENV"] = spec.VenvRoot;
        if (!String.IsNullOrEmpty(spec.SitePackages))
        {
            string existing = start.EnvironmentVariables.ContainsKey("PYTHONPATH") ? (start.EnvironmentVariables["PYTHONPATH"] ?? "") : "";
            var parts = new List<string>();
            bool found = false;
            if (!String.IsNullOrEmpty(existing))
            {
                string[] split = existing.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
                for (int i = 0; i < split.Length; i++)
                {
                    if (String.Equals(split[i], spec.SitePackages, StringComparison.OrdinalIgnoreCase)) found = true;
                    parts.Add(split[i]);
                }
            }
            if (!found) parts.Insert(0, spec.SitePackages);
            start.EnvironmentVariables["PYTHONPATH"] = String.Join(";", parts.ToArray());
        }
    }

    private static bool persistent;
    private static readonly HelperWorkerPool fastHelper = new HelperWorkerPool(0, 120000);
    private static readonly HelperWorkerPool quickOfficeHelper = new HelperWorkerPool(180000);
    private static readonly HelperWorkerPool approvalHelper = new HelperWorkerPool(120000, 120000);
    internal static int FastHelperSlotCountForTest() { return fastHelper.SlotCount; }
    internal static int ApprovalHelperSlotCountForTest() { return approvalHelper.SlotCount; }
    private static AutoResetEvent eventPumpWake;
    private static volatile NamedPipeClientStream activeEventsPipe;
    private static readonly object eventsPipeWriteLock = new object();
    private static string hostBrowserInstance;
    private static int eventPipeGeneration;
    private static long lastSeenSeq;

    private static string NormalizeBrowserInstance(string candidate)
    {
        if (String.IsNullOrEmpty(candidate)) return null;
        string trimmed = candidate.Trim().ToLowerInvariant();
        if (trimmed.Length == 0 || trimmed.Length > 96) return null;
        return Regex.IsMatch(trimmed, @"\A[a-z0-9][a-z0-9._:-]{1,95}\z") ? trimmed : null;
    }

    private static string GetHostBrowserInstance()
    {
        lock (eventsPipeWriteLock) { return hostBrowserInstance; }
    }

    private static void AnnounceEventsPipeInstance(NamedPipeClientStream pipe, string instance, CancellationToken token)
    {
        if (pipe == null || String.IsNullOrEmpty(instance)) return;
        try
        {
            lock (eventsPipeWriteLock)
            {
                if (!pipe.IsConnected || instance!=hostBrowserInstance || pipe!=activeEventsPipe) return;
                string hello=Json.Serialize(new { @event="hello",browser_instance=instance,
                    since_seq=eventPipeGeneration>1?(long?)lastSeenSeq:null });
                BrowserPipe.WritePipeFrameAsync(pipe, hello, 4096, token).GetAwaiter().GetResult();
            }
        }
        catch { }
    }

    internal static void RecordHostBrowserInstance(string candidate)
    {
        string normalized = NormalizeBrowserInstance(candidate);
        if (normalized == null) return;
        bool changed = false;
        lock (eventsPipeWriteLock)
        {
            if (!String.Equals(hostBrowserInstance, normalized, StringComparison.Ordinal))
            {
                hostBrowserInstance = normalized;
                lastSeenSeq=0;
                changed = true;
            }
        }
        if (changed)
        {
            var pipe = activeEventsPipe;
            if (pipe != null)
            {
                Task announce = Task.Run(() => AnnounceEventsPipeInstance(pipe, normalized, CancellationToken.None));
                BrowserPipe.ObserveTask(announce);
            }
        }
    }

    internal static void ClearHostBrowserInstanceForTest()
    {
        lock (eventsPipeWriteLock)
        {
            hostBrowserInstance = null;
        }
    }

    internal static bool IsSwarmEventName(string evName)
    {
        if (String.IsNullOrEmpty(evName)) return false;
        return String.Equals(evName, "swarm_spawn_tab", StringComparison.Ordinal) ||
               String.Equals(evName, "swarm_close_tab", StringComparison.Ordinal) ||
               String.Equals(evName, "swarm_wake", StringComparison.Ordinal) ||
               String.Equals(evName, "swarm_board_event", StringComparison.Ordinal);
    }

    internal static bool ShouldForwardEventFrame(string frameJson)
    {
        if (String.IsNullOrEmpty(frameJson)) return false;
        string rawEvent, evName = null;
        bool hasEvent = BrowserPipe.TryRawMember(frameJson, "event", out rawEvent) &&
                        BrowserPipe.TryUnquoteJsonString(rawEvent, out evName);
        if (hasEvent &&
            (String.Equals(evName, "workspace_changed", StringComparison.Ordinal) ||
             String.Equals(evName, "stop_state_changed", StringComparison.Ordinal) ||
             String.Equals(evName, "reload_extension", StringComparison.Ordinal)))
        {
            return true;
        }
        string ownInstance = GetHostBrowserInstance();
        // Contract 2 hardening: never forward non-global events to an unregistered host instance.
        if (String.IsNullOrEmpty(ownInstance)) return false;
        bool isSwarmEvent = hasEvent && IsSwarmEventName(evName);
        string rawInst, evInst;
        if (BrowserPipe.TryRawMember(frameJson, "browser_instance", out rawInst) &&
            BrowserPipe.TryUnquoteJsonString(rawInst, out evInst))
        {
            string normalized = NormalizeBrowserInstance(evInst);
            if (!String.IsNullOrEmpty(normalized))
            {
                return String.Equals(normalized, ownInstance, StringComparison.Ordinal);
            }
            if (isSwarmEvent) return false;
        }
        else if (isSwarmEvent)
        {
            // C04 strict unicast: swarm_* events MUST carry a valid matching browser_instance (fail-closed).
            return false;
        }
        return true;
    }

    private sealed class HelperWorkerSlot
    {
        private readonly object sync = new object();
        private readonly int defaultIdleMs;
        private Process process;
        private System.Threading.Timer idleTimer;
        private long lastUsedTimestamp;

        public HelperWorkerSlot(int idleTimeoutMs = 0)
        {
            this.defaultIdleMs = idleTimeoutMs;
        }

        public bool HasLiveProcess
        {
            get
            {
                if (!Monitor.TryEnter(sync)) return false;
                try { return process != null && !process.HasExited; }
                catch { return false; }
                finally { Monitor.Exit(sync); }
            }
        }

        private int EffectiveIdleMs()
        {
            if (defaultIdleMs <= 0) return 0;
            string overrideVal = Environment.GetEnvironmentVariable("GEMINI_OFFICE_HELPER_IDLE_MS");
            int parsed;
            if (!String.IsNullOrWhiteSpace(overrideVal) && int.TryParse(overrideVal.Trim(), out parsed) && parsed >= 100)
                return parsed;
            return defaultIdleMs;
        }

        private void OnIdleTick(object state)
        {
            if (!Monitor.TryEnter(sync)) return;
            try
            {
                int idleMs = EffectiveIdleMs();
                if (process == null || idleMs <= 0) return;
                long elapsedMs = (long)((Stopwatch.GetTimestamp() - lastUsedTimestamp) * 1000.0 / Stopwatch.Frequency);
                if (elapsedMs >= idleMs)
                {
                    StopUnlocked();
                }
                else if (idleTimer != null)
                {
                    int remain = Math.Max(50, idleMs - (int)elapsedMs);
                    try { idleTimer.Change(remain, Timeout.Infinite); } catch { }
                }
            }
            finally
            {
                Monitor.Exit(sync);
            }
        }

        private void ArmIdleUnlocked()
        {
            int idleMs = EffectiveIdleMs();
            if (idleMs <= 0 || process == null) return;
            lastUsedTimestamp = Stopwatch.GetTimestamp();
            if (idleTimer == null)
                idleTimer = new System.Threading.Timer(OnIdleTick, null, idleMs, Timeout.Infinite);
            else
                try { idleTimer.Change(idleMs, Timeout.Infinite); } catch { }
        }

        private void DisarmIdleUnlocked()
        {
            if (idleTimer != null)
            {
                try { idleTimer.Change(Timeout.Infinite, Timeout.Infinite); } catch { }
            }
        }

        public void Stop()
        {
            lock (sync)
            {
                StopUnlocked();
                if (idleTimer != null)
                {
                    try { idleTimer.Dispose(); } catch { }
                    idleTimer = null;
                }
            }
        }

        private void StopUnlocked()
        {
            DisarmIdleUnlocked();
            if (process == null) return;
            KillProcessTree(process);
            try { process.Dispose(); } catch {}
            process = null;
        }

        public string Run(string script, string message, int timeout, string activity)
        {
            var folder = AppDomain.CurrentDomain.BaseDirectory;
            var pythonRaw = File.ReadAllText(Path.Combine(folder, "project-python.txt"), Utf8).Trim().TrimStart('\uFEFF');
            var pySpec = ResolveDirectPython(pythonRaw);
            var helper = Path.Combine(folder, "native_worker.py");
            var start = new ProcessStartInfo(pySpec.Executable, "-I -B -X utf8 \"" + helper + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Utf8,
                StandardErrorEncoding = Utf8
            };
            ApplyDirectPython(start, pySpec);
            lock (sync)
            {
                DisarmIdleUnlocked();
                try
                {
                    if (process == null || process.HasExited)
                    {
                        StopUnlocked();
                        process = Process.Start(start);
                        if (process == null) throw new IOException(activity + "无法启动本机助手");
                        process.ErrorDataReceived += (s, e) => { };
                        process.BeginErrorReadLine();
                    }
                    string reqId = Guid.NewGuid().ToString("N");
                    var line = Json.Serialize(new { req_id = reqId, script = script, request = Json.DeserializeObject(message) }) + "\n";
                    var bytes = Utf8.GetBytes(line);
                    process.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
                    process.StandardInput.BaseStream.Flush();
                    var read = process.StandardOutput.ReadLineAsync();
                    read.ContinueWith(t => { var _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                    if (!read.Wait(timeout) || read.Result == null)
                        throw new IOException(activity + "未返回完整回执");
                    string reply = read.Result;
                    if (!ValidateWorkerReply(reply, reqId))
                        throw new InvalidDataException(activity + "回执帧校验失败");
                    ArmIdleUnlocked();
                    return reply;
                }
                catch
                {
                    StopUnlocked();
                    throw;
                }
            }
        }
    }

    private sealed class HelperWorkerPool
    {
        private readonly object pickLock = new object();
        private readonly HelperWorkerSlot[] slots;
        private readonly int[] pendingCounts;
        private int nextRr;

        public HelperWorkerPool(params int[] idleTimeoutsMs)
        {
            if (idleTimeoutsMs == null || idleTimeoutsMs.Length == 0)
                idleTimeoutsMs = new int[] { 0 };
            slots = new HelperWorkerSlot[idleTimeoutsMs.Length];
            pendingCounts = new int[idleTimeoutsMs.Length];
            for (int i = 0; i < idleTimeoutsMs.Length; i++)
                slots[i] = new HelperWorkerSlot(idleTimeoutsMs[i]);
        }

        public int SlotCount { get { return slots.Length; } }

        public void Stop()
        {
            for (int i = 0; i < slots.Length; i++)
                slots[i].Stop();
        }

        public string Run(string script, string message, int timeout, string activity)
        {
            int chosen;
            lock (pickLock)
            {
                int start = nextRr % slots.Length;
                chosen = -1;
                for (int k = 0; k < slots.Length; k++)
                {
                    int idx = (start + k) % slots.Length;
                    if (pendingCounts[idx] == 0 && slots[idx].HasLiveProcess) { chosen = idx; break; }
                }
                if (chosen < 0)
                {
                    for (int k = 0; k < slots.Length; k++)
                    {
                        int idx = (start + k) % slots.Length;
                        if (pendingCounts[idx] == 0) { chosen = idx; break; }
                    }
                }
                if (chosen < 0)
                {
                    chosen = start;
                    for (int k = 1; k < slots.Length; k++)
                    {
                        int idx = (start + k) % slots.Length;
                        if (pendingCounts[idx] < pendingCounts[chosen]) chosen = idx;
                    }
                }
                pendingCounts[chosen]++;
                nextRr = (chosen + 1) % slots.Length;
            }
            try
            {
                return slots[chosen].Run(script, message, timeout, activity);
            }
            finally
            {
                lock (pickLock)
                {
                    if (pendingCounts[chosen] > 0) pendingCounts[chosen]--;
                }
            }
        }
    }

    internal static bool ValidateWorkerReply(string reply, string expectedReqId)
    {
        if (String.IsNullOrEmpty(reply) || String.IsNullOrEmpty(expectedReqId)) return false;
        if (!BrowserPipe.IsValidJson(reply)) return false;
        string rawReqId, actualReqId;
        if (!BrowserPipe.TryRawMember(reply, "req_id", out rawReqId) ||
            !BrowserPipe.TryUnquoteJsonString(rawReqId, out actualReqId))
            return false;
        return String.Equals(actualReqId, expectedReqId, StringComparison.Ordinal);
    }

    private static void WakeEventPump()
    {
        var ev = eventPumpWake;
        if (ev != null) { try { ev.Set(); } catch {} }
    }

    private static void KillProcessTree(Process process)
    {
        if (process == null) return;
        int pid = 0;
        try {
            if (process.HasExited) return;
            pid = process.Id;
        } catch { return; }
        if (pid > 0) {
            try {
                var tk = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + pid + " /T /F") {
                    UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true
                };
                using (var killer = Process.Start(tk)) {
                    if (killer != null) DrainKillOutput(killer);
                }
            } catch {}
        }
        try { if (!process.HasExited) process.Kill(); } catch {}
    }

    internal static bool DrainKillOutput(Process killer)
    {
        killer.BeginOutputReadLine();
        killer.BeginErrorReadLine();
        return killer.WaitForExit(1500);
    }

    private static void StopHelper()
    {
        fastHelper.Stop();
        quickOfficeHelper.Stop();
        approvalHelper.Stop();
    }

    private static string EscapeJsonStringSegment(string s, int start, int length)
    {
        var sb = new StringBuilder(length + 64);
        int end = start + length;
        for (int i = start; i < end; i++)
        {
            char c = s[i];
            switch (c)
            {
                case '"': sb.Append("\\\""); break;
                case '\\': sb.Append("\\\\"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                case '\n': sb.Append("\\n"); break;
                case '\r': sb.Append("\\r"); break;
                case '\t': sb.Append("\\t"); break;
                default:
                    if (c < 0x20)
                    {
                        sb.Append("\\u00");
                        sb.Append(((int)c).ToString("x2", System.Globalization.CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(c);
                    }
                    break;
            }
        }
        return sb.ToString();
    }

    internal static List<string> BuildNativeChunkFrames(string fullFrameJson, string chunkId = null, string rpcId = null)
    {
        if (String.IsNullOrEmpty(fullFrameJson)) return new List<string>();
        int totalUtf8 = Utf8.GetByteCount(fullFrameJson);
        if (totalUtf8 <= NativeChunkThreshold)
            return new List<string> { fullFrameJson };

        string correlation=rpcId==null?"":",\"rpc_id\":"+Json.Serialize(rpcId);
        int maxEscapedDataBytes = NativeChunkMaxFrameBytes - 256 - Utf8.GetByteCount(correlation);
        var starts = new List<int>();
        var lengths = new List<int>();
        int len = fullFrameJson.Length;
        int pos = 0;
        while (pos < len)
        {
            int segStart = pos;
            int rawBytes = 0;
            int escBytes = 0;
            while (pos < len)
            {
                char c = fullFrameJson[pos];
                int step = 1;
                int rawCost;
                int escCost;
                if (Char.IsHighSurrogate(c) && pos + 1 < len && Char.IsLowSurrogate(fullFrameJson[pos + 1]))
                {
                    step = 2;
                    rawCost = 4;
                    escCost = 4;
                }
                else if (c == '"' || c == '\\' || c == '\b' || c == '\f' || c == '\n' || c == '\r' || c == '\t')
                {
                    rawCost = 1;
                    escCost = 2;
                }
                else if (c < 0x20)
                {
                    rawCost = 1;
                    escCost = 6;
                }
                else if (c < 0x80)
                {
                    rawCost = 1;
                    escCost = 1;
                }
                else if (c < 0x800)
                {
                    rawCost = 2;
                    escCost = 2;
                }
                else
                {
                    rawCost = 3;
                    escCost = 3;
                }
                if (pos > segStart && (rawBytes + rawCost > NativeChunkBytes || escBytes + escCost > maxEscapedDataBytes))
                    break;
                rawBytes += rawCost;
                escBytes += escCost;
                pos += step;
            }
            starts.Add(segStart);
            lengths.Add(pos - segStart);
        }

        string id = String.IsNullOrEmpty(chunkId) ? Guid.NewGuid().ToString("D") : chunkId;
        int total = starts.Count;
        var frames = new List<string>(total);
        for (int seq = 0; seq < total; seq++)
        {
            string escaped = EscapeJsonStringSegment(fullFrameJson, starts[seq], lengths[seq]);
            frames.Add(
                "{\"__go_nm_chunk\":true,\"id\":\"" + id +
                "\"" + correlation + ",\"seq\":" + seq.ToString(System.Globalization.CultureInfo.InvariantCulture) +
                ",\"total\":" + total.ToString(System.Globalization.CultureInfo.InvariantCulture) +
                ",\"data\":\"" + escaped + "\"}"
            );
        }
        return frames;
    }

    internal static bool WriteNativeMessage(BinaryWriter output, string fullFrameJson, bool allowChunking = true, string rpcId = null)
    {
        if (output == null || String.IsNullOrEmpty(fullFrameJson)) return false;
        int byteCount = Utf8.GetByteCount(fullFrameJson);
        if (!allowChunking || byteCount <= NativeChunkThreshold)
        {
            if (byteCount > NativeReplyLimit)
                throw new InvalidDataException("本次回执超过容量，请按原请求编号核对状态。");
            var single = Utf8.GetBytes(fullFrameJson);
            try { lock (output) { output.Write(single.Length); output.Write(single); output.Flush(); } }
            catch (IOException) { return false; }
            catch (ObjectDisposedException) { return false; }
            return true;
        }
        if (byteCount > NativeMaxChunkedReplyBytes)
            throw new InvalidDataException("本次回执超过容量，请按原请求编号核对状态。");
        List<string> chunks = BuildNativeChunkFrames(fullFrameJson,null,rpcId);
        var encoded = new byte[chunks.Count][];
        for (int i = 0; i < chunks.Count; i++)
        {
            byte[] chunkBytes = Utf8.GetBytes(chunks[i]);
            if (chunkBytes.Length > NativeReplyLimit)
                throw new InvalidDataException("本次回执分块超出容量，请按原请求编号核对状态。");
            encoded[i] = chunkBytes;
        }
        try
        {
            lock (output)
            {
                for (int i = 0; i < encoded.Length; i++)
                {
                    output.Write(encoded[i].Length);
                    output.Write(encoded[i]);
                }
                output.Flush();
            }
        }
        catch (IOException) { return false; }
        catch (ObjectDisposedException) { return false; }
        return true;
    }

    private static bool WriteRawNativeFrame(BinaryWriter output, string frameJson)
    {
        if (String.IsNullOrEmpty(frameJson)) return false;
        try {
            int maxAllowed = persistent ? NativeMaxChunkedReplyBytes : NativeReplyLimit;
            if (Utf8.GetByteCount(frameJson) > maxAllowed || !BrowserPipe.IsValidJson(frameJson)) return false;
            return WriteNativeMessage(output, frameJson, persistent);
        } catch (EncoderFallbackException) { return false; }
          catch (InvalidDataException) { return false; }
    }

    internal static bool HasMismatchedBrowserInstance(string frameJson)
    {
        string ownInstance = GetHostBrowserInstance();
        if (String.IsNullOrEmpty(ownInstance) || String.IsNullOrEmpty(frameJson)) return false;
        string rawInst, evInst;
        if (BrowserPipe.TryRawMember(frameJson, "browser_instance", out rawInst) &&
            BrowserPipe.TryUnquoteJsonString(rawInst, out evInst))
        {
            string normalized = NormalizeBrowserInstance(evInst);
            if (!String.IsNullOrEmpty(normalized) &&
                !String.Equals(normalized, ownInstance, StringComparison.Ordinal))
            {
                return true;
            }
        }
        return false;
    }

    internal static bool ProcessIncomingEventFrame(string frameJson, out bool forwardToExtension)
    {
        forwardToExtension = false;
        if (String.IsNullOrEmpty(frameJson)) return false;
        bool shouldForward = ShouldForwardEventFrame(frameJson);
        string reqId;
        int extendMs;
        if (BrowserPipe.TryParseDeadlineExtendFrame(frameJson, out reqId, out extendMs))
        {
            bool mismatched = HasMismatchedBrowserInstance(frameJson);
            bool extendedHere = false;
            if (!mismatched)
            {
                extendedHere = BrowserPipe.ExtendInFlightDeadline(reqId, extendMs);
            }
            forwardToExtension = shouldForward || (extendedHere && !mismatched);
            return extendedHere;
        }
        forwardToExtension = shouldForward;
        return false;
    }

    private static bool ForwardIncomingEventFrame(BinaryWriter output, string frame)
    {
        bool forward;
        ProcessIncomingEventFrame(frame, out forward);
        if (!forward) return true;
        if (!WriteRawNativeFrame(output, frame)) return false;
        string rawEvent, rawSeq;
        long seq;
        if (BrowserPipe.TryRawMember(frame, "event", out rawEvent) && rawEvent == "\"async_job\"" &&
            BrowserPipe.TryRawMember(frame, "seq", out rawSeq) && Int64.TryParse(rawSeq, out seq))
        {
            lock (eventsPipeWriteLock)
            {
                if (!HasMismatchedBrowserInstance(frame)) lastSeenSeq = Math.Max(lastSeenSeq, seq);
            }
        }
        return true;
    }

    private static void RunEventPump(BinaryWriter output, CancellationToken token)
    {
        int backoffMs = 250;
        while (!token.IsCancellationRequested)
        {
            if (!BrowserPipe.IsExecutorOwnerRunning())
            {
                try {
                    if (eventPumpWake != null) WaitHandle.WaitAny(new WaitHandle[] { eventPumpWake, token.WaitHandle }, 2000);
                    else token.WaitHandle.WaitOne(2000);
                } catch {}
                backoffMs = 250;
                continue;
            }
            NamedPipeClientStream pipe = null;
            try
            {
                pipe = BrowserPipe.ConnectEventsPipe(1500);
                lock(eventsPipeWriteLock){ eventPipeGeneration++;activeEventsPipe = pipe; }
                string announcedInst = GetHostBrowserInstance();
                if (!String.IsNullOrEmpty(announcedInst))
                    AnnounceEventsPipeInstance(pipe, announcedInst, token);
                backoffMs = 250;
                while (!token.IsCancellationRequested && pipe.IsConnected)
                {
                    string frame = BrowserPipe.ReadPipeFrameAsync(pipe, BrowserPipe.ExecutorLimit, token).GetAwaiter().GetResult();
                    // Reconnect with the last delivered cursor before reading any later sequence.
                    if (token.IsCancellationRequested || !ForwardIncomingEventFrame(output, frame)) break;
                }
            }
            catch (EndOfStreamException) { }
            catch (IOException) { }
            catch (TimeoutException) { }
            catch (ObjectDisposedException) { }
            catch (InvalidDataException) { }
            catch (Exception) { }
            finally
            {
                if (activeEventsPipe == pipe) activeEventsPipe = null;
                if (pipe != null) { try { pipe.Dispose(); } catch {} }
            }
            if (token.IsCancellationRequested) break;
            try {
                if (eventPumpWake != null) WaitHandle.WaitAny(new WaitHandle[] { eventPumpWake, token.WaitHandle }, backoffMs);
                else token.WaitHandle.WaitOne(backoffMs);
            } catch {}
            backoffMs = Math.Min(2000, backoffMs * 2);
        }
    }

    private static void WriteNativeReply(BinaryWriter output,string id,string response)
    {
        string prefix=id==null ? "" : "{\"id\":"+Json.Serialize(id)+",\"reply\":";
        string suffix=id==null ? "" : "}";
        bool allowChunk=persistent && id!=null;
        int maxAllowed=allowChunk ? NativeMaxChunkedReplyBytes : NativeReplyLimit;
        try {
            if (response==null || Utf8.GetByteCount(prefix)+Utf8.GetByteCount(response)+suffix.Length>maxAllowed)
                throw new InvalidDataException("本次回执超过容量，请按原请求编号核对状态。");
            if (!BrowserPipe.IsValidJson(response))
                throw new ArgumentException("invalid_json_reply");
            WriteNativeMessage(output, prefix+response+suffix, allowChunk,id);
        } catch(InvalidDataException ex) {
            WriteFrameError(output,id,"reply_too_large",ex.Message);
        } catch(Exception ex) {
            if (!(ex is InvalidOperationException || ex is ArgumentException)) throw;
            response=Json.Serialize(new {ok=false,status="receipt_unavailable",error="本机未返回有效回执，请按原请求编号核对状态。"});
            WriteNativeMessage(output, prefix+response+suffix, false);
        }
    }

    private static void WriteFrameError(BinaryWriter output,string id,string code,string message)
    {
        var error = new {ok=false,status="receipt_unavailable",error_code=code,error=message};
        string json = Json.Serialize(new {id,ok=false,error_code=code,error=message,reply=error});
        if (Utf8.GetByteCount(json)>=1024 || id==null)
            json=Json.Serialize(new {id,ok=false,status="receipt_unavailable",error_code=code,error=message});
        WriteNativeMessage(output,json,false);
    }

    // A null result means exactly one rejected frame has been consumed and acknowledged.
    internal static string ReadHelperFrame(BinaryReader input,BinaryWriter output)
    {
        uint size=input.ReadUInt32();
        if (size==0 || size>64*1024*1024) throw new InvalidDataException("请求长度无效");
        if (size<=BrowserPipe.RequestLimit) {
            var data=input.ReadBytes((int)size);
            if (data.Length!=size) throw new EndOfStreamException();
            return Utf8.GetString(data);
        }
        byte[] buffer=new byte[64*1024];
        int prefixSize=0;
        uint left=size;
        while (prefixSize<4096) {
            int got=input.Read(buffer,prefixSize,4096-prefixSize);
            if (got==0) throw new EndOfStreamException();
            prefixSize+=got;
        }
        left-=(uint)prefixSize;
        string rawId,id;
        if (!BrowserPipe.TryRawMember(Encoding.UTF8.GetString(buffer,0,prefixSize),"id",out rawId) ||
            !BrowserPipe.TryUnquoteJsonString(rawId,out id) || String.IsNullOrEmpty(id) || id.Length>120) id=null;
        if (id!=null) {
            try { Utf8.GetByteCount(id); } catch (EncoderFallbackException) { id=null; }
        }
        while (left>0) {
            int got=input.Read(buffer,0,(int)Math.Min(left,(uint)buffer.Length));
            if (got==0) throw new EndOfStreamException();
            left-=(uint)got;
        }
        WriteFrameError(output,id,"request_too_large","请求体超过 8MB 上限");
        return null;
    }
    private static bool IsCancellableOperation(string operation)
    {
        return operation == "native_call" || operation == "execute_wave" || operation == "native_media" ||
               operation == "watch_start" || operation == "window_handoff";
    }

    private sealed class PendingNativeRpc : IDisposable
    {
        private readonly string run, session, tab, call, instance;
        public readonly CancellationTokenSource Stop;
        public PendingNativeRpc(string request,CancellationToken shutdown)
        {
            run = Field(request, "run_id");
            session = Field(request, "chat_session_id");
            tab = Field(request, "chat_tab_id");
            call = Field(request, "call_id");
            instance = Field(request, "browser_instance");
            Stop=CancellationTokenSource.CreateLinkedTokenSource(shutdown);
        }

        private static string Field(string request, string key)
        {
            string raw;
            return BrowserPipe.TryRawMember(request, key, out raw) && raw != "null" && raw != "\"\"" ? raw : null;
        }

        public bool Matches(string request, bool wireIdMatched)
        {
            string requestedRun = Field(request, "run_id"), requestedSession = Field(request, "chat_session_id");
            string requestedTab = Field(request, "chat_tab_id"), requestedCall = Field(request, "call_id");
            string requestedInstance = Field(request, "browser_instance");
            if (run != requestedRun || (requestedInstance != null && instance != null && requestedInstance != instance)) return false;
            if (run != null)
                return wireIdMatched && session != null && tab != null && session == requestedSession &&
                       tab == requestedTab && call == requestedCall;
            if ((requestedSession != null && session != requestedSession) || (requestedTab != null && tab != requestedTab) ||
                (requestedCall != null && call != requestedCall)) return false;
            return wireIdMatched || requestedCall != null || (requestedSession != null && requestedTab != null);
        }

        public bool Cancel(string request)
        {
            if (!Matches(request, true)) return false;
            lock (Stop) {
                try { if (Stop.IsCancellationRequested) return false; Stop.Cancel();return true; }
                catch (ObjectDisposedException) { return false; }
            }
        }
        public void Dispose(){lock (Stop) Stop.Dispose();}
    }

    private static bool TryCancelPendingNative(ConcurrentDictionary<string, PendingNativeRpc> pendingNative,
                                               string request, out string routedRequest)
    {
        routedRequest = request;
        string raw, id;
        PendingNativeRpc target;
        if (BrowserPipe.TryRawMember(request, "id", out raw))
            return BrowserPipe.TryUnquoteJsonString(raw, out id) && !String.IsNullOrEmpty(id) &&
                   pendingNative.TryGetValue(id, out target) && target.Cancel(request);

        // Without a wire ID a picker/watch may be identified by a unique call or document scope on this port.
        id = null;
        target = null;
        foreach (var entry in pendingNative)
        {
            if (!entry.Value.Matches(request, false)) continue;
            if (target != null) return false;
            target = entry.Value;
            id = entry.Key;
        }
        if (target == null || !target.Cancel(request)) return false;
        var fields = Json.Deserialize<Dictionary<string, object>>(request);
        fields["id"] = id;
        routedRequest = Json.Serialize(fields);
        return true;
    }

    private static void HelperRequests(BinaryReader input,string[] args)
    {
        persistent=true;
        using (var shutdown = new CancellationTokenSource())
        using (var wake = new AutoResetEvent(false))
        using (var output=new BinaryWriter(Console.OpenStandardOutput(),Utf8)) {
            eventPumpWake = wake;
            var eventThread = new Thread(delegate() { RunEventPump(output, shutdown.Token); });
            eventThread.IsBackground = true;
            eventThread.Start();
            var dataSlots = new SemaphoreSlim(MaxDataPlaneConcurrency, MaxDataPlaneConcurrency);
            var pickerGate = new SemaphoreSlim(1, 1);
            int dataInFlightAndQueued = 0;
            long nextTaskSeq = 0;
            var trackedTasks = new ConcurrentDictionary<long, Task>();
            var pendingNative = new ConcurrentDictionary<string,PendingNativeRpc>();
            Action<Task> trackTask = delegate(Task t)
            {
                if (t == null) return;
                long seq = Interlocked.Increment(ref nextTaskSeq);
                trackedTasks[seq] = t;
                t.ContinueWith(done => {
                    Task removed;
                    trackedTasks.TryRemove(seq, out removed);
                }, TaskContinuationOptions.ExecuteSynchronously);
            };
            BrowserPipe.MultiplexedBrowserBridge browserBridge = null;
            ToastNotifier.MultiplexedNotifier notifierHost = null;
            Action<string> ensureOrRebindBridge = delegate(string requestedInstance)
            {
                string effectiveInst = NormalizeBrowserInstance(requestedInstance) ?? GetHostBrowserInstance();
                if (browserBridge == null)
                {
                    if (BrowserParent(args))
                    {
                        browserBridge = new BrowserPipe.MultiplexedBrowserBridge(
                            frameJson => WriteRawNativeFrame(output, frameJson),
                            effectiveInst);
                    }
                    return;
                }
                if (ShouldRebindBrowserBridge(browserBridge.BrowserInstance, effectiveInst) && BrowserParent(args))
                {
                    // B-10: Atomically rebind browserBridge when late browser_instance arrives.
                    var oldBridge = browserBridge;
                    browserBridge = new BrowserPipe.MultiplexedBrowserBridge(
                        frameJson => WriteRawNativeFrame(output, frameJson),
                        effectiveInst);
                    Task disposeOld = Task.Run(delegate { try { oldBridge.Dispose(); } catch { } });
                    BrowserPipe.ObserveTask(disposeOld);
                }
            };
            try {
                while(true) {
                    string rawText=ReadHelperFrame(input,output);
                    if (rawText==null) continue;
                    string rawChannel, channel;
                    if (BrowserPipe.TryRawMember(rawText, "channel", out rawChannel) &&
                        BrowserPipe.TryUnquoteJsonString(rawChannel, out channel))
                    {
                        if (channel == "browser_reply")
                        {
                            string rawBid, bid, rawReply;
                            if (browserBridge != null &&
                                BrowserPipe.TryRawMember(rawText, "id", out rawBid) &&
                                BrowserPipe.TryUnquoteJsonString(rawBid, out bid) &&
                                BrowserPipe.TryRawMember(rawText, "reply", out rawReply))
                            {
                                browserBridge.DeliverReply(bid, rawReply);
                            }
                            continue;
                        }
                        if (channel == "browser_instance")
                        {
                            RecordBrowserInstanceFromRawJson(rawText);
                            if (browserBridge != null)
                            {
                                ensureOrRebindBridge(GetHostBrowserInstance());
                            }
                            continue;
                        }
                        if (channel == "browser_enable")
                        {
                            var enableReq = Json.Deserialize<FolderRequest>(rawText);
                            string enableInst = enableReq != null ? enableReq.browser_instance : null;
                            if (!String.IsNullOrEmpty(enableInst)) RecordHostBrowserInstance(enableInst);
                            ensureOrRebindBridge(enableInst);
                            continue;
                        }
                        if (channel == "notifier")
                        {
                            try
                            {
                                var env = Json.Deserialize<Dictionary<string, object>>(rawText);
                                object payloadObj;
                                Dictionary<string, object> cmd = null;
                                if (env != null && env.TryGetValue("payload", out payloadObj))
                                    cmd = payloadObj as Dictionary<string, object>;
                                if (cmd != null)
                                {
                                    if (notifierHost == null)
                                        notifierHost = new ToastNotifier.MultiplexedNotifier(args, frameJson => WriteRawNativeFrame(output, frameJson));
                                    notifierHost.Enqueue(cmd);
                                }
                            }
                            catch { }
                            continue;
                        }
                        if (channel == "notifier_close")
                        {
                            if (notifierHost != null)
                            {
                                try { notifierHost.Dispose(); } catch { }
                                notifierHost = null;
                            }
                            continue;
                        }
                    }
                    string callId, payloadJson, op;
                    if (!TryParseHelperEnvelope(rawText, out callId, out payloadJson, out op))
                    {
                        if (!String.IsNullOrEmpty(callId) && callId.Length <= 120)
                            WriteNativeReply(output, callId, "{\"ok\":false,\"error\":\"本机请求无效\"}");
                        continue;
                    }
                    if (op == "enable_browser_bridge")
                    {
                        if (!BrowserParent(args))
                        {
                            WriteNativeReply(output, callId, "{\"ok\":false,\"error\":\"无法核对浏览器桥接来源\"}");
                        }
                        else
                        {
                            string rawBridgeInst, bridgeInst = null;
                            if (BrowserPipe.TryRawMember(payloadJson, "browser_instance", out rawBridgeInst))
                                BrowserPipe.TryUnquoteJsonString(rawBridgeInst, out bridgeInst);
                            if (!String.IsNullOrEmpty(bridgeInst)) RecordHostBrowserInstance(bridgeInst);
                            ensureOrRebindBridge(bridgeInst);
                            WriteNativeReply(output, callId, "{\"ok\":true}");
                        }
                        continue;
                    }
                    string capturedCallId = callId;
                    string capturedPayload = payloadJson;
                    string capturedOp = op;
                    if (op=="cancel_rpc") {
                        if (!BrowserParent(args) || !TryCancelPendingNative(pendingNative, payloadJson, out capturedPayload)) {
                            WriteNativeReply(output,callId,"{\"ok\":false,\"cancelled\":false}");
                            continue;
                        }
                    }
                    Action respond = delegate {
                        string response;
                        try { response = Handle(capturedPayload, args); }
                        catch (Exception e) { response = Json.Serialize(new { ok = false, error = e.Message }); }
                        WriteNativeReply(output, capturedCallId, response);
                    };
                    if (capturedOp == "window_wait_cancel")
                    {
                        // B-10 / Wave 6A #5: Offload window_wait_cancel onto ThreadPool so stdin read loop never blocks
                        // and cancel frames are never rejected by data-plane concurrency saturation.
                        Task cancelJob = Task.Run(respond);
                        BrowserPipe.ObserveTask(cancelJob);
                        trackTask(cancelJob);
                    }
                    else if (IsControlPlaneOperation(capturedOp))
                    {
                        // Wave 6A #5: Control-plane fast lane bypasses data-plane semaphore & queue completely.
                        bool routeAsync = !IsLocalPolicyOperation(capturedOp) &&
                                          (IsExecutorRoutedOperation(capturedOp) || capturedOp == "window_handoff" || capturedOp == "window_background_resume");
                        Task ctrlJob = routeAsync
                            ? Task.Run(async () => {
                                string response;
                                try { response = await HandleAsync(capturedPayload, args, capturedOp, capturedCallId, capturedOp=="cancel_rpc").ConfigureAwait(false); }
                                catch (Exception e) { response = Json.Serialize(new { ok = false, error = e.Message }); }
                                WriteNativeReply(output, capturedCallId, response);
                            })
                            : Task.Run(respond);
                        BrowserPipe.ObserveTask(ctrlJob);
                        trackTask(ctrlJob);
                    }
                    else
                    {
                        // Wave 6A #5: Data-plane bounded concurrency (128) with async backpressure waiting up to deadline_ms.
                        int queuedNow = Interlocked.Increment(ref dataInFlightAndQueued);
                        if (queuedNow > MaxDataPlaneConcurrency + MaxDataPlaneQueuedWaiters)
                        {
                            Interlocked.Decrement(ref dataInFlightAndQueued);
                            WriteNativeReply(output, capturedCallId, "{\"ok\":false,\"transport_error\":\"busy\",\"status\":\"not_dispatched\",\"error\":\"本机并发队列已满，请稍后重试\"}");
                        }
                        else
                        {
                            bool isPicker = capturedOp == "choose" || capturedOp == "choose_bind" || capturedOp == "choose_link";
                            PendingNativeRpc pending=null;
                            if (IsCancellableOperation(capturedOp)) {
                                pending=new PendingNativeRpc(capturedPayload,shutdown.Token);
                                if (!pendingNative.TryAdd(capturedCallId,pending)) {
                                    pending.Dispose();
                                    Interlocked.Decrement(ref dataInFlightAndQueued);
                                    WriteNativeReply(output,capturedCallId,"{\"ok\":false,\"error\":\"请求编号重复\"}");
                                    continue;
                                }
                            }
                            bool routeAsync = !IsLocalPolicyOperation(capturedOp) &&
                                              (IsExecutorRoutedOperation(capturedOp) || capturedOp == "window_handoff" || capturedOp == "window_background_resume");
                            Task dataJob = Task.Run(async () => {
                                bool slotAcquired = false;
                                try
                                {
                                    int waitMs = ResolveDataQueueWaitTimeoutMs(capturedPayload);
                                    if (waitMs <= 0)
                                    {
                                        WriteNativeReply(output, capturedCallId, "{\"ok\":false,\"transport_error\":\"timeout\",\"status\":\"not_dispatched\",\"error\":\"等待本机执行并发槽位前已超时\"}");
                                        return;
                                    }
                                    CancellationToken token=pending==null?shutdown.Token:pending.Stop.Token;
                                    slotAcquired = await dataSlots.WaitAsync(waitMs, token).ConfigureAwait(false);
                                    token.ThrowIfCancellationRequested();
                                    if (!slotAcquired)
                                    {
                                        WriteNativeReply(output, capturedCallId, "{\"ok\":false,\"transport_error\":\"timeout\",\"status\":\"not_dispatched\",\"error\":\"等待本机执行并发槽位超时\"}");
                                        return;
                                    }
                                    if (isPicker)
                                    {
                                        await pickerGate.WaitAsync(shutdown.Token).ConfigureAwait(false);
                                        try { respond(); }
                                        finally { try { pickerGate.Release(); } catch (ObjectDisposedException) { } }
                                    }
                                    else if (routeAsync)
                                    {
                                        string response;
                                        try { response = await HandleAsync(capturedPayload, args, capturedOp, capturedCallId).ConfigureAwait(false); }
                                        catch (Exception e) { response = Json.Serialize(new { ok = false, error = e.Message }); }
                                        WriteNativeReply(output, capturedCallId, response);
                                    }
                                    else
                                    {
                                        respond();
                                    }
                                }
                                catch (OperationCanceledException) {
                                    if (!shutdown.IsCancellationRequested)
                                        WriteNativeReply(output,capturedCallId,"{\"ok\":false,\"cancelled\":true,\"status\":\"not_dispatched\"}");
                                }
                                catch (ObjectDisposedException) { }
                                finally
                                {
                                    if (slotAcquired)
                                    {
                                        try { dataSlots.Release(); } catch (ObjectDisposedException) { }
                                    }
                                    Interlocked.Decrement(ref dataInFlightAndQueued);
                                    if (pending!=null) {
                                        PendingNativeRpc removed;
                                        pendingNative.TryRemove(capturedCallId,out removed);
                                        pending.Dispose();
                                    }
                                }
                            });
                            BrowserPipe.ObserveTask(dataJob);
                            trackTask(dataJob);
                        }
                    }
                }
            } catch(IOException) {} catch(InvalidDataException) {}
            finally {
                try {
                    shutdown.Cancel();
                    BrowserPipe.CloseMuxClients();
                    if (browserBridge != null) { try { browserBridge.Dispose(); } catch {} browserBridge = null; }
                    if (notifierHost != null) { try { notifierHost.Dispose(); } catch {} notifierHost = null; }
                    var ep = activeEventsPipe;
                    if (ep != null) { try { ep.Dispose(); } catch {} }
                    eventPumpWake = null;
                    try { Task.WaitAll(new List<Task>(trackedTasks.Values).ToArray(), 3000); } catch {}
                    try { dataSlots.Dispose(); } catch {}
                    try { pickerGate.Dispose(); } catch {}
                } finally { StopHelper(); }
            }
        }
    }
    private static string RunOneShotHelper(string script, string message, int timeout, string activity)
    {
        var folder = AppDomain.CurrentDomain.BaseDirectory;
        var pythonRaw = File.ReadAllText(Path.Combine(folder, "project-python.txt"), Utf8).Trim().TrimStart('\uFEFF');
        var pySpec = ResolveDirectPython(pythonRaw);
        var helper = Path.Combine(folder, script);
        var start = new ProcessStartInfo(pySpec.Executable, "-I -B -X utf8 \"" + helper + "\"") {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Utf8, StandardErrorEncoding = Utf8
        };
        ApplyDirectPython(start, pySpec);
        using (var process = Process.Start(start))
        {
            process.ErrorDataReceived += (s, e) => { };
            process.BeginErrorReadLine();
            var input = Utf8.GetBytes(message);
            process.StandardInput.BaseStream.Write(input, 0, input.Length);
            process.StandardInput.Close();
            var result = process.StandardOutput.ReadToEndAsync();
            result.ContinueWith(t => { var _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
            if (!process.WaitForExit(timeout)) { KillProcessTree(process); throw new IOException(activity + "超时"); }
            if (process.ExitCode != 0) throw new IOException(activity + "失败");
            return result.GetAwaiter().GetResult();
        }
    }
    private static string RunHelper(string script, string message, int timeout, string activity, HelperWorkerPool slot = null)
    {
        if (persistent) {
            return (slot ?? fastHelper).Run(script, message, timeout, activity);
        }
        return RunOneShotHelper(script, message, timeout, activity);
    }

    private static void EnsureWindowsSystemPath()
    {
        try
        {
            string sys32 = Environment.SystemDirectory;
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            string current = Environment.GetEnvironmentVariable("PATH") ?? "";
            var required = new List<string>();
            if (!String.IsNullOrEmpty(sys32))
            {
                required.Add(sys32);
                required.Add(Path.Combine(sys32, "Wbem"));
                required.Add(Path.Combine(sys32, @"WindowsPowerShell\v1.0"));
            }
            if (!String.IsNullOrEmpty(winDir))
            {
                required.Add(winDir);
                if (String.IsNullOrEmpty(Environment.GetEnvironmentVariable("SystemRoot")))
                    Environment.SetEnvironmentVariable("SystemRoot", winDir);
            }
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var parts = new List<string>();
            foreach (string seg in current.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string trimmed = seg.Trim();
                if (trimmed.Length > 0 && seen.Add(trimmed.TrimEnd('\\'))) parts.Add(trimmed);
            }
            bool changed = false;
            for (int i = required.Count - 1; i >= 0; i--)
            {
                string dir = required[i];
                if (!String.IsNullOrEmpty(dir) && seen.Add(dir.TrimEnd('\\')))
                {
                    parts.Insert(0, dir);
                    changed = true;
                }
            }
            if (changed)
            {
                Environment.SetEnvironmentVariable("PATH", String.Join(";", parts.ToArray()));
            }
        }
        catch { }
    }

    [STAThread]
    private static void Main(string[] args)
    {
        EnsureWindowsSystemPath();
        string result;
        try
        {
            using (var input = new BinaryReader(Console.OpenStandardInput(), Utf8))
            {
                if (args.Length>=1 && args[0]=="--cua-hud") {CuaHudOverlay.Run(input,args);return;}
                if (args.Length==1 && args[0]=="--work-pages-client") {BrowserPipe.ExecutorRequest(input,true);return;}
                if (args.Length==1 && args[0]=="--work-pages-transport") {BrowserPipe.Run(input,true,true);return;}
                if (args.Length==1 && args[0]=="--executor-client") {BrowserPipe.ExecutorRequest(input);return;}
                if (args.Length==1 && args[0]=="--executor-transport") {BrowserPipe.Run(input,true);return;}
                var size = input.ReadUInt32();
                if (size == 0 || size > BrowserPipe.RequestLimit) throw new InvalidDataException("项目请求过长");
                var bytes = input.ReadBytes((int)size);
                if (bytes.Length != size) throw new EndOfStreamException();
                var message = Utf8.GetString(bytes);
                var firstReq = Json.Deserialize<FolderRequest>(message);
                if (firstReq.operation == "connect_helpers") {
                    if (!String.IsNullOrEmpty(firstReq.browser_instance)) RecordHostBrowserInstance(firstReq.browser_instance);
                    HelperRequests(input,args);
                    return;
                }
                if (firstReq.operation == "connect_browser") {
                    BrowserPipe.Run(input, false, false, firstReq.browser_instance);
                    return;
                }
                if (firstReq.operation == "connect_notifier") {
                    var initDict = Json.Deserialize<Dictionary<string, object>>(message);
                    ToastNotifier.Run(input, args, initDict);
                    return;
                }
                result = HandleAsync(message,args,firstReq.operation).GetAwaiter().GetResult();
            }
        }
        catch (EndOfStreamException) { return; }
        catch (Exception error) { result = Json.Serialize(new { ok = false, error = error.Message }); }
        lock (stdoutLock)
        using (var output = new BinaryWriter(Console.OpenStandardOutput()))
        {
            WriteNativeReply(output,null,result);
        }
    }
}
