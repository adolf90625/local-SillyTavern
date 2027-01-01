# AGENTS.md — `local-SillyTavern` 本机适配指引

本仓库是以 `RTX 4090 (24 GB VRAM) + 96 GB RAM + Windows 11` 为参考实机的 SillyTavern 本地工程化套件，核心目标是**单卡显存互斥 + 纯 CPU 分镜/MVU + 双端写回保护**。
适配原则：**优先按目标机器硬件裁剪模型档位与外部配置，不改动仓库内核心并发、隔离与恢复设计**。

## 允许且鼓励 Agent 自动适配的范围

- **仓库外环境隔离**：将 `runtime/config.example.env` 复制到仓库外的私有目录，按本机实际路径填入无引号绝对路径（`ST_ROOT`、`ST_RUNTIME_DIR`、`COMFY_WORKFLOWS_DIR` 等），并在当前 PowerShell 窗口设置 `$env:LOCAL_ST_ENV` 指向该文件；务必通过 `ST_RUNTIME_DIR` 将运行状态移出仓库。
- **按内存裁剪 CPU 推理档位**：
  - 内存紧张（32 GB / 64 GB RAM）：CPU 分镜优先使用 `rules` 或 `Qwen3-4B Q4_K_M`（约 2.6 GB），不要默认加载 26B Q8 CPU 模型（约 26 GB）；切入画图/视频前注意系统内存与锁页内存峰值。
  - MVU 侧车（`18120 -> 18121`）默认使用独立 `Qwen3-4B Q4_K_M`，可按需通过私有 `.env` 调整路径或超时。
- **按显存裁剪主对话方案**：显存低于 24 GB 时，主对话优先改走 `presets/04-cloud-openai-compatible.example.json`（通用 OpenAI 兼容云端 API）或更小量化本地模型，把本机显存完整留给 `ComfyUI / MOSS (8189)`。
- **私有工作流改造与哈希固定**：将 `workflows/*.json`（**API 格式**，非界面导出图）复制到 `COMFY_WORKFLOWS_DIR` 指向的私有目录后再替换占位模型名并核对节点；保留节点编号接口（图像节点 `2` 专供可选 `STORY_DIRECTOR_*_LORA` 钩子）。人工核对改动后，按 `docs/WORKFLOW-CUSTOMIZATION.md` 重算并写入私有 `.env` 的 `STORY_DIRECTOR_*_SHA256`，不得修改插件代码绕过哈希校验。
- **宿主插件与扩展部署**：在宿主 `config.yaml` 启用 `enableServerPlugins: true`；先检查宿主已有目录避免覆盖用户本地改动，再按原目录名将 `plugins/story-director` 部署到宿主 `plugins/`、将 `extensions/story-director` 部署到宿主 `public/scripts/extensions/third-party/`（二者必须成对同步更新）。`extensions/local-story`、`extensions/p22-guard`（同进 `public/scripts/extensions/third-party/`）与 `plugins/gemma-guard`（进 `plugins/`）仅作可选组件。

## v1.1.2 适配要点

- 先读 [Strata](docs/STRATA.md) 和 [扩展](docs/EXTENSIONS.md)。全套测试还需要 Python 3.12。用户只想使用 Gemma 时，无须安装 Strata 的新组件。
- 新增路线时同步修改扩展目录的 `routes.json`、同名预设、控制器允许值、离线夹具及说明。先用 `manage.ps1 check` 验证安装。发布树的 `target.json` 必须为 `{}`。禁止把运行中的扩展目录直接提交。
- 同步部署两个名为 `world-switches` 的前后端目录。禁止回退到客户端整书覆盖。世界书名单默认空，只接受用户主动选择。禁止预填书名、从私人配置复制连接信息或静默更改旧存档。外部 MVU 应保持单一结算方。
- 记忆扩展接入前先读 [接入说明](docs/MEMORY.md)。只复制通用策略，不提交私人记忆、原始对话、第三方插件或个人预设。核对连接时保留配置外层和自定义快照的字段。只有唯一且完整的标识才能忽略排序。
- `Close Everything.cmd` 先预检再关闭。新模型没有可信记录时保持原状，不能因为可访问回环端口而接管 Codex 或独立服务。

## 架构红线（严禁触碰）

- **禁止污染仓库与触发发布拦截**：不得将本机绝对路径、API Key、角色卡、聊天记录、非 SFW 提示词或私藏 LoRA 名称写入受 Git 追踪的文件；**禁止在仓库根目录创建 `.env*`、`.state`、`node_modules`、日志、图片或备份目录**（`scripts/verify-repo.mjs` 会直接拒绝，即使已被 `.gitignore` 忽略），依赖测试一律通过 `$env:ST_ROOT` 复用宿主 `node_modules`。
- **禁止破坏 GPU 显存互斥与端口归属**：保持主对话 GPU 槽位（`8097` 及其他槽位 `8095/8096/8098/8099`）与 `ComfyUI / MOSS (8189)` 的启动互斥，不可绕过命名互斥锁或按端口强杀未知进程；不得移除纯 CPU 后端（`18119`、`18120 -> 18121`）的 `0 MiB VRAM` 隔离、Windows Job Object 回收及空闲卸载机制。
- **禁止放宽内部端口监听与宿主安全策略**：所有模型、Guard、ComfyUI、MVU 与分镜端口**只能绑定回环 `127.0.0.1`**，严禁改成 `0.0.0.0` 或路由转发；手机/局域网访问仅允许开放 SillyTavern `:8000`，且必须开启 `whitelistMode` 与 `basicAuthMode` 并保留 CSRF 与出站过滤。
- **禁止擅自启用已知不稳定参数**：不得在默认或公开预设中开启 `--leviathan --stochastic-mtp`（参考机实测多次触发显存保护）。
- **禁止魔改宿主源码与破坏双端写回保护**：不得修改 SillyTavern 宿主源码；严禁破坏 Story Director 同进程读取最新存档后的单消息局部写回（`/chat/patch`）与惰性旧附件迁移逻辑，也不得移除或绕过 `/api/chats/save` 的过期合并并发提醒。
- **认清可选 Guard 边界**：本仓库**不含 `18098` Guard 代理服务端**，仅含前端保护（`p22-guard`）与只读健康桥（`gemma-guard`）；未单独部署兼容 `18098` 代理时留在 `8097` 直连或云端，切勿安装或启用 Guard 套件。

## 推荐适配流水线与必跑验收

1. **探测环境**：确认目标机 CPU/内存/显存、Node.js `24.2+`、PowerShell 7、FFmpeg/FFprobe（含 `libx264`/`AAC`）及独立 SillyTavern 路径，先读 `README.md` 与 `docs/ARCHITECTURE.md`。
2. **建立外部私有配置**：在仓库外生成私有 `.env`（设好 `$env:LOCAL_ST_ENV`）与私有工作流副本，核对 ComfyUI `/object_info` 节点类并更新私有 `STORY_DIRECTOR_*_SHA256`。
3. **先跑通最小闭环**：安装成对 `story-director` 前后端，先用 `rules` 分镜 + 一张 `single` 单图 + `8097` 直连（或云端 API）验证对话、生图与回填落盘。
4. **按需扩展能力**：最小闭环稳定后，再按本机余量启用纯 CPU 分镜模型、MVU 侧车或自行部署的兼容 `18098` Guard。
5. **收尾必跑验收**：
   - 仅当启用本地 PolyStrata 主对话时：首次执行 `pwsh -NoProfile -File runtime/tavern-gemma4-rp/prepare-profiles.ps1`，再运行 `pwsh -NoProfile -File runtime/tavern-gemma4-rp/tavern-gemma4.ps1 -CheckOnly`。
   - 所有适配均需运行仓库自检（确认零泄露、行尾 LF 与回归通过）：
     - 基础校验：`node scripts/verify-repo.mjs`
     - 完整严格校验（设好 `$env:ST_ROOT` 且 `ffmpeg`/`ffprobe` 在 `PATH` 中）：`node scripts/verify-repo.mjs --strict`
