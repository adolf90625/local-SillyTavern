# 用本地模型配置 ComfyUI 工作流

> 公开版工作流与插件仅保留全年龄内容，已移除特定画风 LoRA 与不适宜的提示词预设。如需自定义画风、角色 LoRA 或扩展风格，请参考文档在本地 ComfyUI 工作流模板与配置中自行添加。
>
> Public workflows and plugins are SFW. Style-specific LoRAs and unsuitable prompt presets have been removed. See WORKFLOW-CUSTOMIZATION.md to add local styles or character LoRAs.

## 最短验证路径

1. 将 `workflows/` 的六份 **API 格式** JSON 复制到独立的私有目录。API 图按节点编号索引，每个节点有 `class_type` 和 `inputs`。带画布坐标、连线列表的界面导出文件不能直接替换它。
2. 在 ComfyUI 的 `/object_info` 核对节点类和输入名。图中包含 KJ 图像处理节点、视频合成节点以及特定模型的编码、采样和解码节点。按实际版本安装可信依赖。只安装基础包时可能缺少其中一些类。
3. 替换 `your_anime_checkpoint.safetensors`、`your_stylized_25d_checkpoint.safetensors` 等所有占位名。模型、文本编码器和 VAE 必须匹配。这里的 `UNETLoader` 需要独立的扩散模型权重，不能仅把整合包改名。不同采样器和步数需要相应权重支持。
4. 先用本地可公开的风景或插画测试一张单图。独立运行视频图时，将 `your_start_frame.png` 换成 ComfyUI 已接收的输入文件名。插件运行时自动上传已校验的分格 PNG 并写入文件名。
5. 在私有环境文件中设置 `COMFY_WORKFLOWS_DIR`，为改过的模板更新下面的 SHA-256。重启宿主让服务端读取环境。测试 `single` 后再试 `3panel`、重抽、5 秒视频和多段续拍。

## 编号就是接口

| 文件 | 模型与编码 | 插件写入或读取的核心节点 |
| --- | --- | --- |
| `anime3.json` | 1 模型，3 文本编码器，4 VAE | 正向 6/16/26，负向 7，潜空间 8/18/28，采样 9/19/29，解码 10/20/30，拼版保存 11 |
| `single.json` | 与三格共用模型族 | 6/7 提示，8 竖图尺寸，9 种子，10 解码，11 保存 |
| `stylized-fast.json` | 1 模型，3 调度，4 引导，5 编码器，6 VAE | 8/9 提示，10 尺寸，11 采样 8 步，12 解码，13 保存 |
| `stylized-hq.json` | 1 模型，3 调度，5 编码器，6 VAE | 同上，11 采样 28 步，不依赖节点 4 |
| `wan22-i2v.json` | 1/4 高低噪声模型，3/6 调度，7 编码器，8 VAE | 9 输入，10 缩放，11/12 提示，13 尺寸与帧数，14/15 分段采样，16 解码，17 合成 |
| `minimax-h3-i2v.json` | 1 模型，3 噪声调度，4 编码器，5/8 画面与音频 VAE | 6 输入，7 缩放，9 提示与帧数，10 噪声，11–14 采样，15 音频，16 画面，17 合成 |

三格的图像边框由 13/14、23/24、33/34 处理。48 和 49 组成批次，50 按一列拼接。日漫条漫额外保存 51–53 三张原图。2.5D 的三格模式将 8、10–12 复制为偏移 0、10、20 的三个分支，复用日漫模板的边框和拼版，在 54 保存整条。单图固定写入第一格。修改编号时必须同步改 `plugins/story-director/workflows/`、结果取图 ID 和对应测试。只改一个连线可能让重抽复用错误的中间结果。

## 本地 LoRA 钩子

公开图中没有预加载的 LoRA。服务端保留图像节点 2，可以通过以下私有配置插入一个 `LoraLoaderModelOnly`。不要添加同编号节点。启用前确认模型与文件匹配。

```dotenv
STORY_DIRECTOR_ANIME_LORA=optional_style_lora.safetensors
STORY_DIRECTOR_ANIME_LORA_STRENGTH=0.65
STORY_DIRECTOR_STYLIZED_LORA=
STORY_DIRECTOR_STYLIZED_LORA_STRENGTH=0.65
```

只接受单个 `.safetensors` 文件名，强度范围为 `0 < strength ≤ 1`。文件留空就旁路。钩子在模板校验后将模型 1 的消费者改接 2，不改视频图。角色 LoRA 或多级链需要在自己的私有模板中验证节点与触发词。若自行接线，请关闭同族自动钩子，保留采样、解码和输出接口。需要新画风时同步维护服务端能力表、构建器、前端后备能力和各自测试。浏览器请求不能选择文件路径或任意节点。

## 私有模板校验

默认固定六个公开文件的原始字节哈希。编辑后先人工检查新增类、模型来源、保存路径和所有输入，再计算本地哈希。空格、换行和 BOM 都会改变结果。

```powershell
$mapping = @{
    ANIME3 = 'anime3.json'
    SINGLE = 'single.json'
    STYLIZED_FAST = 'stylized-fast.json'
    STYLIZED_HQ = 'stylized-hq.json'
    WAN = 'wan22-i2v.json'
    H3 = 'minimax-h3-i2v.json'
}
foreach ($id in $mapping.Keys) {
    $file = Join-Path $env:COMFY_WORKFLOWS_DIR $mapping[$id]
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
    "STORY_DIRECTOR_$($id)_SHA256=$digest"
}
```

在已设置 `$env:COMFY_WORKFLOWS_DIR` 的 PowerShell 窗口运行。把已审核的结果写进私有环境文件，不要在启动时无条件重算并信任任意新图。上游预览图可能保留元数据，请单独管理其输出目录。

## 视频和声音

| 引擎 | 画幅 | 帧率 | 每段帧数 | 1 / 2 / 3 / 4 段的总帧数 |
| --- | --- | ---: | ---: | --- |
| Wan2.2 I2V | 横 640×480、768×576，竖 512×768、576×832 | 16 fps | 81 | 81 / 161 / 241 / 321 |
| MiniMax H3 Audio-Video I2V | 横 640×480，竖 512×768 | 24 fps | 124 | 124 / 247 / 370 / 493 |

`fixed` 保持机位，`push_in` 稳定推近，`orbit` 做小幅环绕，`dynamic` 跟随动作。使用简短英文动作，例如 `The traveler raises a blue umbrella.`。H3 的声音可写 `Soft rain and distant birds.`，只用环境声。

5/10/15/20 秒是档位名称。每个非末段由临时节点 18 取末帧、19 保存，下一段以前段末帧为起点并更新噪声种子。FFmpeg 从第二段起各去掉一帧，音频同步裁剪。总时长按实际帧数除以帧率计算，四段 H3 约 20.54 秒。尾帧衔接可减少跳变，无法保证长片中的主体或运动完全一致。
