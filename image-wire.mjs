import {createHash, randomUUID} from 'node:crypto';
import {mkdtemp, open, rm, unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

export const IMAGE_PROTOCOL = 'GEMINI_OFFICE_IMAGE_V1';
export const MEDIA_PROTOCOL = 'GEMINI_OFFICE_MEDIA_V1';
export const MAX_MEDIA_BYTES = 50 * 1024 * 1024;
export const MEDIA_CHUNK_BYTES = 192 * 1024;

export const officeMediaType = /^(?:image\/(?:png|jpeg|webp|gif|bmp)|audio\/[a-z0-9][a-z0-9.+_-]{0,99}|video\/(?:mp4|webm|quicktime|x-matroska)|text\/(?:plain|csv|markdown)|application\/(?:pdf|zip|json|msword|vnd\.ms-excel|vnd\.ms-powerpoint|vnd\.openxmlformats-officedocument\.(?:wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)))$/;

function mediaDescriptor(name, mime, bytes, sha256) {
  return Object.freeze({v:1,id:randomUUID(),mime,name,bytes,sha256,count:Math.ceil(bytes / MEDIA_CHUNK_BYTES)});
}

function chunkSize(meta, index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= meta.count) throw Error('附件分块编号无效');
  return Math.min(MEDIA_CHUNK_BYTES, meta.bytes - index * MEDIA_CHUNK_BYTES);
}

function mediaLine(meta, index, bytes) {
  return '[[' + MEDIA_PROTOCOL + ' ' + JSON.stringify({...meta,index,data:bytes.toString('base64')}) + ']]';
}

async function readExactly(file, buffer, length, position) {
  let filled = 0;
  while (filled < length) {
    const {bytesRead} = await file.read(buffer, filled, length - filled, position + filled);
    if (!bytesRead) throw Error('读取期间附件发生变化');
    filled += bytesRead;
  }
}

async function snapshotMedia(name, mime, file, size, signal) {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-media-'));
  let snapshot;
  const dispose = async () => {
    try { await snapshot?.close(); } finally { await rm(dir, {recursive:true,force:true}); }
  };
  try {
    const path = join(dir, 'snapshot');
    snapshot = await open(path, 'wx+', 0o600);
    // The open handle keeps the snapshot readable and the OS reclaims its bytes on process exit.
    await unlink(path);
    const hash = createHash('sha256');
    const scratch = Buffer.allocUnsafe(Math.min(MEDIA_CHUNK_BYTES, size));
    for (let pos = 0; pos < size; pos += scratch.length) {
      signal?.throwIfAborted();
      const length = Math.min(scratch.length, size - pos);
      await readExactly(file, scratch, length, pos);
      const part = scratch.subarray(0, length);
      hash.update(part);
      await snapshot.writeFile(part);
    }
    const meta = mediaDescriptor(name, mime, size, hash.digest('hex'));
    return {meta, dispose, async chunk(index) {
      const buffer = Buffer.allocUnsafe(chunkSize(meta, index));
      await readExactly(snapshot, buffer, buffer.length, index * MEDIA_CHUNK_BYTES);
      return mediaLine(meta, index, buffer);
    }};
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function prepareMediaAttachment(name, mime, source, size = source?.length, signal) {
  if (typeof name !== 'string' || !name || name.trim() !== name || name.length > 255 ||
      /[\\/:*?"<>|\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name))
    throw Error('附件名称无效');
  if (!officeMediaType.test(mime)) throw Error('附件类型不受支持');
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_MEDIA_BYTES)
    throw Error('附件必须为非空文件且不超过 50 MiB');
  if (!Buffer.isBuffer(source)) return snapshotMedia(name, mime, source, size, signal);
  if (source.length !== size) throw Error('附件长度不一致');
  const meta = mediaDescriptor(name, mime, size, createHash('sha256').update(source).digest('hex'));
  return {meta, chunk(index) {
    const length = chunkSize(meta, index);
    const start = index * MEDIA_CHUNK_BYTES;
    return mediaLine(meta, index, source.subarray(start, start + length));
  }};
}
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_RESULT_IMAGES = 3;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

const B64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_IDX = new Int8Array(128).fill(-1);
for (let i = 0; i < B64_ALPHA.length; i++) B64_IDX[B64_ALPHA.charCodeAt(i)] = i;

export function isCanonicalBase64(str) {
  const len = str.length;
  if (!len || (len & 3) !== 0) return false;
  let pad = 0;
  if (str.charCodeAt(len - 1) === 61) {
    pad = str.charCodeAt(len - 2) === 61 ? 2 : 1;
  }
  const end = len - pad;
  for (let i = 0; i < end; i++) {
    const code = str.charCodeAt(i);
    if (code >= 128 || B64_IDX[code] < 0) return false;
  }
  if (pad === 1 && (B64_IDX[str.charCodeAt(end - 1)] & 0x03) !== 0) return false;
  if (pad === 2 && (B64_IDX[str.charCodeAt(end - 1)] & 0x0f) !== 0) return false;
  return true;
}

export function parseImageDimensions(mimeType, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 10) return null;
  let width = 0, height = 0;
  if (mimeType === 'image/png') {
    if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4E && bytes[3] === 0x47) {
      width = bytes.readUInt32BE(16);
      height = bytes.readUInt32BE(20);
    }
  } else if (mimeType === 'image/webp') {
    if (bytes.length >= 30 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = bytes.toString('ascii', 12, 16);
      if (chunk === 'VP8 ' && bytes[23] === 0x9D && bytes[24] === 0x01 && bytes[25] === 0x2A) {
        width = bytes.readUInt16LE(26) & 0x3FFF;
        height = bytes.readUInt16LE(28) & 0x3FFF;
      } else if (chunk === 'VP8L' && bytes[20] === 0x2F) {
        const bits = bytes.readUInt32LE(21);
        width = (bits & 0x3FFF) + 1;
        height = ((bits >>> 14) & 0x3FFF) + 1;
      } else if (chunk === 'VP8X') {
        width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
        height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
      }
    }
  } else if (mimeType === 'image/jpeg') {
    if (bytes[0] === 0xFF && bytes[1] === 0xD8) {
      let pos = 2;
      while (pos + 4 <= bytes.length) {
        while (pos < bytes.length && bytes[pos] === 0xFF) pos++;
        if (pos >= bytes.length) break;
        const marker = bytes[pos++];
        if (marker === 0xD9 || marker === 0xDA) break;
        if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) continue;
        if (pos + 2 > bytes.length) break;
        const segLen = bytes.readUInt16BE(pos);
        if (segLen < 2 || pos + segLen > bytes.length) break;
        const isSof = marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
        if (isSof && pos + 7 <= bytes.length) {
          height = bytes.readUInt16BE(pos + 3);
          width = bytes.readUInt16BE(pos + 5);
          break;
        }
        pos += segLen;
      }
    }
  }
  if (width > 0 && height > 0 && width <= 65535 && height <= 65535) {
    return {width, height};
  }
  return null;
}

// A text envelope preserves binary results through text-only MCP web adapters.
// The local companion consumes the envelope and uploads a real image attachment.
// Native MCP clients still receive the original image content (includeBinaryImageBlock, default true);
// text-only channels pass includeBinaryImageBlock:false so the payload is not carried twice.
// Upstream producers may attach precomputed metadata (sha256, bytes, width, height) to skip the
// base64 decode + SHA-256 here; the extension re-verifies the SHA-256 on upload.
const SHA256_RE=/^[a-f0-9]{64}$/;
const META_KEYS=['sha256','bytes','width','height'];
function precomputed(item, expectedBytes) {
  if (typeof item.sha256!=='string' || !SHA256_RE.test(item.sha256)) return null;
  if (!Number.isSafeInteger(item.bytes) || item.bytes!==expectedBytes) return null;
  const width=Number.isInteger(item.preview_width) && item.preview_width>0 ? item.preview_width : item.width;
  const height=Number.isInteger(item.preview_height) && item.preview_height>0 ? item.preview_height : item.height;
  const dims=Number.isInteger(width) && width>0 && width<=65535 && Number.isInteger(height) && height>0 && height<=65535
    ? {width, height} : null;
  return {sha256:item.sha256, bytes:item.bytes, dims};
}
function binaryBlock(item) {
  if (!META_KEYS.some(key=>Object.hasOwn(item,key))) return item;
  const copy={...item};
  for (const key of META_KEYS) delete copy[key];
  return copy;
}
export function withImageEnvelopes(result, {includeBinaryImageBlock=true}={}) {
  if (!Array.isArray(result?.content)) return result;
  const images = result.content.filter(item => item.type === 'image');
  if (!images.length) return result;
  if (images.length > MAX_RESULT_IMAGES) throw new Error('最多回传三张截图，请分次观察。');
  const ids=[];
  const envelopes = images.map(item => {
    if (!TYPES.has(item.mimeType) || typeof item.data !== 'string' || !item.data.length || (item.data.length & 3) !== 0)
      throw new Error('截图格式不受支持。');
    const pad = item.data.endsWith('==') ? 2 : item.data.endsWith('=') ? 1 : 0;
    const expectedBytes = (item.data.length / 4) * 3 - pad;
    if (!expectedBytes || expectedBytes > MAX_IMAGE_BYTES)
      throw new Error('截图过大或编码不完整，请缩小截图范围。');
    const known = precomputed(item, expectedBytes);
    let sha256, byteLength, dims;
    if (known) {
      ({sha256, bytes:byteLength, dims} = known);
    } else {
      if (!isCanonicalBase64(item.data)) throw new Error('截图格式不受支持。');
      const bytes = Buffer.from(item.data, 'base64');
      if (bytes.length !== expectedBytes)
        throw new Error('截图过大或编码不完整，请缩小截图范围。');
      byteLength = bytes.length;
      sha256 = createHash('sha256').update(bytes).digest('hex');
      dims = (Number.isInteger(item.preview_width) && item.preview_width > 0 && Number.isInteger(item.preview_height) && item.preview_height > 0)
        ? {width: item.preview_width, height: item.preview_height}
        : parseImageDimensions(item.mimeType, bytes);
    }
    const id = randomUUID();
    ids.push(id);
    const envelope = {v:1, id, mime:item.mimeType, bytes:byteLength, sha256,
      ...(dims ? {preview_width:dims.width, preview_height:dims.height} : {}),
      data:item.data};
    return {type:'text',text:`[[${IMAGE_PROTOCOL} ${JSON.stringify(envelope)}]]`};
  });
  // SuperAssistant renders only the beginning of a long result. Keep the IDs
  // next to the structured observation so the originating card can be identified.
  const content=includeBinaryImageBlock
    ? result.content.map(item=>item.type==='image'?binaryBlock(item):item)
    : result.content.filter(item=>item.type!=='image');
  const first=content.findIndex(item=>item.type==='text');
  if (first>=0 && content[first].text?.trimStart().startsWith('{')) {
    try {
      const observation=JSON.parse(content[first].text);
      delete observation.image_receipt_ids;
      content[first]={...content[first],text:JSON.stringify({image_receipt_ids:ids,...observation})};
    } catch { /* Plain-text observations keep their original representation. */ }
  }
  return {...result,content:[...content, ...envelopes,
    {type:'text',text:'截图须以 Gemini 实际收到的图片附件为准。若没有图片附件，不要声称看到了截图；可用页面文字继续读取，或报告图片传输未完成。'}]};
}
