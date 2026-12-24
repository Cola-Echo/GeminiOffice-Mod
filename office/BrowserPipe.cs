using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

// Edge owns the native port. Local MCP workers connect as the current Windows user.
internal static class BrowserPipe
{
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private const int Limit = 1024 * 1024 - 1024;
    internal const int ExecutorLimit = 8 * 1024 * 1024;
    internal const int RequestLimit = ExecutorLimit - 1024;
    private const int MaxInstances = 128;
    private const int BrowserMaxInstances = 32;
    private const int PreAcceptExecutorInstances = 16;
    private const int PreAcceptBrowserInstances = 12;
    private const int ReplyTimeoutMs = 150000;
    private const int MinReplyTimeoutMs = 5000;
    private const int MaxReplyTimeoutMs = 660000;
    internal const int MaxDeadlineExtendMs = 180000;
    private const int ClientReadGraceMs = 5000;
    private const int ClientReadTimeoutMs = ReplyTimeoutMs + ClientReadGraceMs;
    private const int PipeReadHeaderTimeoutMs = 5000;
    private const int PipeWriteTimeoutMs = 15000;
    private const int PipeDrainTimeoutMs = 5000;
    private const int PipeTimeoutDrainMs = 500;

    internal static void ObserveTask(Task task)
    {
        if (task == null) return;
        task.ContinueWith(t => { var _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
    }

    private static readonly DateTime UnixEpochUtc = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    internal static long CurrentUnixTimeMilliseconds()
    {
        return (long)(DateTime.UtcNow - UnixEpochUtc).TotalMilliseconds;
    }

    internal static bool TryParseClampedTimeoutMs(string rawJsonValue, out int timeoutMs)
    {
        timeoutMs = ReplyTimeoutMs;
        if (String.IsNullOrWhiteSpace(rawJsonValue)) return false;
        string trimmed = rawJsonValue.Trim();
        if (trimmed == "null" || trimmed[0] == '"' || trimmed[0] == '{' || trimmed[0] == '[') return false;
        double parsed;
        if (!Double.TryParse(trimmed, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out parsed))
            return false;
        if (Double.IsNaN(parsed) || Double.IsInfinity(parsed) || parsed <= 0) return false;
        if (parsed < MinReplyTimeoutMs) parsed = MinReplyTimeoutMs;
        else if (parsed > MaxReplyTimeoutMs) parsed = MaxReplyTimeoutMs;
        timeoutMs = (int)Math.Round(parsed);
        return true;
    }

    internal static bool TryParseEpochDeadlineMs(string rawJsonValue, out long deadlineMs)
    {
        deadlineMs = 0;
        if (String.IsNullOrWhiteSpace(rawJsonValue)) return false;
        string trimmed = rawJsonValue.Trim();
        if (trimmed == "null" || trimmed[0] == '"' || trimmed[0] == '{' || trimmed[0] == '[') return false;
        double parsed;
        if (!Double.TryParse(trimmed, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out parsed))
            return false;
        if (Double.IsNaN(parsed) || Double.IsInfinity(parsed) || parsed <= 0) return false;
        deadlineMs = (long)Math.Round(parsed);
        return deadlineMs > 0;
    }

    internal static bool TryComputeDeadlineRemainingMs(long deadlineMs, out int remainingMs)
    {
        remainingMs = MinReplyTimeoutMs;
        if (deadlineMs <= 0) return false;
        long delta = deadlineMs - CurrentUnixTimeMilliseconds();
        if (delta < MinReplyTimeoutMs) remainingMs = MinReplyTimeoutMs;
        else if (delta > MaxReplyTimeoutMs) remainingMs = MaxReplyTimeoutMs;
        else remainingMs = (int)delta;
        return true;
    }

    private static bool IsEnvelopeMethod(string method)
    {
        return method == "native_call" || method == "native_catalog" ||
               method == "native_chunk" || method == "native_media" || method == "native_archive_receipt" ||
               method == "execute_wave";
    }

    internal static int? TryExtractTopLevelTimeoutMs(string json)
    {
        if (String.IsNullOrEmpty(json)) return null;
        string rawTimeout;
        int parsed;
        if (TryRawMember(json, "timeout_ms", out rawTimeout) && TryParseClampedTimeoutMs(rawTimeout, out parsed))
            return parsed;
        return null;
    }

    internal static long? TryExtractTopLevelDeadlineMs(string json)
    {
        if (String.IsNullOrEmpty(json)) return null;
        string rawDeadline;
        long parsed;
        if (TryRawMember(json, "deadline_ms", out rawDeadline) && TryParseEpochDeadlineMs(rawDeadline, out parsed))
            return parsed;
        return null;
    }

    internal static int? TryExtractTimeoutMs(string json)
    {
        if (String.IsNullOrEmpty(json)) return null;
        int? topLevel = TryExtractTopLevelTimeoutMs(json);
        int? envLevel = null;
        string rawMethod, method;
        if (TryRawMember(json, "method", out rawMethod) &&
            TryUnquoteJsonString(rawMethod, out method) &&
            IsEnvelopeMethod(method))
        {
            string rawArgs, rawTimeout;
            int parsed;
            if (TryRawMember(json, "args", out rawArgs) &&
                TryRawMember(rawArgs, "timeout_ms", out rawTimeout) &&
                TryParseClampedTimeoutMs(rawTimeout, out parsed))
                envLevel = parsed;
        }
        if (topLevel.HasValue && envLevel.HasValue) return Math.Min(topLevel.Value, envLevel.Value);
        return topLevel ?? envLevel;
    }

    internal static long? TryExtractDeadlineMs(string json)
    {
        if (String.IsNullOrEmpty(json)) return null;
        long? topLevel = TryExtractTopLevelDeadlineMs(json);
        long? envLevel = null;
        string rawMethod, method;
        if (TryRawMember(json, "method", out rawMethod) &&
            TryUnquoteJsonString(rawMethod, out method) &&
            IsEnvelopeMethod(method))
        {
            string rawArgs, rawDeadline;
            long parsed;
            if (TryRawMember(json, "args", out rawArgs) &&
                TryRawMember(rawArgs, "deadline_ms", out rawDeadline) &&
                TryParseEpochDeadlineMs(rawDeadline, out parsed))
                envLevel = parsed;
        }
        if (topLevel.HasValue && envLevel.HasValue) return Math.Min(topLevel.Value, envLevel.Value);
        return topLevel ?? envLevel;
    }

    internal static int ResolveReplyTimeoutMs(string requestJson)
    {
        int? timeoutMs = TryExtractTimeoutMs(requestJson);
        long? deadlineMs = TryExtractDeadlineMs(requestJson);
        int? deadlineRemMs = null;
        if (deadlineMs.HasValue)
        {
            int rem;
            if (TryComputeDeadlineRemainingMs(deadlineMs.Value, out rem))
                deadlineRemMs = rem;
        }
        if (timeoutMs.HasValue && deadlineRemMs.HasValue)
            return Math.Min(timeoutMs.Value, deadlineRemMs.Value);
        if (deadlineRemMs.HasValue)
            return deadlineRemMs.Value;
        if (timeoutMs.HasValue)
            return timeoutMs.Value;
        return ReplyTimeoutMs;
    }

    internal static int ResolveClientReadTimeoutMs(string requestJson)
    {
        return ResolveReplyTimeoutMs(requestJson) + ClientReadGraceMs;
    }
    private static string Frame(BinaryReader reader, int limit = Limit)
    {
        int length = reader.ReadInt32();
        if (length < 1 || length > limit) throw new InvalidDataException("Invalid frame");
        byte[] bytes = reader.ReadBytes(length);
        if (bytes.Length != length) throw new EndOfStreamException();
        return Utf8.GetString(bytes);
    }
    private static void Send(BinaryWriter writer, string text, int limit = Limit)
    {
        if (Utf8.GetByteCount(text) > limit) throw new InvalidDataException("Frame too large");
        byte[] bytes = Utf8.GetBytes(text);
        writer.Write(bytes.Length);
        writer.Write(bytes);
        writer.Flush();
    }
    // Fast, zero-allocation RFC-8259 JSON syntax validator to avoid full JavaScriptSerializer
    // dictionary/array allocation on large internal frames (e.g. Base64 screenshots & spill receipts).
    internal static bool IsValidJson(string json)
    {
        if (String.IsNullOrEmpty(json)) return false;
        int i = 0;
        int len = json.Length;
        SkipWs(json, ref i, len);
        if (i >= len || !ScanJsonValue(json, ref i, len, 0)) return false;
        SkipWs(json, ref i, len);
        return i == len;
    }

    private static void SkipWs(string s, ref int i, int len)
    {
        while (i < len)
        {
            char c = s[i];
            if (c == ' ' || c == '\t' || c == '\r' || c == '\n') i++;
            else break;
        }
    }

    private static bool IsHexDigit(char c)
    {
        return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
    }

    private static bool ScanJsonString(string s, ref int i, int len)
    {
        if (i >= len || s[i] != '"') return false;
        i++;
        while (i < len)
        {
            char c = s[i++];
            if (c == '"') return true;
            if (c < 0x20) return false;
            if (c == '\\')
            {
                if (i >= len) return false;
                char esc = s[i++];
                if (esc == '"' || esc == '\\' || esc == '/' || esc == 'b' || esc == 'f' || esc == 'n' || esc == 'r' || esc == 't')
                {
                    continue;
                }
                if (esc == 'u')
                {
                    if (i + 4 > len || !IsHexDigit(s[i]) || !IsHexDigit(s[i + 1]) || !IsHexDigit(s[i + 2]) || !IsHexDigit(s[i + 3]))
                        return false;
                    i += 4;
                    continue;
                }
                return false;
            }
        }
        return false;
    }

    private static bool ScanJsonNumber(string s, ref int i, int len)
    {
        if (i < len && s[i] == '-') i++;
        if (i >= len) return false;
        if (s[i] == '0')
        {
            i++;
        }
        else if (s[i] >= '1' && s[i] <= '9')
        {
            i++;
            while (i < len && s[i] >= '0' && s[i] <= '9') i++;
        }
        else return false;

        if (i < len && s[i] == '.')
        {
            i++;
            if (i >= len || s[i] < '0' || s[i] > '9') return false;
            while (i < len && s[i] >= '0' && s[i] <= '9') i++;
        }
        if (i < len && (s[i] == 'e' || s[i] == 'E'))
        {
            i++;
            if (i < len && (s[i] == '+' || s[i] == '-')) i++;
            if (i >= len || s[i] < '0' || s[i] > '9') return false;
            while (i < len && s[i] >= '0' && s[i] <= '9') i++;
        }
        return true;
    }

    private static bool ScanJsonValue(string s, ref int i, int len, int depth)
    {
        if (depth > 128 || i >= len) return false;
        char c = s[i];
        if (c == '"') return ScanJsonString(s, ref i, len);
        if (c == '{')
        {
            i++;
            SkipWs(s, ref i, len);
            if (i < len && s[i] == '}') { i++; return true; }
            while (i < len)
            {
                if (!ScanJsonString(s, ref i, len)) return false;
                SkipWs(s, ref i, len);
                if (i >= len || s[i] != ':') return false;
                i++;
                SkipWs(s, ref i, len);
                if (!ScanJsonValue(s, ref i, len, depth + 1)) return false;
                SkipWs(s, ref i, len);
                if (i >= len) return false;
                if (s[i] == '}') { i++; return true; }
                if (s[i] != ',') return false;
                i++;
                SkipWs(s, ref i, len);
            }
            return false;
        }
        if (c == '[')
        {
            i++;
            SkipWs(s, ref i, len);
            if (i < len && s[i] == ']') { i++; return true; }
            while (i < len)
            {
                if (!ScanJsonValue(s, ref i, len, depth + 1)) return false;
                SkipWs(s, ref i, len);
                if (i >= len) return false;
                if (s[i] == ']') { i++; return true; }
                if (s[i] != ',') return false;
                i++;
                SkipWs(s, ref i, len);
            }
            return false;
        }
        if (c == 't')
        {
            if (i + 4 <= len && String.CompareOrdinal(s, i, "true", 0, 4) == 0) { i += 4; return true; }
            return false;
        }
        if (c == 'f')
        {
            if (i + 5 <= len && String.CompareOrdinal(s, i, "false", 0, 5) == 0) { i += 5; return true; }
            return false;
        }
        if (c == 'n')
        {
            if (i + 4 <= len && String.CompareOrdinal(s, i, "null", 0, 4) == 0) { i += 4; return true; }
            return false;
        }
        if (c == '-' || (c >= '0' && c <= '9')) return ScanJsonNumber(s, ref i, len);
        return false;
    }

    internal static bool TryRawMember(string json, string key, out string rawValue)
    {
        rawValue = null;
        if (String.IsNullOrEmpty(json) || String.IsNullOrEmpty(key)) return false;
        string name = "\"" + key + "\"";
        int i = 0;
        int len = json.Length;
        SkipWs(json, ref i, len);
        if (i >= len || json[i] != '{') return false;
        i++;
        while (i < len)
        {
            SkipWs(json, ref i, len);
            if (i >= len || json[i] != '"') break;
            int keyStart = i++;
            while (i < len && json[i] != '"')
            {
                if (json[i++] == '\\') i++;
            }
            if (i >= len) break;
            i++;
            bool match = i - keyStart == name.Length && String.CompareOrdinal(json, keyStart, name, 0, name.Length) == 0;
            SkipWs(json, ref i, len);
            if (i >= len || json[i++] != ':') break;
            SkipWs(json, ref i, len);
            int start = i, depth = 0;
            bool quoted = false;
            for (; i < len; i++)
            {
                char c = json[i];
                if (quoted)
                {
                    if (c == '\\') i++;
                    else if (c == '"') quoted = false;
                }
                else if (c == '"') quoted = true;
                else if (c == '{' || c == '[') depth++;
                else if (depth == 0 && (c == ',' || c == '}')) break;
                else if (c == '}' || c == ']') depth--;
            }
            if (match)
            {
                int end = i;
                while (end > start && Char.IsWhiteSpace(json[end - 1])) end--;
                rawValue = json.Substring(start, end - start);
                return true;
            }
            if (i >= len || json[i++] != ',') break;
        }
        return false;
    }

    internal static bool TryUnquoteJsonString(string rawJsonString, out string value)
    {
        value = null;
        if (String.IsNullOrEmpty(rawJsonString) || rawJsonString.Length < 2 ||
            rawJsonString[0] != '"' || rawJsonString[rawJsonString.Length - 1] != '"')
            return false;
        int end = rawJsonString.Length - 1;
        int firstEsc = rawJsonString.IndexOf('\\', 1, end - 1);
        if (firstEsc < 0)
        {
            value = rawJsonString.Substring(1, end - 1);
            return true;
        }
        var sb = new StringBuilder(end - 1);
        int i = 1;
        while (i < end)
        {
            char c = rawJsonString[i++];
            if (c != '\\')
            {
                if (c < 0x20 || c == '"') return false;
                sb.Append(c);
                continue;
            }
            if (i >= end) return false;
            char esc = rawJsonString[i++];
            switch (esc)
            {
                case '"': sb.Append('"'); break;
                case '\\': sb.Append('\\'); break;
                case '/': sb.Append('/'); break;
                case 'b': sb.Append('\b'); break;
                case 'f': sb.Append('\f'); break;
                case 'n': sb.Append('\n'); break;
                case 'r': sb.Append('\r'); break;
                case 't': sb.Append('\t'); break;
                case 'u':
                    if (i + 4 > end) return false;
                    int code = 0;
                    for (int h = 0; h < 4; h++)
                    {
                        char hc = rawJsonString[i++];
                        int digit;
                        if (hc >= '0' && hc <= '9') digit = hc - '0';
                        else if (hc >= 'a' && hc <= 'f') digit = 10 + (hc - 'a');
                        else if (hc >= 'A' && hc <= 'F') digit = 10 + (hc - 'A');
                        else return false;
                        code = (code << 4) | digit;
                    }
                    sb.Append((char)code);
                    break;
                default:
                    return false;
            }
        }
        value = sb.ToString();
        return true;
    }

    // Internal envelopes use plain ASCII member names. The caller validates the whole JSON frame first.
    // Forward the original JSON value so HTML, paths and Base64 are never expanded by a second serializer.
    internal static string RawMember(string json, string key)
    {
        string value;
        if (TryRawMember(json, key, out value)) return value;
        throw new InvalidDataException("原请求回执字段不存在");
    }
    private static string DeterministicSuffix()
    {
        string officeDir = Path.GetFullPath(AppDomain.CurrentDomain.BaseDirectory).TrimEnd('\\', '/');
        string runtimeDir = Path.GetFullPath(Path.Combine(officeDir, "..")).TrimEnd('\\', '/');
        string material = runtimeDir.ToLowerInvariant() + "|gemini-office-pipe-v2";
        using (var sha = SHA256.Create()) {
            return BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(material))).Replace("-", "").Substring(0, 16);
        }
    }

    internal static string EventsPipeName()
    {
        return "GeminiOfficeEvents-" + DeterministicSuffix();
    }

    internal static string ExecutorMuxPipeName(bool workPages = false)
    {
        return (workPages ? "GeminiOfficeWorkPagesMux-" : "GeminiOfficeExecutorMux-") + DeterministicSuffix();
    }

    internal static bool IsPipeMuxDisabled()
    {
        string raw = Environment.GetEnvironmentVariable("GEMINI_OFFICE_DISABLE_PIPE_MUX");
        if (String.IsNullOrWhiteSpace(raw)) return false;
        string trimmed = raw.Trim();
        return String.Equals(trimmed, "1", StringComparison.Ordinal) ||
               String.Equals(trimmed, "true", StringComparison.OrdinalIgnoreCase);
    }

    internal static string ResolveExpectedNodeImage()
    {
        string nodeFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "project-node.txt");
        if (!File.Exists(nodeFile)) return null;
        string raw = File.ReadAllText(nodeFile, Utf8).Trim().TrimStart('\uFEFF');
        return String.IsNullOrWhiteSpace(raw) ? null : Path.GetFullPath(raw);
    }

    internal static bool IsExecutorOwnerRunning()
    {
        return OwnerRunning(Name(true, false));
    }

    internal static string ReadPipeFrame(BinaryReader reader, int limit = ExecutorLimit)
    {
        return Frame(reader, limit);
    }

    private static string Name(bool executor, bool workPages = false, string browserInstance = null)
    {
        if (executor) {
            return (workPages ? "GeminiOfficeWorkPages-" : "GeminiOfficeExecutor-") + DeterministicSuffix();
        }
        string material = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\').ToUpperInvariant();
        using (var sha = SHA256.Create()) {
            var suffix = BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(material))).Replace("-","").Substring(0,20);
            string name = "GeminiOfficeBrowser-" + suffix;
            if (String.IsNullOrEmpty(browserInstance)) return name;
            Guid id;
            if (!Guid.TryParseExact(browserInstance, "D", out id)) throw new ArgumentException("浏览器配置标识无效");
            return name + "-" + id.ToString("D");
        }
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetNamedPipeServerProcessId(Microsoft.Win32.SafeHandles.SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CancelIoEx(Microsoft.Win32.SafeHandles.SafePipeHandle handle, IntPtr overlapped);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern Microsoft.Win32.SafeHandles.SafePipeHandle CreateFile(
        string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
        uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(IntPtr handle, out long creation, out long exit, out long kernel, out long user);
    [DllImport("advapi32.dll", SetLastError = true)]
    private static extern bool OpenProcessToken(IntPtr process, uint rights, out IntPtr token);
    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);

    private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    private const uint GENERIC_READ = 0x80000000;
    private const uint GENERIC_WRITE = 0x40000000;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_OVERLAPPED = 0x40000000;
    private const uint SECURITY_SQOS_PRESENT = 0x00100000;
    private const uint SECURITY_IDENTIFICATION = 0x00010000;
    private const int ERROR_FILE_NOT_FOUND = 2;
    private const int ERROR_SEM_TIMEOUT = 121;
    private const int ERROR_PIPE_BUSY = 231;
    private static readonly ConcurrentDictionary<string, long> VerifiedPeers = new ConcurrentDictionary<string, long>();

    // Non-blocking async pipe connect for .NET Framework 4.8:
    // NamedPipeClientStream.ConnectAsync() in .NET 4.8 wraps blocking WaitNamedPipeW in Task.Run,
    // which can starve the ThreadPool under high concurrency bursts. Opening the overlapped handle
    // directly with CreateFileW and backing off via Task.Delay consumes zero threads while waiting.
    internal static async Task<NamedPipeClientStream> ConnectPipeAsync(string pipeName, int timeoutMs, CancellationToken ct)
    {
        if (String.IsNullOrEmpty(pipeName) || pipeName.IndexOf('\\') >= 0 || pipeName.IndexOf('/') >= 0)
            throw new ArgumentException("Invalid pipe name", "pipeName");
        string fullName = @"\\.\pipe\" + pipeName;
        var clock = Stopwatch.StartNew();
        int delayMs = 2;
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var handle = CreateFile(
                fullName,
                GENERIC_READ | GENERIC_WRITE,
                0,
                IntPtr.Zero,
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
                IntPtr.Zero);
            if (handle != null && !handle.IsInvalid)
            {
                try
                {
                    return new NamedPipeClientStream(PipeDirection.InOut, true, true, handle);
                }
                catch
                {
                    handle.Dispose();
                    throw;
                }
            }
            int err = Marshal.GetLastWin32Error();
            if (handle != null) handle.Dispose();
            if (err != ERROR_PIPE_BUSY && err != ERROR_FILE_NOT_FOUND && err != ERROR_SEM_TIMEOUT)
                throw new IOException("连接命名管道失败 (Win32=" + err + ")");
            long remaining = timeoutMs - clock.ElapsedMilliseconds;
            if (remaining <= 0)
                throw new TimeoutException("连接命名管道超时");
            int waitMs = (int)Math.Min(delayMs, remaining);
            await Task.Delay(waitMs, ct).ConfigureAwait(false);
            if (delayMs < 20) delayMs = Math.Min(20, delayMs * 2);
        }
    }

    private static void CancelPipeIo(PipeStream pipe)
    {
        if (pipe == null) return;
        try
        {
            var handle = pipe.SafePipeHandle;
            if (handle != null && !handle.IsClosed && !handle.IsInvalid)
                CancelIoEx(handle, IntPtr.Zero);
        }
        catch { }
    }

    private static PipeSecurity BuildPipeAcl()
    {
        var acl = new PipeSecurity();
        acl.AddAccessRule(new PipeAccessRule(new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
            PipeAccessRights.FullControl, AccessControlType.Deny));
        acl.AddAccessRule(new PipeAccessRule(WindowsIdentity.GetCurrent().User, PipeAccessRights.FullControl, AccessControlType.Allow));
        return acl;
    }

    private static async Task ReadExactAsync(PipeStream pipe, byte[] buffer, int count, CancellationToken ct)
    {
        int offset = 0;
        using (ct.Register(() => CancelPipeIo(pipe)))
        {
            while (offset < count)
            {
                int read;
                try
                {
                    read = await pipe.ReadAsync(buffer, offset, count - offset, ct).ConfigureAwait(false);
                }
                catch (IOException)
                {
                    if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                    throw;
                }
                catch (ObjectDisposedException)
                {
                    if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                    throw;
                }
                if (read == 0)
                {
                    if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                    throw new EndOfStreamException();
                }
                offset += read;
            }
        }
    }

    internal static async Task<string> ReadFrameAsync(PipeStream pipe, int limit, CancellationToken ct)
    {
        byte[] header = new byte[4];
        await ReadExactAsync(pipe, header, 4, ct).ConfigureAwait(false);
        int length = BitConverter.ToInt32(header, 0);
        if (length < 1 || length > limit) throw new InvalidDataException("Invalid frame");
        byte[] body = new byte[length];
        await ReadExactAsync(pipe, body, length, ct).ConfigureAwait(false);
        return Utf8.GetString(body);
    }

    internal static Task WriteFrameAsync(PipeStream pipe, string text, int limit, CancellationToken ct)
    {
        return WriteFrameAsync(pipe, text, limit, null, ct);
    }

    internal static async Task WriteFrameAsync(PipeStream pipe, string text, int limit, Action onBytesWritten, CancellationToken ct)
    {
        int byteCount = Utf8.GetByteCount(text);
        if (byteCount > limit) throw new InvalidDataException("Frame too large");
        byte[] frame = new byte[4 + byteCount];
        frame[0] = (byte)(byteCount & 0xFF);
        frame[1] = (byte)((byteCount >> 8) & 0xFF);
        frame[2] = (byte)((byteCount >> 16) & 0xFF);
        frame[3] = (byte)((byteCount >> 24) & 0xFF);
        if (byteCount > 0) Utf8.GetBytes(text, 0, text.Length, frame, 4);
        using (ct.Register(() => CancelPipeIo(pipe)))
        {
            try
            {
                await pipe.WriteAsync(frame, 0, frame.Length, ct).ConfigureAwait(false);
                if (onBytesWritten != null) onBytesWritten();
                await pipe.FlushAsync(ct).ConfigureAwait(false);
            }
            catch (IOException)
            {
                if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                throw;
            }
            catch (ObjectDisposedException)
            {
                if (ct.IsCancellationRequested) throw new OperationCanceledException(ct);
                throw;
            }
        }
    }

    private static async Task WaitForClientCloseAsync(NamedPipeServerStream pipe, int timeoutMs, CancellationToken stoppingToken)
    {
        if (pipe == null || !pipe.IsConnected) return;
        byte[] probe = new byte[1];
        using (var cts = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken))
        {
            cts.CancelAfter(timeoutMs);
            using (cts.Token.Register(() => CancelPipeIo(pipe)))
            {
                try
                {
                    await pipe.ReadAsync(probe, 0, 1, cts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) { }
                catch (IOException) { }
                catch (ObjectDisposedException) { }
            }
        }
    }

    private static bool TryGetProcessCreationTime(uint pid, out long creationTime)
    {
        creationTime = 0;
        IntPtr proc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        if (proc == IntPtr.Zero) return false;
        try {
            long exit, kernel, user;
            return GetProcessTimes(proc, out creationTime, out exit, out kernel, out user) && creationTime != 0;
        } finally { CloseHandle(proc); }
    }

    private static bool IsSameInstallHost(string peerImage, string ownImage)
    {
        if (String.Equals(peerImage, ownImage, StringComparison.OrdinalIgnoreCase)) return true;
        if (String.IsNullOrEmpty(peerImage) || String.IsNullOrEmpty(ownImage)) return false;
        string peerDir = Path.GetDirectoryName(Path.GetFullPath(peerImage));
        string ownDir = Path.GetDirectoryName(Path.GetFullPath(ownImage));
        if (!String.Equals(peerDir, ownDir, StringComparison.OrdinalIgnoreCase)) return false;
        return Regex.IsMatch(Path.GetFileName(peerImage), @"^ProjectFolderHost(?:-[0-9a-f]{12}-[0-9a-f]{12})?\.exe$", RegexOptions.IgnoreCase);
    }

    internal static void VerifyExecutor(NamedPipeClientStream pipe, string expectedImage = null, uint? expectedPid = null)
    {
        uint pid;
        if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid)) throw new IOException("执行服务身份不可用");
        if (expectedPid.HasValue && pid != expectedPid.Value)
            throw new IOException("执行服务进程与认证回执不符");
        string cacheKey = pid.ToString(System.Globalization.CultureInfo.InvariantCulture) + "|" + (expectedImage ?? "");
        long creationTime;
        bool hasCreation = TryGetProcessCreationTime(pid, out creationTime);
        long cachedCreation;
        if (hasCreation && VerifiedPeers.TryGetValue(cacheKey, out cachedCreation) && cachedCreation == creationTime)
            return;
        using (var peer = Process.GetProcessById(checked((int)pid)))
        using (var own = Process.GetCurrentProcess()) {
            string peerImage = peer.MainModule.FileName;
            bool imageOk = expectedImage != null
                ? String.Equals(peerImage, expectedImage, StringComparison.OrdinalIgnoreCase)
                : IsSameInstallHost(peerImage, own.MainModule.FileName);
            if (peer.SessionId != own.SessionId || !imageOk)
                throw new IOException("执行服务与当前安装或会话不符");
            IntPtr token;
            if (!OpenProcessToken(peer.Handle, 8, out token)) throw new IOException("无法核对执行账户");
            try {
                using (var identity = new WindowsIdentity(token))
                using (var current = WindowsIdentity.GetCurrent())
                    if (!identity.User.Equals(current.User)) throw new IOException("执行账户不同");
            } finally { CloseHandle(token); }
        }
        if (hasCreation) {
            if (VerifiedPeers.Count > 64) VerifiedPeers.Clear();
            VerifiedPeers[cacheKey] = creationTime;
        }
    }

    internal static NamedPipeClientStream ConnectEventsPipe(int timeoutMs = 1500)
    {
        string nodeFile = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "project-node.txt");
        string expectedNode = Path.GetFullPath(File.ReadAllText(nodeFile, Utf8).Trim().TrimStart('\uFEFF'));
        var pipe = new NamedPipeClientStream(".", EventsPipeName(), PipeDirection.InOut, PipeOptions.Asynchronous,
                                             TokenImpersonationLevel.Identification);
        try {
            pipe.Connect(timeoutMs);
            VerifyExecutor(pipe, expectedNode);
            return pipe;
        } catch {
            pipe.Dispose();
            throw;
        }
    }

    internal static Task<string> ReadPipeFrameAsync(PipeStream pipe, int limit, CancellationToken ct)
    {
        return ReadFrameAsync(pipe, limit, ct);
    }

    internal static Task WritePipeFrameAsync(PipeStream pipe, string text, int limit, CancellationToken ct)
    {
        return WriteFrameAsync(pipe, text, limit, ct);
    }

    internal static async Task<string> ApprovedPtyRequestAsync(string owner, string ticket, CancellationToken ct = default(CancellationToken))
    {
        var node = Path.GetFullPath(File.ReadAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "project-node.txt"), Utf8).Trim());
        using (var pipe = await ConnectPipeAsync("GeminiOfficePty-" + owner, 1500, ct).ConfigureAwait(false))
        {
            VerifyExecutor(pipe, node);
            using (var writeCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                writeCts.CancelAfter(PipeWriteTimeoutMs);
                await WriteFrameAsync(pipe, ticket, 512, writeCts.Token).ConfigureAwait(false);
            }
            using (var readCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
            {
                readCts.CancelAfter(ReplyTimeoutMs);
                try
                {
                    return await ReadFrameAsync(pipe, 4 * 1024 * 1024, readCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    if (!ct.IsCancellationRequested) throw new TimeoutException("原终端恢复结果待核对");
                    throw;
                }
            }
        }
    }

    internal static string ApprovedPtyRequest(string owner, string ticket)
    {
        return ApprovedPtyRequestAsync(owner, ticket).GetAwaiter().GetResult();
    }

    public static void ExecutorRequest(BinaryReader input, bool workPages = false)
    {
        var output = new BinaryWriter(Console.OpenStandardOutput(), Utf8);
        Send(output, ExecutorRequest(Frame(input, RequestLimit), workPages), ExecutorLimit);
    }

    private static bool OwnerRunning(string pipeName)
    {
        Mutex existing;
        if (!Mutex.TryOpenExisting(@"Local\" + pipeName + "-Owner", out existing)) return false;
        existing.Dispose();
        return true;
    }

    internal static bool EnsureExecutorOwner(Action launch, int timeoutMs)
    {
        string name = Name(true, false);
        var clock = Stopwatch.StartNew();
        // This mutex spans native hosts and browser profiles in the same install.
        // Release it once the transport owns its mutex, before sending any work.
        using (var starting = new Mutex(false, @"Local\" + name + "-Starting")) {
            bool acquired = false;
            try {
                while (clock.ElapsedMilliseconds < timeoutMs) {
                    if (OwnerRunning(name)) return true;
                    if (!acquired) {
                        try { acquired = starting.WaitOne(0); }
                        catch (AbandonedMutexException) { acquired = true; }
                        if (acquired && !OwnerRunning(name)) launch();
                    }
                    Thread.Sleep(75);
                }
                return OwnerRunning(name);
            } finally {
                if (acquired) starting.ReleaseMutex();
            }
        }
    }

    internal static bool TryExtractRequestId(string json, out string reqId)
    {
        reqId = null;
        if (String.IsNullOrEmpty(json)) return false;
        string raw;
        if (TryRawMember(json, "req_id", out raw) && TryUnquoteJsonString(raw, out reqId) && !String.IsNullOrEmpty(reqId))
            return true;
        if (TryRawMember(json, "id", out raw) && TryUnquoteJsonString(raw, out reqId) && !String.IsNullOrEmpty(reqId))
            return true;
        return false;
    }

    internal static bool TryParsePositiveIntMs(string rawJsonValue, out int ms)
    {
        ms = 0;
        if (String.IsNullOrWhiteSpace(rawJsonValue)) return false;
        string trimmed = rawJsonValue.Trim();
        if (trimmed == "null" || trimmed[0] == '"' || trimmed[0] == '{' || trimmed[0] == '[') return false;
        double parsed;
        if (!Double.TryParse(trimmed, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out parsed))
            return false;
        if (Double.IsNaN(parsed) || Double.IsInfinity(parsed) || parsed <= 0) return false;
        if (parsed > MaxDeadlineExtendMs) parsed = MaxDeadlineExtendMs;
        ms = (int)Math.Round(parsed);
        return ms > 0;
    }

    private sealed class FallbackReadDeadline
    {
        private readonly object sync = new object();
        private readonly CancellationTokenSource readCts;
        private readonly Action<int> forwardGrant;
        private long deadlineAtMs;
        private int totalExtendedMs;
        private bool closed;

        public FallbackReadDeadline(CancellationTokenSource readCts, long initialDeadlineAtMs, Action<int> forwardGrant = null)
        {
            this.readCts = readCts;
            this.deadlineAtMs = initialDeadlineAtMs;
            this.forwardGrant = forwardGrant;
        }

        public bool TryExtend(int extendMs)
        {
            if (extendMs <= 0) return false;
            lock (sync)
            {
                if (closed || readCts.IsCancellationRequested) return false;
                int remainingAllowance = MaxDeadlineExtendMs - totalExtendedMs;
                if (remainingAllowance <= 0) return false;
                int applied = Math.Min(extendMs, remainingAllowance);
                long now = CurrentUnixTimeMilliseconds();
                if (now >= deadlineAtMs) return false;
                long nextDeadline = deadlineAtMs + applied;
                long newRemaining = nextDeadline - now;
                if (newRemaining <= 0) return false;
                if (newRemaining > int.MaxValue) newRemaining = int.MaxValue;
                try
                {
                    readCts.CancelAfter((int)newRemaining);
                }
                catch
                {
                    return false;
                }
                deadlineAtMs = nextDeadline;
                totalExtendedMs += applied;
                if (forwardGrant != null) forwardGrant(applied);
                return true;
            }
        }

        public void Close()
        {
            lock (sync) { closed = true; }
        }
    }

    private static readonly ConcurrentDictionary<string, FallbackReadDeadline> ActiveFallbackReads =
        new ConcurrentDictionary<string, FallbackReadDeadline>(StringComparer.Ordinal);

    private static async Task WriteDeadlineGrantAsync(Task previousWrite, PipeStream pipe, string requestId,
                                                      int extendMs, CancellationToken token)
    {
        await previousWrite.ConfigureAwait(false);
        string grant = new JavaScriptSerializer().Serialize(new { @event = "rpc_deadline_extend", req_id = requestId, extend_ms = extendMs });
        await WriteFrameAsync(pipe, grant, 4096, token).ConfigureAwait(false);
    }

    public static async Task<string> ExecutorRequestAsync(string request, bool workPages = false, CancellationToken ct = default(CancellationToken))
    {
        if (Utf8.GetByteCount(request) > RequestLimit)
            return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "refused", reason = "执行请求超过传输容量，尚未派发" });
        // Always route over the Windows PipeSecurity ACL-protected executor transport pipe
        // (never weakening ACL / peer-SID verification via unauthenticated Node mux pipes).
        var pipeName = Name(true, workPages);
        // The owner creates its mutex before the first listener. A concurrent
        // startup can still win the next retry; no request has been sent here.
        if (!OwnerRunning(pipeName))
            return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "no_owner", reason = "执行器尚未启动，尚未派发" });
        string fallbackReqId;
        bool hasFallbackReqId = TryExtractRequestId(request, out fallbackReqId);
        bool sent = false;
        Exception lastError = null;
        for (int attempt = 0; attempt < 3; attempt++) {
            bool shouldRetryDelay = false;
            try {
                using (var pipe = await ConnectPipeAsync(pipeName, attempt == 0 ? 750 : 1200, ct).ConfigureAwait(false)) {
                    VerifyExecutor(pipe);
                    using (var readCts = CancellationTokenSource.CreateLinkedTokenSource(ct)) {
                        int clientReadTimeoutMs = ResolveClientReadTimeoutMs(request);
                        readCts.CancelAfter(clientReadTimeoutMs);
                        FallbackReadDeadline tracker = null;
                        var requestWritten = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                        if (hasFallbackReqId) {
                            Task writeTail = requestWritten.Task;
                            tracker = new FallbackReadDeadline(readCts, CurrentUnixTimeMilliseconds() + clientReadTimeoutMs, applied => {
                                // Forward only the accepted grant over this request's existing verified duplex pipe.
                                writeTail = WriteDeadlineGrantAsync(writeTail, pipe, fallbackReqId, applied, readCts.Token);
                                ObserveTask(writeTail);
                            });
                            if (!ActiveFallbackReads.TryAdd(fallbackReqId, tracker))
                                return "{\"transport_error\":\"refused\",\"reason\":\"duplicate_request_id\"}";
                        }
                        try {
                            using (var writeCts = CancellationTokenSource.CreateLinkedTokenSource(ct)) {
                                writeCts.CancelAfter(PipeWriteTimeoutMs);
                                sent = true;
                                await WriteFrameAsync(pipe, request, RequestLimit, writeCts.Token).ConfigureAwait(false);
                            }
                            requestWritten.TrySetResult(true);
                            return await ReadFrameAsync(pipe, ExecutorLimit, readCts.Token).ConfigureAwait(false);
                        } catch (OperationCanceledException) {
                            if (!ct.IsCancellationRequested) throw new TimeoutException("执行服务响应超时");
                            throw;
                        } finally {
                            requestWritten.TrySetCanceled();
                            if (tracker != null) {
                                tracker.Close();
                                FallbackReadDeadline removed;
                                ActiveFallbackReads.TryRemove(fallbackReqId, out removed);
                            }
                            readCts.Cancel();
                        }
                    }
                }
            } catch (Exception ex) {
                lastError = ex;
                if (!sent && ex is TimeoutException && !ct.IsCancellationRequested && OwnerRunning(pipeName) && attempt < 2) {
                    shouldRetryDelay = true;
                } else {
                    break;
                }
            }
            if (shouldRetryDelay) {
                try { await Task.Delay(120 * (attempt + 1), ct).ConfigureAwait(false); }
                catch (OperationCanceledException ex) { lastError = ex; break; }
            }
        }
        string state = !sent && lastError is TimeoutException
            ? (OwnerRunning(pipeName) ? "busy" : "no_owner")
            : sent ? "uncertain" : "refused";
        return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = state, reason = lastError != null ? lastError.Message : "pipe_error" });
    }

    public static string ExecutorRequest(string request, bool workPages = false)
    {
        return ExecutorRequestAsync(request, workPages).GetAwaiter().GetResult();
    }

    internal sealed class MuxBootstrapInfo
    {
        public string PipeName;
        public string Token;
        public uint? ServerPid;
        public bool NoOwner;
    }

    internal sealed class ExecutorMuxClient : IDisposable
    {
        private sealed class PendingCall
        {
            public readonly long Generation;
            public readonly TaskCompletionSource<string> Tcs = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            public volatile bool Sent;
            private readonly object deadlineLock = new object();
            private long deadlineAtMs;
            private int totalExtendedMs;
            private CancellationTokenSource activeDelayCts;

            public PendingCall(long generation, long initialDeadlineAtMs)
            {
                this.Generation = generation;
                this.deadlineAtMs = initialDeadlineAtMs;
            }

            public void EnsureMinimumReadWindow(int readTimeoutMs)
            {
                if (readTimeoutMs <= 0) return;
                lock (deadlineLock)
                {
                    long minDeadline = CurrentUnixTimeMilliseconds() + (long)readTimeoutMs + (long)totalExtendedMs;
                    if (minDeadline > deadlineAtMs) deadlineAtMs = minDeadline;
                }
            }

            public long GetDeadlineAtMs()
            {
                lock (deadlineLock) { return deadlineAtMs; }
            }

            public int GetTotalExtendedMs()
            {
                lock (deadlineLock) { return totalExtendedMs; }
            }

            public void SetActiveDelayCts(CancellationTokenSource cts)
            {
                lock (deadlineLock) { activeDelayCts = cts; }
            }

            public bool TryExtendDeadline(int extendMs)
            {
                if (extendMs <= 0) return false;
                CancellationTokenSource wakeCts = null;
                lock (deadlineLock)
                {
                    int remainingAllowance = MaxDeadlineExtendMs - totalExtendedMs;
                    if (remainingAllowance <= 0) return false;
                    int applied = Math.Min(extendMs, remainingAllowance);
                    long now = CurrentUnixTimeMilliseconds();
                    long baseMs = Math.Max(deadlineAtMs, now);
                    deadlineAtMs = baseMs + applied;
                    totalExtendedMs += applied;
                    wakeCts = activeDelayCts;
                }
                if (wakeCts != null)
                {
                    try { wakeCts.Cancel(); } catch { }
                }
                return true;
            }
        }

        private sealed class ConnHandle
        {
            public NamedPipeClientStream Pipe;
            public long Generation;
            public bool NoOwner;
            public CancellationToken ConnToken;
        }

        private sealed class QueuedWrite
        {
            public const int StateQueued = 0;
            public const int StateWriting = 1;
            public const int StateCancelled = 2;
            public const int StateWritten = 3;

            public readonly NamedPipeClientStream Pipe;
            public readonly long Generation;
            public readonly string Frame;
            public readonly int Limit;
            public readonly bool PriorityControl;
            public readonly Action OnWritten;
            public readonly CancellationToken Token;
            public readonly CancellationToken ConnToken;
            public readonly TaskCompletionSource<bool> Tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            public int State;
            public volatile bool Started;
            public volatile bool Written;
            public volatile Action OnLateWriteCompleted;

            public QueuedWrite(NamedPipeClientStream pipe, long generation, string frame, int limit, bool priorityControl, Action onWritten, CancellationToken token, CancellationToken connToken = default(CancellationToken))
            {
                this.Pipe = pipe;
                this.Generation = generation;
                this.Frame = frame;
                this.Limit = limit;
                this.PriorityControl = priorityControl;
                this.OnWritten = onWritten;
                this.Token = token;
                this.ConnToken = connToken;
            }

            public bool TryBeginWrite()
            {
                return Interlocked.CompareExchange(ref State, StateWriting, StateQueued) == StateQueued;
            }

            public bool TryCancelBeforeStart()
            {
                return Interlocked.CompareExchange(ref State, StateCancelled, StateQueued) == StateQueued;
            }
        }

        private readonly bool workPages;
        private readonly Func<CancellationToken, Task<MuxBootstrapInfo>> bootstrapAsync;
        private readonly Func<string, CancellationToken, Task<string>> fallbackAsync;
        private readonly Func<string> resolveExpectedImage;
        private readonly Func<bool> isOwnerRunning;
        private readonly int connectTimeoutMs;
        private readonly int handshakeTimeoutMs;
        private readonly int handshakeCooldownMs;
        private readonly int writeTimeoutMs;
        private readonly int hardWriteTimeoutMs;

        private readonly SemaphoreSlim connectGate = new SemaphoreSlim(1, 1);
        private readonly object writeQueueLock = new object();
        private readonly Queue<QueuedWrite> controlWriteQueue = new Queue<QueuedWrite>();
        private readonly Queue<QueuedWrite> dataWriteQueue = new Queue<QueuedWrite>();
        private bool writePumpRunning;
        private readonly ConcurrentDictionary<string, PendingCall> pending = new ConcurrentDictionary<string, PendingCall>(StringComparer.Ordinal);
        private readonly object stateLock = new object();

        private NamedPipeClientStream activePipe;
        private CancellationTokenSource activeConnCts;
        private long activeGeneration;
        private long cooldownUntilMs;
        private int disposed;

        public ExecutorMuxClient(
            bool workPages = false,
            Func<CancellationToken, Task<MuxBootstrapInfo>> bootstrapAsync = null,
            Func<string, CancellationToken, Task<string>> fallbackAsync = null,
            Func<string> resolveExpectedImage = null,
            int connectTimeoutMs = 600,
            int handshakeTimeoutMs = 2500,
            int handshakeCooldownMs = 2000,
            Func<bool> isOwnerRunning = null,
            int writeTimeoutMs = PipeWriteTimeoutMs,
            int hardWriteTimeoutMs = 0)
        {
            this.workPages = workPages;
            this.bootstrapAsync = bootstrapAsync;
            this.fallbackAsync = fallbackAsync;
            this.resolveExpectedImage = resolveExpectedImage;
            this.isOwnerRunning = isOwnerRunning;
            this.connectTimeoutMs = connectTimeoutMs;
            this.handshakeTimeoutMs = handshakeTimeoutMs;
            this.handshakeCooldownMs = handshakeCooldownMs;
            this.writeTimeoutMs = writeTimeoutMs > 0 ? writeTimeoutMs : PipeWriteTimeoutMs;
            this.hardWriteTimeoutMs = hardWriteTimeoutMs > 0 ? hardWriteTimeoutMs : Math.Max(this.writeTimeoutMs * 4, 20000);
        }

        public bool IsConnected
        {
            get
            {
                lock (stateLock)
                {
                    return activePipe != null && activePipe.IsConnected;
                }
            }
        }

        internal long ActiveGeneration
        {
            get
            {
                lock (stateLock)
                {
                    return activeGeneration;
                }
            }
        }

        public int InFlightCount
        {
            get { return pending.Count; }
        }

        public bool ExtendCallDeadline(string reqId, int extendMs)
        {
            if (String.IsNullOrEmpty(reqId) || extendMs <= 0) return false;
            PendingCall call;
            if (!pending.TryGetValue(reqId, out call) || call == null) return false;
            return call.TryExtendDeadline(extendMs);
        }

        internal bool TryGetCallDeadlineInfo(string reqId, out long deadlineAtMs, out int totalExtendedMs)
        {
            deadlineAtMs = 0;
            totalExtendedMs = 0;
            if (String.IsNullOrEmpty(reqId)) return false;
            PendingCall call;
            if (!pending.TryGetValue(reqId, out call) || call == null) return false;
            deadlineAtMs = call.GetDeadlineAtMs();
            totalExtendedMs = call.GetTotalExtendedMs();
            return true;
        }

        public void ResetCooldown()
        {
            Interlocked.Exchange(ref cooldownUntilMs, 0);
        }

        private static bool TryExtractRequestId(string json, out string reqId)
        {
            return BrowserPipe.TryExtractRequestId(json, out reqId);
        }

        private static bool IsSafeToken(string token)
        {
            if (String.IsNullOrEmpty(token) || token.Length > 256) return false;
            for (int i = 0; i < token.Length; i++)
            {
                char c = token[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '-' || c == '_'))
                    return false;
            }
            return true;
        }

        private static bool IsSafePipeName(string pipeName)
        {
            if (String.IsNullOrEmpty(pipeName) || pipeName.Length > 180) return false;
            return pipeName.IndexOf('\\') < 0 && pipeName.IndexOf('/') < 0;
        }

        private async Task<MuxBootstrapInfo> DefaultBootstrapAsync(CancellationToken ct)
        {
            string aclPipe = Name(true, workPages);
            if (!OwnerRunning(aclPipe))
                return new MuxBootstrapInfo { NoOwner = true };
            string authId = Guid.NewGuid().ToString("D");
            string authReq = "{\"id\":\"" + authId + "\",\"req_id\":\"" + authId + "\",\"method\":\"mux_auth\",\"timeout_ms\":5000,\"args\":{}}";
            string wire = await ExecutorRequestAsync(authReq, workPages, ct).ConfigureAwait(false);
            if (!IsValidJson(wire)) return null;
            string rawErr;
            if (TryRawMember(wire, "transport_error", out rawErr))
            {
                string errCode;
                if (TryUnquoteJsonString(rawErr, out errCode) && String.Equals(errCode, "no_owner", StringComparison.Ordinal))
                    return new MuxBootstrapInfo { NoOwner = true };
                return null;
            }
            string rawResult;
            if (!TryRawMember(wire, "result", out rawResult)) return null;
            string rawOk, rawPipe, rawToken, pipeName, token;
            if (!TryRawMember(rawResult, "ok", out rawOk) || !String.Equals(rawOk, "true", StringComparison.Ordinal))
                return null;
            if (!TryRawMember(rawResult, "mux_pipe", out rawPipe) || !TryUnquoteJsonString(rawPipe, out pipeName) || !IsSafePipeName(pipeName))
                return null;
            if (!TryRawMember(rawResult, "mux_token", out rawToken) || !TryUnquoteJsonString(rawToken, out token) || !IsSafeToken(token))
                return null;
            uint? serverPid = null;
            string rawPid;
            uint parsedPid;
            if (TryRawMember(rawResult, "pid", out rawPid) &&
                UInt32.TryParse(rawPid.Trim(), System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out parsedPid) &&
                parsedPid > 0)
            {
                serverPid = parsedPid;
            }
            return new MuxBootstrapInfo { PipeName = pipeName, Token = token, ServerPid = serverPid };
        }

        internal static bool IsControlPlaneOp(string request)
        {
            if (String.IsNullOrEmpty(request)) return false;
            string rawMethod, method;
            if (!TryRawMember(request, "method", out rawMethod) ||
                !TryUnquoteJsonString(rawMethod, out method) ||
                String.IsNullOrEmpty(method))
            {
                return false;
            }
            switch (method)
            {
                case "cancel_rpc":
                case "cua_hud":
                case "heartbeat":
                case "health":
                case "ping":
                case "run_journal":
                case "control":
                case "watch_status":
                case "watch_cancel":
                case "watch_list":
                case "watch_extend":
                case "turn_telemetry":
                case "soft_stop_run":
                case "repair_policy":
                case "set_policy_v2":
                case "get_policy_v2":
                case "native_catalog":
                case "native_subscribe":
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

        internal static bool IsReplayableOp(string request)
        {
            if (String.IsNullOrEmpty(request)) return false;
            string rawMethod, method;
            if (!TryRawMember(request, "method", out rawMethod) ||
                !TryUnquoteJsonString(rawMethod, out method) ||
                String.IsNullOrEmpty(method))
            {
                return false;
            }
            switch (method)
            {
                case "ping":
                case "health":
                case "heartbeat":
                case "mux_auth":
                case "native_catalog":
                case "native_chunk":
                case "native_archive_receipt":
                case "native_subscribe":
                case "watch_status":
                case "watch_list":
                case "capsule_load":
                case "cua_hud":
                case "swarm_status":
                case "swarm_read":
                case "swarm_list":
                case "swarm_heartbeat":
                case "swarm_get_overview":
                    return true;
                case "execute_wave":
                {
                    string rawArgs, rawReadsOnly;
                    if (TryRawMember(request, "args", out rawArgs) &&
                        TryRawMember(rawArgs, "reads_only", out rawReadsOnly) &&
                        String.Equals(rawReadsOnly.Trim(), "true", StringComparison.Ordinal))
                    {
                        return true;
                    }
                    if (TryRawMember(request, "reads_only", out rawReadsOnly) &&
                        String.Equals(rawReadsOnly.Trim(), "true", StringComparison.Ordinal))
                    {
                        return true;
                    }
                    return false;
                }
                case "workspace_registry":
                {
                    string rawArgs, rawAction, action;
                    if (TryRawMember(request, "args", out rawArgs) &&
                        TryRawMember(rawArgs, "action", out rawAction) &&
                        TryUnquoteJsonString(rawAction, out action))
                    {
                        return action == "get" || action == "search_capsules";
                    }
                    return false;
                }
                case "run_journal":
                {
                    string rawArgs, rawAction, action;
                    if (TryRawMember(request, "args", out rawArgs) &&
                        TryRawMember(rawArgs, "action", out rawAction) &&
                        TryUnquoteJsonString(rawAction, out action))
                    {
                        return action == "get" || action == "list_active" || action == "get_part" ||
                               action == "get_image" || action == "capsule_load";
                    }
                    return false;
                }
                default:
                    return false;
            }
        }

        private Task<string> InvokeFallbackAsync(string request, CancellationToken ct)
        {
            if (fallbackAsync != null) return fallbackAsync(request, ct);
            return ExecutorRequestAsync(request, workPages, ct);
        }

        private void ArmCooldown()
        {
            if (handshakeCooldownMs > 0)
                Interlocked.Exchange(ref cooldownUntilMs, CurrentUnixTimeMilliseconds() + handshakeCooldownMs);
        }

        private async Task<ConnHandle> EnsureConnectedAsync(CancellationToken ct)
        {
            if (Volatile.Read(ref disposed) != 0) return new ConnHandle();
            lock (stateLock)
            {
                if (activePipe != null && activePipe.IsConnected)
                    return new ConnHandle { Pipe = activePipe, Generation = activeGeneration, ConnToken = activeConnCts != null ? activeConnCts.Token : CancellationToken.None };
            }
            long until = Interlocked.Read(ref cooldownUntilMs);
            if (until > 0 && CurrentUnixTimeMilliseconds() < until)
                return new ConnHandle();

            await connectGate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (Volatile.Read(ref disposed) != 0) return new ConnHandle();
                lock (stateLock)
                {
                    if (activePipe != null && activePipe.IsConnected)
                        return new ConnHandle { Pipe = activePipe, Generation = activeGeneration, ConnToken = activeConnCts != null ? activeConnCts.Token : CancellationToken.None };
                }
                until = Interlocked.Read(ref cooldownUntilMs);
                if (until > 0 && CurrentUnixTimeMilliseconds() < until)
                    return new ConnHandle();

                MuxBootstrapInfo info = null;
                try
                {
                    info = bootstrapAsync != null
                        ? await bootstrapAsync(ct).ConfigureAwait(false)
                        : await DefaultBootstrapAsync(ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    if (ct.IsCancellationRequested) throw;
                    ArmCooldown();
                    return new ConnHandle();
                }
                catch
                {
                    ArmCooldown();
                    return new ConnHandle();
                }

                if (info != null && info.NoOwner)
                    return new ConnHandle { NoOwner = true };
                if (info == null || !IsSafePipeName(info.PipeName) || !IsSafeToken(info.Token))
                {
                    ArmCooldown();
                    return new ConnHandle();
                }

                string expectedImage = resolveExpectedImage != null ? resolveExpectedImage() : ResolveExpectedNodeImage();
                if (String.IsNullOrWhiteSpace(expectedImage) || !File.Exists(expectedImage))
                {
                    ArmCooldown();
                    return new ConnHandle();
                }

                NamedPipeClientStream pipe = null;
                try
                {
                    pipe = await ConnectPipeAsync(info.PipeName, connectTimeoutMs, ct).ConfigureAwait(false);
                    // Contract 4: verify server Windows session, current user SID, exact install node image, and authenticated PID.
                    VerifyExecutor(pipe, expectedImage, info.ServerPid);

                    string hsId = Guid.NewGuid().ToString("D");
                    string hsFrame = "{\"op\":\"mux_hello\",\"method\":\"mux_hello\",\"id\":\"" + hsId +
                        "\",\"req_id\":\"" + hsId + "\",\"token\":\"" + info.Token +
                        "\",\"pid\":" + Process.GetCurrentProcess().Id.ToString(System.Globalization.CultureInfo.InvariantCulture) +
                        ",\"version\":1}";
                    using (var hsCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                    {
                        hsCts.CancelAfter(handshakeTimeoutMs);
                        await WriteFrameAsync(pipe, hsFrame, 4096, hsCts.Token).ConfigureAwait(false);
                        string hsReply = await ReadFrameAsync(pipe, 4096, hsCts.Token).ConfigureAwait(false);
                        string rawOk, rawHello;
                        if (!IsValidJson(hsReply) ||
                            !TryRawMember(hsReply, "ok", out rawOk) || !String.Equals(rawOk, "true", StringComparison.Ordinal) ||
                            !TryRawMember(hsReply, "mux_hello", out rawHello) || !String.Equals(rawHello, "true", StringComparison.Ordinal))
                        {
                            throw new IOException("mux_handshake_rejected");
                        }
                    }

                    long gen;
                    CancellationTokenSource connCts = new CancellationTokenSource();
                    lock (stateLock)
                    {
                        if (Volatile.Read(ref disposed) != 0)
                        {
                            connCts.Dispose();
                            pipe.Dispose();
                            return new ConnHandle();
                        }
                        activePipe = pipe;
                        activeConnCts = connCts;
                        gen = ++activeGeneration;
                    }
                    Interlocked.Exchange(ref cooldownUntilMs, 0);
                    Task readTask = ReadLoopAsync(pipe, gen, connCts.Token);
                    ObserveTask(readTask);
                    return new ConnHandle { Pipe = pipe, Generation = gen, ConnToken = connCts.Token };
                }
                catch (OperationCanceledException)
                {
                    if (pipe != null) { try { pipe.Dispose(); } catch { } }
                    if (ct.IsCancellationRequested) throw;
                    ArmCooldown();
                    return new ConnHandle();
                }
                catch
                {
                    if (pipe != null) { try { pipe.Dispose(); } catch { } }
                    ArmCooldown();
                    return new ConnHandle();
                }
            }
            finally
            {
                try { connectGate.Release(); } catch { }
            }
        }

        private async Task ReadLoopAsync(NamedPipeClientStream pipe, long generation, CancellationToken connCt)
        {
            try
            {
                while (!connCt.IsCancellationRequested && pipe.IsConnected)
                {
                    string frame = await ReadFrameAsync(pipe, ExecutorLimit, connCt).ConfigureAwait(false);
                    if (!IsValidJson(frame))
                        throw new InvalidDataException("Invalid JSON mux frame");
                    string rawEv, evName;
                    if (TryRawMember(frame, "event", out rawEv) &&
                        TryUnquoteJsonString(rawEv, out evName))
                    {
                        if (String.Equals(evName, "rpc_deadline_extend", StringComparison.Ordinal))
                        {
                            string extReqId;
                            int extMs;
                            if (TryParseDeadlineExtendFrame(frame, out extReqId, out extMs))
                                ExtendCallDeadline(extReqId, extMs);
                        }
                        continue;
                    }
                    string reqId;
                    PendingCall call;
                    if (TryExtractRequestId(frame, out reqId) && pending.TryRemove(reqId, out call))
                    {
                        call.Tcs.TrySetResult(frame);
                    }
                }
            }
            catch (OperationCanceledException) { }
            catch (EndOfStreamException) { }
            catch (IOException) { }
            catch (InvalidDataException) { }
            catch (ObjectDisposedException) { }
            finally
            {
                TeardownConnection(generation, "mux_pipe_dropped");
            }
        }

        private void DrainQueuedWritesForGeneration(long expectedGeneration, string reason)
        {
            var dropped = new List<QueuedWrite>();
            lock (writeQueueLock)
            {
                Action<Queue<QueuedWrite>> filterQueue = delegate(Queue<QueuedWrite> q)
                {
                    int n = q.Count;
                    for (int i = 0; i < n; i++)
                    {
                        QueuedWrite item = q.Dequeue();
                        if (item.Generation == expectedGeneration) dropped.Add(item);
                        else q.Enqueue(item);
                    }
                };
                filterQueue(controlWriteQueue);
                filterQueue(dataWriteQueue);
            }
            for (int i = 0; i < dropped.Count; i++)
            {
                dropped[i].Tcs.TrySetException(new IOException(reason));
            }
        }

        private Task EnqueueWriteAsync(QueuedWrite item)
        {
            bool startPump = false;
            lock (writeQueueLock)
            {
                if (item.PriorityControl) controlWriteQueue.Enqueue(item);
                else dataWriteQueue.Enqueue(item);
                if (!writePumpRunning)
                {
                    writePumpRunning = true;
                    startPump = true;
                }
            }
            if (startPump)
            {
                Task pumpTask = RunWritePumpAsync();
                ObserveTask(pumpTask);
            }
            return item.Tcs.Task;
        }

        private async Task RunWritePumpAsync()
        {
            while (true)
            {
                QueuedWrite item = null;
                lock (writeQueueLock)
                {
                    // B-10: Always prioritize control-plane writes (cancel_rpc, cua_hud, heartbeat, health)
                    // strictly ahead of queued data frames.
                    if (controlWriteQueue.Count > 0) item = controlWriteQueue.Dequeue();
                    else if (dataWriteQueue.Count > 0) item = dataWriteQueue.Dequeue();
                    else
                    {
                        writePumpRunning = false;
                        return;
                    }
                }
                if (item.Token.IsCancellationRequested || !item.TryBeginWrite())
                {
                    item.Tcs.TrySetCanceled();
                    continue;
                }
                bool connected;
                CancellationToken connCt = item.ConnToken;
                lock (stateLock)
                {
                    connected = activeGeneration == item.Generation && activePipe == item.Pipe && item.Pipe != null && item.Pipe.IsConnected;
                    if (connected && !connCt.CanBeCanceled && activeConnCts != null)
                        connCt = activeConnCts.Token;
                }
                if (!connected)
                {
                    item.Tcs.TrySetException(new IOException("mux_pipe_not_connected"));
                    continue;
                }
                item.Started = true;
                try
                {
                    // Contract 4 & C.1 isolation: NEVER pass the per-request write timeout token to WriteFrameAsync
                    // on the shared mux pipe (which calls CancelIoEx on the shared handle and kills ReadLoopAsync +
                    // sibling concurrent windows). Write atomically under connection-level token + hard stall guard.
                    using (var pumpWriteCts = CancellationTokenSource.CreateLinkedTokenSource(connCt))
                    {
                        pumpWriteCts.CancelAfter(hardWriteTimeoutMs);
                        await WriteFrameAsync(item.Pipe, item.Frame, item.Limit, delegate {
                            item.Written = true;
                            Interlocked.Exchange(ref item.State, QueuedWrite.StateWritten);
                            if (item.OnWritten != null) item.OnWritten();
                        }, pumpWriteCts.Token).ConfigureAwait(false);
                    }
                    item.Tcs.TrySetResult(true);
                    if (item.Token.IsCancellationRequested)
                    {
                        Action lateCancel = item.OnLateWriteCompleted;
                        if (lateCancel != null)
                        {
                            try { lateCancel(); } catch { }
                        }
                    }
                }
                catch (InvalidDataException ex)
                {
                    // Frame exceeded limit before any bytes were written; fail ONLY this request.
                    item.Tcs.TrySetException(ex);
                }
                catch (OperationCanceledException)
                {
                    item.Tcs.TrySetCanceled();
                    // Only tear down if the connection itself did not initiate cancel (genuine kernel pipe stall).
                    if (!connCt.IsCancellationRequested)
                    {
                        TeardownConnection(item.Generation, "mux_pipe_hard_write_stall");
                    }
                }
                catch (Exception ex)
                {
                    item.Tcs.TrySetException(ex);
                    TeardownConnection(item.Generation, "mux_write_failed");
                }
            }
        }

        private void TeardownConnection(long expectedGeneration, string reason)
        {
            NamedPipeClientStream oldPipe = null;
            CancellationTokenSource oldCts = null;
            lock (stateLock)
            {
                if (activeGeneration != expectedGeneration) return;
                oldPipe = activePipe;
                oldCts = activeConnCts;
                activePipe = null;
                activeConnCts = null;
                activeGeneration++;
            }
            if (oldCts != null) { try { oldCts.Cancel(); } catch { } }
            if (oldPipe != null)
            {
                CancelPipeIo(oldPipe);
                try { oldPipe.Dispose(); } catch { }
            }
            if (oldCts != null) { try { oldCts.Dispose(); } catch { } }

            DrainQueuedWritesForGeneration(expectedGeneration, reason);

            foreach (var kv in pending)
            {
                if (kv.Value.Generation != expectedGeneration) continue;
                PendingCall removed;
                if (pending.TryRemove(kv.Key, out removed))
                {
                    removed.Tcs.TrySetException(new IOException(reason));
                }
            }
        }

        private async Task TrySendCancelAsync(NamedPipeClientStream pipe, long generation, string origReqId)
        {
            if (pipe == null || !pipe.IsConnected || String.IsNullOrEmpty(origReqId)) return;
            try
            {
                using (var cts = new CancellationTokenSource(500))
                {
                    string cid = Guid.NewGuid().ToString("D");
                    var q = new JavaScriptSerializer { MaxJsonLength = 4096 };
                    string cancelFrame = "{\"id\":" + q.Serialize(cid) + ",\"req_id\":" + q.Serialize(cid) +
                        ",\"method\":\"cancel_rpc\",\"timeout_ms\":5000,\"args\":{\"id\":" + q.Serialize(origReqId) + "}}";
                    var qw = new QueuedWrite(pipe, generation, cancelFrame, 4096, true, null, cts.Token);
                    await EnqueueWriteAsync(qw).ConfigureAwait(false);
                }
            }
            catch { }
        }

        public async Task<string> SendAsync(string request, CancellationToken ct = default(CancellationToken))
        {
            if (Utf8.GetByteCount(request) > RequestLimit)
                return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "refused", reason = "执行请求超过传输容量，尚未派发" });

            if (IsPipeMuxDisabled() || Volatile.Read(ref disposed) != 0)
                return await InvokeFallbackAsync(request, ct).ConfigureAwait(false);

            string reqId;
            if (!TryExtractRequestId(request, out reqId))
                return await InvokeFallbackAsync(request, ct).ConfigureAwait(false);

            ConnHandle conn = await EnsureConnectedAsync(ct).ConfigureAwait(false);
            if (conn.NoOwner)
                return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "no_owner", reason = "执行器尚未启动，尚未派发" });
            if (conn.Pipe == null)
                return await InvokeFallbackAsync(request, ct).ConfigureAwait(false);

            int clientReadTimeoutMs = ResolveClientReadTimeoutMs(request);
            var call = new PendingCall(conn.Generation, CurrentUnixTimeMilliseconds() + clientReadTimeoutMs);
            if (!pending.TryAdd(reqId, call))
                return await InvokeFallbackAsync(request, ct).ConfigureAwait(false);

            bool isControl = IsControlPlaneOp(request);
            bool writeFailed = false;
            bool preWriteIoFailed = false;
            bool writtenToPipe = false;
            string writeFailReason = "mux_write_failed";
            QueuedWrite qw = null;
            try
            {
                using (var writeCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    writeCts.CancelAfter(writeTimeoutMs);
                    qw = new QueuedWrite(conn.Pipe, conn.Generation, request, RequestLimit, isControl, delegate {
                        writtenToPipe = true;
                        call.Sent = true;
                    }, writeCts.Token, conn.ConnToken);
                    qw.OnLateWriteCompleted = delegate {
                        ObserveTask(TrySendCancelAsync(conn.Pipe, conn.Generation, reqId));
                    };
                    Task writeTask = EnqueueWriteAsync(qw);
                    using (writeCts.Token.Register(delegate { qw.Tcs.TrySetCanceled(); }))
                    {
                        await writeTask.ConfigureAwait(false);
                    }
                }
            }
            catch (OperationCanceledException)
            {
                PendingCall unused;
                pending.TryRemove(reqId, out unused);
                if (ct.IsCancellationRequested) throw;
                // Wave 4B isolation (Contract 4 & C.1):
                // 1) If cancelled before write started, zero bytes were sent (!call.Sent stays false -> safe fallback).
                // 2) If write already started, mark call.Sent=true (strict non-idempotent guard!) and fail ONLY this
                //    request WITHOUT tearing down the shared mux pipe for sibling concurrent windows!
                bool cancelledBeforeWrite = qw != null && qw.TryCancelBeforeStart();
                if (!cancelledBeforeWrite)
                {
                    call.Sent = true;
                    if (qw != null && qw.Written)
                    {
                        ObserveTask(TrySendCancelAsync(conn.Pipe, conn.Generation, reqId));
                    }
                }
                writeFailReason = "mux_write_timeout";
                writeFailed = true;
            }
            catch (Exception ex)
            {
                PendingCall unused;
                pending.TryRemove(reqId, out unused);
                if (!(ex is InvalidDataException) && (qw == null || qw.Started))
                {
                    TeardownConnection(conn.Generation, "mux_write_failed");
                }
                writeFailReason = "mux_write_failed";
                writeFailed = true;
                preWriteIoFailed = !writtenToPipe && (ex is IOException || ex is ObjectDisposedException);
            }

            if (writeFailed)
            {
                bool ownerAlive = isOwnerRunning != null ? isOwnerRunning() : OwnerRunning(Name(true, workPages));
                if (preWriteIoFailed && !ownerAlive)
                    return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "no_owner", reason = "mux_pipe_no_owner" });
                if (!call.Sent || IsReplayableOp(request))
                    return await InvokeFallbackAsync(request, ct).ConfigureAwait(false);
                return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "uncertain", reason = writeFailReason });
            }

            call.EnsureMinimumReadWindow(clientReadTimeoutMs);
            bool droppedMidCall = false;
            bool timedOut = false;
            while (true)
            {
                long remaining = call.GetDeadlineAtMs() - CurrentUnixTimeMilliseconds();
                if (remaining <= 0)
                {
                    timedOut = true;
                    break;
                }
                int sliceMs = remaining > int.MaxValue ? int.MaxValue : (int)remaining;
                using (var waitCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    call.SetActiveDelayCts(waitCts);
                    long recheck = call.GetDeadlineAtMs() - CurrentUnixTimeMilliseconds();
                    if (recheck > sliceMs)
                    {
                        call.SetActiveDelayCts(null);
                        continue;
                    }
                    Task delayTask = Task.Delay(sliceMs, waitCts.Token);
                    ObserveTask(delayTask);
                    Task winner = await Task.WhenAny(call.Tcs.Task, delayTask).ConfigureAwait(false);
                    call.SetActiveDelayCts(null);
                    if (winner == call.Tcs.Task)
                    {
                        try { waitCts.Cancel(); } catch { }
                        if (call.Tcs.Task.IsFaulted)
                        {
                            var _ = call.Tcs.Task.Exception;
                            droppedMidCall = true;
                        }
                        else
                        {
                            return call.Tcs.Task.Result;
                        }
                        break;
                    }
                    if (ct.IsCancellationRequested)
                    {
                        PendingCall unused;
                        pending.TryRemove(reqId, out unused);
                        throw new OperationCanceledException(ct);
                    }
                }
            }
            if (timedOut)
            {
                PendingCall unused;
                pending.TryRemove(reqId, out unused);
                ObserveTask(TrySendCancelAsync(conn.Pipe, conn.Generation, reqId));
                return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "uncertain", reason = "执行服务响应超时" });
            }

            if (droppedMidCall)
            {
                if (!call.Sent || IsReplayableOp(request))
                    return await InvokeFallbackAsync(request, ct).ConfigureAwait(false);
                return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "uncertain", reason = "mux_pipe_dropped" });
            }

            return new JavaScriptSerializer { MaxJsonLength = ExecutorLimit }.Serialize(new { transport_error = "uncertain", reason = "mux_pipe_dropped" });
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            long gen;
            lock (stateLock) { gen = activeGeneration; }
            TeardownConnection(gen, "mux_client_disposed");
            try { connectGate.Dispose(); } catch { }
        }
    }

    private static readonly object muxSingletonLock = new object();
    private static ExecutorMuxClient executorMuxClient;
    private static ExecutorMuxClient workPagesMuxClient;

    private static ExecutorMuxClient GetOrCreateMuxClient(bool workPages)
    {
        lock (muxSingletonLock)
        {
            if (workPages)
            {
                if (workPagesMuxClient == null) workPagesMuxClient = new ExecutorMuxClient(true);
                return workPagesMuxClient;
            }
            if (executorMuxClient == null) executorMuxClient = new ExecutorMuxClient(false);
            return executorMuxClient;
        }
    }

    internal static Task<string> ExecutorRequestWithMuxAsync(string request, bool workPages = false, CancellationToken ct = default(CancellationToken))
    {
        if (IsPipeMuxDisabled())
            return ExecutorRequestAsync(request, workPages, ct);
        return GetOrCreateMuxClient(workPages).SendAsync(request, ct);
    }

    internal static string ExecutorRequestWithMux(string request, bool workPages = false)
    {
        return ExecutorRequestWithMuxAsync(request, workPages).GetAwaiter().GetResult();
    }

    internal static bool TryParseDeadlineExtendFrame(string frameJson, out string reqId, out int extendMs)
    {
        reqId = null;
        extendMs = 0;
        if (String.IsNullOrEmpty(frameJson)) return false;
        string rawEv, evName;
        if (!TryRawMember(frameJson, "event", out rawEv) ||
            !TryUnquoteJsonString(rawEv, out evName) ||
            !String.Equals(evName, "rpc_deadline_extend", StringComparison.Ordinal))
        {
            return false;
        }
        string rawReqId;
        if (!TryRawMember(frameJson, "req_id", out rawReqId) ||
            !TryUnquoteJsonString(rawReqId, out reqId) ||
            String.IsNullOrEmpty(reqId))
        {
            reqId = null;
            return false;
        }
        string rawExtend;
        if (TryRawMember(frameJson, "extend_ms", out rawExtend) && TryParsePositiveIntMs(rawExtend, out extendMs))
            return true;
        string rawPaused;
        if (TryRawMember(frameJson, "paused_ms", out rawPaused) && TryParsePositiveIntMs(rawPaused, out extendMs))
            return true;
        extendMs = 45000;
        return true;
    }

    internal static bool ExtendInFlightDeadline(string reqId, int extendMs)
    {
        if (String.IsNullOrEmpty(reqId) || extendMs <= 0) return false;
        ExecutorMuxClient c1, c2;
        lock (muxSingletonLock)
        {
            c1 = executorMuxClient;
            c2 = workPagesMuxClient;
        }
        bool extended = false;
        if (c1 != null && c1.ExtendCallDeadline(reqId, extendMs)) extended = true;
        if (c2 != null && c2.ExtendCallDeadline(reqId, extendMs)) extended = true;
        FallbackReadDeadline fb;
        if (ActiveFallbackReads.TryGetValue(reqId, out fb) && fb != null && fb.TryExtend(extendMs))
            extended = true;
        return extended;
    }

    internal static void ResetMuxCooldown()
    {
        lock (muxSingletonLock)
        {
            if (executorMuxClient != null) executorMuxClient.ResetCooldown();
            if (workPagesMuxClient != null) workPagesMuxClient.ResetCooldown();
        }
    }

    internal static void CloseMuxClients()
    {
        ExecutorMuxClient c1, c2;
        lock (muxSingletonLock)
        {
            c1 = executorMuxClient; executorMuxClient = null;
            c2 = workPagesMuxClient; workPagesMuxClient = null;
        }
        if (c1 != null) { try { c1.Dispose(); } catch { } }
        if (c2 != null) { try { c2.Dispose(); } catch { } }
    }

    internal static Task RunCustomServerAsync(
        string pipeName,
        int maxInstances,
        int limit,
        Func<string, CancellationToken, Task<string>> handler,
        Action onReady,
        CancellationToken ct)
    {
        var acl = BuildPipeAcl();
        int preAccept = Math.Min(maxInstances >= 32 ? PreAcceptExecutorInstances : PreAcceptBrowserInstances, maxInstances);
        int announced = 0;
        var slots = new SemaphoreSlim(maxInstances, maxInstances);
        var acceptTasks = new Task[preAccept];
        for (int i = 0; i < preAccept; i++)
        {
            acceptTasks[i] = AcceptCustomLoopAsync(pipeName, acl, maxInstances, limit, slots, handler, onReady, () => Interlocked.Exchange(ref announced, 1) == 0, ct);
        }
        return Task.WhenAll(acceptTasks).ContinueWith(t =>
        {
            var _ = t.Exception;
            try { slots.Dispose(); } catch { }
        }, TaskContinuationOptions.ExecuteSynchronously);
    }

    private static async Task AcceptCustomLoopAsync(
        string pipeName,
        PipeSecurity acl,
        int maxInstances,
        int limit,
        SemaphoreSlim slots,
        Func<string, CancellationToken, Task<string>> handler,
        Action onReady,
        Func<bool> claimAnnounce,
        CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            bool acquiredSlot = false;
            try
            {
                await slots.WaitAsync(ct).ConfigureAwait(false);
                acquiredSlot = true;
            }
            catch (OperationCanceledException) { return; }
            catch (ObjectDisposedException) { return; }

            NamedPipeServerStream pipe = null;
            bool handedOff = false;
            bool retryDelay = false;
            try
            {
                pipe = new NamedPipeServerStream(pipeName, PipeDirection.InOut, maxInstances,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, acl);
                if (onReady != null && claimAnnounce())
                {
                    try { onReady(); } catch { }
                }
                using (ct.Register(() => CancelPipeIo(pipe)))
                {
                    await pipe.WaitForConnectionAsync(ct).ConfigureAwait(false);
                }
                handedOff = true;
                Task handleTask = HandleCustomConnectionAsync(pipe, limit, slots, handler, ct);
                ObserveTask(handleTask);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (IOException)
            {
                retryDelay = !ct.IsCancellationRequested;
            }
            catch (InvalidOperationException)
            {
                retryDelay = !ct.IsCancellationRequested;
            }
            finally
            {
                if (!handedOff)
                {
                    if (pipe != null) { try { pipe.Dispose(); } catch { } }
                    if (acquiredSlot) { try { slots.Release(); } catch { } }
                }
            }
            if (retryDelay)
            {
                try { await Task.Delay(100, ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { return; }
            }
        }
    }

    private static async Task HandleCustomConnectionAsync(
        NamedPipeServerStream pipe,
        int limit,
        SemaphoreSlim slots,
        Func<string, CancellationToken, Task<string>> handler,
        CancellationToken ct)
    {
        try
        {
            using (pipe)
            {
                string request;
                using (var readCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    readCts.CancelAfter(PipeReadHeaderTimeoutMs);
                    request = await ReadFrameAsync(pipe, limit, readCts.Token).ConfigureAwait(false);
                }
                if (!IsValidJson(request)) throw new InvalidDataException("Invalid JSON request");
                string reply = await handler(request, ct).ConfigureAwait(false);
                if (reply != null)
                {
                    using (var writeCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                    {
                        writeCts.CancelAfter(PipeWriteTimeoutMs);
                        await WriteFrameAsync(pipe, reply, limit, writeCts.Token).ConfigureAwait(false);
                    }
                    await WaitForClientCloseAsync(pipe, PipeDrainTimeoutMs, ct).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (EndOfStreamException) { }
        catch (IOException) { }
        catch (InvalidDataException) { }
        catch (InvalidOperationException) { }
        catch (ArgumentException) { }
        finally
        {
            try { slots.Release(); } catch { }
        }
    }

    private sealed class BridgeDispatchConfig
    {
        public string PipeName;
        public PipeSecurity Acl;
        public int InstanceCount;
        public int PreAcceptCount;
        public int PipeFrameLimit;
        public int EnvelopeByteLimit;
        public bool Executor;
        public bool MultiplexedChannel;
        public ConcurrentDictionary<string, TaskCompletionSource<string>> Replies;
        public Action<string> EmitOutbound;
        public string ReadyJson;
        public string TimeoutReasonJson;
    }

    private static Task RunAsyncBridgeServer(BridgeDispatchConfig cfg, CancellationToken ct)
    {
        int announced = 0;
        var slots = new SemaphoreSlim(cfg.InstanceCount, cfg.InstanceCount);
        var acceptTasks = new Task[cfg.PreAcceptCount];
        for (int i = 0; i < cfg.PreAcceptCount; i++)
        {
            acceptTasks[i] = AcceptBridgeLoopAsync(cfg, slots, () => Interlocked.Exchange(ref announced, 1) == 0, ct);
        }
        return Task.WhenAll(acceptTasks).ContinueWith(t =>
        {
            var _ = t.Exception;
            try { slots.Dispose(); } catch { }
        }, TaskContinuationOptions.ExecuteSynchronously);
    }

    private static async Task AcceptBridgeLoopAsync(
        BridgeDispatchConfig cfg,
        SemaphoreSlim slots,
        Func<bool> claimAnnounce,
        CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            bool acquiredSlot = false;
            try
            {
                await slots.WaitAsync(ct).ConfigureAwait(false);
                acquiredSlot = true;
            }
            catch (OperationCanceledException) { return; }
            catch (ObjectDisposedException) { return; }

            NamedPipeServerStream pipe = null;
            bool handedOff = false;
            bool retryDelay = false;
            try
            {
                pipe = new NamedPipeServerStream(cfg.PipeName, PipeDirection.InOut, cfg.InstanceCount,
                    PipeTransmissionMode.Byte, PipeOptions.Asynchronous, 65536, 65536, cfg.Acl);
                if (claimAnnounce())
                {
                    try { cfg.EmitOutbound(cfg.ReadyJson); } catch { }
                }
                using (ct.Register(() => CancelPipeIo(pipe)))
                {
                    await pipe.WaitForConnectionAsync(ct).ConfigureAwait(false);
                }
                handedOff = true;
                Task handleTask = HandleBridgeConnectionAsync(pipe, cfg, slots, ct);
                ObserveTask(handleTask);
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch (IOException)
            {
                retryDelay = !ct.IsCancellationRequested;
            }
            catch (InvalidOperationException)
            {
                retryDelay = !ct.IsCancellationRequested;
            }
            finally
            {
                if (!handedOff)
                {
                    if (pipe != null) { try { pipe.Dispose(); } catch { } }
                    if (acquiredSlot) { try { slots.Release(); } catch { } }
                }
            }
            if (retryDelay)
            {
                try { await Task.Delay(150, ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { return; }
            }
        }
    }

    private static async Task ReadBridgeDeadlineGrantsAsync(PipeStream pipe, string requestId,
                                                             FallbackReadDeadline deadline, CancellationToken token)
    {
        try
        {
            while (!token.IsCancellationRequested)
            {
                string frame = await ReadFrameAsync(pipe, 4096, token).ConfigureAwait(false);
                string target, raw;
                int extendMs;
                if (IsValidJson(frame) && TryParseDeadlineExtendFrame(frame, out target, out extendMs) &&
                    target == requestId && TryRawMember(frame, "extend_ms", out raw) && TryParsePositiveIntMs(raw, out extendMs))
                    deadline.TryExtend(extendMs);
            }
        }
        catch (OperationCanceledException) { }
        catch (IOException) { }
        catch (ObjectDisposedException) { }
        catch (InvalidDataException) { }
        catch (DecoderFallbackException) { }
    }

    private static async Task HandleBridgeConnectionAsync(
        NamedPipeServerStream pipe,
        BridgeDispatchConfig cfg,
        SemaphoreSlim slots,
        CancellationToken ct)
    {
        string id = Guid.NewGuid().ToString("N");
        try
        {
            using (pipe)
            {
                string request;
                using (var readCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    readCts.CancelAfter(PipeReadHeaderTimeoutMs);
                    request = await ReadFrameAsync(pipe, cfg.PipeFrameLimit, readCts.Token).ConfigureAwait(false);
                }
                if (!IsValidJson(request)) throw new InvalidDataException("Invalid JSON request");

                // Daily-browser pipe (executor=false) carries tool task frames directly (may have eval timeout_ms); keep fixed ReplyTimeoutMs.
                int replyTimeoutMs = cfg.Executor ? ResolveReplyTimeoutMs(request) : ReplyTimeoutMs;
                var pending = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
                cfg.Replies[id] = pending;

                string envelope = cfg.MultiplexedChannel
                    ? "{\"channel\":\"browser\",\"id\":\"" + id + "\",\"task\":" + request + "}"
                    : "{\"id\":\"" + id + "\",\"task\":" + request + "}";

                if (Utf8.GetByteCount(envelope) > cfg.EnvelopeByteLimit)
                {
                    using (var writeCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                    {
                        writeCts.CancelAfter(PipeWriteTimeoutMs);
                        await WriteFrameAsync(pipe, "{\"ok\":false,\"transport_error\":\"refused\",\"error\":\"请求封装超过容量，尚未派发\"}", cfg.PipeFrameLimit, writeCts.Token).ConfigureAwait(false);
                    }
                    await WaitForClientCloseAsync(pipe, PipeDrainTimeoutMs, ct).ConfigureAwait(false);
                    return;
                }

                bool gotReply = false;
                using (var waitCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    waitCts.CancelAfter(replyTimeoutMs);
                    Task timeout = Task.Delay(Timeout.Infinite, waitCts.Token);
                    Task grants = null;
                    string requestId;
                    if (cfg.Executor && TryExtractRequestId(request, out requestId))
                    {
                        var deadline = new FallbackReadDeadline(waitCts, CurrentUnixTimeMilliseconds() + replyTimeoutMs);
                        grants = ReadBridgeDeadlineGrantsAsync(pipe, requestId, deadline, waitCts.Token);
                    }
                    try
                    {
                        cfg.EmitOutbound(envelope);
                        gotReply = await Task.WhenAny(pending.Task, timeout).ConfigureAwait(false) == pending.Task;
                    }
                    finally
                    {
                        waitCts.Cancel();
                    }
                    // Finish CancelIoEx on the read before writing the result on this handle.
                    if (grants != null) await grants.ConfigureAwait(false);
                }

                if (gotReply)
                {
                    string replyText = pending.Task.Result;
                    using (var writeCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                    {
                        writeCts.CancelAfter(PipeWriteTimeoutMs);
                        await WriteFrameAsync(pipe, replyText, cfg.PipeFrameLimit, writeCts.Token).ConfigureAwait(false);
                    }
                    await WaitForClientCloseAsync(pipe, PipeDrainTimeoutMs, ct).ConfigureAwait(false);
                }
                else if (!ct.IsCancellationRequested)
                {
                    if (!cfg.MultiplexedChannel)
                    {
                        try
                        {
                            string rawOrigId, origId;
                            if (TryRawMember(request, "id", out rawOrigId) &&
                                TryUnquoteJsonString(rawOrigId, out origId) &&
                                !String.IsNullOrEmpty(origId))
                            {
                                var q = new JavaScriptSerializer { MaxJsonLength = 4096 };
                                string cancelId = Guid.NewGuid().ToString("D");
                                string cancelTask = "{\"id\":" + q.Serialize(cancelId) + ",\"task\":{\"id\":" + q.Serialize(cancelId) + ",\"method\":\"cancel_rpc\",\"args\":{\"id\":" + q.Serialize(origId) + "}}}";
                                cfg.EmitOutbound(cancelTask);
                            }
                        }
                        catch { }
                    }
                    try
                    {
                        using (var writeCts = CancellationTokenSource.CreateLinkedTokenSource(ct))
                        {
                            writeCts.CancelAfter(PipeWriteTimeoutMs);
                            await WriteFrameAsync(pipe, cfg.TimeoutReasonJson, cfg.PipeFrameLimit, writeCts.Token).ConfigureAwait(false);
                        }
                        await WaitForClientCloseAsync(pipe, PipeTimeoutDrainMs, ct).ConfigureAwait(false);
                    }
                    catch { }
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (EndOfStreamException) { }
        catch (IOException) { }
        catch (InvalidDataException) { }
        catch (InvalidOperationException) { }
        catch (AggregateException) { }
        catch (ArgumentException) { }
        finally
        {
            TaskCompletionSource<string> unused;
            cfg.Replies.TryRemove(id, out unused);
            try { slots.Release(); } catch { }
        }
    }

    public static void Run(BinaryReader input, bool executor = false, bool workPages = false, string browserInstance = null)
    {
        int limit = executor ? ExecutorLimit : Limit;
        var replies = new ConcurrentDictionary<string, TaskCompletionSource<string>>();
        var output = new BinaryWriter(Console.OpenStandardOutput(), Utf8);
        using (var stopping = new CancellationTokenSource())
        {
            var thread = new Thread(delegate() {
                try {
                    for (;;) {
                        string raw;
                        try { raw = Frame(input, limit); } catch (DecoderFallbackException) { continue; }
                        try {
                            if (!IsValidJson(raw)) continue;
                            string rawId, idStr, rawReply;
                            TaskCompletionSource<string> pending;
                            if (TryRawMember(raw, "id", out rawId) && TryUnquoteJsonString(rawId, out idStr) &&
                                replies.TryGetValue(idStr, out pending)) {
                                if (TryRawMember(raw, "reply", out rawReply)) pending.TrySetResult(rawReply);
                                else pending.TrySetResult("{\"ok\":false,\"transport_error\":\"uncertain\",\"reason\":\"原调用未返回完整回执\"}");
                            }
                        } catch (InvalidDataException) { }
                          catch (ArgumentException) { }
                          catch (InvalidOperationException) { }
                    }
                } catch (EndOfStreamException) {
                } catch (IOException) {
                } catch (InvalidDataException) {
                } finally {
                    try { stopping.Cancel(); } catch { }
                    foreach (var kv in replies) {
                        kv.Value.TrySetResult("{\"ok\":false,\"transport_error\":\"uncertain\",\"reason\":\"执行通道已关闭\"}");
                    }
                }
            });
            thread.IsBackground = true;
            thread.Start();

            var name = Name(executor, workPages, browserInstance);
            var acl = BuildPipeAcl();
            // Multiple browser profiles wait cleanly in 500ms intervals so closing the active browser
            // hands ownership to another running browser without stalling or starving.
            var mutexName = executor ? name + "-Owner" : name.Replace("GeminiOfficeBrowser-", "GeminiOfficeBrowserOwner-");
            using (var owner = new Mutex(false, @"Local\" + mutexName)) {
                bool acquired = false;
                try {
                    if (executor) {
                        acquired = owner.WaitOne(0);
                        if (!acquired) return;
                    } else {
                        while (!stopping.IsCancellationRequested) {
                            if (owner.WaitOne(500)) { acquired = true; break; }
                        }
                        if (!acquired) return;
                    }
                } catch (AbandonedMutexException) { acquired = true; }

                int instanceCount = executor ? MaxInstances : BrowserMaxInstances;
                int preAccept = executor ? PreAcceptExecutorInstances : PreAcceptBrowserInstances;
                try {
                    var cfg = new BridgeDispatchConfig
                    {
                        PipeName = name,
                        Acl = acl,
                        InstanceCount = instanceCount,
                        PreAcceptCount = Math.Min(preAccept, instanceCount),
                        PipeFrameLimit = limit,
                        EnvelopeByteLimit = limit,
                        Executor = executor,
                        MultiplexedChannel = false,
                        Replies = replies,
                        EmitOutbound = text => {
                            try { lock (output) Send(output, text, limit); }
                            catch (IOException) { }
                            catch (ObjectDisposedException) { }
                        },
                        ReadyJson = "{\"ready\":true}",
                        TimeoutReasonJson = "{\"ok\":false,\"transport_error\":\"uncertain\",\"reason\":\"执行通道等待超时，已发出取消信号\"}"
                    };
                    Task serverTask = RunAsyncBridgeServer(cfg, stopping.Token);
                    ObserveTask(serverTask);
                    // All pipe listeners belong to this standalone transport. Its process returns normally on EOF.
                    stopping.Token.WaitHandle.WaitOne();
                    try { serverTask.Wait(500); } catch { }
                } finally { if (acquired) { try { owner.ReleaseMutex(); } catch { } } }
            }
        }
    }

    // Multiplexed daily-browser Named Pipe bridge hosted directly inside connect_helpers
    // so the browser extension needs only ONE persistent ProjectFolderHost.exe process.
    internal sealed class MultiplexedBrowserBridge : IDisposable
    {
        private readonly ConcurrentDictionary<string, TaskCompletionSource<string>> replies = new ConcurrentDictionary<string, TaskCompletionSource<string>>();
        private readonly CancellationTokenSource stopping = new CancellationTokenSource();
        private readonly Action<string> writeFrame;
        private readonly Thread coordinator;
        private readonly string browserInstance;
        private readonly string pipeName;
        private int disposed;

        public string BrowserInstance { get { return browserInstance; } }
        public string PipeName { get { return pipeName; } }

        public MultiplexedBrowserBridge(Action<string> writeFrame, string browserInstance = null)
        {
            this.writeFrame = writeFrame;
            string cleanInst = String.IsNullOrWhiteSpace(browserInstance) ? null : browserInstance.Trim().ToLowerInvariant();
            this.browserInstance = cleanInst;
            this.pipeName = Name(false, false, cleanInst);
            this.coordinator = new Thread(RunLoop, 256 * 1024);
            this.coordinator.IsBackground = true;
            this.coordinator.Start();
        }

        public void DeliverReply(string id, string rawReply)
        {
            if (String.IsNullOrEmpty(id)) return;
            TaskCompletionSource<string> pending;
            if (replies.TryGetValue(id, out pending))
            {
                pending.TrySetResult(!String.IsNullOrEmpty(rawReply)
                    ? rawReply
                    : "{\"ok\":false,\"transport_error\":\"uncertain\",\"reason\":\"原调用未返回完整回执\"}");
            }
        }

        private void RunLoop()
        {
            var name = pipeName;
            var acl = BuildPipeAcl();
            var mutexName = name.Replace("GeminiOfficeBrowser-", "GeminiOfficeBrowserOwner-");
            using (var owner = new Mutex(false, @"Local\" + mutexName))
            {
                bool acquired = false;
                try
                {
                    while (!stopping.IsCancellationRequested)
                    {
                        if (owner.WaitOne(500)) { acquired = true; break; }
                    }
                    if (!acquired) return;
                }
                catch (AbandonedMutexException) { acquired = true; }
                try
                {
                    var cfg = new BridgeDispatchConfig
                    {
                        PipeName = name,
                        Acl = acl,
                        InstanceCount = BrowserMaxInstances,
                        PreAcceptCount = Math.Min(PreAcceptBrowserInstances, BrowserMaxInstances),
                        PipeFrameLimit = Limit,
                        EnvelopeByteLimit = 999000,
                        Executor = false,
                        MultiplexedChannel = true,
                        Replies = replies,
                        EmitOutbound = writeFrame,
                        ReadyJson = "{\"channel\":\"browser\",\"ready\":true}",
                        TimeoutReasonJson = "{\"ok\":false,\"transport_error\":\"uncertain\",\"reason\":\"日常页通道等待超时\"}"
                    };
                    Task serverTask = RunAsyncBridgeServer(cfg, stopping.Token);
                    ObserveTask(serverTask);
                    stopping.Token.WaitHandle.WaitOne();
                    try { serverTask.Wait(500); } catch { }
                }
                finally { if (acquired) { try { owner.ReleaseMutex(); } catch { } } }
            }
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref disposed, 1) != 0) return;
            try { stopping.Cancel(); } catch { }
            foreach (var kv in replies)
            {
                kv.Value.TrySetResult("{\"ok\":false,\"transport_error\":\"uncertain\",\"reason\":\"日常页通道已关闭\"}");
            }
            replies.Clear();
            try { coordinator.Join(500); } catch { }
            stopping.Dispose();
        }
    }
}
