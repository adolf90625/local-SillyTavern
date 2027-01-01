# 公开发布检查表

## 纳入范围

只发布可审阅的源码、合成测试、文字说明、占位预设、API 节点模板和原始许可证。从空目录按清单建立公开副本。不要将运行中的宿主、缓存目录或私有版本历史当作发布目录。

- [ ] 文件名、注释、断言、示例、样式和 UI 中不含个人昵称、机器路径、真实网络地址或第三方对话服务标识。仅允许许可证的原始署名和指定仓库链接。
- [ ] 所有可变路径来自环境、宿主用户目录或项目相对位置。私有配置、凭据、控制通道记录与日志不进入 Git。
- [ ] 工作流仅含全年龄示例和占位资产。重新核对所有节点输入、文件名前缀、关闭状态的槽位以及输出元数据。不要复制真实任务记录或角色素材。
- [ ] 云端资料只说明通用配置方法。密钥通过宿主绑定。所有测试使用虚构内容及本机临时监听器。
- [ ] 发布前核实 Git 根目录与目标目录相同。若为上级工作树的子目录，使用独立的干净仓库交接，切勿在上级目录批量暂存。另查待发布提交和历史，文件检查不涵盖 Git 历史。

## 公开规则和本地私有词表

公开扫描器检查文件名和文本中的邮件地址、Windows SID、机器名、绝对路径、网络地址、密钥和凭据赋值。HTTP 和 WebSocket 链接的主机必须在允许列表内，其中包括公共 npm 仓库 `registry.npmjs.org`。公开仓库不保存私有词表或词条哈希。许可证仍按原始文件的 SHA-256 逐字节校验。

需要检查特定昵称、服务标识或内容时，可在仓库外建立 UTF-8 JSON 文件。下例仅含虚构词条，各字段均可省略。

```json
{
  "privacy": ["synthetic_private_token"],
  "vendor": ["synthetic_vendor_xyz"],
  "content": ["synthetic.content"],
  "wholeWords": ["xyz"]
}
```

前三个字段按字面子串匹配。`wholeWords` 按完整单词匹配，命中时归入 `vendor`。扫描器对词条和待查文本做 Unicode NFKC 规范化并忽略大小写。词条须为非空字符串，不能使用正则表达式。指定的文件不可读、JSON 无效或字段格式错误时，检查会失败，错误信息不显示词条。

只有显式设置 `RELEASE_SCAN_PRIVATE_RULES` 才会读取词表。以下示例在当前 PowerShell 会话中启用它，检查结束后清除设置。

```powershell
$env:RELEASE_SCAN_PRIVATE_RULES = '<PRIVATE_RULES_JSON_OUTSIDE_REPO>'
try { node scripts/verify-repo.mjs } finally { Remove-Item Env:RELEASE_SCAN_PRIVATE_RULES }
```

单独使用扫描器时，也可显式指定仓库内由 Git 忽略的 `.local-scan-rules.json`。发布检查会拒绝目录内的所有此类文件，包括已忽略的文件。运行完整验证前请将词表放到仓库外。不要把私有词条放入 CI、示例或测试。

## 验证依赖

使用 Node.js 24.2 或更高版本，另备 Python 3.12（Windows 使用 `python`，Linux 使用 `python3`）。离线夹具仅使用标准库，验证模型配置和引擎清单，不装载权重。严格验证需要 PowerShell 7、FFmpeg 和 FFprobe。将 `pwsh`、`ffmpeg` 和 `ffprobe` 放在 PATH 中，或用环境变量指定程序路径。以下示例修改当前 PowerShell 进程的环境，不启动宿主。

```powershell
$env:ST_ROOT = '<SILLYTAVERN_INSTALL_DIR>'
$env:STORY_DIRECTOR_FFMPEG = '<FFMPEG_EXE>'
$env:STORY_DIRECTOR_FFPROBE = '<FFPROBE_EXE>'
node scripts/verify-repo.mjs --strict
```

脚本可从 `ST_ROOT` 下的依赖目录或现有 `NODE_PATH` 解析开发依赖。若没有安装宿主，将 `package.json` 和 `package-lock.json` 复制到仓库外的空目录，在该目录运行 `npm ci`，然后将 `NODE_PATH` 指向其 `node_modules`。CI 在 Windows 和 Linux 上将依赖安装到检出目录的上一级，供 Node.js 按标准路径查找。发布目录中不得含有 `node_modules`。

更新锁文件时使用 `npm install --package-lock-only --ignore-scripts --registry=https://registry.npmjs.org/`，移除包的可选 `funding` 字段，保留版本、依赖关系和完整性校验值。所有下载地址必须指向公共 npm 仓库。

## 验证器做了什么

`scripts/verify-repo.mjs` 枚举所有发布文件与路径，包括点文件和 Git 忽略的文件。遍历时遇到 `worldbooks/`、`personas/`、`config.yml`、`.local-scan-rules.json`、`*.private.json` 等受保护条目，直接拒绝发布，不读取其内容。链接、二进制或非 UTF-8 内容也会导致失败。根目录的 Git 内部元数据不属于发布内容。

随后检查 JSON、PowerShell AST、JavaScript 语法、ASCII 启动文件的 CRLF 和其余文本的 LF。默认模式会列出因缺少宿主模块或媒体工具而跳过的测试文件。在 Linux 和 macOS 上找不到 `pwsh` 时，默认模式还会跳过 PowerShell AST 和启动器测试。发布和 CI 使用 `--strict`，缺少任一依赖都会使验证失败。Windows Job Object 和命名管道测试仅在 Windows 上注册。

按目录执行 `node --test` 时，任何失败、取消或跳过都会使验证失败。测试会在仓库内创建并清理合成文件，使用临时端口、短生命周期进程和 FFmpeg。结束后逐字节复核目录，确认没有残留或改动。验证期间请勿同时运行另一份检查或编辑文件。

## 人工复核

扫描器不能辨认所有新昵称、未见过的凭据格式、文本含义或第三方模型的输出。检查新增域名、可执行命令、工作流连线和预设绑定，确认未带入个人数据。模板哈希只保证文件与审阅版本一致。发布前在独立测试部署中验证所选模型和节点版本，避免将参考机历史数据误作本次发布的硬件复测。
