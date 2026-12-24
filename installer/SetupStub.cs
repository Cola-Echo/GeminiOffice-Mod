using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace GeminiOfficeSetup
{
    internal sealed class SubReadStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _offset;
        private readonly long _length;
        private long _pos;

        public SubReadStream(Stream inner, long offset, long length)
        {
            _inner = inner;
            _offset = offset;
            _length = length;
            _pos = 0;
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return _length; } }
        public override long Position
        {
            get { return _pos; }
            set { Seek(value, SeekOrigin.Begin); }
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            long remaining = _length - _pos;
            if (remaining <= 0) return 0;
            if (count > remaining) count = (int)remaining;
            _inner.Position = _offset + _pos;
            int n = _inner.Read(buffer, offset, count);
            _pos += n;
            return n;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long target = origin == SeekOrigin.Begin ? offset
                : origin == SeekOrigin.Current ? _pos + offset
                : _length + offset;
            if (target < 0) target = 0;
            if (target > _length) target = _length;
            _pos = target;
            return _pos;
        }

        public override void Flush() { }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }
    }

    internal static class InstallerCore
    {
        private static readonly byte[] Magic = Encoding.ASCII.GetBytes("GOFXZIP1");
        private static readonly Encoding Utf8NoBom = new UTF8Encoding(false);

        public static bool TryLocatePayload(string exePath, out long zipStart, out long zipLen)
        {
            zipStart = 0;
            zipLen = 0;
            using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                if (fs.Length < 16) return false;
                fs.Seek(-16, SeekOrigin.End);
                var trailer = new byte[16];
                if (fs.Read(trailer, 0, 16) != 16) return false;
                for (int i = 0; i < 8; i++)
                {
                    if (trailer[8 + i] != Magic[i]) return false;
                }
                long start = BitConverter.ToInt64(trailer, 0);
                long end = fs.Length - 16;
                if (start <= 0 || start >= end) return false;
                zipStart = start;
                zipLen = end - start;
                return true;
            }
        }

        public static string BuildHealthyPath()
        {
            string current = Environment.GetEnvironmentVariable("PATH") ?? "";
            string sys32 = Environment.SystemDirectory;
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            var required = new List<string>();
            if (!string.IsNullOrEmpty(sys32))
            {
                required.Add(sys32);
                required.Add(Path.Combine(sys32, "Wbem"));
                required.Add(Path.Combine(sys32, @"WindowsPowerShell\v1.0"));
            }
            if (!string.IsNullOrEmpty(winDir))
            {
                required.Add(winDir);
            }

            var parts = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string dir in required)
            {
                if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
                {
                    string norm = dir.TrimEnd('\\');
                    if (seen.Add(norm)) parts.Add(dir);
                }
            }
            foreach (string seg in current.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                string trimmed = seg.Trim();
                if (trimmed.Length == 0) continue;
                if (seen.Add(trimmed.TrimEnd('\\'))) parts.Add(trimmed);
            }
            return string.Join(";", parts.ToArray());
        }

        public static string ResolvePowerShellExe()
        {
            string sys32 = Environment.SystemDirectory;
            if (!string.IsNullOrEmpty(sys32))
            {
                string p1 = Path.Combine(sys32, @"WindowsPowerShell\v1.0\powershell.exe");
                if (File.Exists(p1)) return p1;
            }
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (!string.IsNullOrEmpty(winDir))
            {
                string p2 = Path.Combine(winDir, @"System32\WindowsPowerShell\v1.0\powershell.exe");
                if (File.Exists(p2)) return p2;
            }
            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            if (!string.IsNullOrEmpty(pf))
            {
                string pwsh = Path.Combine(pf, @"PowerShell\7\pwsh.exe");
                if (File.Exists(pwsh)) return pwsh;
            }
            return null;
        }

        public static string ResolveExplorerExe()
        {
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (!string.IsNullOrEmpty(winDir))
            {
                string exp = Path.Combine(winDir, "explorer.exe");
                if (File.Exists(exp)) return exp;
            }
            return "explorer.exe";
        }

        public static void RunProcess(
            string exePath,
            string arguments,
            string workingDir,
            int timeoutMs,
            bool requireSuccess,
            string stepLabel)
        {
            if (string.IsNullOrEmpty(exePath) || !File.Exists(exePath))
            {
                if (requireSuccess)
                {
                    throw new InvalidOperationException(stepLabel + "失败：未找到可执行文件 " + (exePath ?? "(空)"));
                }
                return;
            }

            var psi = new ProcessStartInfo
            {
                FileName = exePath,
                Arguments = arguments ?? "",
                WorkingDirectory = workingDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            psi.EnvironmentVariables["PATH"] = BuildHealthyPath();
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (!string.IsNullOrEmpty(winDir))
            {
                psi.EnvironmentVariables["SystemRoot"] = winDir;
                psi.EnvironmentVariables["windir"] = winDir;
            }

            Process proc;
            try
            {
                proc = Process.Start(psi);
            }
            catch (Win32Exception wex)
            {
                if (!requireSuccess) return;
                throw new InvalidOperationException(stepLabel + "启动失败 (" + exePath + ")：" + wex.Message);
            }

            using (proc)
            {
                if (proc == null) return;
                var outSb = new StringBuilder();
                var errSb = new StringBuilder();
                proc.OutputDataReceived += (s, ev) =>
                {
                    if (ev.Data != null) { lock (outSb) { outSb.AppendLine(ev.Data); } }
                };
                proc.ErrorDataReceived += (s, ev) =>
                {
                    if (ev.Data != null) { lock (errSb) { errSb.AppendLine(ev.Data); } }
                };
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                if (!proc.WaitForExit(timeoutMs))
                {
                    try { proc.Kill(); } catch { }
                    if (requireSuccess) throw new InvalidOperationException(stepLabel + "执行超时。");
                    return;
                }
                Thread.Sleep(100);
                try { proc.CancelOutputRead(); } catch { }
                try { proc.CancelErrorRead(); } catch { }
                string stdout;
                string stderr;
                lock (outSb) { stdout = outSb.ToString().Trim(); }
                lock (errSb) { stderr = errSb.ToString().Trim(); }
                if (requireSuccess && proc.ExitCode != 0)
                {
                    string detail = string.IsNullOrWhiteSpace(stderr) ? stdout : stderr;
                    if (detail != null && detail.Length > 600) detail = detail.Substring(0, 600);
                    throw new InvalidOperationException(stepLabel + "失败 (退出码 " + proc.ExitCode + ")：\n" + detail);
                }
            }
        }

        private static string FindOnPath(string exeName, Func<string, bool> filter)
        {
            foreach (string dir in BuildHealthyPath().Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    string trimmed = dir.Trim();
                    if (trimmed.Length == 0) continue;
                    string cand = Path.Combine(trimmed, exeName);
                    if (File.Exists(cand) && (filter == null || filter(cand)))
                    {
                        return Path.GetFullPath(cand);
                    }
                }
                catch { }
            }
            return null;
        }

        public static string ResolveNodeExe(string installDir, bool required)
        {
            string bundled = Path.Combine(installDir, @"tools\node\node.exe");
            if (File.Exists(bundled)) return Path.GetFullPath(bundled);

            string fromPath = FindOnPath("node.exe", null);
            if (fromPath != null) return fromPath;

            string[] commonDirs = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs"),
                @"C:\Program Files\nodejs"
            };
            foreach (string d in commonDirs)
            {
                try
                {
                    if (!string.IsNullOrEmpty(d))
                    {
                        string cand = Path.Combine(d, "node.exe");
                        if (File.Exists(cand)) return Path.GetFullPath(cand);
                    }
                }
                catch { }
            }

            if (required)
            {
                throw new InvalidOperationException(
                    "未找到内置 Node.js (" + bundled + ")，且系统中未检测到可用的 Node.js 环境。\n请改用完整版安装包（GeminiOffice-Mod-Setup.exe），或先安装 Node.js。");
            }
            return null;
        }

        public static string ResolvePythonExe(string installDir, bool required)
        {
            string bundled = Path.Combine(installDir, @"office-python\Scripts\python.exe");
            if (File.Exists(bundled)) return Path.GetFullPath(bundled);

            string fromPath = FindOnPath("python.exe", p => p.IndexOf(@"\WindowsApps\", StringComparison.OrdinalIgnoreCase) < 0);
            if (fromPath != null) return fromPath;

            string[] roots = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\Python"),
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                @"C:\"
            };
            foreach (string root in roots)
            {
                try
                {
                    if (string.IsNullOrEmpty(root) || !Directory.Exists(root)) continue;
                    string[] subDirs = Directory.GetDirectories(root, "Python3*");
                    Array.Sort(subDirs, StringComparer.OrdinalIgnoreCase);
                    for (int i = subDirs.Length - 1; i >= 0; i--)
                    {
                        string cand = Path.Combine(subDirs[i], "python.exe");
                        if (File.Exists(cand)) return Path.GetFullPath(cand);
                    }
                }
                catch { }
            }

            if (required)
            {
                throw new InvalidOperationException(
                    "未找到内置 Python (" + bundled + ")，且系统中未检测到可用的 Python 3 环境。\n请改用完整版安装包（GeminiOffice-Mod-Setup.exe），或先安装 Python 3。");
            }
            return null;
        }

        public static void DrainExistingService(string installDir)
        {
            try
            {
                string drainClient = Path.Combine(installDir, @"cua-v2\executor-client.mjs");
                string hostManifest = Path.Combine(installDir, @"office\com.gemini_office.folders.json");
                if (!File.Exists(drainClient) || !File.Exists(hostManifest)) return;
                string nodeExe = ResolveNodeExe(installDir, false);
                if (string.IsNullOrEmpty(nodeExe)) return;
                RunProcess(
                    nodeExe,
                    "\"" + drainClient + "\" --drain \"" + installDir.TrimEnd('\\') + "\"",
                    installDir,
                    20000,
                    false,
                    "停止旧版后台服务");
            }
            catch { }
        }

        private static string Sha256BytesHex(byte[] data)
        {
            using (var sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(data);
                return BitConverter.ToString(hash).Replace("-", "").ToUpperInvariant();
            }
        }

        private static string Sha256FileHex(string filePath)
        {
            using (var sha = SHA256.Create())
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            {
                byte[] hash = sha.ComputeHash(fs);
                return BitConverter.ToString(hash).Replace("-", "").ToUpperInvariant();
            }
        }

        private static string NormalizeDriveLetterUpper(string fullPath)
        {
            if (!string.IsNullOrEmpty(fullPath) && fullPath.Length >= 2 && fullPath[1] == ':')
            {
                return char.ToUpperInvariant(fullPath[0]) + fullPath.Substring(1);
            }
            return fullPath;
        }

        private static string GetCanonicalDiskPath(string rawPath)
        {
            string full = NormalizeDriveLetterUpper(Path.GetFullPath(rawPath).TrimEnd('\\', '/'));
            try
            {
                var segments = new List<string>();
                var current = new DirectoryInfo(full);
                while (current.Parent != null)
                {
                    DirectoryInfo parent = current.Parent;
                    string exactName = current.Name;
                    try
                    {
                        FileSystemInfo[] matches = parent.GetFileSystemInfos(current.Name);
                        if (matches != null && matches.Length > 0) exactName = matches[0].Name;
                    }
                    catch { }
                    segments.Add(exactName);
                    current = parent;
                }
                string rootName = NormalizeDriveLetterUpper(current.FullName.TrimEnd('\\', '/'));
                segments.Reverse();
                string rebuilt = rootName;
                foreach (string seg in segments)
                {
                    rebuilt = rebuilt + @"\" + seg;
                }
                return rebuilt;
            }
            catch
            {
                return full;
            }
        }

        private static string ComputeExtensionIdFromBytes(byte[] bytes)
        {
            using (var sha = SHA256.Create())
            {
                byte[] fp = sha.ComputeHash(bytes);
                var chars = new char[32];
                for (int i = 0; i < 16; i++)
                {
                    chars[i * 2] = (char)('a' + ((fp[i] >> 4) & 0x0F));
                    chars[i * 2 + 1] = (char)('a' + (fp[i] & 0x0F));
                }
                return new string(chars);
            }
        }

        private static List<string> ComputeAllowedOrigins(string extDir)
        {
            var origins = new List<string>();
            string manifestFile = Path.Combine(extDir, "manifest.json");
            if (File.Exists(manifestFile))
            {
                string manifestText = File.ReadAllText(manifestFile, Encoding.UTF8);
                Match keyMatch = Regex.Match(manifestText, "\"key\"\\s*:\\s*\"([^\"]+)\"");
                if (keyMatch.Success && !string.IsNullOrWhiteSpace(keyMatch.Groups[1].Value))
                {
                    byte[] keyBytes = Convert.FromBase64String(keyMatch.Groups[1].Value.Trim());
                    string keyedId = ComputeExtensionIdFromBytes(keyBytes);
                    origins.Add("chrome-extension://" + keyedId + "/");
                    return origins;
                }
            }

            string canonicalDir = GetCanonicalDiskPath(extDir);
            string canonicalId = ComputeExtensionIdFromBytes(Encoding.Unicode.GetBytes(canonicalDir));
            origins.Add("chrome-extension://" + canonicalId + "/");

            string typedDir = NormalizeDriveLetterUpper(Path.GetFullPath(extDir).TrimEnd('\\', '/'));
            if (!string.Equals(canonicalDir, typedDir, StringComparison.Ordinal))
            {
                string typedId = ComputeExtensionIdFromBytes(Encoding.Unicode.GetBytes(typedDir));
                string typedOrigin = "chrome-extension://" + typedId + "/";
                if (!origins.Contains(typedOrigin)) origins.Add(typedOrigin);
            }
            return origins;
        }

        private static string EnsureNativeHostExecutable(string officeDir)
        {
            string hostSource = Path.Combine(officeDir, "ProjectFolderHost.cs");
            string pipeSource = Path.Combine(officeDir, "BrowserPipe.cs");
            string toastSource = Path.Combine(officeDir, "ToastNotifier.cs");
            string mediaSource = Path.Combine(officeDir, "LocalMediaHost.cs");
            string hudSource = Path.Combine(officeDir, "CuaHudOverlay.cs");

            foreach (string src in new[] { hostSource, pipeSource, toastSource, mediaSource, hudSource })
            {
                if (!File.Exists(src))
                {
                    throw new InvalidOperationException("安装包缺少本地主机组件源码：" + src);
                }
            }

            string hostFullHash = Sha256FileHex(hostSource);
            string pipeFullHash = Sha256FileHex(pipeSource);
            string toastFullHash = Sha256FileHex(toastSource);
            string mediaFullHash = Sha256FileHex(mediaSource);
            string hudFullHash = Sha256FileHex(hudSource);

            string hostHash = hostFullHash.Substring(0, 12);
            string auxHash = Sha256BytesHex(Utf8NoBom.GetBytes(pipeFullHash + toastFullHash + mediaFullHash + hudFullHash)).Substring(0, 12);

            string executable = Path.Combine(officeDir, "ProjectFolderHost-" + hostHash + "-" + auxHash + ".exe");
            string stampPath = executable + ".sha256";
            string sourceStamp = hostFullHash + pipeFullHash + toastFullHash + mediaFullHash + hudFullHash;

            bool upToDate = false;
            if (File.Exists(executable) && File.Exists(stampPath))
            {
                try
                {
                    string expectedStamp = sourceStamp + Sha256FileHex(executable);
                    string actualStamp = File.ReadAllText(stampPath, Encoding.UTF8).Trim();
                    upToDate = string.Equals(expectedStamp, actualStamp, StringComparison.OrdinalIgnoreCase);
                }
                catch { }
            }

            if (!upToDate)
            {
                string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                string cscPath = Path.Combine(winDir, @"Microsoft.NET\Framework64\v4.0.30319\csc.exe");
                if (!File.Exists(cscPath))
                {
                    if (File.Exists(executable))
                    {
                        File.WriteAllText(stampPath, sourceStamp + Sha256FileHex(executable), Utf8NoBom);
                        upToDate = true;
                    }
                    else
                    {
                        throw new InvalidOperationException("未找到 .NET Framework 4.x 编译器 (" + cscPath + ") 且缺少预编译本地主机组件。");
                    }
                }
                else
                {
                    string tempExe = Path.Combine(officeDir, "ProjectFolderHost-" + Guid.NewGuid().ToString("N") + ".exe");
                    try
                    {
                        string cscArgs = "/nologo /target:exe /optimize+ \"/out:" + tempExe + "\" " +
                            "/reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll " +
                            "\"" + hostSource + "\" \"" + pipeSource + "\" \"" + toastSource + "\" \"" + mediaSource + "\" \"" + hudSource + "\"";
                        RunProcess(cscPath, cscArgs, officeDir, 60000, true, "编译本地主机组件");
                        if (File.Exists(executable))
                        {
                            try { File.Delete(executable); } catch { }
                        }
                        File.Move(tempExe, executable);
                        File.WriteAllText(stampPath, sourceStamp + Sha256FileHex(executable), Utf8NoBom);
                    }
                    finally
                    {
                        if (File.Exists(tempExe))
                        {
                            try { File.Delete(tempExe); } catch { }
                        }
                    }
                }
            }

            try
            {
                string currentName = Path.GetFileName(executable);
                var candidates = new List<FileInfo>();
                var rx = new Regex(@"^ProjectFolderHost-[0-9a-fA-F]{12}-[0-9a-fA-F]{12}\.exe$");
                foreach (string f in Directory.GetFiles(officeDir, "ProjectFolderHost-*.exe"))
                {
                    string fn = Path.GetFileName(f);
                    if (!string.Equals(fn, currentName, StringComparison.OrdinalIgnoreCase) && rx.IsMatch(fn))
                    {
                        candidates.Add(new FileInfo(f));
                    }
                }
                candidates.Sort((a, b) => b.LastWriteTimeUtc.CompareTo(a.LastWriteTimeUtc));
                for (int i = 1; i < candidates.Count; i++)
                {
                    try
                    {
                        File.Delete(candidates[i].FullName);
                        string sp = candidates[i].FullName + ".sha256";
                        if (File.Exists(sp)) File.Delete(sp);
                    }
                    catch { }
                }
            }
            catch { }

            return executable;
        }

        private static string JsonEscape(string value)
        {
            if (value == null) return "";
            var sb = new StringBuilder(value.Length + 16);
            foreach (char c in value)
            {
                switch (c)
                {
                    case '\\': sb.Append(@"\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\r': sb.Append(@"\r"); break;
                    case '\n': sb.Append(@"\n"); break;
                    case '\t': sb.Append(@"\t"); break;
                    default:
                        if (c < 0x20) sb.AppendFormat(@"\u{0:x4}", (int)c);
                        else sb.Append(c);
                        break;
                }
            }
            return sb.ToString();
        }

        private static void WriteTextAtomic(string targetPath, string content)
        {
            string tempPath = targetPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(tempPath, content, Utf8NoBom);
                if (File.Exists(targetPath))
                {
                    try
                    {
                        File.Replace(tempPath, targetPath, null);
                        return;
                    }
                    catch { }
                }
                File.Copy(tempPath, targetPath, true);
            }
            finally
            {
                if (File.Exists(tempPath))
                {
                    try { File.Delete(tempPath); } catch { }
                }
            }
        }

        public static string SetupNativeHostAndRuntime(string installDir, bool registerBrowserRegistry)
        {
            string fullRoot = Path.GetFullPath(installDir).TrimEnd('\\', '/');
            string officeDir = Path.Combine(fullRoot, "office");
            string extDir = Path.Combine(fullRoot, "auto-insert");

            string pythonExe = ResolvePythonExe(fullRoot, true);
            string nodeExe = ResolveNodeExe(fullRoot, true);
            string hostExecutable = EnsureNativeHostExecutable(officeDir);

            WriteTextAtomic(Path.Combine(officeDir, "project-python.txt"), pythonExe);
            WriteTextAtomic(Path.Combine(officeDir, "project-node.txt"), nodeExe);

            List<string> origins = ComputeAllowedOrigins(extDir);
            var json = new StringBuilder();
            json.AppendLine("{");
            json.AppendLine("  \"name\": \"com.gemini_office.folders\",");
            json.AppendLine("  \"description\": \"Gemini local project folders\",");
            json.AppendLine("  \"path\": \"" + JsonEscape(hostExecutable) + "\",");
            json.AppendLine("  \"type\": \"stdio\",");
            json.AppendLine("  \"allowed_origins\": [");
            for (int i = 0; i < origins.Count; i++)
            {
                json.Append("    \"" + JsonEscape(origins[i]) + "\"");
                json.AppendLine(i + 1 < origins.Count ? "," : "");
            }
            json.AppendLine("  ]");
            json.Append("}");

            string manifestPath = Path.Combine(officeDir, "com.gemini_office.folders.json");
            WriteTextAtomic(manifestPath, json.ToString());

            if (registerBrowserRegistry)
            {
                string[] browserVendors = new[]
                {
                    @"Software\Google\Chrome\NativeMessagingHosts\com.gemini_office.folders",
                    @"Software\Microsoft\Edge\NativeMessagingHosts\com.gemini_office.folders",
                    @"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\com.gemini_office.folders",
                    @"Software\Vivaldi\NativeMessagingHosts\com.gemini_office.folders"
                };
                foreach (string subKey in browserVendors)
                {
                    using (RegistryKey reg = Registry.CurrentUser.CreateSubKey(subKey))
                    {
                        if (reg != null)
                        {
                            reg.SetValue("", manifestPath, RegistryValueKind.String);
                        }
                    }
                }
            }

            return nodeExe;
        }

        public static void CreateDesktopShortcut(string installDir)
        {
            try
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                if (string.IsNullOrEmpty(desktop) || !Directory.Exists(desktop)) return;
                string shortcutPath = Path.Combine(desktop, "Gemini 本地办公 Mod.lnk");
                string targetExe = Path.Combine(installDir, "GeminiOffice.exe");
                string targetPs = Path.Combine(installDir, "start.ps1");
                string target;
                string args;
                if (File.Exists(targetExe))
                {
                    target = targetExe;
                    args = "";
                }
                else
                {
                    target = ResolvePowerShellExe() ?? "powershell.exe";
                    args = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + targetPs + "\"";
                }

                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                object shell = Activator.CreateInstance(shellType);
                object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { shortcutPath });
                if (shortcut == null) return;
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { target });
                scType.InvokeMember("Arguments", BindingFlags.SetProperty, null, shortcut, new object[] { args });
                scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { installDir });
                scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { "Gemini 本地办公 Mod" });
                scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            }
            catch { }
        }

        public static void StartLocalExecutorService(string installDir, string nodeExe)
        {
            string healthScript = Path.Combine(installDir, @"cua-v2\executor-client.mjs");
            if (!File.Exists(healthScript))
            {
                throw new InvalidOperationException("安装包缺少启动组件：" + healthScript);
            }
            RunProcess(
                nodeExe,
                "\"" + healthScript + "\" --health",
                installDir,
                45000,
                true,
                "启动 Gemini 本地办公服务");
        }

        public static void InstallTo(
            string exePath,
            string installDir,
            bool registerHost,
            bool createShortcut,
            bool launchAfter,
            Action<int, string> onProgress)
        {
            long zipStart, zipLen;
            if (!TryLocatePayload(exePath, out zipStart, out zipLen))
            {
                throw new InvalidOperationException("安装包载荷损坏或缺失（未找到内嵌压缩包）。");
            }

            if (Directory.Exists(installDir))
            {
                onProgress(5, "正在停止旧版后台服务…");
                DrainExistingService(installDir);
            }

            Directory.CreateDirectory(installDir);
            string fullDestRoot = Path.GetFullPath(installDir);
            if (!fullDestRoot.EndsWith(Path.DirectorySeparatorChar.ToString()))
            {
                fullDestRoot += Path.DirectorySeparatorChar;
            }

            onProgress(10, "正在解压文件…");
            using (var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var sub = new SubReadStream(fs, zipStart, zipLen))
            using (var archive = new ZipArchive(sub, ZipArchiveMode.Read))
            {
                int total = Math.Max(1, archive.Entries.Count);
                int idx = 0;
                foreach (var entry in archive.Entries)
                {
                    idx++;
                    string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                    if (string.IsNullOrEmpty(rel)) continue;
                    string destPath = Path.GetFullPath(Path.Combine(installDir, rel));
                    if (!destPath.StartsWith(fullDestRoot, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException("检测到非法解压路径：" + entry.FullName);
                    }
                    if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\"))
                    {
                        Directory.CreateDirectory(destPath);
                    }
                    else
                    {
                        string parent = Path.GetDirectoryName(destPath);
                        if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                        using (var inStream = entry.Open())
                        using (var outStream = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            inStream.CopyTo(outStream);
                        }
                    }
                    if (idx % 25 == 0 || idx == total)
                    {
                        int pct = 10 + (int)(75.0 * idx / total);
                        onProgress(pct, string.Format("正在解压 ({0}/{1})…", idx, total));
                    }
                }
            }

            onProgress(88, registerHost ? "正在注册 Native Messaging 本地主机…" : "正在初始化本地服务运行清单…");
            string nodeExe = SetupNativeHostAndRuntime(installDir, registerHost);

            if (createShortcut)
            {
                onProgress(93, "正在创建桌面快捷方式…");
                CreateDesktopShortcut(installDir);
            }

            if (launchAfter)
            {
                onProgress(97, "正在启动 Gemini 本地办公服务…");
                StartLocalExecutorService(installDir, nodeExe);
            }

            onProgress(100, "安装完成！");
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly TextBox _dirBox;
        private readonly CheckBox _chkHost;
        private readonly CheckBox _chkShortcut;
        private readonly CheckBox _chkLaunch;
        private readonly ProgressBar _bar;
        private readonly Label _status;
        private readonly Button _installBtn;
        private readonly Button _browseBtn;

        public SetupForm(string initialDir)
        {
            Text = "Gemini 本地办公 Mod · 安装程序";
            ClientSize = new Size(500, 300);
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            Font = new Font("Microsoft YaHei UI", 9.5f);
            BackColor = Color.FromArgb(248, 249, 250);

            var title = new Label
            {
                Text = "Gemini 本地办公 Mod",
                Font = new Font("Microsoft YaHei UI", 14f, FontStyle.Bold),
                ForeColor = Color.FromArgb(32, 33, 36),
                Location = new Point(24, 18),
                AutoSize = true
            };
            var sub = new Label
            {
                Text = "便携式单文件安装（自动保留已有 state 配置 · 交流 QQ 群：1072453049）",
                ForeColor = Color.FromArgb(95, 99, 104),
                Location = new Point(25, 48),
                AutoSize = true
            };

            var dirLbl = new Label { Text = "安装目录：", Location = new Point(24, 84), AutoSize = true };
            _dirBox = new TextBox { Text = initialDir, Location = new Point(24, 106), Width = 368 };
            _browseBtn = new Button { Text = "浏览…", Location = new Point(400, 104), Width = 76, Height = 26 };
            _browseBtn.Click += (s, e) =>
            {
                using (var dlg = new FolderBrowserDialog { SelectedPath = _dirBox.Text })
                {
                    if (dlg.ShowDialog(this) == DialogResult.OK) _dirBox.Text = dlg.SelectedPath;
                }
            };

            _chkHost = new CheckBox { Text = "注册浏览器 Native Messaging 本地主机", Checked = true, Location = new Point(24, 142), AutoSize = true };
            _chkShortcut = new CheckBox { Text = "创建桌面快捷方式", Checked = true, Location = new Point(24, 168), AutoSize = true };
            _chkLaunch = new CheckBox { Text = "安装完成后立即启动本地服务", Checked = true, Location = new Point(24, 194), AutoSize = true };

            _bar = new ProgressBar { Location = new Point(24, 226), Width = 452, Height = 16, Minimum = 0, Maximum = 100 };
            _status = new Label { Text = "就绪", ForeColor = Color.FromArgb(95, 99, 104), Location = new Point(24, 248), Width = 330, AutoSize = false };

            _installBtn = new Button
            {
                Text = "立即安装",
                Location = new Point(372, 254),
                Width = 104,
                Height = 32,
                BackColor = Color.FromArgb(26, 115, 232),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat
            };
            _installBtn.FlatAppearance.BorderSize = 0;
            _installBtn.Click += OnInstallClick;

            Controls.AddRange(new Control[] { title, sub, dirLbl, _dirBox, _browseBtn, _chkHost, _chkShortcut, _chkLaunch, _bar, _status, _installBtn });
        }

        private async void OnInstallClick(object sender, EventArgs e)
        {
            string targetDir = _dirBox.Text.Trim();
            if (string.IsNullOrEmpty(targetDir))
            {
                MessageBox.Show(this, "请填写有效的安装目录。", "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            _installBtn.Enabled = false;
            _browseBtn.Enabled = false;
            _dirBox.Enabled = false;
            bool regHost = _chkHost.Checked;
            bool mkShortcut = _chkShortcut.Checked;
            bool launch = _chkLaunch.Checked;
            string exePath = Assembly.GetExecutingAssembly().Location;

            try
            {
                await Task.Run(() => InstallerCore.InstallTo(
                    exePath, targetDir, regHost, mkShortcut, launch,
                    (pct, msg) =>
                    {
                        if (!IsDisposed)
                        {
                            BeginInvoke((Action)(() =>
                            {
                                _bar.Value = Math.Max(0, Math.Min(100, pct));
                                _status.Text = msg;
                            }));
                        }
                    }));
                string extDir = Path.Combine(targetDir, "auto-insert");
                try { Clipboard.SetText(extDir); } catch { }
                try { Process.Start(InstallerCore.ResolveExplorerExe(), "/select,\"" + extDir + "\""); } catch { }
                MessageBox.Show(
                    this,
                    "安装完成，扩展路径已自动复制到剪贴板：\n" + extDir +
                    "\n\n最后一步（加载浏览器插件）：\n" +
                    "1. 打开 Chrome (chrome://extensions) 或 Edge (edge://extensions)\n" +
                    "2. 开启「开发者模式」\n" +
                    "3. 点击「加载已解压的扩展程序」，在地址栏按 Ctrl+V 粘贴并选择 auto-insert 文件夹即可。\n\n交流与反馈 QQ 群：1072453049",
                    "Gemini 本地办公 Mod",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information);
                Close();
            }
            catch (Exception ex)
            {
                MessageBox.Show(this, "安装失败：\n" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                _installBtn.Enabled = true;
                _browseBtn.Enabled = true;
                _dirBox.Enabled = true;
            }
        }
    }

    internal static class Program
    {
        [STAThread]
        private static int Main(string[] args)
        {
            string defaultDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GeminiOffice-Mod");
            bool silent = false;
            bool noLaunch = false;
            bool noHost = false;
            bool noShortcut = false;
            for (int i = 0; i < args.Length; i++)
            {
                if ((args[i] == "--dir" || args[i] == "-d") && i + 1 < args.Length) defaultDir = args[++i];
                else if (args[i] == "--silent" || args[i] == "/S") silent = true;
                else if (args[i] == "--no-launch") noLaunch = true;
                else if (args[i] == "--no-host") noHost = true;
                else if (args[i] == "--no-shortcut") noShortcut = true;
            }

            if (silent)
            {
                try
                {
                    InstallerCore.InstallTo(Assembly.GetExecutingAssembly().Location, defaultDir, !noHost, !noShortcut, !noLaunch, (p, m) => { });
                    return 0;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine(ex.Message);
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm(defaultDir));
            return 0;
        }
    }
}
