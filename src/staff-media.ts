import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import type { DownloadedResource } from './feishu.ts'

export const MAX_STAFF_MEDIA_BYTES = 10 * 1024 * 1024
export const MAX_STAFF_IMAGES_PER_TURN = 4
export const MAX_STAFF_TEXT_FILES_PER_TURN = 3
export const MAX_EXTRACTED_TEXT_CHARS = 8000
const MEDIA_TTL_MS = 24 * 60 * 60 * 1000

const SAFE_KEY = /^[A-Za-z0-9._-]{4,160}$/
const TEXT_EXTS = new Set(['.txt', '.md', '.csv', '.tsv', '.json', '.xml', '.log', '.yaml', '.yml', '.html', '.htm'])

export interface ExtractedAttachmentText {
  name: string
  text: string
}

export interface SavedRawFile {
  path: string
  name: string
}

export interface ResolvedAttachments {
  localImages: string[]
  localFiles: SavedRawFile[]
  extractedTexts: ExtractedAttachmentText[]
  safetyTexts: string[]
  uninspected: string[]
}

export function detectImageExt(buf: Buffer): '.jpg' | '.png' | '.gif' | '.webp' | '.bmp' | null {
  if (buf.length < 4) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg'
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return '.png'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return '.gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  if (buf[0] === 0x42 && buf[1] === 0x4d) return '.bmp'
  return null
}

function extractRawReadableText(buf: Buffer, fileName?: string, contentType?: string, maxChars = MAX_EXTRACTED_TEXT_CHARS): string | null {
  if (!buf.length || buf.length > MAX_STAFF_MEDIA_BYTES) return null
  const ext = extname(fileName || '').toLowerCase()
  const ct = (contentType || '').toLowerCase()
  const isTextType = TEXT_EXTS.has(ext)
    || ct.startsWith('text/')
    || ct.includes('application/json')
    || ct.includes('application/xml')
  if (!isTextType) return null
  // 拒绝含 NUL 字节的二进制文件
  if (buf.subarray(0, Math.min(buf.length, 4096)).includes(0)) return null
  const text = buf.toString('utf8').replace(/\r\n/g, '\n').trim()
  if (!text) return null
  return text.length > maxChars
    ? text.slice(0, maxChars) + '\n…（文件过长，已截断前 ' + maxChars + ' 字）'
    : text
}

export function extractReadableText(buf: Buffer, fileName?: string, contentType?: string): string | null {
  return extractRawReadableText(buf, fileName, contentType, MAX_EXTRACTED_TEXT_CHARS)
}

export function parseAttachmentRef(raw: string): { kind: 'image' | 'file', key: string, raw: string } | null {
  const m = raw.match(/^(image_key|file_key):(.+)$/)
  if (!m) return null
  const key = m[2].trim()
  if (!SAFE_KEY.test(key)) return null
  return { kind: m[1] === 'image_key' ? 'image' : 'file', key, raw }
}

export function staffMediaDir(baseDir: string): string {
  return join(baseDir, 'data', 'staff-media')
}

export function pruneOldStaffMedia(baseDir: string, maxAgeMs = MEDIA_TTL_MS, now = Date.now()) {
  const dir = staffMediaDir(baseDir)
  if (!existsSync(dir)) return
  try {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry)
      try {
        const st = statSync(full)
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) rmSync(full, { force: true })
      } catch {}
    }
  } catch {}
}

export function saveStaffImage(baseDir: string, buf: Buffer): string | null {
  if (!buf.length || buf.length > MAX_STAFF_MEDIA_BYTES) return null
  const ext = detectImageExt(buf)
  if (!ext) return null
  const dir = staffMediaDir(baseDir)
  mkdirSync(dir, { recursive: true })
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 24)
  const filePath = join(dir, `${hash}${ext}`)
  if (!existsSync(filePath)) writeFileSync(filePath, buf)
  return filePath
}

export function saveStaffFile(baseDir: string, buf: Buffer, fileName?: string): SavedRawFile | null {
  if (!buf.length || buf.length > MAX_STAFF_MEDIA_BYTES) return null
  const dir = staffMediaDir(baseDir)
  mkdirSync(dir, { recursive: true })
  const cleanName = (fileName || 'attachment.bin').replace(/[\x00-\x1f"\\/:*?<>|]/g, '_').slice(0, 120)
  const rawExt = extname(cleanName).toLowerCase()
  const safeExt = /^\.[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : '.bin'
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 24)
  const filePath = join(dir, `file_${hash}${safeExt}`)
  if (!existsSync(filePath)) writeFileSync(filePath, buf)
  return { path: filePath, name: cleanName }
}

export async function resolveStaffAttachments(params: {
  baseDir: string
  messageId: string
  attachments: readonly string[]
  downloadResource?: (messageId: string, fileKey: string, type: 'image' | 'file') => Promise<DownloadedResource | undefined>
}): Promise<ResolvedAttachments> {
  const { baseDir, messageId, attachments, downloadResource } = params
  const localImages: string[] = []
  const localFiles: SavedRawFile[] = []
  const extractedTexts: ExtractedAttachmentText[] = []
  const safetyTexts: string[] = []
  const uninspected: string[] = []
  if (!attachments.length) return { localImages, localFiles, extractedTexts, safetyTexts, uninspected }

  if (!downloadResource) {
    return { localImages, localFiles, extractedTexts, safetyTexts, uninspected: [...attachments] }
  }

  pruneOldStaffMedia(baseDir)

  for (const raw of attachments) {
    const ref = parseAttachmentRef(raw)
    if (!ref) {
      uninspected.push(raw)
      continue
    }
    if (ref.kind === 'image' && localImages.length >= MAX_STAFF_IMAGES_PER_TURN) {
      uninspected.push(raw)
      continue
    }
    try {
      const downloaded = await downloadResource(messageId, ref.key, ref.kind)
      if (!downloaded?.buffer?.length) {
        uninspected.push(raw)
        continue
      }
      // 既允许 image_key，也允许通过 file_key 发送的图片原文件直接走视觉识图；超上限图片绝不重复落盘或降级成普通文件
      if (detectImageExt(downloaded.buffer)) {
        if (localImages.length < MAX_STAFF_IMAGES_PER_TURN) {
          const imgPath = saveStaffImage(baseDir, downloaded.buffer)
          if (imgPath) {
            localImages.push(imgPath)
            continue
          }
        }
        uninspected.push(downloaded.fileName ? `${raw} (${downloaded.fileName})` : raw)
        continue
      }
      const savedFile = saveStaffFile(baseDir, downloaded.buffer, downloaded.fileName || ref.key)
      if (savedFile && localFiles.length < MAX_STAFF_TEXT_FILES_PER_TURN) {
        localFiles.push(savedFile)
      }
      const fullText = extractRawReadableText(downloaded.buffer, downloaded.fileName, downloaded.contentType, Infinity)
      if (fullText) {
        safetyTexts.push(fullText)
        if (extractedTexts.length < MAX_STAFF_TEXT_FILES_PER_TURN) {
          const promptText = fullText.length > MAX_EXTRACTED_TEXT_CHARS
            ? fullText.slice(0, MAX_EXTRACTED_TEXT_CHARS) + '\n…（文件过长，已截断前 8000 字）'
            : fullText
          extractedTexts.push({ name: downloaded.fileName || ref.key, text: promptText })
          continue
        }
      }
      uninspected.push(downloaded.fileName ? `${raw} (${downloaded.fileName})` : raw)
    } catch {
      uninspected.push(raw)
    }
  }

  return { localImages, localFiles, extractedTexts, safetyTexts, uninspected }
}
