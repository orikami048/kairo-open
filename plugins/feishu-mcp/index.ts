import { readFileSync } from 'node:fs'
import { basename, dirname, extname } from 'node:path'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import {
  FeishuMcpClient,
  FeishuMcpError,
  buildApplyUrl,
  isScopeRuleSatisfied,
  FEISHU_MCP_SCOPE_RULES,
  parseTargetRef,
  sanitizeTitle,
} from './api.ts'
import type { FeishuMcpAccount } from './api.ts'
import { MAX_LOCAL_MD_BYTES, resolveSafeLocalFile, resolveSafeLocalTarget } from './local-files.ts'
import { markdownToFeishuBlocks, markdownToFeishuSegments } from './markdown.ts'

export type { FeishuMcpAccount } from './api.ts'
export { markdownToFeishuBlocks } from './markdown.ts'

export const FEISHU_MCP_PLUGIN_ID = 'plugin:feishu-mcp'

export const FEISHU_MCP_META = {
  id: FEISHU_MCP_PLUGIN_ID,
  name: '飞书云文档 MCP',
  source: '预装 MCP 插件',
  detail: '读写飞书新版文档、知识库与云空间；支持新建文件夹、上传本地文件/目录、本地 Markdown 带图转为飞书云文档并自动授权给老板。默认关闭，可随时开启或停用。',
  readOnlyTools: [
    'feishu_check_permissions',
    'feishu_drive_list',
    'feishu_wiki_spaces',
    'feishu_doc_read',
  ] as const,
  writeTools: [
    'feishu_doc_create',
    'feishu_doc_append',
    'feishu_doc_copy',
    'feishu_folder_create',
    'feishu_file_upload',
  ] as const,
} as const

export interface FeishuMcpServerOptions {
  http?: typeof fetch
  signal?: AbortSignal
  channel?: 'web' | 'feishu'
}

const MAX_MARKDOWN_CHARS = 50_000

const TOOLS = [
  {
    name: 'feishu_check_permissions',
    description: '检查当前飞书应用的云文档读写、知识库、云空间与自动分享授权状态，缺权时返回一键开通链接。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'feishu_drive_list',
    description: '列出当前飞书应用可见的云空间文件夹与文档（不传 folder 则列应用根目录）。',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', maxLength: 512, description: '可选：飞书文件夹链接或 folder_token' },
        page_size: { type: 'number', minimum: 1, maximum: 50, description: '可选：每页条数，默认 30' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'feishu_wiki_spaces',
    description: '列出当前飞书应用可见的知识空间；传入 space_id 时列出该空间下的知识库节点。',
    inputSchema: {
      type: 'object',
      properties: {
        space_id: { type: 'string', maxLength: 128, description: '可选：知识空间 ID，传入后列出空间内节点' },
        parent_node_token: { type: 'string', maxLength: 128, description: '可选：父节点 token（需配合 space_id）' },
        page_size: { type: 'number', minimum: 1, maximum: 50, description: '可选：每页条数，默认 30' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'feishu_doc_read',
    description: '读取飞书新版文档（docx）或知识库节点正文内容，支持分页 cursor 与关联子文档提取。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', maxLength: 1024, description: '飞书文档链接、知识库节点链接或 document_id' },
        cursor: { type: 'string', maxLength: 512, description: '可选：下一页分页游标 next_cursor' },
        max_chars: { type: 'number', minimum: 1000, maximum: 32000, description: '可选：返回正文最大字符数，默认 16000' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  },
  {
    name: 'feishu_doc_create',
    description: '在飞书新建一篇新版文档并写入 Markdown 富文本正文（支持直接传 content_markdown，或传本机绝对路径 local_file 自动读取本地 Markdown 并把其中引用的本地图片一并上传插入文档），创建后自动给老板授予完全管理权限。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 100, description: '文档标题（1–100 字；传 local_file 时可省略，默认取文件名）' },
        content_markdown: { type: 'string', maxLength: MAX_MARKDOWN_CHARS, description: '可选：直接传入 Markdown 正文内容，最多 50000 字' },
        local_file: { type: 'string', maxLength: 1024, description: '可选：本机 Markdown/文本文件绝对路径（如 C:\\Users\\...\\demo.md），将自动读取正文并上传其中引用的本地图片' },
        target: { type: 'string', maxLength: 1024, description: '可选：目标云空间文件夹链接、知识库父节点链接或 folder_token；留空则建在应用根目录并自动分享给老板' },
        share_with_boss: { type: 'boolean', description: '可选：是否自动给老板开通 full_access 权限，默认 true' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'feishu_doc_append',
    description: '向已有飞书新版文档或知识库文档末尾追加 Markdown 富文本内容（自动转换块结构并分批写入）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', maxLength: 1024, description: '目标飞书文档链接、知识库节点链接或 document_id' },
        content_markdown: { type: 'string', minLength: 1, maxLength: MAX_MARKDOWN_CHARS, description: '要追加的 Markdown 正文内容' },
      },
      required: ['target', 'content_markdown'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'feishu_doc_copy',
    description: '复制一篇飞书新版文档到指定的云空间文件夹，保留原排版。',
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', maxLength: 1024, description: '来源飞书文档链接、知识库节点链接或 document_id' },
        target_folder: { type: 'string', maxLength: 1024, description: '目标云空间文件夹链接或 folder_token' },
        name: { type: 'string', maxLength: 100, description: '可选：副本名称' },
      },
      required: ['source', 'target_folder'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'feishu_folder_create',
    description: '在飞书云空间新建文件夹（可建在已有共享文件夹下，或留空建在应用根目录并自动分享给老板 full_access，老板可在「共享给我」直接打开）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 100, description: '新文件夹名称（1–100 字）' },
        parent_folder: { type: 'string', maxLength: 1024, description: '可选：父文件夹链接或 folder_token；留空则建在应用根目录并自动共享给老板' },
        share_with_boss: { type: 'boolean', description: '可选：是否自动给老板开通 full_access 权限，默认 true' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'feishu_file_upload',
    description: '从本机直接读取并上传单个本地文件或整个本地文件夹下的文件到飞书云空间（单文件上限 20 MB，单次目录最多 20 个文件）；支持 mode="docx" 将本地 Markdown 文件连同其中引用的本地图片一起转为飞书新版文档，或 mode="file" 作为云空间原文件上传。',
    inputSchema: {
      type: 'object',
      properties: {
        local_path: { type: 'string', maxLength: 1024, description: '本机文件或文件夹的绝对路径（如 C:\\Users\\...\\中文版）' },
        target_folder: { type: 'string', maxLength: 1024, description: '可选：目标飞书云空间文件夹链接或 folder_token；留空则上传到应用根目录' },
        mode: { type: 'string', enum: ['docx', 'file'], description: '可选：docx（推荐用于 Markdown，自动转为飞书云文档并上传内嵌图片，非 Markdown 文件仍按原文件上传）或 file（全部按原文件上传，默认 docx）' },
        share_with_boss: { type: 'boolean', description: '可选：是否自动给老板开通 full_access 权限，默认 true' },
      },
      required: ['local_path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  },
] as const

function jsonResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    isError,
  }
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

function formatError(err: unknown) {
  if (err instanceof FeishuMcpError) {
    return jsonResult({
      ok: false,
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.missingScopes?.length ? { missing_scopes: err.missingScopes } : {}),
      ...(err.applyUrl ? { apply_url: err.applyUrl } : {}),
    }, true)
  }
  return jsonResult({ ok: false, error: '飞书 MCP 调用未完成，请检查网络连接或飞书应用配置。' }, true)
}

export async function inspectFeishuMcpPermissions(
  account: FeishuMcpAccount,
  http: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const client = new FeishuMcpClient(account, http, signal)
    const res = await client.checkPermissions()
    return res.report
  } catch (err) {
    if (err instanceof FeishuMcpError) return err.message
    return '无法查询飞书应用权限，请检查网络连接与 App ID / App Secret 配置。'
  }
}

export function createFeishuMcpServer(
  account: FeishuMcpAccount,
  options: FeishuMcpServerOptions = {},
): Server {
  const client = new FeishuMcpClient(account, options.http ?? fetch, options.signal)
  const channel = options.channel ?? 'web'
  const server = new Server(
    { name: 'kairo-feishu-mcp', version: '1.0.0' },
    { capabilities: { tools: {} } },
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(t => ({ ...t })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const name = request.params.name
    const args = (request.params.arguments && typeof request.params.arguments === 'object' && !Array.isArray(request.params.arguments))
      ? request.params.arguments as Record<string, unknown>
      : {}

    try {
      options.signal?.throwIfAborted()

      if (name === 'feishu_check_permissions') {
        const res = await client.checkPermissions()
        return jsonResult(res)
      }

      if (name === 'feishu_drive_list') {
        const rawFolder = asString(args.folder)
        const folderToken = rawFolder ? parseTargetRef(rawFolder, 'folder', account.feishuDomain).token : undefined
        const pageSize = asNumber(args.page_size, 30)
        const res = await client.listDrive(folderToken, pageSize)
        return jsonResult({ ok: true, ...res })
      }

      if (name === 'feishu_wiki_spaces') {
        const spaceId = asString(args.space_id)
        const parentNode = asString(args.parent_node_token) || undefined
        const pageSize = asNumber(args.page_size, 30)
        if (spaceId) {
          const res = await client.listWikiNodes(spaceId, parentNode, pageSize)
          return jsonResult({ ok: true, space_id: spaceId, ...res })
        }
        const res = await client.listWikiSpaces(pageSize)
        return jsonResult({ ok: true, ...res })
      }

      if (name === 'feishu_doc_read') {
        const rawTarget = asString(args.target)
        if (!rawTarget) return jsonResult({ ok: false, error: '请提供要读取的飞书文档或知识库链接。' }, true)
        const ref = parseTargetRef(rawTarget, 'docx', account.feishuDomain)
        const cursor = asString(args.cursor) || undefined
        const maxChars = asNumber(args.max_chars, 16000)
        const res = await client.readDoc(ref, cursor, maxChars)
        return jsonResult({ ok: true, ...res })
      }

      // 写入类工具仅允许在桌面端（有明确弹窗审批）执行，飞书私聊不直接静默写入
      const writeNames = new Set(['feishu_doc_create', 'feishu_doc_append', 'feishu_doc_copy', 'feishu_folder_create', 'feishu_file_upload'])
      if (channel === 'feishu' && writeNames.has(name)) {
        return jsonResult({
          ok: false,
          error: '为防误写，飞书文档创建、追加、复制、新建文件夹和本地文件上传操作仅支持在 Kairo 桌面端弹窗确认后执行。请打开 Kairo 桌面端操作。',
        }, true)
      }

      if (name === 'feishu_doc_create') {
        const localFileArg = asString(args.local_file)
        let contentMarkdown = typeof args.content_markdown === 'string' ? args.content_markdown : ''
        let baseDir: string | undefined
        let defaultTitle = ''
        if (localFileArg) {
          const safeFile = resolveSafeLocalFile(localFileArg, { maxBytes: MAX_LOCAL_MD_BYTES })
          contentMarkdown = readFileSync(safeFile.realPath, 'utf8')
          baseDir = dirname(safeFile.realPath)
          defaultTitle = basename(safeFile.fileName, extname(safeFile.fileName))
        }
        const title = sanitizeTitle(asString(args.title) || defaultTitle)
        if (!title) return jsonResult({ ok: false, error: '文档标题不能为空（1–100 字），或请提供 local_file。' }, true)
        if (!localFileArg && contentMarkdown.length > MAX_MARKDOWN_CHARS) {
          return jsonResult({ ok: false, error: `单次正文超过 ${MAX_MARKDOWN_CHARS} 字上限，请先创建前段再用 feishu_doc_append 分批追加。` }, true)
        }
        const rawTarget = asString(args.target)
        const target = rawTarget ? parseTargetRef(rawTarget, 'folder', account.feishuDomain) : undefined
        const shareWithBoss = args.share_with_boss !== false

        // 预检写权限，缺失时直接给出精准一键开通链接，避免建空壳文档
        const granted = await client.scopes().catch(() => null)
        if (granted) {
          const writeRule = FEISHU_MCP_SCOPE_RULES.find(r => r.id === 'docx_write')!
          const wikiRule = FEISHU_MCP_SCOPE_RULES.find(r => r.id === 'wiki_create')!
          const missing: string[] = []
          if (!isScopeRuleSatisfied(granted, writeRule)) missing.push('docx:document')
          if (target?.kind === 'wiki' && !isScopeRuleSatisfied(granted, wikiRule)) missing.push('wiki:wiki')
          if (missing.length) {
            const applyUrl = buildApplyUrl(account.appId, missing, account.feishuDomain)
            return jsonResult({
              ok: false,
              error: `飞书应用尚未开通文档写入权限（缺少 ${missing.join('、')}），请开通并发布应用版本后重试。`,
              missing_scopes: missing,
              ...(applyUrl ? { apply_url: applyUrl } : {}),
            }, true)
          }
        }

        const created = await client.createEmptyDoc(title, target)
        const segments = contentMarkdown.trim() ? markdownToFeishuSegments(contentMarkdown) : []
        const paceImages = !options.http || options.http === fetch
        const writeRes = await client.writeMarkdownSegments(created.documentId, segments, { baseDir, paceImages })
        const shareRes = shareWithBoss
          ? await client.grantBossFullAccess(created.documentId, 'docx')
          : { granted: false, note: '已按请求跳过自动添加协作者。' }

        return jsonResult({
          ok: !writeRes.error,
          title,
          document_id: created.documentId,
          url: created.url,
          blocks_written: writeRes.written,
          total_blocks: writeRes.total,
          ...(localFileArg ? {
            images_uploaded: writeRes.imagesUploaded,
            images_failed: writeRes.imagesFailed,
            ...(writeRes.imageErrors.length ? { image_errors: writeRes.imageErrors } : {}),
          } : {}),
          partial: Boolean(writeRes.error),
          ...(writeRes.error ? { write_error: writeRes.error } : {}),
          shared_with_boss: shareRes.granted,
          share_note: shareRes.note,
          ...('missingScopes' in shareRes && shareRes.missingScopes?.length ? { missing_scopes: shareRes.missingScopes } : {}),
          ...('applyUrl' in shareRes && shareRes.applyUrl ? { apply_url: shareRes.applyUrl } : {}),
        }, Boolean(writeRes.error))
      }

      if (name === 'feishu_doc_append') {
        const rawTarget = asString(args.target)
        const contentMarkdown = typeof args.content_markdown === 'string' ? args.content_markdown : ''
        if (!rawTarget) return jsonResult({ ok: false, error: '请提供目标飞书文档链接或 document_id。' }, true)
        if (!contentMarkdown.trim()) return jsonResult({ ok: false, error: '追加正文不能为空。' }, true)
        if (contentMarkdown.length > MAX_MARKDOWN_CHARS) {
          return jsonResult({ ok: false, error: `单次追加超过 ${MAX_MARKDOWN_CHARS} 字上限，请分段调用。` }, true)
        }
        const ref = parseTargetRef(rawTarget, 'docx', account.feishuDomain)
        const docId = await client.resolveDocId(ref)
        const blocks = markdownToFeishuBlocks(contentMarkdown)
        const writeRes = await client.appendBlocks(docId, blocks)
        return jsonResult({
          ok: !writeRes.error,
          document_id: docId,
          blocks_written: writeRes.written,
          total_blocks: writeRes.total,
          partial: Boolean(writeRes.error),
          ...(writeRes.error ? { write_error: writeRes.error } : {}),
        }, Boolean(writeRes.error))
      }

      if (name === 'feishu_doc_copy') {
        const rawSource = asString(args.source)
        const rawFolder = asString(args.target_folder)
        if (!rawSource || !rawFolder) {
          return jsonResult({ ok: false, error: '请同时提供来源文档链接（source）与目标文件夹链接（target_folder）。' }, true)
        }
        const sourceRef = parseTargetRef(rawSource, 'docx', account.feishuDomain)
        const folderRef = parseTargetRef(rawFolder, 'folder', account.feishuDomain)
        const customName = asString(args.name) || undefined
        const res = await client.copyDoc(sourceRef, folderRef, customName)
        return jsonResult(res)
      }

      if (name === 'feishu_folder_create') {
        const folderName = sanitizeTitle(asString(args.name))
        if (!folderName) return jsonResult({ ok: false, error: '文件夹名称不能为空（1–100 字）。' }, true)
        const rawParent = asString(args.parent_folder)
        const parentRef = rawParent ? parseTargetRef(rawParent, 'folder', account.feishuDomain) : undefined
        const shareWithBoss = args.share_with_boss !== false
        const res = await client.createFolder(folderName, parentRef, shareWithBoss)
        return jsonResult(res)
      }

      if (name === 'feishu_file_upload') {
        const localPath = asString(args.local_path)
        if (!localPath) return jsonResult({ ok: false, error: '请提供本机文件或文件夹的绝对路径（local_path）。' }, true)
        const mode = asString(args.mode) === 'file' ? 'file' : 'docx'
        const shareWithBoss = args.share_with_boss !== false
        const rawFolder = asString(args.target_folder)
        const folderRef = rawFolder ? parseTargetRef(rawFolder, 'folder', account.feishuDomain) : undefined
        if (folderRef && folderRef.kind !== 'folder') {
          return jsonResult({ ok: false, error: 'target_folder 必须是飞书云空间文件夹链接或 folder_token。' }, true)
        }

        const resolved = resolveSafeLocalTarget(localPath)
        let resolvedFolderToken = folderRef?.token
        const getUploadFolderToken = async () => {
          if (!resolvedFolderToken) resolvedFolderToken = await client.getRootFolderToken()
          return resolvedFolderToken
        }

        const uploaded: Array<Record<string, unknown>> = []
        const failed: Array<Record<string, unknown>> = []
        const embeddedImagePaths = new Set<string>()
        const paceImages = !options.http || options.http === fetch

        // 目录模式下先处理 Markdown（收集已内嵌的图片），避免同目录的配图又被当普通文件重复上传一遍
        const mdFiles = mode === 'docx' ? resolved.files.filter(f => f.ext === '.md' || f.ext === '.markdown') : []
        const otherFiles = mode === 'docx' ? resolved.files.filter(f => f.ext !== '.md' && f.ext !== '.markdown') : resolved.files

        for (const file of mdFiles) {
          options.signal?.throwIfAborted()
          try {
            if (file.size > MAX_LOCAL_MD_BYTES) {
              throw new FeishuMcpError(`Markdown 文件「${file.fileName}」超过 512 KB，建议改用 mode="file" 上传原文件。`)
            }
            const mdText = readFileSync(file.realPath, 'utf8')
            const title = sanitizeTitle(basename(file.fileName, file.ext)) || '未命名文档'
            const created = await client.createEmptyDoc(title, folderRef)
            const segments = mdText.trim() ? markdownToFeishuSegments(mdText) : []
            const writeRes = await client.writeMarkdownSegments(created.documentId, segments, {
              baseDir: dirname(file.realPath),
              paceImages,
            })
            for (const imgPath of writeRes.embeddedImagePaths) embeddedImagePaths.add(imgPath)
            const shareRes = shareWithBoss
              ? await client.grantBossFullAccess(created.documentId, 'docx')
              : { granted: false, note: '已按请求跳过自动添加协作者。' }
            uploaded.push({
              kind: 'docx',
              file_name: file.fileName,
              title,
              document_id: created.documentId,
              url: created.url,
              blocks_written: writeRes.written,
              total_blocks: writeRes.total,
              images_uploaded: writeRes.imagesUploaded,
              images_failed: writeRes.imagesFailed,
              ...(writeRes.imageErrors.length ? { image_errors: writeRes.imageErrors } : {}),
              ...(writeRes.error ? { write_error: writeRes.error } : {}),
              shared_with_boss: shareRes.granted,
            })
          } catch (err) {
            failed.push({
              file_name: file.fileName,
              error: err instanceof Error ? err.message : '文档上传失败',
              ...(err instanceof FeishuMcpError && err.missingScopes?.length ? { missing_scopes: err.missingScopes } : {}),
              ...(err instanceof FeishuMcpError && err.applyUrl ? { apply_url: err.applyUrl } : {}),
            })
          }
        }

        for (const file of otherFiles) {
          options.signal?.throwIfAborted()
          if (embeddedImagePaths.has(file.realPath)) continue
          try {
            const folderToken = await getUploadFolderToken()
            const res = await client.uploadFileToDrive(file.realPath, file.fileName, folderToken, shareWithBoss)
            uploaded.push(res)
          } catch (err) {
            failed.push({
              file_name: file.fileName,
              error: err instanceof Error ? err.message : '文件上传失败',
              ...(err instanceof FeishuMcpError && err.missingScopes?.length ? { missing_scopes: err.missingScopes } : {}),
              ...(err instanceof FeishuMcpError && err.applyUrl ? { apply_url: err.applyUrl } : {}),
            })
          }
        }

        return jsonResult({
          ok: uploaded.length > 0 && failed.length === 0,
          target_folder: resolvedFolderToken || 'app_root',
          mode,
          uploaded_count: uploaded.length,
          failed_count: failed.length,
          uploaded,
          ...(failed.length ? { failed } : {}),
          ...(resolved.skipped.length ? { skipped: resolved.skipped } : {}),
        }, uploaded.length === 0 && failed.length > 0)
      }

      return jsonResult({ ok: false, error: `不支持的飞书 MCP 工具：${name}` }, true)
    } catch (err) {
      return formatError(err)
    }
  })

  return server
}

// 支持作为独立标准 stdio MCP Server 直接运行
const BUNDLED_ENTRY = (globalThis as Record<string, unknown>).__KAIRO_BUNDLED_ENTRY__
if (import.meta.main && !BUNDLED_ENTRY) {
  const account: FeishuMcpAccount = {
    appId: process.env.FEISHU_APP_ID ?? '',
    appSecret: process.env.FEISHU_APP_SECRET ?? '',
    bossOpenId: process.env.BOSS_OPEN_ID ?? '',
    feishuDomain: process.env.FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu',
  }
  const server = createFeishuMcpServer(account, { channel: 'web' })
  const transport = new StdioServerTransport()
  await server.connect(transport)
}
