# local-SillyTavern

[![MITNC-1.1](https://img.shields.io/badge/license-MITNC--1.1-245a54)](LICENSE)
![Windows 11](https://img.shields.io/badge/Windows-11-1769aa)
![SFW](https://img.shields.io/badge/workflows-SFW-347855)

用一张 24 GB 显卡轮流运行长上下文对话和图像生成。SillyTavern 保存故事，CPU 在后台规划分镜和更新变量。切到 ComfyUI 后，可以把一条回复画成三格条漫或单张竖图，再从任一格续拍带环境声或静音的视频。

**参考实机**　NVIDIA RTX 4090（24 GB VRAM）+ AMD Ryzen 7 9850X3D + 96 GB DDR5 RAM + Windows 11。

[架构与恢复](docs/ARCHITECTURE.md) · [实测与选型](docs/BENCHMARKS-4090.md) · [工作流改造](docs/WORKFLOW-CUSTOMIZATION.md) · [混合连接](docs/CLOUD-HYBRID-GUIDE.md) · [安全部署](SECURITY.md)

```mermaid
flowchart TD
    UI["浏览器 / 手机"] --> ST["SillyTavern · 8000"]
    ST -->|单人流式，可选| G["Guard · 18098"]
    G --> RP["PolyStrata · 8097"]
    ST -->|本机直连| RP
    ST --> Q["Strata · Qwen4 8095 / Amuse 8098"]
    GPU -.-> Q
    ST -.->|独立连接，可选| API["OpenAI 兼容端点"]
    ST --> SD["Story Director"]
    SD --> CPU["CPU 分镜 · 18119 / rules"]
    ST --> MVU["MVU · 18120"]
    MVU --> L["CPU 变量模型 · 18121"]
    SD --> M["ComfyUI / MOSS · 8189"]
    M --> IMG["三格 / 单图"]
    IMG --> V["Wan2.2 / MiniMax H3"]
    V -->|校验后回填| ST
    GPU{"GPU 启动互斥"} -.-> RP
    GPU -.-> M
```

## v1.1.2 升级注意

- 使用可选 Guard 时，完整更新 `extensions/p22-guard` 并刷新所有客户端。连接列表的显示顺序不影响验证，真实的地址、模型、预设和所选连接变化仍须核对。检查守护状态前先保存未提交的编辑。
- 新增 [中文记忆校验工具](docs/MEMORY.md)，可供本地记忆扩展调用。处理独立时间、轮次快照与待办结案建议。它不会启动模型或读写聊天。完整第三方记忆扩展需自行安装。

### 从 v1.1.0 升级时

使用批量世界书开关时必须同步安装 [服务端插件](plugins/world-switches) 和 [浏览器扩展](extensions/world-switches)。重启宿主后刷新所有设备上的旧标签页。新版遇到冲突会拒绝旧请求，缺少后端时不会降级为整书写回。详见[升级与验证](docs/EXTENSIONS.md#world-switches)。

剧情手册新增 Amuse 8098 直连，切换候选或编辑来源后会撤回过期建议。Strata 停止流程支持装载期间等待和异常退出后的记录核对。

## 可选组件

- [Strata 启动与回退](docs/STRATA.md)提供 Qwen4 Unbound 和 Amuse 的 8 套连接示例。Qwen4 默认 1M，Amuse 默认 256K。两者与 Gemma 和 MOSS 共用 GPU 互斥锁。
- [配置联动和世界书开关](docs/EXTENSIONS.md)可按需安装。未配置任何世界书时，换卡不会写入世界书。
- [一键关闭](docs/STRATA.md#一键关闭)支持先预检。外部 Codex 进程、未识别的监听和忙碌模型会保留。
- [参考机对照数据](docs/BENCHMARKS-4090.md#qwen4-unbound-1m)记录长输入收益、冷启动和显存代价。未打包引擎、权重、第三方提示词或存档。

## 从哪一档开始

主对话用 **RPBizkit-Gemma4-v2-26B-A4B Q8_0**。在这台参考机上，日常对话优先选择 `rp-fast`。需要更长历史时切档，并同步切换 SillyTavern 预设。

| 档位 | 上下文 | 实测与用途 |
| --- | ---: | --- |
| `rp-fast` | 72K | 冷启动 15.1 s，两次预填充 5,102 / 6,776 tok/s。52K 测试 0 OOM，空闲余量 404 MiB |
| `rp-long` | 128K | 保留更多剧情，KV 缓存占用随上下文增加 |
| `baseline` | 256K | 原始长上下文对照，需另备本地基线配置 |

快速档和长档使用 `--kv int8 --vram-reserve-mib 1280 --vram-pool`。`--leviathan --stochastic-mtp` 组合触发了 5 次显存保护，公开预设未启用。预填充速率不代表逐字输出速度。

**纯 CPU 分镜**使用 llama.cpp b12651、`--device none --gpu-layers 0` 和 `CUDA_VISIBLE_DEVICES=-1`。选一个模型即可，计划失败会降级到规则。

| 模型 | 三格 | 单图 | RAM | VRAM |
| --- | ---: | ---: | ---: | ---: |
| RPBizkit-Gemma4-v2-26B-A4B Q8_0 | 约 25 s | 约 14–15 s | 约 26 GB | 0 MiB |
| Gemma-4-26B-A4B-it-UD-IQ4_XS | 约 21 s | 约 12 s | 约 13.5 GB | 0 MiB |
| Qwen3-4B Q4_K_M | 约 11 s | 未单独记录 | 约 2.6 GB | 0 MiB |

MVU 另用一份 Qwen3-4B Q4_K_M。Windows Job Object 在父进程退出时回收后端，空闲 20 分钟卸载。按 96 GB 预算，同时保留最大分镜模型和 MVU 后约余 67.4 GB，操作系统、锁页内存和生成服务也需要使用这部分内存。

## 快速开始

1. 准备独立安装的 SillyTavern、Node.js 24.2+、PowerShell 7 和包含 libx264、AAC、FFprobe 的 FFmpeg。先在回环地址验证一套新安装。仓库不带宿主程序、模型、第三方节点或个人数据。
2. 将 `runtime/config.example.env` 复制到仓库外的私有目录。填入绝对路径，不加引号。在同一 PowerShell 窗口设置 `$env:LOCAL_ST_ENV` 指向它。`ST_ROOT` 指向含 `server.js` 的目录，`ST_RUNTIME_DIR` 用于本地状态和生成配置。
3. 在宿主 `config.yaml` 中启用 `enableServerPlugins`。把 `plugins/story-director` 安装到宿主 `plugins/`，把需要的 `extensions/` 子目录各自安装到 `public/scripts/extensions/third-party/`。保持每个目录的名称。安装前核对已有同名插件，避免覆盖本地改动。
4. 将六份 `workflows/*.json` 复制到私有目录，替换模型占位名并按[节点表](docs/WORKFLOW-CUSTOMIZATION.md)核对哈希。`COMFY_WORKFLOWS_DIR` 必须指向这份副本。先用 `rules` 规划和一张单图验证，暂时无需 GGUF 分镜模型。
5. 在对话补全的自定义连接中导入 `presets/01b-gemma4-72k-fast.json`，核对地址、模型、上下文和 Secret。初次导入若选择移除敏感连接字段，需手动填回本机地址。先用 `8097` 直连。可选的 `18098` 模式需要独立 Guard 代理、`plugins/gemma-guard` 健康桥及 `extensions/p22-guard`。

在仓库根目录运行以下示例。先填好 PolyStrata 资产路径。首行生成两个私有配置，只需运行一次。

```powershell
pwsh -NoProfile -File runtime/tavern-gemma4-rp/prepare-profiles.ps1
pwsh -NoProfile -File runtime/tavern-gemma4-rp/tavern-gemma4.ps1 -CheckOnly
pwsh -NoProfile -File runtime/launchers/local-service.ps1 -Mode open
pwsh -NoProfile -File runtime/tavern-gemma4-rp/tavern-gemma4.ps1 -Action start -Profile rp-fast
```

**把最近一条回复画出来**　等回复保存完成，停止聊天引擎，启动绘图服务，再在回复的画笔菜单选择布局和画风。切回聊天前先等渲染队列清空。

```powershell
pwsh -NoProfile -File runtime/tavern-gemma4-rp/tavern-gemma4.ps1 -Action stop
pwsh -NoProfile -File runtime/launchers/start-moss-safe.ps1 -NoOpen
# Finish rendering before the next command.
pwsh -NoProfile -File runtime/launchers/stop-comfyui.ps1
```

## 工坊与端口

**双端写回保护**　请同时更新工坊前后端。提交前会核对已保存的消息和聊天头变量。绑定楼层、挂载作品和回放删除时，插件在同一服务进程内读取最新文件，只更新目标消息及其当前候选。旧版后端缺少补丁接口时，前端会在整段保存前复核内容，检查与保存之间仍可能发生并发写入。

旧聊天加载时自动补齐的标识和转换后的附件格式可正常识别。挂载或移除作品时只迁移目标楼层及其当前候选的旧附件，其他楼层保持原样。

**双端操作后请先刷新聊天。** 如果作品变更已合并到磁盘，但当前页面仍是旧版本，工坊会在控制条上方持续提醒。酒馆发送消息、编辑正文和原生图库删图仍可能通过 `/api/chats/save` 写回整段聊天，工坊无法拦截。请先保留草稿，在准备继续操作的设备上刷新聊天，即使该端没有提醒。仅重新联网不会加载最新记录。

- `3panel` 生成三个可单独重抽的镜头和一张竖向拼版。`single` 从整段回复选一个关键瞬间。画风可选 `anime`、`stylized_fast`（2.5D 极速 8 步）和 `stylized_hq`（2.5D 精出 28 步）。
- Wan2.2 I2V 提供 640×480、768×576 横屏和 512×768、576×832 竖屏。MiniMax H3 I2V 同步生成环境声。两者均有 5/10/15/20 秒档，支持固定、推近、环绕和动态跟拍。长片由尾帧续拍，动作和光线仍可能漂移。
- 公开的工作流模板和默认提示词已按全年龄（SFW）标准清理，移除了特定画风 LoRA 和不适宜的提示词预设。自定义提示词、本地添加的 LoRA 及其生成内容由使用者自行负责。配置方法见[工作流改造](docs/WORKFLOW-CUSTOMIZATION.md)。

> The public workflow templates and default prompts have been sanitized for SFW use. You are responsible for custom prompts, locally added LoRAs, and the content they generate.

| 端口 | 唯一职责 |
| --- | --- |
| `8000` | SillyTavern 网页及同源 API |
| `8095 / 8096` | 可选本机模型槽位，参考机分别用于 Qwen4 和 Qwen3.8 |
| `8097` | Strata / PolyStrata 主对话，三个档位共用一个监听 |
| `8098 / 8099` | Amuse 和其他 GPU 模型预留位，独立工具应避开这些端口 |
| `8189` | ComfyUI / MOSS，和上述 GPU 槽位互斥 |
| `18098` | 可选 Guard，固定转发至 `8097` |
| `18119` | Story Director 按需启动的 CPU 分镜服务 |
| `18120 → 18121` | MVU 本机适配器及其私有 CPU 后端 |

## 发布前验证

先安装 Python 3.12 供离线配置测试使用。在 Windows 上运行 `node scripts/verify-repo.mjs` 可扫描整个发布目录，校验原始许可证、换行、JSON 和脚本语法，并运行依赖齐全的测试。缺少宿主模块或媒体工具时，脚本会列出跳过的测试文件及原因。

发布前和 CI 中，请先按[验证依赖](docs/SANITIZATION-POLICY.md)配置环境，再运行 `node scripts/verify-repo.mjs --strict`。严格模式要求全部测试通过。全套测试会启动临时回环服务，并用合成媒体实际执行拼接和探测，无需启动 GPU 模型。

[MITNC-1.1](LICENSE) 为源码可用许可。第三方程序及模型另遵循其各自条款，详见[第三方说明](THIRD_PARTY_NOTICES.md)。
