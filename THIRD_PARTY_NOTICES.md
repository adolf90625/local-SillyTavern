# 第三方项目与模型

本仓库提供独立安装的扩展、插件、启动脚本、示例配置及 API 工作流。以下项目、二进制程序、模型权重和第三方节点需另行获取。仓库的 MITNC-1.1 只适用于权利人可授权的部分。请按实际取得的版本核对上游许可、模型卡、归属声明和分发条件。

| 项目 | 用途 | 上游说明 |
| --- | --- | --- |
| [SillyTavern](https://github.com/SillyTavern/SillyTavern) | 聊天宿主、服务器插件及浏览器扩展接口 | AGPL-3.0 |
| [llama.cpp](https://github.com/ggml-org/llama.cpp) | CPU 规划及变量推理 | MIT |
| [ComfyUI](https://github.com/Comfy-Org/ComfyUI) | 本地图像、音频和视频节点执行 | GPL-3.0 |
| [Wan2.2](https://github.com/Wan-Video/Wan2.2) | 图生视频 | 上游代码仓库标注 Apache-2.0，另核对选用的权重 |
| MiniMax H3 | 本地音视频联合生成节点 | 按所选实现和权重的随附条款 |
| [Gemma 4](https://ai.google.dev/gemma/docs) 和 RPBizkit-Gemma4-v2 | 对话及稀疏分镜模型 | 基础模型、微调和量化版本各自的模型卡 |
| [Qwen3](https://github.com/QwenLM/Qwen3) 和 Qwen3.5 | 轻量分镜及变量更新 | 按具体版本和量化来源核对 |
| Qwen4 Unbound、Amuse Glummer 和可选草稿模型 | 外部本地推理 | 按对应基础模型、衍生权重和运行时随附条款核对 |
| [ST-BaiBai-Book](https://github.com/baibai-git/ST-BaiBai-Book) | 可选的记忆协作思路 | 提供通用接入示例及独立校验函数，未分发该插件的代码、分支或补丁 |
| Strata / PolyStrata | 主对话引擎与专家调度 | 用户安装版本的条款 |
| [FFmpeg / FFprobe](https://ffmpeg.org/legal.html) | 视频拼接、音频裁剪及媒体验证 | 许可取决于具体构建与启用的组件 |

工作流还涉及 KJNodes、VideoHelperSuite 和本地模型适配节点。JSON 引用节点接口，未附带这些节点的实现。请自行核对来源与版本。

世界书服务端复用宿主的 sanitize-filename 和 write-file-atomic。两项依赖均在开发清单中固定版本，许可以对应包随附文件为准。

测试依赖 Express、ws、css-select、htmlparser2 和 @adobe/css-tools。开发依赖版本列在 `package.json`，各包保留原作者的许可和声明。本仓库不附带宿主依赖目录、浏览器第三方打包文件或 MVU 客户端。
