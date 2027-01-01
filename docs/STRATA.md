# Windows 本地长上下文启动器

本组件面向独立安装的 Strata、Windows x64 和 NVIDIA CUDA。参考机为 24 GiB 显存、96 GiB 内存。使用 Gemma 原路线时，继续按 [README](../README.md) 配置 PolyStrata。

## 准备文件

1. 单独安装受信任的 Strata 和所需 CUDA 组件，按各自许可准备模型和分词器。启动器不联网下载文件，不替换系统版本。
2. 把 [环境模板](../runtime/config.example.env) 复制到仓库外，设置 `LOCAL_ST_ENV` 指向该文件，并设置仅当前用户可写的 `ST_RUNTIME_DIR`。每个部署使用独立目录。双击脚本时要让启动它的进程继承 `LOCAL_ST_ENV`。不要把扩展安装目录或状态目录链接回仓库。
3. `STRATA_HOME` 指向包含 `terminal/current` 和 `components/shapes` 的目录。前者须包含 `python/python.exe`、`strata_control` 与 `serve`。控制器调用自带解释器，验证引擎路径、清单、组件、平台、CUDA 后端及版本。仅安装相应模型需要的组件。
4. Qwen4 的 `QWEN_PACK` 为预处理后的包目录，内有 `tokenizer`。`QWEN_NATIVE` 为配套原生 GGUF，`QWEN_PLE` 为 PLE 文件，`QWEN_EXPERT` 为专家配置文件，`QWEN_MTP` 为配套 MTP 运行目录。参考组合使用 Ultra、PLE Q8、INT8 KV、按需增长和 3 步 MTP。
5. Amuse 使用 `AMUSE_MODEL` 和 `AMUSE_TOKENIZER`。64K 快速档还需要 `AMUSE_DRAFT` 指向配套草稿 GGUF。参考主权重为 Q4_K_M。`offload` 让 6 层全局 KV 常驻显存，可用内存与带宽会影响速度。
6. 需要自动选择酒馆连接时，再按[扩展指南](EXTENSIONS.md)设置 `ST_SWITCH_DIR`。该变量留空也可以启动模型。

## 选择档位

| 菜单 | 参数 | 连接与预设同名 | 上下文 | 最大输出 | KV |
| --- | --- | --- | ---: | ---: | --- |
| Qwen4 1 | daily | Qwen4 Daily 1M | 1048576 | 65536 | INT8 |
| Qwen4 2 | narrative | Qwen4 Narrative 1M | 1048576 | 8192 | INT8 |
| Qwen4 3 | writer | Qwen4 Writer 1M | 1048576 | 16384 | INT8 |
| Qwen4 4 | compact | Qwen4 Compact 64K | 65536 | 2048 | INT8 |
| Amuse 1 | balanced | Amuse Balanced 256K | 262144 | 8192 | Q8 |
| Amuse 2 | fast | Amuse Fast 64K | 65536 | 2048 | Q8 + 草稿 |
| Amuse 3 | long | Amuse Long 1M | 1048576 | 8192 | Q4_1 |
| Amuse 4 | offload | Amuse Offload 1M | 1048576 | 8192 | Q8 + 内存卸载 |

最大输出是预算上限，需从总上下文中为输出留足空间。预设只负责采样和连接，不含角色、第三方提示词和私人记忆。`narrative` 适合单独管理变量的叙事，`writer` 给结构化制卡留出更多输出预算。

在仓库根目录的 PowerShell 7 运行以下命令。先检查，再选择一条启动路线。

```powershell
$manager = './runtime/strata/manage.ps1'
& $manager check daily
& $manager start daily
& $manager status
& $manager sync writer
& $manager stop -DryRun
& $manager stop
```

也可双击 `runtime/launchers/start-qwen4.cmd` 或 `start-amuse.cmd`，10 秒后使用菜单第一项。酒馆网页独立启动。`sync` 只适用于当前引擎规格相同的档位，Qwen4 的三种 1M 连接可直接切换。更换引擎、模型、上下文或 KV 时先停再启，例如 `& $manager start balanced`。重复启动会拒绝占用的槽位。

### 回退引擎

默认 `ST_TAVERN_ENGINE=active`。引擎以安装的组件为准，桌面程序、控制模块和不同模型的 CUDA 组件各有版本号。参考安装的 Strata 0.2.48 对应 Qwen4 组件 0.1.100 和 Glimmer 组件 0.1.99。

保留旧 CUDA 组件后，可对一次启动指定 `-Engine 0.1.94`。先执行 `& $manager check daily -Engine 0.1.94`，确认本机该版本唯一且清单匹配，再在服务停止后执行 `& $manager start daily -Engine 0.1.94`。需要持续指定时改私有环境文件。回到 `active` 即恢复跟随。此选项只选择 CUDA 组件，不更换控制模块，也不会改变 Codex 的引擎设置。安装版本不相容时，使用自己的整套版本备份恢复。

## 一键关闭

先保存编辑并等待生成结束。执行 `pwsh -NoProfile -File runtime/launchers/close-everything.ps1 -DryRun` 查看计划，再双击 `runtime/launchers/Close Everything.cmd`。

- 酒馆和其管理的 CPU 变量服务、Gemma 和由其启动的 Guard、匹配完整命令行的 ComfyUI 依次交由原控制器检查。ComfyUI 以配置的解释器、入口、参数和队列为判断依据，同参手动实例也会被识别。不要与别的部署共用此套参数。
- 装载时收到停止请求，会等待启动锁并核实同一运行标识。停止路径最多等待启动锁 420 秒。中途超时可先用 `manage.ps1 stop -DryRun` 复查，再执行 `manage.ps1 stop`。异常中断遗留的装载记录和已完成停止的旧记录只会在核对进程、端口与运行目录后清理。仍有疑点时保留原服务和记录。
- 新模型使用独立启动记录。核对进程创建时间、解释器和命令行、回环监听、模型、实例、上下文及在途数，全部通过后仅向对应运行目录写停止请求。保留外部 Codex 和未知进程，无法确认安全时报告失败。预检与实际停止之间若状态变化，可能只完成部分关闭。
- 保留专用端口 `8095–8099`、`8189` 和其他工具的 `8080`。新模型启动预检要求至少 17 GiB 空闲显存和 24 GiB 空闲内存，这只是启动下限。超长输入前仍需核对[显存余量](BENCHMARKS-4090.md#qwen4-unbound-1m)。本机服务只监听回环地址。
- 强制关机后若状态残留，先核对私有 `strata/current.json`、对应目录中的 `worker.log`、进程和端口。仅在确认实例及其子进程均已退出后，把该记录移至私有备份目录。不要用端口强杀或把运行记录放入 Git。
