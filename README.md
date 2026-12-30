# AI Workspace

AI Workspace 把 AI 对话和本机编码放在同一个网页里。你可以在对话中分析报错、上传截图，再把明确的开发任务交给运行在自己电脑上的 **Runner**。任务执行时，你可以在网页上查看进度、审批操作、补充要求或停止任务。

> **仓库状态**　这里提供前端、服务端和桌面 Runner 的源码。仓库未包含依赖清单、构建配置、部署脚本或服务凭据，克隆后无法直接启动。接入前请先阅读[运行前提](#运行前提)。

## 一次任务如何完成

假设你遇到一个问题，搜索框清空后，列表仍然显示上一次的搜索结果。

1. **描述问题。** 在对话中附上截图和复现步骤，让助手整理可能的原因。
2. **定位代码。** 选择已配对的 Runner 和目标仓库，用「只读规划」发起任务，要求助手沿着输入事件、请求和状态更新追踪问题。
3. **确认改动。** 看过分析后，用「逐次审批编辑」派发修复任务，检查每次文件修改和测试命令，再决定是否批准。
4. **检查结果。** 在任务记录里查看执行输出，回到任务对应的 Git 工作树核对差异。需要补充测试时，可以在原任务中继续追问。

## 执行权限

| 模式 | 适用场景 | 授权范围 |
| --- | --- | --- |
| 只读规划 | 阅读代码、定位问题、设计方案 | 允许分析仓库，不授权修改文件 |
| 逐次审批编辑 | 修复缺陷、编写测试 | 文件编辑、Bash 命令和远程 MCP 工具调用需要逐次确认 |
| 自动批准编辑 | 在可信仓库中执行范围明确的任务 | 本次任务及后续追问会自动批准编辑、命令和已选工具调用 |

Runner 使用 Git 工作树分开管理任务改动。**工作树不提供安全隔离。** 终端命令仍可能访问工作树外的文件和网络，模型及外部工具也可能收到代码和命令输出。首次使用建议从只读规划开始。

## 源码导览

| 模块 | 主要职责 | 推荐入口 |
| --- | --- | --- |
| 网页端 · React、TypeScript | 管理对话、图片附件、模型选择、设备和任务审批 | [对话页面](src/views/HomeView.tsx) · [本机编码页面](src/views/RunnerView.tsx) |
| 服务端 · Node.js、Express | 校验用户身份、流式返回回答、管理设备连接和任务状态 | [应用入口](server/app.js) · [聊天路由](server/routes/chat.js) · [任务调度](server/services/runner-hub.js) |
| 本机 Runner · TypeScript、Electron | 配对设备、管理仓库、创建工作树、执行任务并回传结果 | [桌面设置](runner/src/settings.ts) · [任务执行](runner/src/runner.ts) · [Git 工作树](runner/src/worktree.ts) |

想了解一次对话如何变成编码任务，可以从[对话工具](server/services/runner-chat-tools.js)读起，再看[任务确认](server/services/runner-proposals.js)和[执行适配器](runner/src/adapters/claude.ts)。网页通过 SSE 接收流式回答，Runner 通过 WebSocket 与服务端交换任务和事件。

## 运行前提

1. 为网页端、服务端和 Runner 补齐依赖清单及构建流程。网页端需要支持 TSX 和 CSS，桌面端需要 Electron，本机编码需要 Git。
2. 在服务端调用 [`createApp`](server/app.js)，提供访问来源 `publicOrigin`、登录路由 `auth.router` 和认证中间件 `auth.requireAuth`。认证成功后，中间件应将用户身份写入 `req.user`。
3. 接入模型服务。可参考 [Claude Agent SDK 适配器](server/services/claude-agent-service.js)，按需接入会话存储、模型偏好和 MCP（模型上下文协议）工具服务。密钥应由运行环境提供。
4. 如需本机编码，将 `createApp` 返回的 `attachRunnerServer` 绑定到 HTTP 服务，在桌面端完成设备配对并选择允许访问的仓库。
