# STATUS · SimpleComfy

> 已完成功能 + 已落地约定 + 技术结论。功能更新时追加。

## 版本
- 唯一来源 `manifest.json` 的 `version`，webpack 构建时注入 `__SCU_VERSION__`（`PLUGIN_VERSION` 由它赋值，面板底部显示），改版本只改 manifest。
- 发布分支：dev 提交自动构建发到 alpha，版本自动带 `-alpha.<dev短sha>` 后缀；main 在 Actions 页面手动触发 `workflow_dispatch` 发布，用 manifest 原值。

## 已完成

### 阶段 0 基础设施
- 目录：`src/index.ts` 入口；`src/modules/` 下 `st.ts`（上下文）、`comfy-api.ts`（HTTP 客户端）、`config.ts`（配置）、`panel.ts`、`lora-ui.ts`。

### 阶段 1 设置面板
- **入口在「背景」抽屉里**：点背景图标展开的 `#Backgrounds` 里默认显示设置面板；标签栏最右「背景」按钮切回原背景页。原背景 DOM 整体搬进 `.scu-bg-view` 不删，保证酒馆背景功能完好。逻辑在 `bg-embed.ts`。
- ComfyUI 地址配置 + 测试连接（失败时识别 `Failed to fetch` → 提示 CORS 启动参数）。
- 工作流上传（本地文件选择器，读 api json，自动检测 lora 加载节点存 `loraStackNodeId`，命名去重可多个）。
- 存储格式开关（原图 / webp+参数）、并发数（默认 1）。

### UI 内嵌
- 占据酒馆原生背景菜单，点击「背景」按钮切回原菜单。
- **工作流参数按钮**：点击弹 `workflow-panel.ts` 浮动面板。
- **调整 Lora 堆是内嵌折叠项**：展开时才 mount；已选区在上、候选区在下。
  - 已选行：缩略图 | 启用开关 | 名称 | 强度数字框 | 文本强度数字框 | 移除 x（实心引号色小按钮）；关闭时整行置灰；名称下方另起一行显示触发词（最多 3 个）。
  - 已选标题行右侧「隐藏文本强度」勾选（存 localStorage，默认不隐藏）：隐藏只是不渲染文本强度框，`text_encoder_weight` 原值照常保留并写回工作流。
  - 每改一下（开关/强度/增删）立即写回工作流，无保存按钮。
- **Lora 数据结构语义**（weilin）：`temp_lora_str` = 完整列表（每条带 `hidden`）；`lora_str` = 仅启用的条目。`readLoraStack` 优先读 `temp_lora_str`，`writeLoraStack` 写 temp 完整、lora_str 筛选后。

### 阶段2 工作流管理
- **布局**：当前工作流下拉 → [重命名][复制][删除] → [工作流参数][调整 Lora 堆]。
- **删除**：`window.confirm` 确认后删除，自动切到剩余第一个。
- **复制**：命名为 `原名(2)`、`原名(3)`…，深拷贝含参数覆盖，自动切到副本。
- **重命名**：点击弹 `window.prompt` 输入新名称，重名/空名会被拒绝。
- **导入校验**：只接受 api 格式（`{nodeId: {class_type, inputs}}`）；UI 格式直接报错不导入。


### Lora 统一管理
- **数据只存一份**：lora 配置存在工作流 json 的 Lora堆 节点里。
- 打开 Lora 面板时从工作流解析当前配置（`readLoraStack`），保存时写回（`writeLoraStack`）。
- **无 Lora堆 节点时**：「调整 Lora 堆」按钮置灰不可点。
- **不存在标红**：拉取过 lora 列表后（包括打开面板时若已有 lora 会自动拉一次），服务器上找不到的文件在已选区标红。
- **更新：同时支持两种节点**：`WeiLinPromptUIOnlyLoraStack（weilin Lora）`+`Power Lora Loader (rgthree)`，读写按节点类型自动分流（判别入口 `detectLoraNodeType()` / `isLoraNodeClass()`）。
- **统一内部结构** `LoraStrEntry { lora, weight, text_encoder_weight, hidden }`，UI（`lora-ui.ts`）完全不用改，读写时按节点类型互转。
- `store.ts` 的 `summarizeWorkflow` 的 lora 摘要复用 `readLoraStack`，两种节点都支持。
- **loraStackNodeId 兜底**：`config.ts` 的 `getActiveWorkflow` 在 `loraStackNodeId` 为空时动态查找补齐（保证 `loraStackNodeId` 未记录的老配置也能用）。

### 工作流参数设置
- `src/modules/workflow-params.ts`（纯逻辑）+ `src/modules/workflow-panel.ts`（UI）。
- **唯一一份数据**：参数面板「保存」直接把编辑值写回 `WorkflowConfig.workflow` 本体（对应节点 inputs），kv 里不再有独立覆盖表；导出、生成、lora 修改读写的都是这一份。
- **随机种子**：seed 类数字字段有 🎲 开关，写入 `randomizeKeys`，每次生成换随机值（种子字段本身的值照常写回工作流本体）。

### lora堆节点只读展示
- 检测到 weilin 或 rgthree 的 lora 加载节点，参数页里该节点整体设为只读，调整只走lora调整；其它普通节点、普通字段的可自由编辑。
- 节点内的对象槽位（rgthree 的 `lora_1`/`lora_2`…）压扁成 JSON 字符串展示。
- **不做字段隐藏/过滤**

### 占位符方案
- 参数面板的随机开关是**勾选框 + "每次随机"文字**。
- 工作流里直接写占位符：`{{prompt}}` / `{{width}}` / `{{height}}`，生成时自动替换。
- **整个值只有一个占位符**时保留类型：width/height 转 number，prompt 转 string。
- **内嵌在文本中**时按字符串拼接替换。
- 未定义的占位符名原样保留（不报错）。
- 设置面板「工作流」上方有**默认尺寸**（宽×高，默认 1024×1024），作为 `{{width}}`/`{{height}}` 的兜底值。
- 参数面板展示占位符用法提示。

### 阶段 3 生成链路
- `comfy-api.ts`：`queuePrompt`（POST /prompt）、`fetchHistory`（GET /history/{id}）、`pickFirstImage`、`fetchView`（GET /view 拉图 blob）。
- `generation.ts`：并发队列（上限 `settings.concurrency`，默认 1）；任务状态 `queued/running/done/failed`；轮询 history 间隔 1.5s，超时取 `settings.timeoutSec`（默认 300 秒，设置面板可调）；`subscribe()` 推状态给 UI。
- 组装最终工作流走 `buildFinalWorkflow`：克隆模板 → 套用 `randomizeKeys` 随机字段 → 替换占位符（模板本身就是参数面板改过的唯一一份数据，不再套参数覆盖）。
- 面板「图库」区块右侧显示 `排队 X · 生成中 Y`（有任务时才显示）。

### 阶段 4 正文渲染 + 图库 + 落盘
- `chat-render.ts`：解析正文 `image###提示词,宽x高###`（尺寸可省），替换为图片槽（提示词 + 尺寸 + 生成按钮）。
  - **跨文本节点匹配**：正文换行会被渲染成 `<br>`，把一段提示词切成多个文本节点，所以先用整段 `textContent` 匹配出区间，再用 `Range` 删除并插入槽位。
  - **正则必须带 `s`（dotAll）标志**：提示词含换行时 `.` 默认不匹配 `\n`，会导致尺寸解析失败。
  - 重复调用幂等；生成中按钮禁用防重复提交。
  - 出图后槽内显示图片：**点左 14% 切上一版，点右 14% 切下一版，点中间弹提示词框**。
  - 同一位置多次生成 = 多版本（v1、v2…），版本存在 `gallery.json` 的 `versions/current` 里；
    切换就是移动 `current` 指针，只读真实存在的版本（删掉的文件自动跳过）。
  - **正文提示词永不改动**：它只负责「定位」和「还没出过图时的默认生成词」。
    出过图后，改词弹窗里的提示词从当前版本 md 读（`parseMdPrompt`），md 缺失才退回正文词。
  - 刷新后靠 `findIdByPrompt`（正文 prompt → 位置 id）把标记重新对回分组。
  - 监听 `CHARACTER_MESSAGE_RENDERED` / `USER_MESSAGE_RENDERED` / `MESSAGE_SWIPED` / `MESSAGE_EDITED` / `CHAT_CHANGED` / `MORE_MESSAGES_LOADED`。
  - 额外用 `MutationObserver` 兜底（事件漏触发时也能渲染），首次渲染在多个时间点重试。
- `store.ts`：封装 `extension.store` 落盘。
  - 文件名 = **生成时间戳（毫秒）**：`images/<stamp>.<ext>`、`meta/<stamp>.md`，成对存在。
    Windows 里按名称排序即时间序。
  - **缩略图**：`thumbs/<stamp>.jpg`（长边 320px 的 jpeg，约几 KB），图库网格只读它，点开大图才读原图。
    生成时（`generation.ts` 落盘后）顺带生成；旧图首次打开图库时**懒生成**并回存，之后直接命中。
    删除原图时一并删除缩略图（`removeImageRecord`）。
  - `kv/index/gallery.json` 以**正文提示词的哈希**（djb2 变体，19 位 16 进制）为键：
    `{ "<hash>": { versions:[stamp...], current:下标, user, char } }`
  - `current` 是 `versions` 里的**下标**；`versions` 以扫目录结果为准，删掉的图自动剔除。
  - `user`/`char` 取自 `ctx().name1` / `ctx().name2`，**仅用于后期统计，不参与核对**。
  - 正文提示词永不改动 → 哈希恒定 → 改词也不会让卡片丢掉历史图。
- `gallery-ui.ts`：图库面板（缩略图网格 + 点开看大图 + 刷新）。
  - **网格不读 md、不显示提示词**：`collectItems` 只读 gallery（`loadStampOwnerMap`），**逐张串行 `loadMetaMd` 曾导致首次进图库卡好几秒，已删除**。提示词只在点开大图时按需读那一张。
  - 缩略图读取失败整格移除，**不显示「读取失败」**。
  - 网格加载走缩略图（320px）：`listThumbKeys` 一次查已存在的缩略图，`runPool` 并发 8 张并行读，
    `thumbUrlCache` 缓存 objectURL 去重。旧图没缩略图时懒生成一次并回存，本次直接用生成的缩略图。
  - **`thumbUrlCache` 里的 objectURL 永不 revoke**：同一个 url 可能正被网格 `<img>` 引用，撤销会白图（曾导致翻页泛白）。320px 小图全库常驻也就几 MB，页面卸载由浏览器回收。
  - **并发取同一张缩略图用共享 Promise 去重**（`thumbTasks`），不能「等一会再取」——那样会提前返回 null 把格子误删。
  - **命中缓存的缩略图直接拼进 `innerHTML` 一次替换**，翻页零间隙；只有未命中的才异步补图。
  - **`mountGallery` 幂等**：面板刷新会反复调用，同一容器已挂载就直接 return，不能重建（重建=清空 DOM + 重扫 + 泛白）。
  - **缩略图缓存「代次号」`thumbEpoch`**：`clearThumbCache()` 每次重扫盘递增代次；`getThumbUrl` 的任务内记下启动时代次，写入 `thumbUrlCache` 前校验代次未变才写。否则「还在飞的旧懒生成任务」会把 url 塞进刚清空的新缓存、和新一轮扫描交错（刷新瞬间闪白）。懒生成成功后 `presentThumbs.add(stamp)` 补登记，本会话再翻回来不必重走原图懒生成。
  - 缩略图未加载时格子占位底色 = `rgba(128,128,128,0.5)`（50% 透明中灰），图片 `object-fit:cover` 加载后盖住它，避免「突然白一下再刷出来」的刺眼感。
  - 全屏大图仍读原图（清晰度不降）。
  - 网格固定「行 × 列」（`scu-gallery-rows` / `scu-gallery-cols`，默认各 5，都存 localStorage），每页 = 行×列；旧的 `scu-gallery-pagesize` / `scu-gallery-thumbsize` 键已废弃（测试阶段不做迁移）。
  - **网格间距 / 圆角可调**（`scu-gallery-gridgap` 默认 8px、`scu-gallery-radius` 默认 6px，都存 localStorage）：格子保持 1:1 方块，列数由 `--scu-grid-cols` 决定（列越多图越小），圆角写进 `--scu-thumb-radius`。
  - **工具栏只留常用**（`galleryToolbarHtml()`）：常显 `◀ m/n ▶` + `跳到第[]页`，右列按序 [刷新][打开文件夹(仅桌面)][设置][搜索][收藏]；「设置」与「搜索」两个面板互斥（`syncToolbarPanels()` 同步 `settingsOpen`/`filterOpen`）。原「共 X 张图片」计数行已移除（`updatePagerUi` 里仍保留写 `data-scu-role="gallery-count"` 的代码，但 toolbar 里已无对应元素，等于空转）。手机端不输出「打开文件夹」（`isMobileClient()`）。
  - **图库格子右下角按钮模式**（`settings.galleryActionBtn`，`'none' | 'delete' | 'download'`，默认 `'delete'`；是它取代了旧的 `showDeleteBtn`）：`'delete'` 显示删除 x、`'download'` 同位置换成下载按钮（`gallery-download`，复用 `downloadImageWithMeta`，连同 `downloadMetaMd` 设置一起）、`'none'` 不显示。设置项是设置面板「按钮」一行的**三选一分段滑块**（顺序：删除 / 下载 / 不显示，样式对齐 `scu-gallery-confirm` 的 28px 高边框圆角，选中段用引号色高亮），改后 `refreshPage()` 重渲染。同行的「收藏」「删除前确认」「下载提示词」开关都并排在这行。
  - 「下载提示词」开关（`settings.downloadMetaMd`，原在设置面板「更多→生成」，已移到图库「设置」面板）复用 `scu-gallery-confirm` 滑块样式。
  - **收藏夹**（`store.ts` 的 `toggleFavorite/isFavorite/ensureFavoritesLoaded` + `kv/index/favorites`）：
    - 收藏 = stamp 集合，存 `index` 表的 `favorites` key（`number[]`），与 `gallery.json` 分开；内存里一份 `favoriteSet` 缓存，三处（正文图标条 / 全屏大图 / 图库格子）共用。收藏不删除图片。
    - 三处收藏按钮都是星标（空心/实心 + `scu-fav-on` 高亮金色），正文图标条与大图工具栏都放**第一个**；图库格子星标在**右上角**（`background: transparent`，无压黑三角，只带 `drop-shadow` 保证浅底可见），与右下角删除/下载分开，受 `settings.showFavBtn` 控制（图库「设置」面板的「收藏」开关，默认 true）。
    - **收藏状态三处同步**：`toggleFavorite` 改完内存缓存后 `document.dispatchEvent(new CustomEvent('scu-favorites-changed'))`，三处各自监听并刷新自己的星标（正文遍历 `.scu-img-slot` 调 `updateFavBtn`；大图 `syncFavBtn`，关闭时 `removeEventListener`；图库用 `favSyncRefresh` 重渲染当前页）。
    - **收藏的图不可删除**：各删除入口在动手前 `isFavorite(stamp)` → 是收藏就 toast 提示「这张图已收藏，取消收藏后才能删除」并 return（`gallery-ui.deleteItem`、`fullscreen-viewer.doDelete` 覆盖图库/正文大图、`chat-render.deleteCurrentImageNoConfirm` 与 `openImageDeleteMenu` 的「全部」分支）。「只删提示词」不删图，不受限。
    - 工具栏右列最右是**收藏夹开关** `gallery-fav-mode`（手机端也有）：点一下切「只看收藏」视图（`favoritesOnly`，只显示收藏的图），再点退出；激活态金色高亮。`jumpToGallery`（从日志/大图跳过来）会关掉 `favoritesOnly` 避免看不到跳转结果。
  - **全屏删除**：见「图库删除」段。
  - **底部另有左右翻页大按钮**（`.scu-gallery-pager`）：复用 `gallery-prev/next` 委托，两个按钮平铺撑满一行；禁用态由 `updatePagerUi` 的通用选择器自动接管。
  - **「重建索引」按钮**（`rebuild-index.ts` / `rebuildIndex()`，刷新按钮左边）：扫所有分组目录，把**尚未写进 gallery.json 的时间戳命名 webp** 补登记（连接失败后手动塞图用）；只对未索引的图读 md，已在图库但搜索索引缺条目的老图才额外补读 md。
    - 只认 `<数字>.webp`（stamp = 文件名），png / 非数字命名（如 UUID）一律不动；图→webp/md/改名由外部流程负责，按钮只登记索引。
    - prompt 取同名 md 正文（`parseMdPrompt`），缺则用 `'1girl,solo'` 的哈希兜底；user/char 取 md frontmatter，缺则从同目录已索引图反推，仍缺跳过。
    - 对账：gallery 里磁盘已不存在的图归档到 history；清理无 png/webp 对应的残留 md；缩略图缺补建、孤儿删除。
    - **性能**：批量写 gallery / history（一次读改写整表，不再逐张写放大）+ 读 md、补缩略图并发；扫描目录时顺带记录现存图，不再重复全扫。
    - **进度窗口**：完成不自动关闭；进度条以读 md 推进、下方文案分阶段说明在做什么；结束后窗口内显示结论行 + 确认按钮，点击确认才退出。
  - **「清理PNG备份」按钮**（`gallery-ui.ts` 的 `openPngCleanDialog` + `store.ts` 的 `scanPngBackups/measurePngBackups/deletePngBackups`）：在「重建索引」和「删除前确认」之间。点开先统计原始 png 数量与占用（逐个 `getBlob` 读 `.size`，TT 无 stat 接口），再提供范围按钮【一周前】【一个月前】【全部】【取消】。判断新旧直接用 stamp（毫秒时间戳），只删 `.png`（webp / md 不动）。
  - **「存储占用统计」按钮**（`gallery-ui.ts` 的 `openStorageUsageDialog` + `store.ts` 的 `measureStorageUsage`）：紧跟在「清理PNG备份」后面。点击弹窗后才开始逐个 `getBlob` 取 size（8 路并发，进度每 20 个刷一次），分类显示生成图 webp / png 备份 / 参数 md / 图库缩略图 / lora 缩略图 / lora 大图缓存及合计；不在进图库时自动统计（全量读一遍实测约 30 秒，手机更慢）。

### 落盘（实测确认）
图片与索引全部落在 `<data_root>/_tauritavern/extension-store/simplecomfy/`（`data_root` 随安装形态变化，见「图库工具栏与存储路径」）：

```
simplecomfy/
├── blobs/<user×char 哈希>/<stamp>.webp   图片本体（加载用；table 名 = groupKey(user,char)）
├── blobs/<user×char 哈希>/<stamp>.png    原始 png 备份（仅「存 png 备份」模式才有，不参与加载）
├── blobs/<user×char 哈希>/<stamp>.md     Obsidian 风格参数 md（frontmatter 带 user / char）
├── blobs/thumbs/<stamp>.jpg              图库网格缩略图（固定 table，与分组无关）
├── blobs/lorathumbs/<lora>.webp          lora 预览缩略图（长边 96px，刷新列表时清空重下）
├── blobs/loraimgs/<lora>_<url末段>       lora 大图本地缓存（原图，刷新列表时按当前展示图清理过期）
├── kv/index/gallery.json                 图库索引：promptHash → {versions, current, user, char}
├── kv/index/history.json                 历史墓碑：stamp → {user, char}（已不存在的图，只供日志统计）
└── kv/index/workflows.json               工作流定义（WorkflowConfig[] 整包）
```

- **图片与 md 按「user×char」分表（物理子目录）**：table 名 = `groupKey(user, char)`（djb2 哈希），同名 user×char 天然落同一目录。table/key 只允许 `[A-Za-z0-9_.-]`（不能带 `/`、中文、空格），所以用哈希而非可读名。可读的 user/char 仍存在 gallery.json 与 md 里。
- **旧数据迁移走脚本（手动）**：`migrate_legacy.py`（放插件根目录，用户自己跑）。读 `kv/index/gallery.json` 的 user/char，把旧 `images/`+`meta/` 平铺图**复制**到 `blobs/<groupKey>/` 分组目录（旧文件不删，占双份空间作保底）；md 缺 user/char 时顺带补两行。哈希与插件 `groupKey` 完全一致（Python 复现了 JS 的 ToInt32）。插件**不再自动迁移**。
- **存 png 备份开关**（`settings.saveOriginal`，勾选框）：始终存 webp 供加载；开启时额外存原始 png（ComfyUI 原图，带完整元数据）作手动翻找用。删除时 webp/png 一起清。
- `scanImages` 扫**所有非固定表**（跳过 thumbs/lorathumbs/index/main/images/meta），同一 stamp 同时有 png+webp 时优先 webp。定位某张图所属目录靠内存缓存 `stampTableCache`（registerImage 写入 + ensureStampIndex 从 gallery.json 重建；miss 时扫表兜底），**读图/删图签名不变**。重建索引改为扫描目录时顺带记录现存图，不再单独调用 `scanImages`。
- **gallery 是唯一权威索引**：图库 / 日志 / 正文槽位都只读 gallery（不再扫盘）；gallery 只存现存图。已不存在的图（删除 / 磁盘缺失 / 读图失败自愈）由 `archiveStamp` 从 gallery 移到 `history`，日志统计 = gallery + history 并集。读图缺 webp 时先读 png 转 webp 补存，兜底也失败则归档；归档与重建索引都会清掉无 png/webp 对应的残留 md。ext 全程按 webp 处理。

- **gallery的promptHash是对应正文定位的原始prompt，而不是实际生图prompt！**

- 把 `simplecomfy/` 整个目录挪走 = 迁移全部图片与索引。
- 命名规则：namespace/table/key 只允许 `[A-Za-z0-9_.-]`；图片 id 为 `时间戳_随机后缀`。
- `versions` 是 stamp 数组（时间戳天然唯一，不用版本号）；`current` 存的是**数组下标**，删图后按原指向的 stamp 重新定位（`resolveGroup`）。

### 工作流存储（settings.json ↔ kv）
- 工作流定义（`WorkflowConfig[]`）**只存 kv**（`kv/index/workflows.json`），酒馆 settings.json 里只留轻量配置 + `activeWorkflow` 名。
- 启动时 `ensureWorkflowsLoaded()`（`index.ts` 初始化第一件事）把工作流从 kv 载入内存缓存；首次若 kv 无数据而 settings.json 还残留旧 `workflows`，一次性迁移进 kv 并清掉 settings.json 里的大数组。
- 运行期所有读取走同步缓存 `getWorkflows()`；任何修改（导入/改名/复制/删除/参数保存/lora 写回）先改缓存再 `persistWorkflows()` 异步落盘。

## 已落地约定
- 前缀 `scu`，日志 `[scu]`；样式限定 `#scu-app` / `.scu-*`，用酒馆主题变量。
- 配置存 `extensionSettings['SimpleComfy']`，跨聊天全局持久化。
- 所有错误只记日志不冒泡；外部请求带超时。
- **数字输入框统一规则**：不再用 `scu-no-spin`，CSS 用 `.scu-input[type="number"]` 统一隐藏上下箭头；`number-wheel.ts` 的 `bindNumberWheel(root)` 在设置面板根上委托 `wheel`，按住 Ctrl 才按 step 增减并派发 `input`/`change`（不按 Ctrl 不拦截，页面正常滚动）。

## 设置面板结构（tab 分页）
- `panel-render.ts`：标签栏 + 分页渲染（工作流 / 图库 / 排队 / 日志 / 连接设置）。无顶部标题栏，关闭按钮在标签栏最右侧。
- `gallery-ui.ts`：图库直接嵌在面板里显示（`mountGallery`/`unmountGallery`/`refreshGallery`）。**数据与缩略图缓存常驻**：离开图库页不再清空 objectURL 缓存，切回来直接用缓存渲染（仅首次或手动刷新才重扫）。增删靠 `GALLERY_CHANGED_EVENT`（`registerImage`/`removeImageRecord` 广播）增量维护展示集合与缩略图缓存，已挂载则只重渲染当前页——正文增删图无需刷新图库即可反映。
  - **筛选**：放大镜按钮是折叠开关，展开一行筛选栏（user / char / 日期 三个下拉 + 清除）。筛选只影响展示集合，`allItems` 保留全量；翻页/大图左右切换都基于筛选后的集合。已选 user 时 char 下拉只列该 user 出现过的 char（反之亦然）；日期下拉列所有有图的日期（新→旧），可与 user/char 组合。
  - 组合下拉的选项用 `data-user`/`data-char` 存值（不要往 option value 里塞分隔符，HTML 属性会吃掉控制字符）。
- `queue-ui.ts`：任务列表。取消排队中 / 取消全部（`POST /interrupt` 打断正在跑的）/ 单条取消 / 清除已结束。
- `log-ui.ts`：日志页 = 图表（柱形图 / 热力图 两键切换）+ 统计卡片。
  - **数据来源**：`collectStats` 用 `loadStampOwnerMap` + `loadHistory`（gallery + history 并集），删了图也计入历史统计。
  - **图表切换**：`chartMode = 'bar' | 'heat'`，按钮切，默认柱形图。
  - **柱形图**：一天一根堆叠各组合；数字贴柱顶（`scu-bar-total` 在 `scu-bar-grow` 里位于 stack 之上）；跨年份分隔线 `scu-bar-stack-year` 只画在 stack 上，不延伸到日期标签。**高亮（hover / 选中）画在 `.scu-bar-grow` 上用 `outline` + 负 offset，不再给 `.scu-bar-col` 换 background**——outline 不占布局，柱子高度不会因高亮跳动。
  - **柱区高度必须能算出来，否则 outline 会框住整列**：`.scu-bar-grow` 带 `height: var(--scu-bar-grow-h, 164px)`、`.scu-bar-day` 带 `flex:0 0 auto`、`.scu-chart-bars` 用 `--scu-bar-total-h`（216px）。只写 `flex:1` + 底部日期行不定高时，实测 grow 高度解析不出来（200px 父容器算成 0），描边会跟着撑到整列——别拆掉这几个显式高度。
  - **热力图**：GitHub 年度贡献图（竖列周日~周六、横排月份、左右按钮翻年），格子 `background: rgba(var(--scu-heat-rgb), n/100)`（1 张=1% 透明度，≥100 张=100%）；当年外的格子透明不可点。
  - **点柱子 / 格子 → 当日统计**：`selectedDay` 非空时下方卡片只统计那天；点同一处或点柱形图空白（`[data-scu-role="chart-blank"]`）→ 回全部，另有「显示全部」按钮。
  - **配色**：user 数在色环均分（`rebuildHues`，按名字排序后 `idx*360/n`），同 user 不同 char 再按名字哈希做 ±35° 色相 / 40~85% 饱和 / 40~62% 明度波动（`comboColor`）。
  - **统计卡片**：`cardsHtml` 按 `sortMode` 分组（count→按 user、user→按 user、char→按 char），卡片头是该组名 + 该组总计，卡片体是该组内组合（色块 + char 名 + 张数）。
    - 卡片头与组合都可以点：**全局时不可点**；**当日时点卡片头跳图库当天**，点组合跳图库该组合+当天。
    - 已删除图例 `.scu-chart-legend`，文案由「逐行统计」改「统计」。
  - **`jumpToGallery(user, char, date='')`**：date 非空时图库额外按当天筛。
- 切工作流下拉框后必须 `refresh()`，否则 lora 按钮的 `disabled` 状态不更新（曾是这个 bug 的根因）。
- `comfy-api.ts` 的 `fetchLoraList` 会先规范化 weilin 返回：`trainedWords` 是 `{word, civitai, count}` **对象数组**（且混入大量整句描述噪音），用 `pickTrainedWords` 提纯——超 40 字符或带句号的丢弃，`civitai: true` 优先，最多 6 个；`images[].url` 有相对路径，要用 `baseUrl` 补全成绝对地址。
- **civitai 模型页 URL**：lora 详情里模型页地址在顶层 `links` 数组（`https://civitai.com/models/<id>?modelVersionId=<vid>`），`pickCivitaiUrl` 归一成 `LoraInfo.civitaiUrl`；旧 kv 缓存没有该字段时 `civitaiUrlOf` 现场从 `links`/`raw.civitai` 兜底。跳转和拼 URL 一律走 `civitai.red`（`toCivitaiRed()` 把缓存里的旧 `.com` 也一起替换）。
- **lora 配图大图浮层**（`lora-thumb-viewer.ts`）：点浮层任意位置或 Esc 关闭（点详情区不关闭）；样式对齐图库大图，单栏展示：首行 lora 名 + 「在 civitai.red 查看」，下面依次是参数标签、negative、positive，标签/复制图标可复制。有 civitai 地址时点击走 `window.open`（桌面端 = 系统浏览器打开外链，返回 null 即移动端/被拦时复制到剪贴板）。
  - **大图本地缓存**：打开时优先读 `loraimgs` 表缓存，未命中先显示远程原图并后台拉取存缓存；刷新 lora 列表时按新列表的展示图 URL 生成 keep 集合，清掉过期/已删除 lora 的缓存。
  - **展示图优先带参数的 civitai 示例图**：rgthree 的 `images` 第 1 张是本地封面（无参数），后面才是带 `seed/steps/cfg/sampler/model/positive/negative` 的 civitai 示例图；缩略图和大图都取第一张带参数的（没有才退回本地封面），大图底部显示这张图的参数。参数通过文件名从缓存现取，不塞 DOM。
- **lora 缩略图缓存在 store**（`lorathumbs` 表，webp 长边 96px 约几 KB）：列表从 store 读图，不再每次打开都挂 1~2MB 的远程原图；缺缓存时按需取原图（http url 或 weilin 的 base64）压成 webp 后落盘。`IntersectionObserver` 懒加载，滚动进视口才下。
  - **store key 只允许 `[A-Za-z0-9_.-]`**：中文/空格/括号的 lora 名必须洗成 `_` 再拼短哈希（`loraKey()`），否则整条写入失败（踩过：中文名与带空格名全部存不进去）。
  - 点「刷新 lora 列表」不再整表清空缩略图，改为按新列表差集清理：只删已不在列表里的 lora 的封面（`pruneLoraThumbs(keep)`），列表内已有缓存的保留不重下，新增的按需（懒加载）下载；配 `thumbGen` 代次号，避免「还在写旧图」和「刚清空」撞出陈旧缓存。单 key 删除失败只汇总记一条，不逐条刷屏。
  - 「看大图」仍用原图 URL（缩略图太小）。
- **已选行「不存在」标签**：用 `inline-block` + 自身 line-height，别用默认 inline（border 底边会被行高裁掉）；服务器上不存在的 lora 一律不画缩略图、不留斜纹占位。
- **已选/候选两栏等高**：已选全部展开（不折叠加限高），`min-height` 兜底约 7 行；候选列表 `flex-basis:0` 让高度跟随已选（不被自身内容撑高），底部两栏对齐。搜索框必须 `flex:0 0 auto` 否则会被 column 拉满。
- 缩略图由 `fillThumbs` 逐张尝试（最多 3 个候选 URL），加载失败自动换下一张，全失败则显示斜纹空态，不留裂图。
- 层级约定：`.scu-panel` = 2000001、`.scu-dialog-mask` = **2000010**。遮罩层 z-index 必须高于面板，否则会被面板压住。所有面板直接挂 body（`.scu-panel` 全是 `position:fixed`）。
- 工作流参数面板是**唯一的浮动弹窗**（`workflow-panel.ts`，直挂 body，`.scu-panel` 默认居中）；设置面板完全内嵌进 backgrounds 抽屉。

## 正文图片槽
- 未出图：卡片样式，提示词**全文**显示（`pre-wrap` 保留换行）+ 「生成 / 编辑」按钮。编辑只改本次生成用词，不动正文标记。
- 已出图：**只显示图片**，无边框无背景，不显示提示词和按钮；空状态块 CSS 隐藏。
- 已出图的交互分区（图片框内绝对定位热区，中间 72% 宽；左右 14% 始终切图）：
  - 左右各 14% → 切上一版/下一版（**纯透明热区，无渐变阴影**）
  - 上方 0~20%（`.scu-img-zone-fold` / `img-zone-fold`）→ 按钮**已显示**时：折叠
  - 中间 20%~70%（`.scu-img-zone-full` / `img-zone-full`）→ 按钮**已显示**时：进全屏
  - 下方 70%~100%（`.scu-img-zone-low` / `img-zone-low`）→ 手机点它开关按钮（未显示→显示；已显示→收起）；桌面无动作（`toggleActionsMenu` 非触屏直接 return）
  - 「按钮已显示」判据：手机看 `data-scu-actions-open`，桌面看折叠按钮的 `display !== 'none'`（hover/focus-within 显示，**不写属性**）
  - **按钮未显示时**：点上面三块热区任意处都只显示按钮（不折叠、不进全屏）
  - **点图片框 `.scu-img-frame` 之外** → 收起按钮（`data-scu-actions-open`）
  - 折叠按钮 `.scu-img-fold`（`img-collapse`）在顶部居中、全屏按钮 `.scu-img-center-fullscreen`（`img-fullscreen`）在正中，均**透明底**、图标 17px 一样大，随 `data-scu-actions-open` / 桌面 hover 一起显隐
- 已出图的图标与菜单显示分两种环境（`isTouchDevice()` 判 `(hover: none), (pointer: coarse)`）：
  - **桌面**：`.scu-img-frame:hover` 触发（`@media (hover: hover)` 包住），左右浮现 `<` `>` 切图箭头 + 顶部折叠 + 正中全屏 + 底部菜单。
  - **手机**：点中间 72% 热区切换 `data-scu-actions-open`，据此显示/隐藏折叠、全屏与底部菜单。状态位挂在 `.scu-img-frame` 上。`toggleActionsMenu()` 非触屏设备直接 return，桌面不写成状态位。
  - **点图片框外（`.scu-img-frame` 外）收起**：document click 委托开头判断点击目标不在 `.scu-img-frame` 内，就清掉所有 `data-scu-actions-open`（框内点到下方 70-100% 无热区也不收起）。
- **任意位置双击重生成**：`dblclick` 委托匹配 `.scu-img-frame`；副作用：双击左右 14% 会先切一版再重生成（属「任意位置双击」的固有取舍）。
- 底部操作菜单 4 个图标（顺序）：**下载 / 重绘 / 改提示词 / 删除**；重绘=当前提示词直接重生成（`regen-slot`），改提示词=弹窗编辑（`open-prompt`）。
- **删除合并为一个 x 按钮**（`img-delete-menu` → `openImageDeleteMenu`）：弹窗一行四按钮——「当前图片 / 提示词 / 全部 / 取消」，均分整行；只有「取消」是反色（`scu-btn-primary`），其余是普通描边按钮。动作对应：当前图片（`deleteCurrentImageNoConfirm`，只删图片本体、正文标记留）/ 提示词（只删正文标记、图片留图库）/ 全部（删正文标记 + 删图本体）。「移出正文（detach）」功能已删除（`detachImageToStandalone` 一并移除）；旧的 3 个独立删除 action（`delete-img` / `detach-img` / `remove-prompt-img`）也已删除。
- 版本序号 `m/n` 挂在 **`.scu-img-frame`** 里（不是槽体外层 `.scu-img-slot-body`）：外层是整行宽度，窄图时序号会飘到图片外面；挂 frame 上才贴着图片右下角。只有多版本（>1）才显示。
- 单击/双击区分：中间单击开关菜单延迟 230ms 执行，`dblclick`（capture 阶段）触发重生成时把待执行的动作取消（`lastMidClick = 0`）。
- 正文标记被替换成槽位后，若所在 `<p>` 里没有可见内容（无文字、无 img/br），打 `.scu-slot-wrapper` 去掉段间距——否则浏览器拆出的空壳 `<p>` 会多出一行高度。
  - **判断内容时要算 `<br>`/`<img>`**：酒馆虚拟化裁剪只留 `<br>`，若忽略会被误判成空段而丢行。
- `observers` 里加了一次「整片消息没有槽位但还有原文」的兜底重渲染（切聊天、左右滑步重建 DOM 用）。
- 图标条浮在图片**底部居中**，5 个图标（见上）。背景半透明黑 + `backdrop-filter`，图标白色描边 + `drop-shadow` 保证压在图上也看得清。
- 下载用 `<a download>` + objectURL，**延迟 10s 再 revoke**，立刻 revoke 会中断下载。
- `resyncSlots()` 导出给图库删除后调用，只重渲染「当前挂着的图已被删」的槽位，避免无谓重渲染导致闪烁。
- **双击重生成反馈**：双击图片先给 `.scu-img-frame` 加 `scu-img-regen-shake` 晃动一下，随后排队/生成中在 frame 右上角显示 `.scu-img-regen-status` 状态卡片（「排队中 / 生成中(x s)」+ 停止按钮）。状态卡片由 `renderSlotStatus` 在「已出图 + loading」时开启。
- **多图切换首尾循环**：`stepVersion` 到边回绕（最后一张点右回第一张，第一张点左到最后一张）。
- **切版本不丢生成状态**：`renderVersion` 一开始（`classList.remove('scu-img-loading')` 之前）先记下 `resuming` 和已跑秒数，重渲染后若原本在生成中则接着 `renderSlotStatus(running)` + 继续每秒计时。否则切到 v1/v2 时右上角「生成中(x s)」卡片会被 `idle` 冲掉。
- **大图退出后正文跟着走**：大图查看器关闭时回调 `onClose(lastStamp)`（挂在 `scuCleanup` 上，任何退出路径都会走到），正文槽位据此调 `store.setVersionToStamp(hash, stamp)` 把 `gallery.json` 的 `current` 指到最后看的那张，再重渲染槽位。指针是持久化的，刷新后仍停在那张。
- **正文图片居中 + 最大高度可配**：`.scu-img-slot-body` flex `justify-content:center` 让图居中；图片 max-height 走根 CSS 变量 `--scu-embed-max-h`（设置「更多」页的「图片最大高度」数字栏，单位 **px**，默认 600，`applyEmbedMaxHeight()` 写入）。
- **生成后自动折叠**（设置「更多」→ 外观·出图，勾选框 `settings.collapseAfterGen`，默认 false）：只在「从生图卡片长成图」这一次折成细线（`startSlotGeneration` 里判 `!scu-img-has`），已出过图的槽位重生成/双击重生成不折；读图失败退回空卡片也不折。不再区分 origin（`data-scu-mark-origin` 已移除）。
  - **坑：酒馆自带 `.mes_text img:not(.mes_img)` 设了 `max-height: var(--doc-height)`，特异性比 `.scu-img` 高**，会压掉我们的值。所以 `.scu-img` 的 max-height 必须带 `!important`（用 vh 时也"无效"其实是这条规则在覆盖，不是单位问题）。
- **删除正文中提示词**（`chat-render.ts` 的 `deleteMarkFromChat`）：把 `ctx().chat[mesId].mes` 里的整段 `image###...###` 删掉（真正改聊天原文），`saveChat()` 后 emit `MESSAGE_EDITED` 让酒馆重绘（TT 的 `updateMessageBlock()` 实测会抛 `reading 'role'`，不能依赖）。定位是**逐段扫描**每个 `image###...###`，挑第一个内部 `includes(scuMarkPrompt)` 的整段删——绝不能用「提示词 + 通配」一个跨段正则去套，否则相邻两段提示词相近时会把中间夹着的其它标记一起吞掉（踩过：4 个标记被删成 2 个）。
  - 未出图卡片（full/compact 右上角小 x、button 形态 GENERATE 后）：`data-scu-action="remove-prompt"`，弹窗「确认删除正文中提示词？（无可恢复备份）」【取消】【确认删除】，固定弹窗（原 `confirmDeletePrompt` 设置项已删除）。
  - 已出图图片：删除合并成一个 x 按钮，弹四选一，详见上文「删除合并为一个 x 按钮」。
- **下载统一**：正文图标条、大图查看器、图库都用 `downloadImageWithMeta(FsItem)`（fullscreen-viewer 导出）。规则：勾选 `downloadPng`（「更多→生成」的「优先下载 PNG」，默认 false）且目录下有 `<stamp>.png` → 下 png，否则下 webp；勾选 `downloadMetaMd` → 再附 `<stamp>.md`。

## 图库删除
- 每格右上角删除按钮默认 `opacity:0`，hover 才显形；删除走 `capture` 阶段监听并 `stopPropagation`，否则会同时触发缩略图的「打开大图」。
- **删除按钮显隐**：旧设置 `showDeleteBtn` 已被 `galleryActionBtn`（三选一：删除/下载/不显示，见上「图库格子右下角按钮模式」）取代；`'none'` 时网格不输出删除按钮，只能看不能删。
- **删除不存在的文件不再报后端错误**：`store.deleteImageBlob` 删前先 `listBlobKeys` 查 key 是否存在，不存在直接跳过（`saveOriginal=false` 时没存 png，旧逻辑对缺失 png 调 `deleteBlob` 会弹宿主「后端错误 Not found」）。
- 大图预览右上角有删除 + 关闭。
- **全屏看图底部工具栏新增删除按钮（x 号）**：正文/图库打开的全屏都有。点击弹与图库相同的删除确认框（`confirmDeleteDialog`），确认后调 `onDelete(stamp, ext)` 回调。删除后从 `items` 里 splice 当前项、释放 objectURL、渲染下一张；删空则关闭。`root.scuFrom` 一并清掉（原图没了，不再缩回）。`FsOptions.onDelete` 由调用方实现：图库走 `removeImageRecord + refreshCurrentGrid + resyncSlots`，正文走 `removeImageRecord + releaseSlotUrl + showGroupInSlot`。
- 删除统一走 `store.removeImageRecord(stamp, ext)`：图片本体 + 参数 md + `gallery.json` 里所有引用一起清；分组删空就整个摘掉。该图同时从 gallery 移入 `history` 墓碑（日志仍计入）。
- `gallery-ui.ts` 用 `currentRefresh` 记住当前网格的刷新函数，独立面板和内嵌页共用 `bindGalleryActions`。
- 恢复图片：按正文提示词 hash 找分组（`restoreSlotImages` / `showGroupInSlot`）。
  - **`restoreSlotImages` 必须加「恢复中」标记（`data-scu-restoring`）**：`renderAllMessages` 会被多个 setTimeout（0/120/400/1000/2500/5000ms）反复调用，而 `renderVersion` 要 await 读图才写 `scuStamp`；不加标记时上一轮还没写完下一轮又把同一槽位拉进来 → 多轮并发渲染同一槽位 → 首次进聊天闪图。
  - **已在显示同一 stamp 时不再换 src**：每次 `loadImageBlob` 都生成新 objectURL，即使同一张图换 src 也会触发重解码抖动。
- **两个编辑对话框都没有分辨率输入框**：分辨率直接写在提示词末尾 `,宽x高`（`splitSize` / `appendSize` 共用 `SIZE_SUFFIX_RE`），末尾没写就用默认尺寸。预填时会把当前图的宽高拼到词尾。
  - 弹窗里的 `textarea` 默认撑开（`min-height:200px`，`max-height:60vh`，仍可拖拽调高）；`.scu-dialog` 自身 `max-height:88vh` + 内部滚动，避免长提示词顶穿视口。
- `startSlotGeneration(slot, slotPrompt | null)`：`null` = 用槽位自己存的词；带末尾尺寸的按那个尺寸做（`splitSize(raw)`），不带一律 `undefined`（交给 `settings.defaultWidth/Height`）。
- **同一位置（`groupHash`）只允许一个活跃任务**：入队前用 `findActiveTaskByGroup(hash)` 查重，命中就不再入队、把状态对回卡片。
  - 卡片状态只挂在 DOM 上，酒馆重建消息 DOM（首次进聊天时 `renderAllMessages` 被多个 setTimeout / 事件反复触发）会把「排队中」抹掉，看起来像「卡片被吞、变回未排队」，用户再点一次就重复排队。查重从根上挡住重复入队。
  - `buildSlot` 末尾也查一次：重建出来的卡片直接把「排队中 / 生成中(x s)」接回来，不漏状态。
- **任务回调必须按 hash 取「当前活着的槽位」（`liveSlot`）**：回调是入队时绑好的，捕获的旧 slot 在卡片重建后已脱离 DOM，直接操作它界面不会有任何变化。踩过：打断后卡片停在「生成中」且点不动（`onError` 落在旧节点上）。
  - 回调里再判一次「卡片 `scuTaskId` 是否已被新任务接管」，是就跳过，避免老任务的取消/结束覆盖新任务状态。
- **打断立刻反馈**：`stopSlot` 确认后先本地切「已取消」+ 清 `scuTaskId`，不等异步轮询（running 的取消要等下一次 1.5s 轮询才真正确认）。`findActiveTaskByGroup` 会跳过「已请求取消」（`cancelFlags`）的任务，所以打断后立刻再点生成不会被查重挡住。
  - `stopSlot` 的 `taskId` 取不到时按 hash 兜底（`findActiveTaskByGroup`），卡片重建窗口期也能打断。
- 设置面板「默认尺寸」是单个文本框 `宽x高`（`data-scu-setting="defaultSize"`，`parseSizeText` 解析，留空 = 1024x1024）。

## 全屏看图（`fullscreen-viewer.ts`）
- 正文槽位和图库**共用同一个查看器**（`openFullscreenViewer({items, index, loop, fromRect})`）。
- 交互：
  - 最左/最右 14%（或键盘 ←/→）切图；**正文与图库都首尾循环**（最后一张点右回第一张）。只有一张时左右热区不显示。
  - **点图片本身 → 切换底部提示词遮罩**：点一下挂住显示，**再点一下才收起**（不再随鼠标移动自动收起）；不再用底部热区。
  - 键盘 ↑/↓ 也可切换提示词；**空格同样切换**；**手机单指上划**切换。
  - 提示词内容不止正面词：`parseMdMeta(md)` 解析 frontmatter，显示 模型 / 采样器 / 种子 / LoRA / 正面提示词模板 / 正文正面提示词 / 负面提示词。
  - **提示词详情为结构化 DOM（不是纯文本）**：首行 = user / char 标签 + 生成时间（yy-mm-dd hh:mm，靠右）→ 分隔线 → 模型/采样器/seed 标签一行 → LoRA 单独一行标签 → 正面提示词模板 / 正面提示词 / 负面提示词三块（标签加粗 + 复制图标）。参数/seed/LoRA 标签点击复制其值（不带前缀），三块各有复制按钮。
  - **user / char 标签点击跳图库**：点 user 只筛 user、点 char 只筛 char、旁边的组合图标按钮筛 user×char。流程：关全屏 → 打开背景抽屉（`#backgrounds-drawer-toggle.click()`）→ `jumpToGallery(u, c)`。跨模块走 `setJumpGalleryHook`（gallery-ui 模块加载时注入），避免与 gallery-ui 循环依赖。
  - **无提示词但有 user/char 时，头部行（含跳转按钮）照常显示**，下方再显示「没有记录提示词」。
  - **提示词遮罩上的滚轮走原生滚动，不缩放**：`wheel` 监听里 `ev.target.closest('.scu-fs-prompt')` 命中就直接 return（不 preventDefault），否则才缩放。
  - **提示词遮罩 z-index 必须高于左右换图热区**（遮罩 4 > 热区 2）：否则想在遮罩上选词 / 点复制，点击会被换图热区抢走，一点就换图。
  - 点其他任意位置（含图片四周留白）、Esc、右上角 × → 退出。
  - **放大后单击图片无反应**（双击缩回 1 倍，不退出）；1 倍时单击图片仍退出。点图片外任意区域一律退出。
  - **触屏设备不显示左右箭头图标**（`@media (hover: none), (pointer: coarse)` 下只隐藏 zone 内 svg），**14% 热区仍可点按切图**，滑动切图也保留。
  - **工具栏顺序**：下载 / 缩小 / 放大 / 详情 / 删除。
  - **图片四周留白也算「其他位置」**，所以 `.scu-fs-img` 只占 90vw/88vh，不铺满。
  - **鼠标悬停指针**：未放大时 `cursor: default`（不显示放大镜）；放大后可拖拽时变 `grab`。
- 先试 `requestFullscreen()`；在 TT 的 iframe 里实测被拒（`fullscreenElement` 仍为 null），退回窗口内 `position:fixed` 黑底覆盖层（z-index 900010，低于系统 toast 999999 让原生 toast 能盖在上面）。`fullscreenchange` 只监听「系统退出全屏」，不会误关覆盖层。
- 全屏类覆盖层层级统一在 900000 段：`.scu-fs-ghost` 900000 < `.scu-fs` 900010 < `.scu-thumb-fs` 900020 < 全屏删除确认框 900030，都比系统 toast（`#toast-container` 999999）低。
- 复制提示走原生 `window.toastr.success()`，不再自绘 toast。
- 正文打开：先复制一张 `img` 贴到 body 上做放大过渡（`.scu-fs-ghost`），浮层立即挂上；关闭时缩回去（`fromRect`）。
  - **版本列表懒加载**：打开时只收集 stamp + 懒读回调（同图库），不再串行读所有版本原图，否则多版本时打开前会有明显卡顿。
  - **缩回起点用浮层图当前真实显示尺寸**（`scuImgRect()`），不能用 90vw×88vh 兜底——竖图/窄图会从一个大白框开始缩，视觉上白框闪一下。
  - **切过图就不再缩回**（清 `scuFrom`）：缩回目标是「打开时那张图」在正文的位置，切图后位置对不上，硬缩会闪白框。
- 图库：点缩略图直接进全屏；提示词懒加载，缺 md 显示「（这张图没有记录提示词）」。

### 下载 / 缩放 / 关闭拦截
- **下载按钮**：`.scu-fs` 底部左侧，内联 SVG 下载图标。`FsItem` 新增可选 `ext`。
  - `ext === 'png'`（原图模式 `saveOriginal`）：**只下一张原 png**——ComfyUI 原样返回的 png 自带全套提示词与工作流元数据，不必附 md。
  - `ext === 'webp'`：webp 由插件转码丢了元数据，**webp + `<stamp>.md` 两个文件一起下**。
  - 只有直链（正文来源无 `load`/`ext`）：直接 `a[download]` 下载该地址。
  - 图库 `openViewer` 传 `ext: x.ext`；下载走 `it.load()` 拿 blob，md 走 `loadMetaMd`。
- **缩放 / 平移**：`transform: translate(tx,ty) scale(s)` 驱动，初始 contain 居中。
  - 滚轮（锚点缩放，非 passive 才能 preventDefault，1~8 倍）；双指拉伸；双击 1↔2.5 倍。
  - 缩放 > 1 时可拖拽平移（`clampPan` 夹边界，不外露过多）。
  - 底部工具栏有放大/缩小按钮（视口中心为锚点，×1.2 / ÷1.2）。
  - **手机滑动切图**：仅 scale ≤ 1 时，单指水平滑动超过 50px 且水平位移 > 垂直位移×1.2 → 切换（左滑下一张 / 右滑上一张）；放大后维持单指平移 + 双指缩放。
  - 换图 / 缩回 1 倍时重置；`movedDist > 4` 判定拖拽，拖拽松手不误切提示词、不误退出。
- **点击拦截（不误关设置抽屉）**：酒馆「点空白处合上抽屉」挂在 `mousedown` 上。
  - 全屏查看器与参数面板各自在 **capture 阶段** 对 `mousedown` `stopPropagation`，阻止冒泡到 document。
  - **只拦 `mousedown`，不拦 `pointerdown`**：否则 capture 阶段 stopPropagation 会挡住同一元素上的拖拽 `pointerdown` 监听（踩过的坑）。
  - **参数面板点外部关闭**：打开时在 document capture `mousedown` 上挂 `outsideHandler`——target 在面板内放过；在面板外则 `stopPropagation` + `closeParams()`，即「点外面关参数面板、设置抽屉留下」。


## 参数 md 格式（Obsidian frontmatter）
```md
---
tags:
- image
cover: '[[<stamp>.webp]]'
model: <模型名>
Sampler:
- <sampler> / <scheduler>
seed: '<seed>'
LoRA: <name(weight, te_weight); ...>
🟢positive: '<正面提示词模板（StringFormat 的 f_string，如 {a}）>'
🔴negative: |-
  <负面提示词第 1 行>
  <负面提示词第 2 行>
ImportTime: YYYY-MM-DD HH:mm:ss
---

<正面提示词正文（真正用于生成的提示词）>

![[<stamp>.webp]]
```
- `parseMdPrompt` 同时兼容两种格式：先试 `## 提示词` 下的代码块，未命中再取正文；顺序不能反，否则旧 md 会把参数块一起吞掉。
- `summarizeWorkflow` 从最终工作流里提取 model / sampler / seed / lora / negative / positive。
- **🟢positive 只放「模板」**：取 `StringFormat` 节点的 `f_string` 字面值（如 `{a}`）。具体正面提示词**不进 frontmatter**，只放正文。
- **🔴negative 用 YAML literal 块 `|-`**（保留换行、每个负面词单独一行）。不能用 `>-`（folded 会把换行折叠成空格）。
- **frontmatter 内严禁出现单引号跨行的值**：多行正面提示词塞进 `🟢positive: '...换行...'` 会让 Obsidian 的 YAML 解析失败。
- **存量文件修正脚本** `fix_meta_md.py`：`python fix_meta_md.py <文件夹> [--template "{a}"] [--dry-run]`，把历史 md 的 `🟢positive` 换成模板、`🔴negative` 改成 `|-` 折叠块；幂等，不备份（使用者自行备份）。

## 正文图片槽停止按钮
- 3 种卡片形态（full / compact / button）在排队/生成中都能取消生成。
- `stopSlot(slot)`：排队中直接 `cancelTask`（不弹确认）；生成中先 `confirmDialog` 确认再 `cancelTask`（即 `POST /interrupt`）。
- 入口位置：
  - full：生成按钮那行最右的停止图标按钮。
  - compact：编辑(笔)按钮**左边**的停止按钮，点击需 `stopPropagation` 避免冒泡到卡片自身的 gen-slot 热区。
  - button：GENERATING / IN THE QUEUE 时按钮可点击，再点一次即取消。
- 图标：方块停止 SVG（描边），红色 `#e66` 与失败态一致。

## 图库工具栏与存储路径
- 工具栏一行两端对齐：左 `◀ [m] /n ▶`（页码输入框显示当前页号，右边 `/n` 固定总页数）；右一排 font-awesome 图标按钮按序 [刷新][打开文件夹(仅桌面)][设置(齿轮)][搜索][收藏]。**设置 / 搜索两个面板互斥**（点开一个自动收起另一个，`syncToolbarPanels()` 统一同步 `settingsOpen`/`filterOpen`）。
  - 设置面板（外观 + 更多合并）：显示行/列 + 网格间距 + 圆角；按钮行（收藏 / 删除|下载|不显示 / 删除前确认 / 下载提示词）；重建索引 / 清理PNG备份 / 存储占用统计。
  - 搜索面板：关键词行（输入框 + 搜索按钮）+ 筛选栏（user/char/日期 + 清除筛选按钮在行尾）。清除筛选只清 user/char/日期，不动搜索词。**关键词搜索**：点按钮/回车才筛，打字不即时，按 提示词/lora/模型/负面词 做空格分词子串匹配（全部小写）。
- **`bindGalleryActions` 每个容器只绑一次**（`boundGalleryRoot`）：容器不随切页销毁，重复 bind 会让一个点击触发 N 次，「更多」被翻两次 = 看起来点不动。
- **「删除前确认」是 `<label data-scu-action="gallery-confirm-label">`，点击由委托手动翻转 checkbox**：里面的 input 是 `pointer-events:none` + 零尺寸，靠 label 原生转发在嵌套面板里会失效（表现为选不了）。
- **筛选栏用 grid 排**（宽屏 `repeat(4, minmax(0,1fr))` 一行放 user/char/日期/清除筛选，`@media (max-width: 600px)` 下改 `repeat(2, minmax(0,1fr))` 两行；每项 `auto minmax(0,1fr)`），标签与下拉同 20px 行高才对齐；用 flex + inline 下拉曾出现「日期那格变竖排/上下错位」，别再改回 flex 行内布局。
- **关键词搜索索引是 `index` 表里的一条 kv（key=`search`），与 `gallery` 并列，不再单独建表**：整表 `Record<stamp, SearchIndexEntry>` 一次读写（7ms 级），不像旧的逐条 blob 要 1099 次往返（串行 5s+）。`loadSearchIndex()` 读一次进模块内存缓存后复用；`saveSearchEntry`/`deleteSearchEntry` 读改写整表**并同步更新内存缓存**（新增图/删图后立刻可搜）；`saveSearchIndexMap()` 整表覆盖写。**`rebuildIndex` 要在内存累积完一次性写回**（用 `saveSearchIndexMap`，不能逐张 `saveSearchEntry` 否则会读改写整表 1099 遍）。老图 md 只有封面引用、无参数时索引为空也属正常。图库网格以 `scanImages`（实际存在的图）为准，删本地文件后残留的孤儿索引天然匹配不到、不显示也不清理。
- **`filterBarHtml()` 必须返回单个根元素**（现为 `.scu-gallery-filter-wrap` 包住关键词行 + 筛选栏）：`rerenderFilterBar()` 靠 `wrap.firstElementChild` + `replaceWith('.scu-gallery-filter-wrap')` 做单根替换。拆成两个根节点会导致每次 rerender 都 append 一个关键词行（堆成 N 个输入框）、并把筛选栏误替换掉 → 筛选栏消失。另：`rerenderFilterBar()` 还要刷新「清除筛选」按钮的 disabled 状态（它只看 user/char/日期这行是否有值，与搜索词无关）。
- **图片目录不写死 `data/`**：`data_root` 各环境不同（安装版 `程序目录\data`、portable = 程序根目录、用户可自选），用 `get_runtime_paths` 返回的 `data_root` 拼 `_tauritavern/extension-store/simplecomfy/blobs/images`，`resourceDir` 只作兜底。写死 `data/` 会让 portable 版报「路径不存在」。
- 打开走 `openPath`，被宿主 ACL 拦（`opener:allow-open-path` 未在能力白名单里）时回退 `revealItemInDir`（打开 blobs 并高亮 images，不会直接进目录）。
- **移动端不显示路径、不能开文件夹**：Tauri opener 插件官方限定 Android/iOS **只支持 `openUrl`**，`openPath`/`revealItemInDir` 不支持，且 JS 绑定三平台都在（方法存在 ≠ 可用，探测方法存在性分不出桌面/移动端），只能靠 UA 判断。因此移动端点按钮改为弹窗告知「安卓可能存放于 `内部存储/Android/data/com.tauritavern.client/data/_tauritavern/...`」。

## 技术结论（实测）
- **跨域**：TT WebView origin = `http://tauri.localhost`，直连 `127.0.0.1:8188` 报 `Failed to fetch`。
  - ComfyUI `server.py` 默认 `create_origin_only_middleware()`：非白名单 Origin 直接 403，且无 `Access-Control-*` 头。
  - **决策：插件走直连模式，不引入代理层。** 本地测试时由用户在 ComfyUI 侧临时加 `--enable-cors-header http://tauri.localhost`；后期接 Cloudflare 隧道的外部服务，若其支持 CORS 则直连通，连不上再议。
- TT 无通用 HTTP 代理能力：`window.__TAURI__` 无 http 插件；`__TAURITAVERN__.api` 只有 layout/chat/chatSurface/characterCards/agent/llmConnections/mcp/skill/dev/extension/db/worldInfo；`custom_url`/`reverse_proxy` 是 LLM 专用通道，普通扩展用不了；外部地址 fetch 透传原生 fetch（受 CORS）。
- lora 列表接口：`GET /weilin/prompt_ui/api/lorainfo/api/loras/info` → `{status,data:[{file,path,images,trainedWords,...}]}`；降级 `GET /models/loras`。
- lora 堆数据格式：`lora_str` = JSON 数组 `[{lora:"画师\\x.safetensors", weight:0.8, text_encoder_weight:0.8}]`（`__init__.py` `load_lora_ing` 确认）。
- **任务失败检测**（踩过坑，别改回去只信 `status_str`）：
  - **提交阶段拦不住的错误**：lora 文件不存在时，`POST /prompt` 仍返 **200**（weilin 的 Lora 堆把 lora 当纯字符串，不参与校验），任务正常入队，执行期才炸。
  - **ComfyUI 会把执行失败记成 `status: "success"`**：节点输出被缓存时会走 `execution_cached` + `execution_success`，没有任何图片输出，`status_str` 却是 success。只看 `status_str === 'error'` 会一直等到超时。
  - 真实错误原因在 `status.messages` 里的 `["execution_error", {exception_message, node_type, ...}]`，例如「无法找到Lora文件: xxx.safetensors」。用 `extractFailureReason()` 提取，别只报「执行失败」。
  - **判定策略**：不看等了多久，只问「ComfyUI 那边还在不在跑」——`GET /queue` 查 `queue_running` / `queue_pending` 里还有没有这个 prompt_id。已出队、history 又没图 = 失败。连续 3 次都不在队列才判（提交瞬间可能还没入队）。查询队列本身失败（网络抖动）时继续等，不据此判失败。
  - **兜底时间不能缩短**：首次跑模型加载可能几分钟，用户明确要求保留（默认 300s）。慢任务靠「还在队列里」这个信号保活，不靠超时时间。
  - 实测：坏 lora 1.5s 内报出真实原因；正常任务跑 28.8s 全程 `queued: true` 被正确等待，出图正常。
- **推送接口**：ComfyUI 有 WebSocket `ws://host/ws?clientId=xxx`，实测可连、主动推 `execution_start` / `execution_error` / `execution_success` / `status` 事件，可替代轮询。但**换它不能解决上面那个 success 误记问题**，所以本轮仍用轮询 + 队列判定，WS 作为后续优化。
- **Tauri opener 能力边界**（实测 + 官方文档）：桌面端 `openPath`/`openUrl`/`revealItemInDir` 都可用，但宿主能力白名单只放了 `revealItemInDir`（`openPath` 被 ACL 拦，调用抛错）。移动端三个方法 JS 上都存在、原生层只实现 `openUrl`。另：`get_runtime_paths` 返回 `{mode, data_root, ...}`，`mode` 当前实测只有 `portable`，不能用来区分移动端。

## 超时与「连不上」判定
- **超时填 0 = 一直等待**：`generation.ts` 的 `waitForImage` 里 `timeoutSec <= 0` 时 `infinite = true`，不设时间上限，只有 出图 / 执行失败 / 用户主动取消 / 连续 3 次连不上 ComfyUI 才结束。
- **「连不上」统一计数** `consecutiveMisses`（`MISS_GRACE = 3`，任一命中即 +1）：
  1. `fetchHistory` 请求本身失败（网络错误 / 超时）——计一次，不立刻判死。
  2. `isPromptStillQueued`（`/queue`）查询失败——计一次。
  3. 任务已不在队列且 history 无图（`missedInQueue` 判定）。
  - 只要某次轮询拿到正常响应（history 有结果 或 还在队列）即 `consecutiveMisses = 0` 归零。连续 3 次才抛错。
- `config.ts`：`timeoutSec` 校验范围「>=0」，0 为合法值；`panel.ts` 的 `collectBaseSettings` 同步；`panel-render.ts` 输入框 `min=0` 并加提示「0 = 一直等待」。
- **WebSocket 暂不做**：WS 若不做自动重连 + 心跳，健壮性也就跟「1.5s 定时轮询」差不多，收益不大，保持轮询方案。

## 待做
- 日志页组合很多时卡片会变长，还没做折叠（貌似没有必要）


