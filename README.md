# Kairo

本地优先的 AI 老板参谋与多渠道协同工作台（Node.js 24 原生 TypeScript + 内置 `node:sqlite`）。

> 本仓库为**纯净开源版本**：不包含任何 `.env`、真实密钥、本机业务资料、数据库文件或私有部署配置。

## 核心能力

- **多渠道接入（全部走官方出站接口，无需公网域名/Webhook）**
  - **飞书**：`@larksuiteoapi/node-sdk` 长连接，支持私聊参谋、员工汇报、决策/审批卡片、群聊旁听静默省额度
  - **企业微信**：`@wecom/aibot-node-sdk` 官方智能机器人 WebSocket 长连接，支持单聊、群聊、原生流式回复与附件 AES 解密（群聊自动隔离权限，禁调老板扩展/写权限）
  - **个人微信**：官方 iLink 扫码长轮询私聊（支持图片/文件收发、视觉透传与输入中状态）
- **群聊旁听 + 静默省额度**（`src/group-listen.ts`）
  - 飞书群与企业微信群共用：`smart` 模式下无关闲聊静默仅记录上下文、不烧 Token；`@Kairo`、命令、追问窗口、紧急事件与明确业务求助问句精准触发
- **标准外部 MCP Server**（`src/mcp/` + `src/kairo-mcp.ts`）
  - 基于 `@modelcontextprotocol/sdk`，暴露 24 个受控工具（13 只读 + 11 受控写入），支持 `stdio` 桥与 Streamable HTTP
  - 支持客户端独立 `read` / `control` Token（SHA-256 哈希存储、Fail-Closed、速率/并发限制、脱敏审计日志、过滤私密对话）
- **隔离专业助手**：法务 / 财务等插件式专业助手，独立知识包、独立会话隔离
- **防投毒本地记忆与知识库**：业务线 Markdown 文档 + `knowledge_epochs` 版本失效机制，绝不将历史 AI 回复当成权威政策
- **实时长连接反馈**：主对话与专业助手均使用轻量定向 SSE（`event: thinking` / `event: specialist-thinking`）原地更新进度与活动心跳

## 快速开始

环境要求：**Node.js >= 24**。

```bash
npm install
cp .env.example .env
# 按需填写 .env（仅使用本地桌面端与 MCP 时，也可留空飞书/企微凭据直接启动）
npm run ui
```

启动后打开 `http://127.0.0.1:3188`。

### 接入外部 AI（Codex / Claude Desktop / Cursor / Antigravity）

启动 Kairo 后，打开 **设置 → 远程连接 → 外部 MCP 接入** 即可查看状态、签发/撤销客户端 Token 并一键复制配置：

```toml
# Codex CLI (~/.codex/config.toml)
[mcp_servers.kairo]
command = "node"
args = ["/path/to/kairo-open/src/kairo-mcp.ts"]
env_vars = ["KAIRO_MCP_TOKEN", "KAIRO_MCP_URL"]
```

## 安全说明

- 所有业务数据、知识库、记忆与 SQLite 数据库均存储在你本机的 `data/`、`knowledge/`、`memory/` 目录中，并已在 `.gitignore` 中排除。
- 请勿将 `.env`、API Key、Bot Secret、私钥文件提交到任何公开仓库。
- 运行测试与类型检查：

```bash
npm run check
npm test
```

## License

[MIT](./LICENSE)
