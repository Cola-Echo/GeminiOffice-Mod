import {execFile} from 'node:child_process';
import {lstat, open, realpath, stat} from 'node:fs/promises';
import {createHash, randomUUID} from 'node:crypto';
import {basename, extname, isAbsolute, join, normalize, relative} from 'node:path';
import {promisify} from 'node:util';
import '../auto-insert/work-origin.js';
import {isCredentialSensitivePath} from '../policy.mjs';
import {MAX_MEDIA_BYTES, prepareMediaAttachment} from '../image-wire.mjs';
import {normalizeTabBrowserInstance} from './cua-hud.mjs';

const run = promisify(execFile);
const format = new Map(Object.entries({
  pdf:'application/pdf',
  png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif', bmp:'image/bmp',
  mp4:'video/mp4', webm:'video/webm', mov:'video/quicktime', mkv:'video/x-matroska',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc:'application/msword', xls:'application/vnd.ms-excel', ppt:'application/vnd.ms-powerpoint',
  md:'text/markdown', json:'application/json',
  csv:'text/csv', txt:'text/plain', zip:'application/zip',
  wav:'audio/wav', wave:'audio/wav', mp3:'audio/mpeg', m4a:'audio/mp4', aac:'audio/aac',
  ogg:'audio/ogg', oga:'audio/ogg', opus:'audio/opus', flac:'audio/flac', weba:'audio/webm',
  aif:'audio/aiff', aiff:'audio/aiff', amr:'audio/amr', caf:'audio/x-caf', wma:'audio/x-ms-wma',
  mid:'audio/midi', midi:'audio/midi', ac3:'audio/ac3', mka:'audio/x-matroska'
}));

// Only the dialog supplies a path. The registry can identify additional locally registered audio formats.
async function pickMediaFile(signal) {
  const script = `
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object Windows.Forms.Form
$dialog = New-Object Windows.Forms.OpenFileDialog
try {
  $owner.TopMost = $true
  $dialog.Title = '选择要发送到当前 Gemini 对话的附件（每份最多 50 MiB）'
  $dialog.Filter = '所有支持的文档与媒体|*.pdf;*.png;*.jpg;*.jpeg;*.webp;*.gif;*.mp4;*.webm;*.mov;*.mkv;*.mp3;*.wav;*.m4a;*.flac;*.ogg;*.docx;*.xlsx;*.pptx;*.doc;*.xls;*.ppt;*.md;*.txt;*.csv;*.json;*.zip|PDF 文档|*.pdf|图片与音视频|*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp;*.mp4;*.webm;*.mov;*.mkv;*.mp3;*.wav;*.m4a;*.flac;*.ogg|所有文件|*.*'
  $dialog.Multiselect = $true
  $dialog.DereferenceLinks = $false
  $dialog.RestoreDirectory = $true
  if ($dialog.ShowDialog($owner) -eq 'OK') {
    $selection = @(foreach ($path in $dialog.FileNames) {
      $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
      if ($drive.DriveType -notin 'Fixed','Removable') { throw '请选择本机普通文件' }
      $ext = [IO.Path]::GetExtension($path)
      $key = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey($ext)
      $mime = if ($key) { try { $key.GetValue('Content Type') } finally { $key.Dispose() } }
      [pscustomobject]@{path=$path; mime=$mime}
    })
    ConvertTo-Json -InputObject $selection -Compress
  }
} finally { $dialog.Dispose(); $owner.Dispose() }
`;
  const shell = join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const {stdout} = await run(shell,['-NoProfile','-NonInteractive','-STA','-EncodedCommand',
    Buffer.from(script,'utf16le').toString('base64')],{signal,windowsHide:true,maxBuffer:128*1024,timeout:180_000});
  return stdout.trim() ? JSON.parse(stdout) : null;
}

function checkPath(path) {
  if (typeof path !== 'string' || !/^[a-z]:\\/i.test(path) || /[:\x00-\x1f]/.test(path.slice(2)) ||
      isCredentialSensitivePath(path) || globalThis.geminiOfficeSensitiveAttachment(path) ||
      /(?:^|[\\/])(?:\.work-sessions|(?:edge|chrome)-work-profile|\.codex[\\/]auth|\.config[\\/]gcloud|user data[\\/](?:default|profile \d+))(?:[\\/]|$)/i.test(path) ||
      /(?:^|[\\/])(?:passwords?|cookies|access[_-]?token|refresh[_-]?token|api[_-]?keys?)\.(?:csv|txt|zip)$/i.test(path) ||
      /^[a-z]:\\(?:windows|program files(?: \(x86\))?)(?:\\|$)/i.test(path) ||
      /(?:^|[\\/])(?:\.docker|office-jobs|\.git|\.env(?:\.[^\\/]*)?|\.git-credentials[^\\/]*|\.npmrc[^\\/]*|\.pypirc[^\\/]*|\.netrc[^\\/]*)(?:[\\/]|$)/i.test(path) ||
      /(?:^|[\\/])(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[.\\/]|$)/i.test(path))
    throw Error('所选路径不允许发送附件');
}

async function readSelection(selection, signal, expected) {
  checkPath(selection.path);
  const lst = await lstat(selection.path);
  if (lst.isSymbolicLink() || !lst.isFile()) throw Error('请选择普通原文件（不支持快捷方式/符号链接）');
  const path = await realpath(selection.path);
  checkPath(path);
  // Allow redirected Windows parent folders/junctions (e.g. C:\Users\...\Downloads -> E:\UserData\...),
  // while still rejecting file-level symlinks or basename spoofing.
  if (basename(selection.path).toLowerCase() !== basename(path).toLowerCase()) throw Error('请选择原文件');
  const mime = format.get(extname(path).slice(1).toLowerCase()) ||
    (/^audio\/[a-z0-9][a-z0-9.+_-]{0,99}$/.test(selection.mime) ? selection.mime : null);
  if (!mime) throw Error('暂不支持该文件格式：' + (extname(path) || basename(path)));
  const before = await stat(path,{bigint:true});
  if (!before.isFile() || before.nlink !== 1n) throw Error('请选择普通原文件');
  const file = await open(path,'r');
  try {
    const info = await file.stat({bigint:true});
    // Verify name-to-handle identity before any read, including Windows junctions and hard links.
    const resolved = await realpath(path);
    checkPath(resolved);
    const named = await stat(resolved,{bigint:true});
    if (resolved.toLowerCase() !== path.toLowerCase() || info.dev !== before.dev || info.ino !== before.ino ||
        info.dev !== named.dev || !info.ino ||
        info.ino !== named.ino || info.nlink !== 1n || !info.isFile()) throw Error('请选择普通原文件');
    if (expected && (info.dev !== expected.dev || info.ino !== expected.ino || info.ctimeNs !== expected.ctimeNs ||
        info.mtimeNs !== expected.mtimeNs || info.size !== expected.size)) throw Error('回执对应的附件已变化');
    if (info.size <= 0n || info.size > BigInt(MAX_MEDIA_BYTES)) throw Error('附件必须为非空文件且不超过 50 MiB');
    const attachment = await prepareMediaAttachment(basename(path), mime, file, Number(info.size), signal);
    try {
      const after = await file.stat({bigint:true});
      if (after.size !== info.size || after.ctimeNs !== info.ctimeNs || after.mtimeNs !== info.mtimeNs)
        throw Error('读取期间附件发生变化');
      signal?.throwIfAborted();
      return attachment;
    } catch (error) {
      await attachment.dispose();
      throw error;
    }
  } finally { await file.close(); }
}

export function createMediaRelay(pick = pickMediaFile) {
  const transfers = new Map();
  let picking = false;
  async function discard(owner) {
    const transfer = transfers.get(owner);
    if (!transfer) return;
    clearTimeout(transfer.timer);
    transfers.delete(owner);
    await Promise.all(transfer.files.map(file => file.dispose()));
  }
  const grants = new Map();
  const ownerKey = (instance,tab,session) => JSON.stringify([instance,tab,session]);
  async function request(args,signal) {
    const instance = normalizeTabBrowserInstance(args.browser_instance);
    const session = args.chat_session_id, tab = args.chat_tab_id;
    if (!instance || !Number.isSafeInteger(tab) || tab < 0 || typeof session !== 'string' ||
        !session.trim() || session.length > 512) throw Error('媒体附件缺少浏览器对话绑定');
    const owner = ownerKey(instance,tab,session);
    signal?.throwIfAborted();
    if (args.action === 'claim') {
      const grant = grants.get(args.grant_id);
      if (!grant || grant.owner !== owner || grant.run !== args.run_id || !await grant.allowed())
        throw Error('附件授权与当前对话不符或已过期');
      if (grants.get(args.grant_id) !== grant) throw Error('附件授权已过期');
      if (picking || transfers.has(owner) || transfers.size >= 4) throw Error('请先完成当前附件读取');
      const transfer = {id:args.grant_id,files:[],allowed:grant.allowed};
      transfers.set(owner,transfer);
      clearTimeout(grant.timer);
      grants.delete(args.grant_id);
      try {
        const file = await readSelection(grant.selection,signal,grant.identity);
        transfer.files.push(file);
        if (transfers.get(owner) !== transfer || !await grant.allowed()) throw Error('附件授权已过期');
        transfer.timer = setTimeout(() => { void discard(owner).catch(() => {}); },5*60_000);
        transfer.timer.unref();
        return {ok:true,id:transfer.id,attachments:[file.meta]};
      } catch (error) {
        if (transfers.get(owner) === transfer) await discard(owner);
        else await Promise.all(transfer.files.map(file => file.dispose()));
        throw error;
      }
    }
    if (args.action === 'pick') {
      if ('path' in args || 'file_path' in args || 'data' in args) throw Error('附件须通过选择框指定');
      if (picking || transfers.get(owner)?.files.length === 0 || (transfers.size >= 4 && !transfers.has(owner)))
        throw Error('请先完成当前附件选择');
      picking = true;
      try {
        const selected = await pick(signal);
        if (!selected) return {ok:false,cancelled:true};
        const selections = Array.isArray(selected) ? selected : [selected];
        if (!selections.length) return {ok:false,cancelled:true};
        if (selections.length > 10) throw Error('每次最多选择 10 个附件');
        const files = [];
        try {
          for (const selection of selections) {
            signal?.throwIfAborted();
            files.push(await readSelection(selection, signal));
          }
          await discard(owner);
          signal?.throwIfAborted();
          const id = files.length === 1 ? files[0].meta.id : randomUUID();
          const timer = setTimeout(() => { void discard(owner).catch(() => {}); }, 5*60_000);
          timer.unref();
          transfers.set(owner, {id,files,timer});
          return files.length === 1 ? {ok:true,...files[0].meta}
            : {ok:true,id,attachments:files.map(file => file.meta)};
        } catch (error) {
          await Promise.all(files.map(file => file.dispose()));
          throw error;
        }
      } finally { picking = false; }
    }
    const transfer = transfers.get(owner);
    if (args.action === 'chunk') {
      const file = transfer?.files.find(file => file.meta.id === args.id);
      if (!file) throw Error('附件已过期或不属于当前对话');
      transfer.timer.refresh();
      const line = await file.chunk(args.index);
      signal?.throwIfAborted();
      if (transfers.get(owner) !== transfer || transfer.allowed && !await transfer.allowed()) throw Error('媒体读取已中断');
      return {ok:true,line};
    }
    if (!transfer || transfer.id !== args.id) throw Error('附件已过期或不属于当前对话');
    if (args.action !== 'release') throw Error('未知媒体附件操作');
    await discard(owner);
    return {ok:true};
  }
  // Native code supplies the verified project root and the actual office.inspect result path.
  request.authorize = async (scope,path,root,stateDir,allowed) => {
    const instance = normalizeTabBrowserInstance(scope.browser_instance);
    const {chat_tab_id:tab,chat_session_id:session,run_id:run} = scope;
    const mime = typeof path === 'string' && format.get(extname(path).slice(1).toLowerCase());
    if (!instance || !Number.isSafeInteger(tab) || tab < 0 || !session || !run || !root ||
        !mime || !/^(audio\/|video\/(?:mp4|webm)$|application\/pdf$)/.test(mime)) return null;
    checkPath(path);
    const actual = await realpath(path);
    checkPath(actual);
    if (actual.toLowerCase() !== normalize(path).toLowerCase()) return null;
    const local = relative(root,actual);
    const inside = local && local !== '..' && !local.startsWith('..\\') && !isAbsolute(local);
    const hash = p => createHash('sha256').update(normalize(p).toLowerCase()).digest('hex');
    const inScope = inside ? allowed : async () => {
      if (!await allowed()) return false;
      const key = hash(root), id = hash(actual);
      for (const folder of ['.project-inputs','.project-publications']) {
        if ((await stat(join(stateDir,folder,key,id)).catch(() => null))?.isFile()) return true;
      }
      return false;
    };
    if (!await inScope()) return null;
    const identity = await stat(actual,{bigint:true});
    if (!identity.isFile() || identity.nlink !== 1n || !identity.ino ||
        identity.size <= 0n || identity.size > BigInt(MAX_MEDIA_BYTES)) return null;
    if (grants.size >= 64) {
      const oldest = grants.keys().next().value;
      clearTimeout(grants.get(oldest).timer);
      grants.delete(oldest);
    }
    const id = randomUUID(), timer = setTimeout(() => grants.delete(id),5*60_000);
    timer.unref();
    grants.set(id,{owner:ownerKey(instance,tab,session),run,identity,selection:{path:actual},allowed:inScope,timer});
    return {grant_id:id,name:basename(actual),mime,bytes:Number(identity.size)};
  };
  return request;
}

export const nativeMedia = createMediaRelay();
