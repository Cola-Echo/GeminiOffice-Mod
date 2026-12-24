using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

// Strictly sandboxed, zero-Python-latency local media helper for Gemini Office.
// Provides inline image loading (with automatic <1MB native-messaging downscaling),
// file open/reveal with a document allowlist and desktop policy checks, and fast batch path stat.
internal static class LocalMediaHost
{
    private const long MaxImageFileBytes = 15L * 1024L * 1024L;
    // Chunked Native Messaging (512 KB frames, 18 MB reply cap) supports up to 8 MB lossless inline payloads (~10.67 MB base64).
    private const int MaxRawBytesForInline = 8 * 1024 * 1024;
    private const int MaxBase64Chars = ((MaxRawBytesForInline + 2) / 3) * 4;
    private const int MaxRawBytesForGifPassthrough = 8 * 1024 * 1024;
    private const int MaxStatBatch = 24;
    private const int MaxPathChars = 32767;

    [ThreadStatic]
    private static JavaScriptSerializer serializer;

    private static JavaScriptSerializer Json
    {
        get
        {
            if (serializer == null)
            {
                serializer = new JavaScriptSerializer();
                serializer.MaxJsonLength = 16 * 1024 * 1024;
            }
            return serializer;
        }
    }

    private static readonly HashSet<string> ImageExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg", ".tif", ".tiff"
    };

    private static readonly HashSet<string> SafeOpenExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".xlsx", ".xls", ".xlsm", ".csv", ".tsv", ".docx", ".doc", ".pptx", ".ppt", ".pdf",
        ".html", ".htm", ".svg",
        ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".log", ".ini", ".toml", ".xml",
        ".ts", ".jsx", ".tsx", ".cs", ".sql",
        ".go", ".rs", ".java", ".c", ".cpp", ".h", ".hpp", ".kt", ".swift",
        ".vue", ".svelte", ".css", ".scss", ".less", ".ipynb", ".graphql", ".proto",
        ".rtf", ".odt", ".ods", ".odp", ".parquet", ".sqlite", ".db",
        ".tif", ".tiff", ".ogg", ".aac", ".avi",
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".ico",
        ".mkv", ".mp4", ".webm", ".mov", ".mp3", ".wav", ".flac", ".m4a",
        ".zip", ".7z", ".rar"
    };

    private static readonly HashSet<string> TextFallbackOpenExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".txt", ".md", ".markdown", ".json", ".yaml", ".yml", ".log", ".ini", ".toml", ".xml", ".csv", ".tsv",
        ".ts", ".jsx", ".tsx", ".cs", ".sql",
        ".go", ".rs", ".java", ".c", ".cpp", ".h", ".hpp", ".kt", ".swift",
        ".vue", ".svelte", ".css", ".scss", ".less", ".ipynb", ".graphql", ".proto",
        ".html", ".htm"
    };

    private static readonly HashSet<string> ExecutableOrScriptExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".bat", ".cmd", ".js", ".jse", ".mjs", ".cjs",
        ".ps1", ".psm1", ".psd1", ".sh", ".bash", ".zsh",
        ".py", ".pyw", ".pyc", ".pyo",
        ".vbs", ".vbe", ".wsf", ".wsh", ".hta",
        ".com", ".exe", ".msi", ".msp", ".scr", ".reg",
        ".pif", ".lnk", ".msc", ".cpl", ".dll", ".jar", ".inf"
    };

    private static readonly HashSet<string> OfficeTemplateAndShowExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".dotx", ".xltx", ".potx", ".ppsx"
    };

    private static readonly HashSet<string> ReservedDeviceNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
    };

    private static readonly string[] HardSecretSegmentNames = new string[]
    {
        ".ssh", ".aws", ".gnupg", ".kube", ".azure", ".gcloud",
        ".npmrc", ".pypirc", ".netrc", ".git-credentials"
    };

    private static readonly string[] SoftProtectedSegmentNames = new string[]
    {
        ".docker", "office-jobs"
    };

    private static readonly string[] SecretPathRoots = new string[]
    {
        "\\mozilla\\firefox\\profiles\\",
        "\\appdata\\roaming\\microsoft\\protect\\",
        "\\appdata\\roaming\\microsoft\\credentials\\",
        "\\appdata\\local\\microsoft\\credentials\\",
        "\\appdata\\roaming\\microsoft\\vault\\",
        "\\appdata\\local\\microsoft\\vault\\",
        "\\appdata\\roaming\\microsoft\\systemcertificates\\"
    };

    private static readonly string[] BrowserSecretTokens = new string[]
    {
        "\\login data",
        "\\login data for account",
        "\\cookies",
        "\\cookies-journal",
        "\\local state",
        "\\web data",
        "\\secure preferences",
        "\\preferences",
        "\\history",
        "\\network\\cookies"
    };

    private static readonly string[] BrowserProfileRoots = new string[]
    {
        "\\google\\chrome\\user data\\",
        "\\microsoft\\edge\\user data\\",
        "\\microsoft\\edge beta\\user data\\",
        "\\microsoft\\edge dev\\user data\\",
        "\\bravesoftware\\brave-browser\\user data\\",
        "\\vivaldi\\user data\\",
        "\\chromium\\user data\\",
        "\\opera software\\"
    };

    private const uint GenericRead = 0x80000000;
    private const uint FileReadAttributes = 0x0080;
    private const uint FileShareAll = 0x00000001 | 0x00000002 | 0x00000004;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;
    private const uint VolumeNameDos = 0x0;
    private const uint InvalidFileAttributes = 0xFFFFFFFF;
    private const uint FileAttributeDirectory = 0x00000010;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(
        SafeFileHandle hFile,
        [Out] StringBuilder lpszFilePath,
        uint cchFilePath,
        uint dwFlags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFileAttributesW(string lpFileName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileSizeEx(SafeFileHandle hFile, out long lpFileSize);

    private static string ToWin32Path(string dosPath)
    {
        if (String.IsNullOrEmpty(dosPath)) return dosPath;
        if (dosPath.StartsWith("\\\\?\\", StringComparison.Ordinal)) return dosPath;
        if (dosPath.Length >= 248 && dosPath.Length >= 3 && IsAsciiLetter(dosPath[0]) && dosPath[1] == ':' && dosPath[2] == '\\')
        {
            return "\\\\?\\" + dosPath;
        }
        return dosPath;
    }

    private static string NormalizeLongDosPath(string candidate)
    {
        string prefix = candidate.Substring(0, 3);
        string[] rawParts = candidate.Substring(3).Split('\\');
        var kept = new List<string>(rawParts.Length);
        for (int i = 0; i < rawParts.Length; i++)
        {
            string seg = rawParts[i];
            if (seg.Length == 0 || seg == ".") continue;
            kept.Add(seg);
        }
        return kept.Count == 0 ? prefix : prefix + String.Join("\\", kept.ToArray());
    }

    private static bool TryGetFileSize(string dosPath, out long size)
    {
        size = 0;
        using (SafeFileHandle handle = CreateFileW(
            ToWin32Path(dosPath),
            FileReadAttributes,
            FileShareAll,
            IntPtr.Zero,
            OpenExisting,
            0,
            IntPtr.Zero))
        {
            if (handle == null || handle.IsInvalid) return false;
            return GetFileSizeEx(handle, out size) && size >= 0;
        }
    }

    private static string GetSafeFileName(string path)
    {
        if (String.IsNullOrEmpty(path)) return "";
        string trimmed = path.TrimEnd('\\', '/');
        if (trimmed.Length == 0) return path;
        int sep = trimmed.LastIndexOfAny(new char[] { '\\', '/' });
        return sep >= 0 && sep + 1 < trimmed.Length ? trimmed.Substring(sep + 1) : trimmed;
    }

    public static string ReadImage(Dictionary<string, object> input)
    {
        string rawPath = GetString(input, "path");
        string normalized;
        string error;
        if (!TryNormalizeLocalPath(rawPath, out normalized, out error))
        {
            return SerializeError(error);
        }

        if (IsBlockedReadPath(normalized))
        {
            return SerializeError("出于安全策略，不允许读取系统或凭据目录中的文件");
        }

        string resolved;
        bool isDir;
        if (!TryResolveExistingFinalPath(normalized, out resolved, out isDir, out error))
        {
            return SerializeError(error);
        }

        if (isDir)
        {
            return SerializeError("目标路径是文件夹，不是图片文件");
        }

        if (IsBlockedReadPath(resolved))
        {
            return SerializeError("目标链接指向受保护的系统或凭据目录，已拒绝读取");
        }

        string reqExt = GetSafeExtension(normalized);
        string resExt = GetSafeExtension(resolved);
        if (!ImageExtensions.Contains(reqExt) || !ImageExtensions.Contains(resExt))
        {
            return SerializeError("不支持的图片格式，仅支持 PNG/JPG/WEBP/GIF/BMP/SVG/TIFF");
        }

        long fileBytes;
        if (!TryGetFileSize(resolved, out fileBytes))
        {
            return SerializeError("图片文件不存在或无法读取信息");
        }
        if (fileBytes <= 0)
        {
            return SerializeError("图片文件为空");
        }
        if (fileBytes > MaxImageFileBytes)
        {
            return SerializeError("图片文件超过 15 MB 限制");
        }

        byte[] rawBytes;
        try
        {
            rawBytes = ReadFileCapped(resolved, MaxImageFileBytes);
        }
        catch (Exception ex)
        {
            return SerializeError("无法读取图片内容：" + ex.Message);
        }

        if (rawBytes == null || rawBytes.Length == 0)
        {
            return SerializeError("图片文件为空");
        }

        long actualBytes = rawBytes.LongLength;
        string sha256;
        using (var hash = System.Security.Cryptography.SHA256.Create())
            sha256 = BitConverter.ToString(hash.ComputeHash(rawBytes)).Replace("-", "").ToLowerInvariant();
        string mime = MimeForExtension(resExt);
        string fileName = GetSafeFileName(resolved);
        if (resExt==".svg")
        {
            if (actualBytes>MaxRawBytesForInline) return SerializeError("SVG 超出内联预览容量限制");
            try
            {
                var settings=new System.Xml.XmlReaderSettings { DtdProcessing=System.Xml.DtdProcessing.Ignore, XmlResolver=null };
                using (var stream=new MemoryStream(rawBytes,false))
                using (var xml=System.Xml.XmlReader.Create(stream,settings)) {
                    xml.MoveToContent();
                    if (xml.LocalName!="svg" || xml.NamespaceURI!="http://www.w3.org/2000/svg")
                        return SerializeError("SVG 文件格式无效");
                }
            } catch (System.Xml.XmlException) { return SerializeError("SVG 文件格式无效"); }
            return Json.Serialize(new {ok=true,mime="image/svg+xml",base64=Convert.ToBase64String(rawBytes),
                bytes=actualBytes,sha256,name=fileName,path=resolved,downscaled=false});
        }

        if (String.Equals(resExt, ".webp", StringComparison.OrdinalIgnoreCase))
        {
            int webpW;
            int webpH;
            if (!TryReadWebpDimensions(rawBytes, out webpW, out webpH))
            {
                return SerializeError("无效的 WebP 图片文件");
            }
            if (actualBytes > MaxRawBytesForInline)
            {
                int webpOrigW;
                int webpOrigH;
                int webpOutW;
                int webpOutH;
                string webpOutMime;
                byte[] webpEncoded;
                string webpErr;
                if (!TryDownscaleWebp(rawBytes, webpW, webpH, out webpOrigW, out webpOrigH, out webpOutW, out webpOutH, out webpOutMime, out webpEncoded, out webpErr))
                {
                    return SerializeError(String.IsNullOrEmpty(webpErr) ? "WebP 图片超过内联显示容量限制，请点击打开或定位查看原图" : webpErr);
                }
                return Json.Serialize(new
                {
                    ok = true,
                    mime = webpOutMime,
                    base64 = Convert.ToBase64String(webpEncoded),
                    width = webpOutW,
                    height = webpOutH,
                    origWidth = webpOrigW,
                    origHeight = webpOrigH,
                    bytes = actualBytes, sha256 = sha256,
                    name = fileName,
                    path = resolved,
                    downscaled = true
                });
            }
            return Json.Serialize(new
            {
                ok = true,
                mime = mime,
                base64 = Convert.ToBase64String(rawBytes),
                width = webpW,
                height = webpH,
                origWidth = webpW,
                origHeight = webpH,
                bytes = actualBytes, sha256 = sha256,
                name = fileName,
                path = resolved,
                downscaled = false
            });
        }

        bool isTiff=resExt==".tif" || resExt==".tiff";
        if (!isTiff && (String.Equals(resExt, ".gif", StringComparison.OrdinalIgnoreCase) || IsGifMagic(rawBytes)))
        {
            int gifW;
            int gifH;
            if (!TryReadGifDimensions(rawBytes, out gifW, out gifH))
            {
                return SerializeError("无效的 GIF 图片文件");
            }
            bool isAnimatedGif = IsAnimatedGif(rawBytes);
            if (actualBytes <= MaxRawBytesForGifPassthrough)
            {
                return Json.Serialize(new
                {
                    ok = true,
                    mime = "image/gif",
                    base64 = Convert.ToBase64String(rawBytes),
                    width = gifW,
                    height = gifH,
                    origWidth = gifW,
                    origHeight = gifH,
                    bytes = actualBytes, sha256 = sha256,
                    name = fileName,
                    path = resolved,
                    downscaled = false,
                    animated = isAnimatedGif
                });
            }
            if (isAnimatedGif)
            {
                return SerializeError("动态 GIF 超过 8 MB 内联传输上限，请点击打开或定位查看原动图");
            }
        }

        int origWidth;
        int origHeight;
        bool needsDownscale = isTiff || actualBytes > MaxRawBytesForInline;

        if (!needsDownscale)
        {
            try
            {
                using (var ms = new MemoryStream(rawBytes, false))
                using (var img = Image.FromStream(ms, false, false))
                {
                    origWidth = img.Width;
                    origHeight = img.Height;
                }
            }
            catch
            {
                return SerializeError("图片文件损坏或格式无效");
            }

            return Json.Serialize(new
            {
                ok = true,
                mime = mime,
                base64 = Convert.ToBase64String(rawBytes),
                width = origWidth,
                height = origHeight,
                origWidth = origWidth,
                origHeight = origHeight,
                bytes = actualBytes, sha256 = sha256,
                name = fileName,
                path = resolved,
                downscaled = false
            });
        }

        byte[] encodedBytes;
        string outMime;
        int outWidth;
        int outHeight;
        if (!TryDownscaleImage(rawBytes, resExt, out origWidth, out origHeight, out outWidth, out outHeight, out outMime, out encodedBytes, out error))
        {
            return SerializeError(error);
        }

        return Json.Serialize(new
        {
            ok = true,
            mime = outMime,
            base64 = Convert.ToBase64String(encodedBytes),
            width = outWidth,
            height = outHeight,
            origWidth = origWidth,
            origHeight = origHeight,
            bytes = actualBytes, sha256 = sha256,
            name = fileName,
            path = resolved,
            downscaled = !isTiff || outWidth!=origWidth || outHeight!=origHeight
        });
    }

    public static string OpenFile(Dictionary<string, object> input, Func<string> launchError, Action<ProcessStartInfo> launch)
    {
        string rawPath = GetString(input, "path");
        string mode = (GetString(input, "mode") ?? "open").Trim().ToLowerInvariant();
        if (mode.Length == 0)
        {
            mode = "open";
        }
        if (mode != "open" && mode != "reveal")
        {
            return SerializeError("不支持的打开模式");
        }

        string normalized;
        string error;
        if (!TryNormalizeLocalPath(rawPath, out normalized, out error))
        {
            return SerializeError(error);
        }

        bool allowProtectedRead = IsAutonomousProtectedReadAllowed();
        if (IsBlockedSecretPath(normalized, allowProtectedRead))
        {
            return SerializeError("出于安全策略，不允许访问凭据或浏览器敏感目录");
        }

        string resolved;
        bool isDir;
        if (!TryResolveExistingFinalPath(normalized, out resolved, out isDir, out error))
        {
            return SerializeError(error);
        }

        if (IsBlockedSecretPath(resolved, allowProtectedRead))
        {
            return SerializeError("目标链接指向受保护的凭据目录，已拒绝访问");
        }

        bool canDirectOpen = false;
        if (isDir)
        {
            canDirectOpen = true;
        }
        else
        {
            string reqExt = GetSafeExtension(normalized);
            string resExt = GetSafeExtension(resolved);
            canDirectOpen = IsSafeOpenExtensionPair(reqExt, resExt);
        }

        bool shouldReveal = (mode == "reveal") || !canDirectOpen;
        try
        {
            ProcessStartInfo info;
            if (shouldReveal || isDir)
            {
                string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
                string args;
                if (!shouldReveal || (isDir && resolved.Length <= 3))
                {
                    args = "\"" + resolved + "\"";
                }
                else
                {
                    args = "/select,\"" + resolved + "\"";
                }
                info = new ProcessStartInfo(explorer, args);
                info.UseShellExecute = false;
            }
            else
            {
                info = new ProcessStartInfo(resolved);
                info.Verb = "open";
                info.UseShellExecute = true;
            }
            error = launchError();
            if (error != null) return SerializeError(error);
            try
            {
                launch(info);
                return Json.Serialize(new {ok = true, action = shouldReveal ? "revealed" : "opened", path = resolved});
            }
            catch (Win32Exception wex)
            {
                // ERROR_NO_ASSOCIATION (1155): Windows has no default app bound for extensions like .json/.md/.yaml
                if (!shouldReveal && !isDir && wex.NativeErrorCode == 1155)
                {
                    string ext = GetSafeExtension(resolved);
                    if (TextFallbackOpenExtensions.Contains(ext))
                    {
                        string notepad = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "notepad.exe");
                        var fallback = new ProcessStartInfo(notepad, "\"" + resolved + "\"");
                        fallback.UseShellExecute = false;
                        launch(fallback);
                        return Json.Serialize(new {ok = true, action = "opened", fallback = "notepad", path = resolved});
                    }
                    string explorer = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
                    var revealFallback = new ProcessStartInfo(explorer, "/select,\"" + resolved + "\"");
                    revealFallback.UseShellExecute = false;
                    launch(revealFallback);
                    return Json.Serialize(new {ok = true, action = "revealed", fallback = "explorer", path = resolved});
                }
                throw;
            }
        }
        catch (Exception ex)
        {
            return SerializeError("无法打开目标路径：" + ex.Message);
        }
    }

    public static string StatPaths(Dictionary<string, object> input)
    {
        var items = new Dictionary<string, object>(StringComparer.Ordinal);
        if (input == null)
        {
            return Json.Serialize(new { ok = true, items = items, truncated = false, total = 0, limit = MaxStatBatch });
        }

        object rawObj;
        if (!input.TryGetValue("paths", out rawObj) || rawObj == null)
        {
            return Json.Serialize(new { ok = true, items = items, truncated = false, total = 0, limit = MaxStatBatch });
        }

        var rawList = rawObj as IEnumerable;
        if (rawList == null || rawObj is string)
        {
            return SerializeError("paths 参数必须是数组");
        }

        int count = 0;
        int total = 0;
        bool truncated = false;
        foreach (object entry in rawList)
        {
            string rawPath = entry as string;
            if (rawPath == null)
            {
                continue;
            }
            total++;
            if (items.ContainsKey(rawPath))
            {
                continue;
            }
            if (count >= MaxStatBatch)
            {
                truncated = true;
                continue;
            }
            count++;
            items[rawPath] = StatSinglePath(rawPath);
        }

        return Json.Serialize(new { ok = true, items = items, truncated = truncated, total = total, limit = MaxStatBatch });
    }

    private static Dictionary<string, object> StatSinglePath(string rawPath)
    {
        bool allowProtectedRead = IsAutonomousProtectedReadAllowed();
        string normalized;
        string error;
        if (!TryNormalizeLocalPath(rawPath, out normalized, out error) || IsBlockedSecretPath(normalized, allowProtectedRead))
        {
            return MissingStatEntry();
        }

        string resolved;
        bool isDir;
        if (!TryResolveExistingFinalPath(normalized, out resolved, out isDir, out error) || IsBlockedSecretPath(resolved, allowProtectedRead))
        {
            return MissingStatEntry();
        }

        long size = 0;
        if (!isDir)
        {
            if (!TryGetFileSize(resolved, out size))
            {
                return MissingStatEntry();
            }
        }

        string reqExt = isDir ? "" : GetSafeExtension(normalized);
        string resExt = isDir ? "" : GetSafeExtension(resolved);
        bool blockedRead = IsBlockedReadPath(normalized) || IsBlockedReadPath(resolved);
        bool isImage = !isDir && !blockedRead &&
                       ImageExtensions.Contains(reqExt) && ImageExtensions.Contains(resExt) &&
                       size > 0 && size <= MaxImageFileBytes;
        bool safeOpen = isDir || IsSafeOpenExtensionPair(reqExt, resExt);

        string name = GetSafeFileName(resolved);
        if (String.IsNullOrEmpty(name))
        {
            name = resolved;
        }

        var result = new Dictionary<string, object>(8);
        result["exists"] = true;
        result["isDir"] = isDir;
        result["size"] = size;
        result["ext"] = resExt;
        result["isImage"] = isImage;
        result["safeOpen"] = safeOpen;
        result["name"] = name;
        result["resolved"] = resolved;
        return result;
    }

    private static Dictionary<string, object> MissingStatEntry()
    {
        var result = new Dictionary<string, object>(8);
        result["exists"] = false;
        result["isDir"] = false;
        result["size"] = 0L;
        result["ext"] = "";
        result["isImage"] = false;
        result["safeOpen"] = false;
        result["name"] = "";
        result["resolved"] = "";
        return result;
    }

    private static bool IsSafeOpenExtensionPair(string reqExt, string resExt)
    {
        if (String.IsNullOrEmpty(reqExt) || String.IsNullOrEmpty(resExt))
        {
            return false;
        }
        if (ExecutableOrScriptExtensions.Contains(reqExt) || ExecutableOrScriptExtensions.Contains(resExt))
        {
            return false;
        }
        if (SafeOpenExtensions.Contains(reqExt) && SafeOpenExtensions.Contains(resExt)) return true;
        return String.Equals(reqExt, resExt, StringComparison.OrdinalIgnoreCase) &&
               OfficeTemplateAndShowExtensions.Contains(resExt) && ProjectFolderHost.ReadEffectivePolicyV2().Mode == "autonomous";
    }

    private static bool TryNormalizeLocalPath(string rawPath, out string normalized, out string error)
    {
        normalized = null;
        error = null;

        if (String.IsNullOrWhiteSpace(rawPath))
        {
            error = "路径不能为空";
            return false;
        }

        string candidate = rawPath.Trim();
        if (candidate.Length > MaxPathChars)
        {
            error = "路径过长";
            return false;
        }

        if (candidate.StartsWith("file://", StringComparison.OrdinalIgnoreCase))
        {
            if (!candidate.StartsWith("file:///", StringComparison.OrdinalIgnoreCase))
            {
                error = "不支持网络或非本机 file:// 路径";
                return false;
            }
            string rest = candidate.Substring(8);
            try
            {
                rest = Uri.UnescapeDataString(rest);
            }
            catch
            {
                error = "file:/// 路径编码无效";
                return false;
            }
            candidate = rest.Trim();
        }

        for (int i = 0; i < candidate.Length; i++)
        {
            char c = candidate[i];
            if (c < 32 || c == '"' || c == '*' || c == '?' || c == '<' || c == '>' || c == '|')
            {
                error = "路径包含非法字符";
                return false;
            }
        }

        candidate = candidate.Replace('/', '\\');

        if (candidate.StartsWith("\\\\", StringComparison.Ordinal))
        {
            error = "不支持 UNC 或设备路径";
            return false;
        }

        if (candidate.Length < 3 || !IsAsciiLetter(candidate[0]) || candidate[1] != ':' || candidate[2] != '\\')
        {
            error = "仅支持本机绝对盘符路径（如 C:\\...）";
            return false;
        }

        if (candidate.IndexOf(':', 2) >= 0)
        {
            error = "不支持包含附加数据流或多余冒号的路径";
            return false;
        }

        string[] segments = candidate.Substring(3).Split('\\');
        for (int i = 0; i < segments.Length; i++)
        {
            string seg = segments[i];
            if (seg == "..")
            {
                error = "路径不允许包含上级目录跳转（..）";
                return false;
            }
            if (seg.Length > 0)
            {
                string stem = seg;
                int dot = stem.IndexOf('.');
                if (dot >= 0)
                {
                    stem = stem.Substring(0, dot);
                }
                if (ReservedDeviceNames.Contains(stem.TrimEnd(' ')))
                {
                    error = "不支持系统设备名路径";
                    return false;
                }
            }
        }

        string full;
        if (candidate.Length >= 248)
        {
            full = NormalizeLongDosPath(candidate);
        }
        else
        {
            try
            {
                full = Path.GetFullPath(candidate);
            }
            catch (PathTooLongException)
            {
                full = NormalizeLongDosPath(candidate);
            }
            catch
            {
                error = "路径格式无效";
                return false;
            }
        }

        if (full.Length < 3 || full.StartsWith("\\\\", StringComparison.Ordinal) ||
            !IsAsciiLetter(full[0]) || full[1] != ':' || full[2] != '\\' || full.IndexOf(':', 2) >= 0)
        {
            error = "规范化后的路径无效";
            return false;
        }

        normalized = full;
        return true;
    }

    private static bool TryResolveExistingFinalPath(string normalizedPath, out string resolved, out bool isDir, out string error)
    {
        resolved = null;
        isDir = false;
        error = null;

        string win32Input = ToWin32Path(normalizedPath);
        uint rawAttrs = GetFileAttributesW(win32Input);
        if (rawAttrs == InvalidFileAttributes)
        {
            error = "文件或文件夹不存在";
            return false;
        }
        isDir = (rawAttrs & FileAttributeDirectory) != 0;

        using (SafeFileHandle handle = CreateFileW(
            win32Input,
            FileReadAttributes,
            FileShareAll,
            IntPtr.Zero,
            OpenExisting,
            FileFlagBackupSemantics,
            IntPtr.Zero))
        {
            if (handle == null || handle.IsInvalid)
            {
                error = "无法验证目标真实路径";
                return false;
            }

            uint needed = GetFinalPathNameByHandleW(handle, null, 0, VolumeNameDos);
            if (needed == 0 || needed > MaxPathChars)
            {
                error = "无法解析目标真实路径";
                return false;
            }

            string finalPath = null;
            uint cap = needed + 2;
            for (int attempt = 0; attempt < 2; attempt++)
            {
                if (cap > (uint)MaxPathChars + 8)
                {
                    error = "无法读取目标真实路径";
                    return false;
                }
                var sb = new StringBuilder((int)cap);
                uint written = GetFinalPathNameByHandleW(handle, sb, (uint)sb.Capacity, VolumeNameDos);
                if (written == 0)
                {
                    error = "无法读取目标真实路径";
                    return false;
                }
                if (written < (uint)sb.Capacity)
                {
                    finalPath = sb.ToString(0, (int)written);
                    break;
                }
                cap = written + 2;
            }
            if (String.IsNullOrEmpty(finalPath))
            {
                error = "无法读取目标真实路径";
                return false;
            }

            if (finalPath.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase))
            {
                error = "目标链接指向网络共享路径，已拒绝";
                return false;
            }
            string finalWin32 = finalPath;
            string displayPath = finalPath.StartsWith("\\\\?\\", StringComparison.Ordinal)
                ? finalPath.Substring(4)
                : finalPath;

            if (displayPath.Length < 3 || displayPath.StartsWith("\\\\", StringComparison.Ordinal) ||
                !IsAsciiLetter(displayPath[0]) || displayPath[1] != ':' || displayPath[2] != '\\' || displayPath.IndexOf(':', 2) >= 0)
            {
                error = "目标真实路径不在本机盘符内";
                return false;
            }

            uint finalAttrs = GetFileAttributesW(finalWin32);
            if (finalAttrs == InvalidFileAttributes)
            {
                finalAttrs = GetFileAttributesW(ToWin32Path(displayPath));
            }
            if (finalAttrs == InvalidFileAttributes)
            {
                error = "目标真实路径不可访问";
                return false;
            }
            isDir = (finalAttrs & FileAttributeDirectory) != 0;

            resolved = displayPath;
            return true;
        }
    }

    internal static bool IsAutonomousProtectedReadAllowed()
    {
        try
        {
            var policy = ProjectFolderHost.ReadEffectivePolicyV2();
            if (policy == null || policy.Corrupt) return false;
            if (!String.Equals(policy.Mode, "autonomous", StringComparison.Ordinal)) return false;
            bool allow;
            return policy.Overrides != null && policy.Overrides.TryGetValue("allow_protected_read", out allow) && allow;
        }
        catch
        {
            return false;
        }
    }

    private static bool IsBlockedReadPath(string fullPath)
    {
        if (String.IsNullOrEmpty(fullPath) || fullPath.Length < 3)
        {
            return true;
        }
        bool allowProtectedRead = IsAutonomousProtectedReadAllowed();
        if (IsBlockedSecretPath(fullPath, allowProtectedRead))
        {
            return true;
        }

        string tail = fullPath.Substring(2); // starts with '\'
        string tailWithSlash = tail.EndsWith("\\", StringComparison.Ordinal) ? tail : tail + "\\";

        // Always protect Windows system volume / recovery partitions (A-class boundary).
        if (tailWithSlash.StartsWith("\\System Volume Information\\", StringComparison.OrdinalIgnoreCase) ||
            tailWithSlash.StartsWith("\\Recovery\\", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        // Wave 6A Policy v2: when mode=="autonomous" && allow_protected_read==true,
        // allow read-only media preview in ordinary/software/config directories without weakening A-class security.
        if (allowProtectedRead)
        {
            return false;
        }

        if (tailWithSlash.StartsWith("\\Windows\\", StringComparison.OrdinalIgnoreCase) ||
            tailWithSlash.StartsWith("\\Program Files\\", StringComparison.OrdinalIgnoreCase) ||
            tailWithSlash.StartsWith("\\Program Files (x86)\\", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        if (IsSameOrUnder(fullPath, winDir))
        {
            return true;
        }
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        if (IsSameOrUnder(fullPath, pf))
        {
            return true;
        }
        string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        if (IsSameOrUnder(fullPath, pf86))
        {
            return true;
        }

        return false;
    }

    private static bool IsBlockedSecretPath(string fullPath, bool allowProtectedRead = false)
    {
        if (String.IsNullOrEmpty(fullPath) || fullPath.Length < 3)
        {
            return true;
        }

        string lower = fullPath.ToLowerInvariant();
        string lowerWithSlash = lower.EndsWith("\\", StringComparison.Ordinal) ? lower : lower + "\\";

        string[] segments = lower.Substring(3).Split('\\');
        for (int i = 0; i < segments.Length; i++)
        {
            string seg = segments[i];
            bool exampleFile = i == segments.Length - 1 && seg == ".env.example";
            if (seg == ".env" || (seg.StartsWith(".env.", StringComparison.Ordinal) && !exampleFile) ||
                seg.StartsWith(".git-credentials", StringComparison.Ordinal) ||
                seg.StartsWith(".npmrc", StringComparison.Ordinal) ||
                seg.StartsWith(".pypirc", StringComparison.Ordinal) ||
                seg.StartsWith(".netrc", StringComparison.Ordinal))
            {
                return true;
            }
            for (int j = 0; j < HardSecretSegmentNames.Length; j++)
            {
                if (seg == HardSecretSegmentNames[j])
                {
                    return true;
                }
            }
            if (!allowProtectedRead)
            {
                for (int j = 0; j < SoftProtectedSegmentNames.Length; j++)
                {
                    if (seg == SoftProtectedSegmentNames[j])
                    {
                        return true;
                    }
                }
            }
        }

        for (int i = 0; i < SecretPathRoots.Length; i++)
        {
            if (lowerWithSlash.IndexOf(SecretPathRoots[i], StringComparison.Ordinal) >= 0)
            {
                return true;
            }
        }

        for (int i = 0; i < BrowserProfileRoots.Length; i++)
        {
            if (lowerWithSlash.IndexOf(BrowserProfileRoots[i], StringComparison.Ordinal) >= 0)
            {
                return true;
            }
        }

        if (lowerWithSlash.IndexOf("\\user data\\", StringComparison.Ordinal) >= 0)
        {
            for (int i = 0; i < BrowserSecretTokens.Length; i++)
            {
                string tok = BrowserSecretTokens[i];
                if (lower.EndsWith(tok, StringComparison.Ordinal) ||
                    lowerWithSlash.IndexOf(tok + "\\", StringComparison.Ordinal) >= 0)
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static bool IsSameOrUnder(string path, string root)
    {
        if (String.IsNullOrEmpty(root))
        {
            return false;
        }
        string normRoot = root.TrimEnd('\\');
        if (String.Equals(path.TrimEnd('\\'), normRoot, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return path.StartsWith(normRoot + "\\", StringComparison.OrdinalIgnoreCase);
    }

    private static byte[] ReadFileCapped(string path, long maxBytes)
    {
        SafeFileHandle handle = CreateFileW(
            ToWin32Path(path),
            GenericRead,
            FileShareAll,
            IntPtr.Zero,
            OpenExisting,
            0,
            IntPtr.Zero);
        if (handle == null || handle.IsInvalid)
        {
            int err = Marshal.GetLastWin32Error();
            if (handle != null) handle.Dispose();
            throw new IOException("无法打开文件（错误码 " + err + "）");
        }
        using (var fs = new FileStream(handle, FileAccess.Read))
        {
            if (fs.Length > maxBytes)
            {
                throw new IOException("文件超过 15 MB 限制");
            }
            int expected = (int)fs.Length;
            using (var ms = new MemoryStream(expected > 0 ? expected : 4096))
            {
                byte[] buffer = new byte[65536];
                long total = 0;
                int read;
                while ((read = fs.Read(buffer, 0, buffer.Length)) > 0)
                {
                    total += read;
                    if (total > maxBytes)
                    {
                        throw new IOException("文件超过 15 MB 限制");
                    }
                    ms.Write(buffer, 0, read);
                }
                return ms.ToArray();
            }
        }
    }

    internal static bool IsGifMagic(byte[] data)
    {
        if (data == null || data.Length < 10) return false;
        return data[0] == 0x47 && data[1] == 0x49 && data[2] == 0x46 && data[3] == 0x38 &&
               (data[4] == 0x37 || data[4] == 0x39) && data[5] == 0x61; // GIF87a or GIF89a
    }

    internal static bool TryReadGifDimensions(byte[] data, out int width, out int height)
    {
        width = 0;
        height = 0;
        if (!IsGifMagic(data) || data.Length < 10) return false;
        width = data[6] | (data[7] << 8);
        height = data[8] | (data[9] << 8);
        return width > 0 && height > 0;
    }

    internal static bool IsAnimatedGif(byte[] data)
    {
        if (!IsGifMagic(data) || data.Length < 14) return false;
        int pos = 10;
        byte packed = data[pos];
        pos += 3; // packed, bgColor, pixelAspect
        if ((packed & 0x80) != 0)
        {
            int gctSize = 3 * (1 << ((packed & 0x07) + 1));
            pos += gctSize;
        }
        int frames = 0;
        int len = data.Length;
        while (pos < len)
        {
            byte intro = data[pos++];
            if (intro == 0x3B) break; // GIF trailer
            if (intro == 0x2C) // Image Descriptor
            {
                frames++;
                if (frames >= 2) return true;
                if (pos + 9 > len) break;
                byte imgPacked = data[pos + 8];
                pos += 9;
                if ((imgPacked & 0x80) != 0)
                {
                    int lctSize = 3 * (1 << ((imgPacked & 0x07) + 1));
                    pos += lctSize;
                }
                if (pos >= len) break;
                pos++; // LZW minimum code size
                while (pos < len)
                {
                    int subLen = data[pos++];
                    if (subLen == 0) break;
                    pos += subLen;
                }
            }
            else if (intro == 0x21) // Extension block
            {
                if (pos >= len) break;
                pos++; // extension label
                while (pos < len)
                {
                    int subLen = data[pos++];
                    if (subLen == 0) break;
                    pos += subLen;
                }
            }
            else if (intro == 0x00)
            {
                continue;
            }
            else
            {
                break;
            }
        }
        return frames >= 2;
    }

    private static bool TryDownscaleImage(
        byte[] rawBytes,
        string ext,
        out int origWidth,
        out int origHeight,
        out int outWidth,
        out int outHeight,
        out string outMime,
        out byte[] outBytes,
        out string error)
    {
        origWidth = 0;
        origHeight = 0;
        outWidth = 0;
        outHeight = 0;
        outMime = "image/jpeg";
        outBytes = null;
        error = null;

        if (IsGifMagic(rawBytes) && IsAnimatedGif(rawBytes))
        {
            error = "动态 GIF 禁止压缩为静态单帧 JPEG，请缩小至 8 MB 内或直接打开原文件";
            return false;
        }

        try
        {
            using (var srcStream = new MemoryStream(rawBytes, false))
            using (var srcImg = Image.FromStream(srcStream, true, true))
            {
                bool tiff=ext==".tif" || ext==".tiff";
                if(tiff && srcImg.RawFormat.Guid!=ImageFormat.Tiff.Guid) {error="TIFF 文件格式无效";return false;}
                ApplyExifOrientation(srcImg);
                origWidth = srcImg.Width;
                origHeight = srcImg.Height;
                if (origWidth <= 0 || origHeight <= 0)
                {
                    error = "图片尺寸无效";
                    return false;
                }

                bool isPngWithAlpha = String.Equals(ext, ".png", StringComparison.OrdinalIgnoreCase) &&
                                      Image.IsAlphaPixelFormat(srcImg.PixelFormat);

                // First attempt: max edge 1800px. Preserve PNG if alpha PNG fits under limit.
                int firstW;
                int firstH;
                ComputeScaledSize(origWidth, origHeight, 1800, out firstW, out firstH);

                if (isPngWithAlpha)
                {
                    byte[] pngTry = RenderToBytes(srcImg, firstW, firstH, true, 0L);
                    if (pngTry.Length <= MaxRawBytesForInline)
                    {
                        outWidth = firstW;
                        outHeight = firstH;
                        outMime = "image/png";
                        outBytes = pngTry;
                        return true;
                    }
                }

                // Progressive JPEG fallback guaranteed to fit safely below 1 MB native messaging cap.
                int[] edges = new int[] { 1800, 1600, 1280, 960, 720, 512 };
                long[] qualities = new long[] { 85L, 80L, 75L, 70L, 65L, 55L };

                for (int i = 0; i < edges.Length; i++)
                {
                    int targetW;
                    int targetH;
                    ComputeScaledSize(origWidth, origHeight, edges[i], out targetW, out targetH);
                    byte[] encoded = RenderToBytes(srcImg, targetW, targetH, tiff, qualities[i]);
                    if (encoded.Length <= MaxRawBytesForInline)
                    {
                        outWidth = targetW;
                        outHeight = targetH;
                        outMime = tiff?"image/png":"image/jpeg";
                        outBytes = encoded;
                        return true;
                    }
                }

                error = "图片缩放后仍超出内联传输容量限制";
                return false;
            }
        }
        catch (Exception ex)
        {
            error = "图片解码或缩放失败：" + ex.Message;
            return false;
        }
    }

    private static void ApplyExifOrientation(Image img)
    {
        const int ExifOrientationId = 0x0112;
        try
        {
            if (Array.IndexOf(img.PropertyIdList, ExifOrientationId) < 0) return;
            PropertyItem prop = img.GetPropertyItem(ExifOrientationId);
            if (prop == null || prop.Value == null || prop.Value.Length < 2) return;
            ushort orientation = BitConverter.ToUInt16(prop.Value, 0);
            RotateFlipType flip = RotateFlipType.RotateNoneFlipNone;
            switch (orientation)
            {
                case 2: flip = RotateFlipType.RotateNoneFlipX; break;
                case 3: flip = RotateFlipType.Rotate180FlipNone; break;
                case 4: flip = RotateFlipType.Rotate180FlipX; break;
                case 5: flip = RotateFlipType.Rotate90FlipX; break;
                case 6: flip = RotateFlipType.Rotate90FlipNone; break;
                case 7: flip = RotateFlipType.Rotate270FlipX; break;
                case 8: flip = RotateFlipType.Rotate270FlipNone; break;
            }
            if (flip != RotateFlipType.RotateNoneFlipNone)
            {
                img.RotateFlip(flip);
            }
            try { img.RemovePropertyItem(ExifOrientationId); } catch { }
        }
        catch { }
    }

    private static void ComputeScaledSize(int width, int height, int maxEdge, out int outW, out int outH)
    {
        int longest = Math.Max(width, height);
        if (longest <= maxEdge)
        {
            outW = width;
            outH = height;
            return;
        }
        double scale = (double)maxEdge / (double)longest;
        outW = Math.Max(1, (int)Math.Round(width * scale));
        outH = Math.Max(1, (int)Math.Round(height * scale));
    }

    private static byte[] RenderToBytes(Image src, int targetW, int targetH, bool asPng, long jpegQuality)
    {
        PixelFormat fmt = asPng ? PixelFormat.Format32bppArgb : PixelFormat.Format24bppRgb;
        using (var bmp = new Bitmap(targetW, targetH, fmt))
        {
            bmp.SetResolution(96f, 96f);
            using (var g = Graphics.FromImage(bmp))
            {
                g.CompositingMode = CompositingMode.SourceOver;
                g.CompositingQuality = CompositingQuality.HighQuality;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = SmoothingMode.HighQuality;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                if (!asPng)
                {
                    g.Clear(Color.White);
                }
                else
                {
                    g.Clear(Color.Transparent);
                }
                using (var attrs = new ImageAttributes())
                {
                    attrs.SetWrapMode(WrapMode.TileFlipXY);
                    g.DrawImage(src, new Rectangle(0, 0, targetW, targetH), 0, 0, src.Width, src.Height, GraphicsUnit.Pixel, attrs);
                }
            }

            using (var outMs = new MemoryStream())
            {
                if (asPng)
                {
                    bmp.Save(outMs, ImageFormat.Png);
                }
                else
                {
                    ImageCodecInfo jpegCodec = FindJpegCodec();
                    if (jpegCodec != null)
                    {
                        using (var encParams = new EncoderParameters(1))
                        using (var qualityParam = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, jpegQuality))
                        {
                            encParams.Param[0] = qualityParam;
                            bmp.Save(outMs, jpegCodec, encParams);
                        }
                    }
                    else
                    {
                        bmp.Save(outMs, ImageFormat.Jpeg);
                    }
                }
                return outMs.ToArray();
            }
        }
    }

    private static readonly ImageCodecInfo CachedJpegCodec = ResolveJpegCodec();

    private static ImageCodecInfo FindJpegCodec()
    {
        return CachedJpegCodec;
    }

    private static ImageCodecInfo ResolveJpegCodec()
    {
        try
        {
            ImageCodecInfo[] codecs = ImageCodecInfo.GetImageEncoders();
            for (int i = 0; i < codecs.Length; i++)
            {
                if (codecs[i].FormatID == ImageFormat.Jpeg.Guid)
                {
                    return codecs[i];
                }
            }
        }
        catch { }
        return null;
    }

    private static readonly Encoding Utf8NoBom = new UTF8Encoding(false, true);

    private static string ResolveOfficePython()
    {
        try
        {
            string folder = AppDomain.CurrentDomain.BaseDirectory;
            string pointerFile = Path.Combine(folder, "project-python.txt");
            if (File.Exists(pointerFile))
            {
                string candidate = File.ReadAllText(pointerFile, Utf8NoBom).Trim().TrimStart('\uFEFF');
                if (!String.IsNullOrEmpty(candidate) && File.Exists(candidate))
                {
                    return candidate;
                }
            }
            string venvPython = Path.GetFullPath(Path.Combine(folder, "..", "office-python", "Scripts", "python.exe"));
            if (File.Exists(venvPython))
            {
                return venvPython;
            }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string tempDir = Path.GetFullPath(Path.GetTempPath()).TrimEnd('\\') + "\\";
            string cwd = Path.GetFullPath(Environment.CurrentDirectory).TrimEnd('\\') + "\\";
            string[] dirs = pathEnv.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string dir = (dirs[i] ?? "").Trim().Trim('"');
                if (String.IsNullOrEmpty(dir) || !Path.IsPathRooted(dir)) continue;
                string fullDir;
                try { fullDir = Path.GetFullPath(dir).TrimEnd('\\') + "\\"; }
                catch { continue; }
                if (fullDir.StartsWith(tempDir, StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(fullDir, cwd, StringComparison.OrdinalIgnoreCase)) continue;
                if (fullDir.IndexOf("\\Microsoft\\WindowsApps\\", StringComparison.OrdinalIgnoreCase) >= 0) continue;
                string py = Path.Combine(fullDir, "python.exe");
                if (File.Exists(py)) return py;
            }
        }
        catch { }
        return null;
    }

    private const string WebpDownscaleScript =
        "import base64, io, json, sys\n" +
        "from PIL import Image, ImageOps\n" +
        "max_raw = int(sys.argv[1])\n" +
        "raw = sys.stdin.buffer.read()\n" +
        "im = Image.open(io.BytesIO(raw))\n" +
        "try:\n" +
        "    im.seek(0)\n" +
        "except Exception:\n" +
        "    pass\n" +
        "im = im.copy()\n" +
        "try:\n" +
        "    im = ImageOps.exif_transpose(im)\n" +
        "except Exception:\n" +
        "    pass\n" +
        "ow, oh = im.size\n" +
        "if ow <= 0 or oh <= 0:\n" +
        "    sys.exit(2)\n" +
        "resample = getattr(Image, 'Resampling', Image).LANCZOS\n" +
        "has_alpha = 'A' in im.getbands()\n" +
        "edges = (1800, 1600, 1280, 960, 720, 512)\n" +
        "res = None\n" +
        "for edge, q in zip(edges, (82, 76, 70, 64, 58, 50)):\n" +
        "    longest = max(ow, oh)\n" +
        "    if longest <= edge:\n" +
        "        tw, th = ow, oh\n" +
        "    else:\n" +
        "        s = edge / float(longest)\n" +
        "        tw, th = max(1, int(round(ow * s))), max(1, int(round(oh * s)))\n" +
        "    work = im.resize((tw, th), resample) if (tw != ow or th != oh) else im\n" +
        "    work = work.convert('RGBA' if has_alpha else 'RGB')\n" +
        "    buf = io.BytesIO()\n" +
        "    try:\n" +
        "        work.save(buf, format='WEBP', quality=q, method=4)\n" +
        "        data = buf.getvalue()\n" +
        "        if len(data) <= max_raw:\n" +
        "            res = ('image/webp', tw, th, data)\n" +
        "            break\n" +
        "    except Exception:\n" +
        "        pass\n" +
        "if res is None:\n" +
        "    for edge, q in zip(edges, (85, 80, 75, 70, 65, 55)):\n" +
        "        longest = max(ow, oh)\n" +
        "        if longest <= edge:\n" +
        "            tw, th = ow, oh\n" +
        "        else:\n" +
        "            s = edge / float(longest)\n" +
        "            tw, th = max(1, int(round(ow * s))), max(1, int(round(oh * s)))\n" +
        "        work = im.resize((tw, th), resample) if (tw != ow or th != oh) else im\n" +
        "        if 'A' in work.getbands():\n" +
        "            bg = Image.new('RGB', work.size, (255, 255, 255))\n" +
        "            bg.paste(work, mask=work.split()[-1])\n" +
        "            work = bg\n" +
        "        else:\n" +
        "            work = work.convert('RGB')\n" +
        "        buf = io.BytesIO()\n" +
        "        work.save(buf, format='JPEG', quality=q, optimize=True)\n" +
        "        data = buf.getvalue()\n" +
        "        if len(data) <= max_raw:\n" +
        "            res = ('image/jpeg', tw, th, data)\n" +
        "            break\n" +
        "if res is None:\n" +
        "    sys.exit(3)\n" +
        "mime, tw, th, data = res\n" +
        "sys.stdout.write(json.dumps({'ok': True, 'mime': mime, 'width': tw, 'height': th, 'origWidth': ow, 'origHeight': oh, 'base64': base64.b64encode(data).decode('ascii')}))\n";

    private static void KillProcessTree(Process proc)
    {
        if (proc == null) return;
        int pid = 0;
        try
        {
            if (proc.HasExited) return;
            pid = proc.Id;
        }
        catch { return; }
        if (pid > 0)
        {
            try
            {
                var tk = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "taskkill.exe"), "/PID " + pid + " /T /F")
                {
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true
                };
                using (var killer = Process.Start(tk))
                {
                    if (killer != null) killer.WaitForExit(1500);
                }
            }
            catch { }
        }
        try { if (!proc.HasExited) proc.Kill(); } catch { }
    }

    private static bool TryDownscaleWebp(
        byte[] rawBytes,
        int headerW,
        int headerH,
        out int origWidth,
        out int origHeight,
        out int outWidth,
        out int outHeight,
        out string outMime,
        out byte[] outBytes,
        out string error)
    {
        if (TryDownscaleImage(rawBytes, ".webp", out origWidth, out origHeight, out outWidth, out outHeight, out outMime, out outBytes, out error))
        {
            return true;
        }

        origWidth = headerW;
        origHeight = headerH;
        outWidth = 0;
        outHeight = 0;
        outMime = "image/webp";
        outBytes = null;
        error = "WebP 图片超过内联显示容量限制，请点击打开或定位查看原图";

        string python = ResolveOfficePython();
        if (String.IsNullOrEmpty(python))
        {
            return false;
        }

        try
        {
            var pySpec = ProjectFolderHost.ResolveDirectPython(python);
            var start = new ProcessStartInfo(pySpec.Executable, "-I -B -X utf8 -c \"" + WebpDownscaleScript + "\" " + MaxRawBytesForInline.ToString(System.Globalization.CultureInfo.InvariantCulture))
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Utf8NoBom,
                StandardErrorEncoding = Utf8NoBom
            };
            ProjectFolderHost.ApplyDirectPython(start, pySpec);
            using (var proc = Process.Start(start))
            {
                if (proc == null) return false;
                var stdoutTask = proc.StandardOutput.ReadToEndAsync();
                var stderrTask = proc.StandardError.ReadToEndAsync();
                var writeTask = Task.Run(delegate()
                {
                    try
                    {
                        proc.StandardInput.BaseStream.Write(rawBytes, 0, rawBytes.Length);
                        proc.StandardInput.BaseStream.Flush();
                    }
                    catch { }
                    finally
                    {
                        try { proc.StandardInput.Close(); } catch { }
                    }
                });
                BrowserPipe.ObserveTask(stdoutTask);
                BrowserPipe.ObserveTask(stderrTask);
                BrowserPipe.ObserveTask(writeTask);

                if (!proc.WaitForExit(8000))
                {
                    KillProcessTree(proc);
                    error = "WebP 图片缩放超时，请点击打开或定位查看原图";
                    return false;
                }
                try { writeTask.Wait(1000); } catch { }
                if (proc.ExitCode != 0)
                {
                    return false;
                }
                string rawOut = stdoutTask.Wait(1500) ? stdoutTask.Result : null;
                try { stderrTask.Wait(200); } catch { }
                if (String.IsNullOrWhiteSpace(rawOut))
                {
                    return false;
                }
                var parsed = Json.Deserialize<Dictionary<string, object>>(rawOut);
                if (parsed == null) return false;
                object okObj;
                if (!parsed.TryGetValue("ok", out okObj) || !(okObj is bool) || !(bool)okObj) return false;
                string mime = GetString(parsed, "mime");
                string b64 = GetString(parsed, "base64");
                if ((mime != "image/webp" && mime != "image/jpeg" && mime != "image/png") ||
                    String.IsNullOrEmpty(b64) || b64.Length > MaxBase64Chars)
                {
                    return false;
                }
                byte[] decoded = Convert.FromBase64String(b64);
                if (decoded.Length == 0 || decoded.Length > MaxRawBytesForInline)
                {
                    return false;
                }
                int w = GetInt(parsed, "width", 0);
                int h = GetInt(parsed, "height", 0);
                int ow = GetInt(parsed, "origWidth", headerW);
                int oh = GetInt(parsed, "origHeight", headerH);
                if (w <= 0 || h <= 0) return false;
                origWidth = ow > 0 ? ow : headerW;
                origHeight = oh > 0 ? oh : headerH;
                outWidth = w;
                outHeight = h;
                outMime = mime;
                outBytes = decoded;
                error = null;
                return true;
            }
        }
        catch
        {
            return false;
        }
    }

    private static int GetInt(Dictionary<string, object> input, string key, int fallback)
    {
        if (input == null) return fallback;
        object value;
        if (!input.TryGetValue(key, out value) || value == null) return fallback;
        if (value is int) return (int)value;
        if (value is long)
        {
            long lv = (long)value;
            if (lv > int.MaxValue) return int.MaxValue;
            if (lv < int.MinValue) return int.MinValue;
            return (int)lv;
        }
        int parsed;
        return int.TryParse(Convert.ToString(value), out parsed) ? parsed : fallback;
    }

    private static bool TryReadWebpDimensions(byte[] data, out int width, out int height)
    {
        width = 0;
        height = 0;
        if (data == null || data.Length < 25)
        {
            return false;
        }
        if (data[0] != 'R' || data[1] != 'I' || data[2] != 'F' || data[3] != 'F' ||
            data[8] != 'W' || data[9] != 'E' || data[10] != 'B' || data[11] != 'P')
        {
            return false;
        }
        string chunk = Encoding.ASCII.GetString(data, 12, 4);
        if (chunk == "VP8 " && data.Length >= 30)
        {
            if (data[23] != 0x9D || data[24] != 0x01 || data[25] != 0x2A)
            {
                return false;
            }
            width = (data[26] | (data[27] << 8)) & 0x3FFF;
            height = (data[28] | (data[29] << 8)) & 0x3FFF;
            return width > 0 && height > 0;
        }
        if (chunk == "VP8L" && data.Length >= 25)
        {
            if (data[20] != 0x2F)
            {
                return false;
            }
            uint bits = (uint)data[21] | ((uint)data[22] << 8) | ((uint)data[23] << 16) | ((uint)data[24] << 24);
            width = (int)(bits & 0x3FFF) + 1;
            height = (int)((bits >> 14) & 0x3FFF) + 1;
            return width > 0 && height > 0;
        }
        if (chunk == "VP8X" && data.Length >= 30)
        {
            width = (data[24] | (data[25] << 8) | (data[26] << 16)) + 1;
            height = (data[27] | (data[28] << 8) | (data[29] << 16)) + 1;
            return width > 0 && height > 0;
        }
        return false;
    }

    private static string MimeForExtension(string ext)
    {
        string lower = (ext ?? "").ToLowerInvariant();
        if (lower == ".png") return "image/png";
        if (lower == ".jpg" || lower == ".jpeg") return "image/jpeg";
        if (lower == ".webp") return "image/webp";
        if (lower == ".gif") return "image/gif";
        if (lower == ".bmp") return "image/bmp";
        return "application/octet-stream";
    }

    private static string GetSafeExtension(string path)
    {
        if (String.IsNullOrEmpty(path)) return "";
        string file = GetSafeFileName(path);
        int dot = file.LastIndexOf('.');
        if (dot < 0 || dot == file.Length - 1) return "";
        return file.Substring(dot).ToLowerInvariant();
    }

    private static bool IsAsciiLetter(char c)
    {
        return (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z');
    }

    private static string GetString(Dictionary<string, object> input, string key)
    {
        if (input == null)
        {
            return null;
        }
        object value;
        if (!input.TryGetValue(key, out value) || value == null)
        {
            return null;
        }
        return value as string ?? Convert.ToString(value);
    }

    private static string SerializeError(string message)
    {
        return Json.Serialize(new { ok = false, error = message });
    }
}
