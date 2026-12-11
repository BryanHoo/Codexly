# Codexly 项目 UI 规范（DESIGN.md）

> 本规范基于 [UI Notes](https://ui.im0o.top/llms.txt) 精选裁剪并锚定当前仓库实现，作为 **Web（含移动浏览器）** 与 **桌面端（Tauri v2：macOS / Windows / Ubuntu）** 共享 `@codexly/ui` 开发、代码评审与发布前验收的单一检查基准。
> 每条规则均给出可量化阈值或可观察的通过/失败条件，并标注对应 UI Notes 案例 ID（`https://ui.im0o.top/cases/<id>.md`）。

---

## 0. 产品定位、技术栈与现有令牌基准

### 0.1 一句话设计简报

Codexly 是面向开发者的**本地 AI 编程工作台**（紧凑信息密度、克制合成层动效、明暗双主题 + 可选壁纸背景），覆盖桌面端与 Web/移动浏览器，以低渲染延迟、低内存占用与双端代码复用为硬约束。

### 0.2 技术栈与共享原语映射

| 层次               | 技术选型                                                                                                                    | 仓库单一真源 / 入口                                                                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 样式与令牌         | Tailwind CSS v4（`@tailwindcss/vite` + `@theme inline`）+ CSS 变量 `light-dark()`                                           | `packages/ui/src/core/theme-tokens.css`、`focus.css`、`motion.css`、`file-theme.css`；两端全局入口 `apps/web/src/shared/styles/globals.css`、`desktop/src/shared/styles/globals.css` |
| 模态与浮层原语     | `@base-ui/react`（Dialog / Drawer / Tooltip / Toast / Settings Select）                                                     | `packages/ui/src/core/dialog.tsx`、`drawer.tsx`（`sheet.tsx` 别名）、`tooltip.tsx`、`toaster.tsx`、`settings-dropdown.tsx`                                                           |
| 控件与菜单原语     | `radix-ui`（Popover / DropdownMenu / ContextMenu / HoverCard / Select / Tabs / Switch / Checkbox / Collapsible / Progress） | `packages/ui/src/core/dropdown-menu.tsx`、`context-menu.tsx`、`hover-card.tsx`、`select.tsx`、`switch.tsx`、`checkbox.tsx`、`collapsible.tsx`、`progress.tsx`                        |
| 命令与数据列表     | `cmdk`、`@headless-tree/react`、`@tanstack/react-virtual`、`@tanstack/react-query`、`@tanstack/react-router`、`zustand`     | `core/acp-model-selector.tsx`、`agent/file-tree.tsx`、`core/git-changes-tree.tsx`                                                                                                    |
| 代码 / Diff / 终端 | CodeMirror 6、Shiki 4、`@pierre/diffs`、Streamdown + Mermaid、`@xterm/xterm`                                                | `packages/ui/src/agent/*`、`core/text-file-editor.tsx`、`desktop/src/features/terminal/`                                                                                             |
| 图标与国际化       | `lucide-react`（`.lucide` 默认 `16px`）、`i18next` / `react-i18next`                                                        | 禁止引入第二套通用图标库                                                                                                                                                             |

### 0.3 共享视觉与层级令牌（禁止在业务侧另起色板或魔法数）

- **表面阶梯（左栏退后、暗色逐级提亮，禁止纯黑 `#000` / 纯白正文）**：
  - 暗色：`sidebar`（`#1d2128`）→ `window`（`#23272e`）→ `panel`（`#262b32`）→ `content`（`#282c34`）→ `raised`（`#2e343d`）→ `dialog`（`#323943`）
  - 浅色：`sidebar`（`#f5f6f8` 退后导航层）→ `window / panel / content / raised / dialog`（`#ffffff`）+ 低透明中性控制层（`--ui-color-control` / `--ui-color-separator`）
  - 终端固定 GitHub Dimmed 暗色介质（`--ui-color-terminal: #22272e`），与工作台明暗切换解耦
- **文字三阶对比度**：`--ui-color-text`（正文） / `--ui-color-text-muted`（次级） / `--ui-color-text-subtle`（辅助元信息），均须在对应实际背景（含浮层与壁纸模式）达到 AA
- **强调色与语义色**：单主强调色 `--ui-color-accent`（亮 `#006aff` / 暗 `#75acf5`）；任务态与 Diff 语义色（`task-running` / `task-waiting` / `task-completed` / `task-failed` / `diff-added` / `diff-removed` / `warning` / `danger`）
- **字号与行高**：系统 UI 字体 `--ui-font-family-text` + 等宽 `--ui-font-family-mono`；字阶 `caption (10px)` / `meta (11px)` / `label (12px)` / `body-small (13px)` / `body (14px)` / `heading (16px)` / `title (20px)` / `display (24px)`；无单位行高 `1.25 / 1.5 / 1.65`
- **圆角与间距**：`4px` 基数（`--ui-space-unit: 0.25rem`）；圆角 `control: 6px` / `surface: 8px` / `pill: 9999px`；工作台断点 `--breakpoint-workbench: 47.5625rem`（761px）、设置断点 `--breakpoint-settings: 45.0625rem`（721px）
- **固定 `z-index` 阶梯（禁止随意写 `z-[9999]`）**：
  - `-2 ~ -1`：工作台壁纸与背景层
  - `0 ~ 10`：常规内容、局部 `sticky` 标题、分屏拖拽分隔线、模态内右上关闭按钮
  - `20 ~ 46`：工作台非模态浮层、窄屏侧栏抽屉、日历弹层
  - `50`：所有 Portal 浮层与模态（`Dialog`、`Drawer`、`DropdownMenu`、`ContextMenu`、`Popover`、`Tooltip`）
  - `1000`：全局 `Toaster` 视口与分屏拖拽幽灵预览

---

## 1. 底线约束：基础规范（Foundation）

> 以下为**必守红线**，评审中命中即按缺陷（P0/P1）处理。每一项均可直接通过代码检查或浏览器实测判定通过/失败。

### 1.1 布局、间距与层叠

| 规则                     | 硬约束与数值阈值                                                                                                                                                                                                                                              | 检查方式                                                                 | 参考 ID                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------- |
| 内边距大于子项间距       | 容器 `padding >= 1.25 × gap`；标签与控件间距 `4–6px`，不同语义组间距 `20–24px`（组内的 3–4 倍）                                                                                                                                                               | 去掉边框后仅凭留白即可分辨容器、分组与字段                               | `padding-gap-proximity`                                  |
| 用留白替代重复分割线     | 同级列表项间禁止逐行画 `1px border-bottom`，改用 `4–8px` 间距或悬停浅底色；仅在跨语义大区块间保留 1 条低对比细线（上下留白 `16–24px`）；容器末项不残留底边                                                                                                    | 检查列表与设置页，无连续重复水平横线                                     | `divider-whitespace`                                     |
| 减少卡片嵌套与重边框     | 卡片嵌套 ≤ 1 层；禁止带边框/阴影的卡片内再嵌带边框/阴影的子卡；内部区域靠表面明度差或间距区分，外框用 `--ui-color-separator(-strong)` 1px 细边                                                                                                                | 明暗主题下无双层可见重边框嵌套                                           | `nested-cards-hairline`                                  |
| 嵌套同心圆角             | `r_inner = max(0px, r_outer - padding - border_w)`（胶囊按钮 `9999px` 例外）；例如 `12px` 外框 + `4px` 内边距 → 内项 `8px`（菜单容器 `8px` + `4px` → 选项 `4–6px`）                                                                                           | 嵌套拐角边壁厚度与直边一致，无尖角顶破圆角                               | `concentric-radius`                                      |
| 侧栏标题与图标同轴       | 侧栏分组小标题与菜单项共用同一水平内边距变量，使标题左缘与菜单图标左缘对齐同一垂直轴                                                                                                                                                                          | 侧栏竖向扫视无锯齿错位                                                   | `sidebar-header-alignment`                               |
| 树形侧栏引导线几何       | 文件树/任务树由单一令牌 `--pad / --icon / --gap` 推导缩进，1px 竖向引导线落在父图标中心（`parent_icon_x + var(--icon)/2 - 0.5px`）；收起态对隐藏子树加 `inert` 或卸载                                                                                         | 改 `--gap` 或多层嵌套时引导线仍对准父图标中轴                            | `tree-sidebar-thread-geometry`                           |
| 层叠上下文隔离           | 带内部定位元素（角标/浮层按钮）的滚动卡片声明 `isolation: isolate`；禁止用 `transform: translateZ(0)` 替代；卡片内有非 Portal 菜单时在打开态抬升父卡 `z-index`，有 `overflow: hidden` 祖先则一律走 Portal                                                     | 卡片滚过 `sticky` 顶栏下方时无角标穿透顶栏                               | `sticky-header-isolation`、`transform-stacking-trap`     |
| 切断弹层滚动链           | 所有内部可滚动的弹窗、抽屉、侧栏、下拉列表、聊天区和终端详情均声明 `overscroll-behavior: contain`（Tailwind `overscroll-contain`）                                                                                                                            | 浮层内滚到底后继续滑滚轮，背后工作台纹丝不动                             | `overscroll-contain`                                     |
| 预留滚动条槽位防横跳     | 在常驻滚动条系统（Windows / Ubuntu）下，动态增减条目的滚动列表声明 `scrollbar-gutter: stable`；禁止靠手写 `padding-right` 补丁防模态锁滚动横跳                                                                                                                | 列表展开/筛选或打开弹窗时内容横向偏移 `0px`                              | `scrollbar-gutter-stable`                                |
| 稳态视口单位与根节点底色 | `html` 必须显式声明 `background: var(--ui-color-window)` 与 `color-scheme`（防止 macOS/iOS 回弹露白）；全屏不滚动 App Shell / Drawer / Modal 使用 `100dvh`（已配置于 `globals.css`），可滚动长页首屏使用 `100svh`；水平铺满一律用 `width: 100%` 禁止 `100vw`  | macOS/iOS 下拉回弹无白边；Windows/Linux 无横向滚动条溢出                 | `root-canvas-background`、`stable-mobile-viewport-units` |
| 渐进披露限两层           | 第一层工作区 → 第二层单个 `Dialog` 或 `Drawer`；禁止在弹窗/抽屉内继续叠第三、四层模态遮罩（确实复杂时改用行内展开或独立路由）                                                                                                                                 | 全流程任意路径模态嵌套深度 ≤ 2（确认破坏性操作除外，须由弹层栈逐层关闭） | `max-two-level-disclosure`                               |
| 同排卡片对齐             | 同排等结构多列卡片（如任务看板/模板网格）优先使用 CSS `subgrid`（`grid-row: span N; grid-template-rows: subgrid`）对齐标题、描述与底栏，禁止写死像素 `height`；弱支持环境回退 Flex `mt-auto`                                                                  | 描述行数不同时，同行卡片底部操作按钮仍齐平                               | `css-subgrid-cards`                                      |
| 导航与正文共容器         | 独立整页视图（非三栏分屏）的顶栏与正文共用同一 `max-width` 与左右 gutter，保持通栏背景 + 内部内容同垂线对齐                                                                                                                                                   | 顶栏左右边缘与主内容区垂直对齐                                           | `shared-navbar-container`                                |
| 键值双列对齐             | 检查器/详情元数据区禁止用 `"Label: Value"` 冒号拼接，使用 `<dl>` + CSS Grid（`minmax(88px, 120px) minmax(0, 1fr)`，`align-items: baseline`），数值启 `tabular-nums`，长哈希/路径加 `overflow-wrap: anywhere`；窄容器（`< 280px`）用 `@container` 折为上下单列 | 元数据值左缘成一条直线，窄栏不挤爆                                       | `key-value-alignment`                                    |

### 1.2 排版、截断与国际化

| 规则                       | 硬约束与数值阈值                                                                                                                                                                    | 检查方式                                                        | 参考 ID                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | --------------------------- |
| 字阶字重与字距             | 单卡片内字号 ≤ 3 级、文字明度收敛为 3 阶；`>= 20px` 标题配 `letter-spacing: -0.025em`；`11–12px` 全大写微标配 `letter-spacing: 0.06–0.07em`；`<= 14px` 正文不混用 `>= 700` 粗体     | 抽查卡片字阶与字重，全部命中 `--ui-font-size-*` 令牌            | `hierarchy-weight-tracking` |
| 等宽数字防抖动             | 计时器（回合耗时、工具耗时）、Token/速率读数、进度百分比、未读计数角标、行号、Diff 增删行数一律启用 `font-variant-numeric: tabular-nums`（Tailwind `tabular-nums`）；多列数值右对齐 | 数字从 `0:09` 跳至 `0:10` 或高频刷新时，相邻元素横向位移 `0px`  | `tabular-numbers`           |
| Flex 截断与 `min-width: 0` | 所有 Flex 横向行内的文本截断子项必须声明 `min-width: 0`（Tailwind `min-w-0`）+ `flex-1`；右侧按钮/徽标/时间设 `shrink-0`；多行长 URL/路径加 `wrap-anywhere`                         | 注入 120 字符无空格路径时容器不撑破、省略号正常、右侧按钮不挤压 | `line-clamp-flex`           |
| 多字号基线对齐             | 不同字号文字同行混排（如标题 + 版本/时间、数值 + 单位）用 `items-baseline`，同行 SVG 图标单独微调对齐                                                                               | 文字底基线平齐而非视觉偏高/偏低                                 | `baseline-alignment`        |
| 列表悬挂缩进               | 有序/无序列表及 Markdown 列表使用 `list-style-position: outside` 或 Grid 固定左槽（`20–28px minmax(0, 1fr)`），禁止 `inside` 导致折行回退到序号下方                                 | 折行后的第 2、3 行正文贴齐首行正文左缘                          | `hanging-indent`            |
| 长文行宽限制               | Markdown 正文与长说明段落限制在 `45–75ch`（工作台内容宽度受 `--ui-layout-content-width: 48.75rem` 约束）；代码块、Diff 与宽表允许铺满容器宽度                                       | 宽屏下阅读正文无超长行串行，代码块不被误压窄                    | `prose-measure-ch`          |
| 200% 字号放大不截断        | 含文本容器禁止写死固定像素 `height` + `overflow: hidden`（改用 `min-height` + `rem/em` 内边距）；行高一律无单位倍数；按钮与导航用 `min-width` + `padding-inline`                    | 浏览器默认字号调至 200% 时文字无裁切、无重叠                    | `text-scaling-200`          |
| 多语言扩展与逻辑属性       | 中英文文案长度差异可达 1.5–2×，含文本按钮禁止写死固定像素 `width`；布局方向优先采用 CSS 逻辑属性（`ps-*` / `pe-*` / `ms-*` / `me-*` / `start-*` / `end-*` / `text-start`）          | 切换 `zh-CN` / `en` 时无按钮文字折行或溢出裁切                  | `rtl-text-expansion`        |

### 1.3 颜色、对比度、暗色层级与主题切换

| 规则                        | 硬约束与数值阈值                                                                                                                                                                                                                | 检查方式                                                                                                  | 参考 ID                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| WCAG AA 对比度底线          | 所有常规正文、次级文字、输入框占位/标签与背景对比度 `>= 4.5:1`；控件边框、开关轨道、图标按钮边界对比度 `>= 3:1`；明暗双主题与壁纸模式分别验证，禁止靠 `opacity` 偷懒淡化文字                                                    | 浏览器对比度检查工具实测明暗双主题均达标                                                                  | `contrast-ratio-wcag`                            |
| 不只靠颜色区分状态          | 任务状态、表单错误、校验结果、Diff 增删不得仅用红/绿圆点或红框表达；必须同时配形状不同的图标（`CircleCheck` / `TriangleAlert` / `OctagonX` / `+` `-`）或可读文字与 `aria-invalid`                                               | 灰度/色觉缺陷模式下仍可 100% 区分各状态                                                                   | `colorblind-redundant-signal`                    |
| 灰度明度与焦点预算          | 单视口必须有 1 处明确主视觉重心，高对比焦点总数 `<= 2–3` 处；侧栏、筛选、状态徽标与主按钮不得同时高饱和抢戏                                                                                                                     | 整页去色（`filter: grayscale(1)`）后主操作与信息层次一眼可辨                                              | `visual-density-skeleton-test`                   |
| 暗色层级逐级提亮            | 暗色浮层（菜单/抽屉/弹窗）必须使用更浅的表面令牌（`raised` → `dialog`）+ `1px` 低透明边框（`--ui-color-separator-strong`）+ 轻阴影，禁止靠同底色叠浓黑阴影                                                                      | 暗色模式下浮层边缘清晰，不与底层面板糊成一片                                                              | `dark-mode-elevation`                            |
| 原生控件声明 `color-scheme` | 根节点与 `[data-theme="light"                                                                                                                                                                                                   | "dark"]`必须同步设置`color-scheme`；浅色模式内嵌的固定暗色区域（如终端容器）单独声明 `color-scheme: dark` | 深色模式下原生滚动条、选区与下拉控件无刺眼白轨道 | `dark-color-scheme-scrollbar` |
| 深浅主题同步切换            | 切换主题时禁止组件因不同 `transition-duration` 出现半明半暗错位帧：切主题前瞬时加 `.theme-switching` 禁用过渡（或统一 View Transitions `220ms` 整屏淡变，减弱动效时回退单帧同步）；CodeMirror / Shiki 只走 CSS 切换，不重建实例 | DevTools Animations 10% 慢放切主题，全屏所有元素单帧同步变色                                              | `clean-theme-switch`                             |

### 1.4 表单、控件、触控与反馈

| 规则                           | 硬约束与数值阈值                                                                                                                                                                                                                                                                                                          | 检查方式                                                             | 参考 ID                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------ |
| 按钮层级（单组 ≤ 1 Primary）   | 同一卡片、弹窗底栏或工具栏至多 1 个 `variant="default"` 主按钮；次要操作降级 `secondary` / `outline` / `ghost`；破坏性操作使用 `destructive` 并与主按钮拉开间距                                                                                                                                                           | 审查每个操作组，`Primary` 数量 `<= 1`                                | `button-hierarchy`                                           |
| 悬停与状态切换零位移           | 禁止在 `:hover` 修改 `font-weight`、`font-size`、`border-width` 或横向 `padding`；会切换文案的按钮（如「复制 / 已复制」「保存 / 保存中…」）用 `inline-grid` 叠放各状态（非激活态 `visibility: hidden` + `aria-hidden="true"`）自动按最长文案锁宽                                                                          | 悬停或点击切换状态时，相邻元素横向位移 `0px`                         | `hover-layout-shift`、`fixed-width-stateful-button`          |
| 44px 触控热区与移动端打磨      | 视觉图标 `16–20px`，实际点击热区桌面 `>= 32×32px`、触屏（`pointer: coarse`）`>= 44×44px`（可用透明 `::after` 扩展且相邻热区不重叠）；全局 `-webkit-tap-highlight-color: transparent` 配 `:active` 反馈；纯悬停高亮包裹在 `@media (hover: hover) and (pointer: fine)` 消除触屏粘滞悬停；打开模态/抽屉时避免 iOS 安全区断层 | 移动设备/DevTools 触屏模拟下，高频按钮热区 `>= 44×44px` 且无粘滞悬停 | `touch-target`、`mobile-web-polish`                          |
| 交互控件禁选文字               | 按钮、步进器、Tab、折叠头、拖拽手柄、菜单项声明 `select-none`；**反向禁令**：严禁对 `html`、`body`、对话正文、代码、终端日志、错误信息、ID 设 `select-none`                                                                                                                                                               | 连点控件 5 次无误选蓝块；正文、代码与报错均可正常拖选复制            | `interactive-user-select`                                    |
| Label 绝不用 Placeholder 替代  | 所有表单输入框必须配有持久可见 `<label htmlFor>`（仅全站搜索框允许 `sr-only` label + 搜索图标）；`placeholder` 只放格式示例，规则说明放下方并由 `aria-describedby` 关联                                                                                                                                                   | 输入文字后仍能一眼看清字段名；点击 label 可聚焦输入框                | `label-vs-placeholder`                                       |
| 失焦校验、即时消错与容错输入   | 遵循 Reward early, punish late：首次输入不提前报错，首次 `onBlur` 或 `onSubmit` 才报错（配 `aria-invalid` + `aria-describedby` + `role="alert"`/`aria-live="polite"`）；修正合法后在 `onChange` 即时消错；URL/路径/编号提交前自动 `trim` 或整理常见写法，不在打字中途改写 `value` 弹飞光标                                | 输一半不报错 → 失焦报错 → 改对立刻消错；提交失败聚焦首个无效字段     | `inline-validation`、`forgiving-input-formats`               |
| 报错保留输入与单入口重试       | 请求失败绝不清空用户输入；用直白原因替代裸状态码（如 `Error 422`）或内部函数键名；主按钮直接切为「重试保存」，不并排摆两个抢职责的保存/重试按钮；不可重复请求须带幂等键                                                                                                                                                   | 断网/失败后草稿完整保留，点主按钮可直接重试                          | `recoverable-error-state`                                    |
| 输入法组合态防误触（IME）      | 所有 Enter 提交、快捷命令、历史回溯或输入即搜，必须在处理前检查 `event.nativeEvent.isComposing \|\| event.nativeEvent.keyCode === 229`；组合态中禁止改写受控 `value`                                                                                                                                                      | 中文拼音输入法按 Enter 确认英文候选上屏时不会误发消息或误提交        | `ime-composition-guard`                                      |
| 单层自增高多行输入器           | Prompt Composer 只保留一层外框（`:focus-within` 呈现焦点），内部 `<textarea>` 去边框/去轮廓/`resize: none`，自动增高至上限（`120–180px`）后内部滚动；发送与工具按钮放在独立底栏，禁止 `position: absolute` 盖住文字                                                                                                       | 输入 10 行长文本无遮挡、无双层边框、提交清空后立即回缩               | `unified-autogrow-composer`                                  |
| 原地编辑标题与密钥掩码         | 任务/文档标题原地编辑时静止与编辑态共用字号、行高、内边距与透明占位边框（切换零位移），Enter 提交（防 IME）、Esc 取消、空串回滚；API Key 展示使用等宽掩码（仅留前缀 + 末 4 位，中间固定数量圆点不泄露真实长度），支持显隐切换与一键复制且不进入查询缓存                                                                   | 标题切换编辑零跳动；API Key 默认不明文暴露                           | `inline-edit`、`secret-field`                                |
| 高频操作外露与菜单可用性分组   | 列表行最高频的 1–2 个动作直接外露，其余收入单层溢出菜单（动宾短语写清去向）；含前置条件的菜单将当前可执行项置顶，不可用项统一归到底部分组并注明原因与就近配置入口（`aria-disabled="true"` 保持键盘可读）                                                                                                                  | 无需打开菜单即可完成高频动作；禁用项一眼可知原因                     | `primary-action-scent`、`grouped-availability-menu`          |
| 表单框宽按内容配比与数值步进器 | 短固定长度字段（端口、超时秒数、重试次数）按字符宽同行配对而非全拉 100%；纯编号类数字（端口/验证码）禁 `type="number"` 滚轮误改，改用 `type="text" inputMode="numeric"`；步进器到达上下限禁用对应按钮并用 `tabular-nums` 锁宽                                                                                             | 短字段不堆成高塔，滚轮滑过数字框不会意外改值                         | `proportional-inputs`、`inputmode-numeric`、`stepper-bounds` |
| 筛选状态同步地址栏             | 值得刷新保留或分享的视图状态（任务看板筛选、定时任务视图、分页、活动标签）通过 `@tanstack/react-router` search params 同步到 URL；连续输入搜索用 `replace` 防抖不污染后退栈；禁止把临时弹窗/密钥写入 URL                                                                                                                  | 刷新页面与浏览器后退均能还原上一步筛选状态                           | `url-state-back-behaviour`                                   |

### 1.5 键盘导航、焦点管理与可访问性

| 规则                                | 硬约束与数值阈值                                                                                                                                                                                                    | 检查方式                                                                | 参考 ID                   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------------- |
| 统一 `:focus-visible` 与防裁切      | 仅用 `:focus-visible` 绘制键盘焦点环（`packages/ui/src/core/focus.css` 已统一基础层 `2px solid var(--ui-color-focus)` 与 `outline-offset: -2px`）；禁止无替代写 `outline: none`；滚动容器内贴边项一律向内绘制防裁切 | 鼠标点击不残留框线，键盘 Tab 焦点环在任意滚动列表四边完整可见           | `focus-ring-visible`      |
| 模态焦点锁定与回归（含仓库契约）    | 所有业务模态必须复用 `@codexly/ui` 的 `Dialog` / `Drawer` 并传入本地化 `closeLabel`（由 `tools/dialog-contract.test.mjs` 强制门禁）；打开锁焦点、Esc/遮罩走 `closeDisabled` 提交保护、关闭归还焦点给原触发器        | `pnpm lint:architecture` 通过；Tab 无法逃逸出弹窗，Esc 关闭焦点回原按钮 | `modal-focus-trap-return` |
| 弹层栈逐层关闭（LIFO）              | 嵌套浮层（如设置弹窗内的下拉菜单、模态内的确认弹窗）共享 LIFO 关闭栈：Esc 与外部点击只关闭栈顶一层，不误关父弹窗；触发按钮不视为外部点击                                                                            | 在 `SettingsDialog` 内打开下拉框按 Esc，仅关闭下拉框，设置弹窗保持打开  | `layered-dismiss-stack`   |
| 单停靠方向键焦点（Roving Tabindex） | 工具栏、分段控件、Tab 栏等复合控件组在页面 Tab 序中只占 1 个 `tabIndex={0}`，组内用方向键与 `Home`/`End` 切换并记忆停靠位（忽略带 `Ctrl`/`Meta`/`Alt` 组合键）                                                      | Tab 一跳进出工具栏，方向键可在组内顺畅移动                              | `roving-tabindex`         |
| 删除项后焦点恢复                    | 聚焦的列表行、标签页或附件芯片被删后，在 `useLayoutEffect` 中按「下一项 → 上一项 → 空态兜底控件」顺延焦点（`focus({ preventScroll: true })`），禁止焦点掉回 `document.body`                                         | 键盘连删多项任务/附件时无需重新 Tab 找位置                              | `focus-recovery`          |
| 减弱动画偏好适配                    | 尊重 `@media (prefers-reduced-motion: reduce)`：移除大幅位移、缩放、弹跳与错峰，保留必要的状态反馈（如温和透明度/低频加载指示）而非盲目吞掉 `transitionend` 回调                                                    | 开启系统「减弱动态效果」后界面无眩晕位移且加载/完成状态仍清晰可见       | `reduced-motion-fallback` |

### 1.6 流式 AI、虚拟滚动与性能防坑

| 规则                              | 硬约束与数值阈值                                                                                                                                                                                                                                                             | 检查方式                                                                | 参考 ID                                      |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------------------- |
| 流式输出底部锚点                  | 复用 `packages/ui/src/agent/conversation-anchor.tsx` 与 `@shadcn/react/message-scroller`：贴底阈值 `<= 24px` 时自动以 `behavior: "instant"` 跟随；用户主动上滑/滚轮/触控/翻页立即解除跟随；**禁止逐 token 更新 React 滚动状态**                                              | 流式输出时在底部自动跟随，上滑阅读历史绝不被拉回                        | `streaming-scroll-anchor`                    |
| 预留媒体与画板尺寸防 CLS          | 图片、预览卡、骨架屏与多态切换画板必须声明明确 `aspect-ratio` 或固定 `min-height`，禁止等资源解码后把下方正文/操作顶走                                                                                                                                                       | 切换视图、加载图片前后下方锚点 `getBoundingClientRect().top` 变化 `0px` | `reserved-media-stage-cls`                   |
| 高频交互性能四原则                | ① 全屏遮罩用纯半透明暗色层（`--ui-color-scrim`），**禁止对全屏 `backdrop-filter` 叠动画**；② 超过 30 项带复杂子树的列表用 `@tanstack/react-virtual` 虚拟化；③ 搜索索引前置预构建，禁止 `onChange` 重复拼接大文本；④ 禁止在 `onMouseEnter` 调 `scrollIntoView` 或同步布局测量 | 火焰图无长帧，满足 `pnpm test:performance` 与 `bundle:check` 预算       | `ui-perf-bottlenecks`                        |
| 虚拟滚动边界钳制                  | 自定义或扩展虚拟滚动跳转时，最大滚动值一律用 `Math.max(0, el.scrollHeight - el.clientHeight)`，写入后回读真实 `el.scrollTop` 并用 `rAF` 节流                                                                                                                                 | 滚至列表末项时 `scrollHeight - clientHeight - scrollTop === 0` 且无回弹 | `virtual-scroll-clamp`                       |
| 禁止循环交替读写布局              | 批量测量高度/坐标与写入样式必须拆分为「全读 → 全写」两阶段并合入 `requestAnimationFrame`，优先用纯 CSS 解决                                                                                                                                                                  | 源码与 Performance 录制无 Forced Reflow（Layout Thrashing）警告         | `layout-thrashing-batch`                     |
| 毛玻璃禁止父级 `opacity < 1` 淡入 | 若局部浮层使用 `backdrop-filter`，`opacity` 过渡必须挂在自身节点，所有祖先全程保持 `opacity: 1`；并在 `prefers-reduced-transparency: reduce` 降级为高不透明度实色底板                                                                                                        | 10% 慢放进场动画时，50% 进度帧背景模糊连续不闪现                        | `backdrop-fade-pitfall`                      |
| 悬停浮卡作用域与安全多边形        | 悬停预览（如聊天文件预览、子菜单）的 `mouseleave` 必须绑在单个子项而非整行父容器，配 `80–100ms` 宽限期并在滚动/切路由时立即清理；多级悬停菜单采用安全多边形或 Radix 原生安全走廊，禁止 300–500ms 固定死延迟                                                                  | 鼠标移出末尾项进入右侧空白，120ms 内收起；斜移进子菜单不误关            | `hover-leave-scope`、`submenu-safe-triangle` |

### 1.7 明确裁剪的 Foundation 条目（不适用当前产品）

以下条目因产品形态或技术栈已天然规避，不作为常规强检项（仅在未来新增对应场景时按原 ID 启用）：

- **`matched-font-fallback`**：Codexly 界面明确使用系统字体栈（`system-ui, sans-serif`），零 Web Font 请求与换字 CLS。
- **`avatar-stack-badge`**：本地单人 AI 工作台无多人协作者头像叠层（若后续增加协作头像，恢复 2px 表面同色外环规则）。
- **`digit-grouping`**：无银行卡/手机号输入场景（API Key 走 `secret-field` 掩码规范）。
- **`character-counter`**：无推特式短文超限标红输入场景（长 Prompt 依赖上下文 Token 计量）。
- **`filtered-zebra-striping` / `sticky-column`**：当前无多列财务/监控斑马纹宽表（仅在新增多列宽表时启用）。

---

## 2. 底线约束：去 AI 味（Anti-Slop）

> 每次改动**最后一道必过关口**，消除典型 AI 生成界面的模板感、装饰噪音与模型腔。

### 2.1 按钮按对齐边排序（`button-weight-order`）

遵循**「主按钮紧贴对齐锚边，向内由重到轻递减」**，全产品统一不混排：

- **右对齐底栏（`DialogFooter`、`DrawerFooter`、设置表单操作栏、审批卡底栏）**：**左轻 → 右重**（取消/幽灵 → 次要/重试 → 主按钮贴紧右缘）。若有独立危险操作（如「删除」），通过 `justify-between` 推至最左隔离，右侧操作组仍左轻右重。
- **左对齐表单 / 区块操作栏**：**左重 → 右轻**（实心主按钮贴左缘与输入框对齐 → 次要按钮 → 幽灵取消）。
- **竖排堆叠（窄屏 390px 抽屉或窄弹窗）**：**上重 → 下轻**（全宽主按钮置顶 → 次要/取消置底；注意 `DialogFooter` 的 `flex-col-reverse` 已自动让 DOM 末尾的主按钮在窄屏置顶）。
- **禁止**：在右对齐底栏把实心主按钮悬在左侧、右侧拖挂一个发虚的弱文本按钮。

### 2.2 去掉左侧装饰高亮竖条（`left-accent-bar-slop`）

- **禁止**：在提示块（Callout / Notice）、设置卡片、任务卡片、以及侧栏/列表的 `hover` / `active` 态左侧单独添加 `3–4px` 彩色竖条（`border-left: 3px solid ...` 或绝对定位装饰竖条）。
- **替代方案**：提示块使用全周 `1px` 低对比细边 + 柔和语义底色面差 + 克制小图标；导航/列表激活态使用圆角柔底填充（`--ui-color-control-active` / `--ui-color-control-hover`）+ 文字明度提升。
- **唯一例外**：Markdown 正文引用块（`blockquote`）与代码 Diff 变更槽。

### 2.3 两步法编写 UI 文案（`writing-ui-copy` + `action-led-button-copy`）

编写和审查任意界面文案（含 `i18n` 中英文词条）严格执行两步：

1. **去 AI 感**：
   - 删掉套话与营销腔（「赋能」「无缝衔接」「开启……之旅」「此外」「值得注意的是」）。
   - 禁用卖萌、过度口语与感叹号轰炸（「搞定啦！」「哎呀，网络开小差了」「我再想想」）。
   - 禁用名词化冗语（「执行删除操作」→「删除」），禁用装饰性 emoji 与凑数三段式标题。
2. **按控件收束**：
   - **标点硬约束**：标题、按钮、标签、表单辅助提示、单句 Toast、空态标题末尾**不加中文句号「。」**（仅两句及以上连续说明保留句号）。
   - **动作明确**：确认弹窗与主操作使用「动词 + 对象」（如「删除任务」「保留草稿」「断开连接」），禁用空泛的「确定 / 提交 / 是 / 否」。
   - **错误有信息量**：交代客观原因 + 下一步操作（如「连接超时，请检查代理或网络后重试」），绝不裸露内部字段名或错误码。
   - **不重复标签**：标签已是「API 地址」时，`placeholder` 直接给格式示例（`https://api.example.com/v1`），不写「请输入 API 地址」。

### 2.4 协同反模板自检（来自 Foundation 反 AI 味标记）

- **静态容器零悬停反馈**（`static-hover-trap`）：不承担点击动作的卡片外壳、统计面板、分组容器必须保持 `cursor: default`，禁止 `:hover` 抬升、变阴影或高亮边框。
- **状态标签只标异常项**（`selective-status-signal`）：配置检查、Agent 列表、后台状态中，正常/已就绪项用低对比中性文字（`text-muted-foreground`），仅对缺失、警告、失败、需更新项显示语义警示徽标与就近修复按钮。

---

## 3. 常见控件与交互模式选用规范（Component Usage）

> 遇到相似控件拿不准时，按本表做唯一决策，禁止混用语义或重复造轮子。

| 决策场景                               | 选用规则                                                                                                                                                                                                                                                                                      | Codexly 仓库实现                                                                                                           | 严禁误用                                                                      | 参考 ID                                           |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------- |
| **Tooltip vs Popover vs HoverCard**    | ① 纯只读短说明（快捷键、图标名）→ `Tooltip`（hover/focus，不抢焦点）；② 只要含按钮、链接、复制或表单控件 → 必须用点击触发的 `Popover`（聚焦内容、Esc 归还焦点）；③ 富信息预览（文件预览、上下文用量）→ `HoverCard`（且触屏降级点击）                                                          | `core/tooltip.tsx`、`radix-ui/popover`、`core/hover-card.tsx`                                                              | 禁止在 `Tooltip` 里塞可点按钮，禁止用 `Tooltip` 藏必填规则或校验错误          | `popover-vs-tooltip`                              |
| **Modal（Dialog）vs Drawer**           | ① 破坏性确认、简短关键决策（2–3 字段）、全局设置宽模态 → 居中 `Dialog`；② 详情检查、属性浏览、移动端长面板与侧栏 → 贴边 `Drawer`（桌面侧滑 / 移动底滑 `max-h-[85dvh]`）                                                                                                                       | `core/dialog.tsx`、`core/drawer.tsx`（均须传本地化 `closeLabel`）                                                          | 禁止把常规长详情塞进小居中 Modal，禁止在 Modal 内再嵌 Drawer                  | `modal-vs-drawer`                                 |
| **Tabs vs Segmented Control**          | ① `2–5` 个短词互斥模式/视图粒度（如 列表/时间线、统一/分栏 Diff）→ 单行 Segmented（`role="radiogroup"` + 方向键）；② `> 5` 项、标签较长或切换独立区块 → 底线 `Tabs`（完整 WAI-ARIA `tablist`/`tab`/`tabpanel`）                                                                               | `radix-ui/tabs`、共享紧凑分段按钮组                                                                                        | 禁止把长文本折行塞进 Segmented 或超过 5 项                                    | `tabs-vs-segmented`                               |
| **Switch vs Checkbox**                 | ① 拨动即刻生效/保存的系统偏好（启用 Agent、开机自启、快速模式）→ `Switch`（`aria-busy` + 失败回滚提示）；② 需点「保存/提交」才落库的表单布尔项与多选列表（Git 变更文件树勾选）→ `Checkbox`                                                                                                    | `core/switch.tsx`（20×36 统一规格）、`core/checkbox.tsx`                                                                   | 禁止把 `Switch` 放进必须点底栏保存才生效的表单中，禁止失败静默回退            | `switch-vs-checkbox`                              |
| **Toast vs Notification**              | ① 用户刚触发操作的轻量回执（已复制、设置已保存、可撤销归档）→ `Toast`（`aria-live="polite"`，`3–5s` 自动淡出，支持同 ID 原地更新）；② 系统/后台异步事件、错过会漏事（审批待处理、断线重连、Agent 故障）→ 持久行内提示或持续驻留 Notification                                                  | `core/toaster.tsx` + `core/notifications.tsx`（Base UI Toast，单次最多 3 条）；行内 `reconnecting-notice.tsx` / 权限审批卡 | 禁止把必须处理的报错或审批塞进 3 秒自动消失的 Toast                           | `toast-vs-notification`                           |
| **Spinner vs Skeleton vs Progress**    | ① `0.3–3s` 局部按钮动作 → 按钮内原地 Spinner（`< 300ms` 可延迟 `250ms` 展示，锁定自然宽度）；② 结构已知的区块/设置字段首次加载 → 等高 `Skeleton`（0 CLS）；③ `> 3s` 且可量化的下载/安装/导入 → 确定型 `Progress`（配 `tabular-nums` 百分比）                                                  | `core/skeleton.tsx`、`core/loading-skeleton.tsx`、`core/progress.tsx`                                                      | 禁止整页已知列表只放一个居中转圈导致加载完剧烈跳动                            | `loading-state-selection`                         |
| **空状态三档（Empty States）**         | ① 整页主画布（新会话/空工作台）→ 线框/建议卡片版（建立预期 + 唯一主 CTA 或建议提示词）；② 常规区块 → 克制 40px 图标 + 短标题 + 一句说明 + CTA；③ 侧栏/检查器小卡 → 单行迷你态（16px 图标 + 短标题 + 紧凑按钮，省正文）。均须区分「无数据」与「筛选无结果（给重置筛选）」                      | `agent/empty-timeline.tsx`、`agent/suggestion.tsx`                                                                         | 禁止把大插画和长段落塞进 288px 侧栏或右栏                                     | `empty-state-tiers`                               |
| **Badge / Chip / Pill / Tag 四分**     | ① `Badge`：只读计数/状态，`<span>` + `cursor-default` + 无 hover + `tabular-nums`；② `Chip`：可切换筛选条件，`<button aria-pressed>`；③ `Pill`：高强调全圆角入口/模式胶囊；④ `Tag`：分类或已注入上下文属性，删除用独立内部按钮（带 `aria-label`）                                             | 侧栏胶囊、模型/筛选芯片、Composer 上下文标签                                                                               | 禁止给只读 Badge 加 `cursor-pointer` 和 hover 变色；禁止点击 Tag 本体直接误删 | `badge-chip-pill-tag`                             |
| **Sticky vs Fixed 定位**               | ① 随所属区块滚动吸顶、离开父区块自动退场（侧栏时间线日期头、吸顶用户提问摘要、设置分组头）→ `position: sticky`（核查祖先不用 `overflow: hidden`，只裁剪用 `overflow: clip`）；② 跨全页常驻（全局 Toaster、浮层遮罩）→ `position: fixed`                                                       | `conversation-sticky-prompt.tsx`、`sidebar-timeline-heading`、`toaster.css`                                                | 禁止用 `fixed` + JS 滚动监听模拟局部区块吸顶                                  | `sticky-vs-fixed`                                 |
| **文本截断策略（尾 / 中 / 头）**       | ① 自然语言句子、会话标题 → **尾部截断**（`truncate`）；② 带版本号/扩展名的文件名、构建产物、短哈希 → **中部截断**（双段 Flex，锁住末尾 6–12 字符）；③ 共前缀很长的深层文件路径 → **头部截断**（`direction: rtl; text-align: left` + 内层 `<bdi dir="ltr">` 防斜杠翻序）。三类均补完整 `title` | 侧栏任务名（尾）、附件与代码标签文件名（中）、文件引用深路径（头）                                                         | 禁止全站一律尾部省略导致满屏只看到 `/Users/.../src/...` 却看不到文件名        | `truncation-strategy-choice`、`middle-truncation` |
| **分页 / 加载更多 / 无限滚动**         | ① 需跳页、复查、分享链接（日志、搜索结果、审计记录）→ **分页**（page 写 URL）；② 连着看又保留底栏/锚点（侧栏任务列表、历史回合）→ **加载更多**（显式数量 + 收起，参见侧栏分页契约）；③ 仅无终点内容流才用无限滚动（且须恢复滚动位 + 虚拟化）                                                  | `core/sidebar-task-pagination.tsx`、`agent/task-timeline-pagination.tsx`                                                   | 禁止在需要点击底栏的列表上做无限滚动把底栏不断推走                            | `pagination-loadmore-infinite`                    |
| **窄屏宽表三种策略**                   | ① 需跨行比多列数字 → 冻结首列横向滚动（不透明底色 + 滚后接缝影）；② 偏重逐条看全信息 → 窄屏转键值卡片；③ 主次分明 → 窄屏藏次要列、行内 `aria-expanded` 展开                                                                                                                                   | 定时任务/日志/用量明细宽表                                                                                                 | 禁止在 390px 窄屏硬压多列导致数字竖排折行                                     | `responsive-table-strategies`                     |
| **导航结构（顶栏 / 侧栏 / 底栏）**     | 桌面端多模块、分组且含项目/任务树 → **可折叠侧栏**（移动端自动退化为抽屉）；独立轻量页 `3–5` 平级入口用顶栏；移动端核心入口（若设底栏）不超过 `3–5` 项且与桌面命名一致                                                                                                                        | 工作台左栏 + 设置弹窗左侧分组导航                                                                                          | 禁止把 6+ 个分组入口硬塞进顶栏导致换行或藏进黑箱菜单                          | `nav-structure-choice`                            |
| **Master–Detail / Drawer / Full Page** | ① 连续切换多条记录高频处理（项目任务列表 ↔ 对话工作台、ACP Agent 列表 ↔ 右侧配置）→ **Master–Detail 左右分栏**（窄屏退化两步切换）；② 宽表偶发看细节 → 右侧 `Drawer`；③ 复杂长编辑或需独立分享 URL → 独立路由 **Full Page**（含返回入口）                                                     | 工作台三栏、ACP 设置主从分栏、独立文件窗口/路由                                                                            | 禁止为连续切换的任务详情每次都整页跳转丢失列表上下文                          | `master-detail-drawer-page`                       |
| **底色 / 细边框 / 阴影分工**           | ① 页面大区划分（侧栏 / 主画布 / 检查器）→ 靠**表面底色差**与单像素分隔线；② 并排卡片、输入框、表单组 → `1px` 细边框（`--ui-color-separator(-strong)`），不挂重阴影；③ **阴影只留给真正浮在上面的浮层**（菜单、Popover、Dialog、Drawer、Toast），且暗色模式必配 `1px` 细边                     | `theme-tokens.css` 的 `--ui-shadow-divider` / `--ui-shadow-floating` / `--ui-shadow-panel`                                 | 禁止给每个静止普通卡片都加圆角 + 粗边框 + 大阴影                              | `border-shadow-surface`                           |
| **单页表单 vs 多步向导**               | ① 3–8 项互不依赖字段（新建项目、连接配置、重命名）→ **单页分组表单**；② 后项依赖前项分支或流程长需复核（多题交互问卷、多步引导）→ **多步向导**（显示步数、可回跳不丢草稿、切换步骤 0 CLS）                                                                                                    | `core/questionnaire.tsx`（逐题导航 + 校验）、`core/acp-connection-form.tsx`                                                | 禁止把 4 个独立字段拆成 3 步向导，也禁止把带条件分支的复杂问答摊成一屏长表    | `single-form-vs-stepper`                          |
| **三类页面转场语义**                   | ① 同级原位切换视图（设置分组、工作区标签）→ **Context**（`0px` 位移，原位切换或 `<= 180ms` 淡入）；② 列表推进详情（窄屏进会话/详情）→ **Drill**（`240ms` 位移推进，返回反转）；③ 卡片原地展开铺满 → **Continuity**（共享元素/FLIP `280ms`）。减弱动效统一降级 `<= 120ms` 纯透明或瞬切         | 遵循工作台低延迟原则，默认用 Context 瞬切/轻淡入，移动端抽屉/详情按需用 Drill                                              | 禁止对高频标签切换加夸张大位移拖慢操作节奏                                    | `three-ai-transitions`                            |

---

## 4. 适配当前技术栈的细节打磨规则（Craft）

> 结合 **React 19 + Tailwind CSS v4 + Base UI / Radix UI + TanStack Query / Virtual + Headless Tree + CodeMirror / Streamdown + Tauri v2 / Mobile** 精选以下 15 条高收益打磨规则，优先沉淀在 `@codexly/ui` 共享层。

1. **纯 CSS 零 JS 状态进退场 + Tailwind v4 层级顺序**（`easeful-zero-js`、`easing-asymmetric-exit`）
   - 浮层与模态全部通过纯 CSS 订阅 Base UI（`[data-starting-style]` / `[data-ending-style]` / `[data-swiping]`）与 Radix（`[data-state="open"|"closed"]`）状态，**0 JS 动画库开销**，仅操作 `transform` 与 `opacity`。
   - 遵循**非对称进退场**：进场快启慢停（Popper `150ms` / Dialog `200ms` / Drawer `240ms`，`--ui-ease-out`），退场更快（Popper `110ms` / Dialog `130ms` / Drawer `180ms`，`--ui-ease-in`），禁用 `linear`；`motion.css` 统一维护并在单一 `@media (prefers-reduced-motion: reduce)` 降级。
   - 若未来引入外部动画层与 Tailwind v4 共存，必须在全局 CSS 顶部所有 `@import` 前显式声明 `@layer` 顺序。

2. **动效全程可打断**（`interruptible-motion`）
   - 抽屉、侧栏、折叠区与浮层禁止在动画期间用 `isAnimating` 锁死按钮点击，禁止靠双段不可打断 `@keyframes` 导致连点跳位；优先 CSS `transition`（仅改 `transform`/`opacity`），拖拽跟手（如 `Drawer` 滑动）期间通过 `[data-swiping] { transition: none }` 取消过渡延迟，严禁 60fps 写 React state。

3. **容器查询驱动分屏自适应（`@container`）**（`container-queries-card`）
   - Codexly 支持多窗格 `SplitWorkspace` 与可拖拽调节宽度的侧栏/右栏，组件实际可用宽度与浏览器窗口宽度脱钩。复用卡片、元数据双列、工具栏控件必须使用 Tailwind v4 原生 `@container`（`container-type: inline-size`）按容器宽度切换排版，而非只依赖 `@media` 视口断点。

4. **筛选/翻页保留旧数据防塌陷（TanStack Query）**（`keep-previous-data-refetch`）
   - 任务筛选、全局搜索翻页、定时任务切换视图等**同上下文同结构刷新**，使用 `@tanstack/react-query` 的 `placeholderData: keepPreviousData`（或保留上一次非空列表），刷新期间给列表加 `aria-busy="true"`、轻度降低不透明度与顶部 `2px` 不占布局空间的细进度条，禁止清空为矮小 Spinner 引起整页塌陷。
   - **安全边界**：切换不同项目、不同 Agent 权限上下文或敏感隔离数据时，必须立即清空旧数据，绝不跨上下文复用。

5. **高频可逆操作乐观更新与失败回滚**（`optimistic-update`）
   - 置顶任务、收藏模型、切换本地偏好等高频可逆动作，通过 TanStack Query `onMutate` 0ms 翻转 UI 与等宽计数，失败在 `onError` 立即回滚并平滑展开行内原因与重试入口。
   - **边界**：删除任务、Git 丢弃改动、执行危险命令、账号登出等不可逆操作**严禁乐观更新**，必须走显式等待态与确认。

6. **按意图分级的悬停延时**（`hover-intent-delay`）
   - 工具栏按钮 `Tooltip` 使用共享 `TooltipProvider`（`core/tooltip.tsx` 已配置冷启动 `delayDuration = 350ms`，同组热切换 `skipDelayDuration = 150ms`，建议移出缓冲保持 `150–220ms`）；大体积图文预览 `HoverCard`（聊天文件预览、上下文用量）冷启动延时 `450–600ms` 防扫过误弹；键盘 `:focus-visible` 始终 `0ms` 即时展示，`Escape` 立即收起。

7. **悬停显现行内操作 + 触屏无损降级**（`hover-reveal`）
   - 侧栏任务行、文件树行、消息操作栏将次级动作在静止态淡出（`opacity: 0; pointer-events: none`），让位给时间戳或状态，仅在 `:hover` 或 `:focus-within` 显现；**禁止用 `display: none` 切断键盘可达性**；在 `@media (hover: none), (pointer: coarse)` 通过共享 `.touch-visible-action` 保持核心入口或「…」按钮常驻可见。

8. **右键菜单边界翻转、快捷键右对齐与危险项沉底**（`context-menu-flip`）
   - 文件树、文档标签页、任务行统一使用 `core/context-menu.tsx`（Radix 自动视口避让 `collisionPadding = 8` + `transform-origin` 锚点动画）；菜单项左放图标 + 名称、右放等宽快捷键；破坏性动作（删除、丢弃更改）一律置底并用 `ContextMenuSeparator` 隔离。

9. **AI 输入器原子化引用标签与历史回溯**（`atomic-mention-tokens`、`terminal-input-history`）
   - Prompt Composer 中的 `@文件` / `/命令` / 上下文附件封装为不可拆分原子块：光标在首位且非 IME 组合态时，首次 `Backspace` 高亮末尾标签、二次 `Backspace` 整块删除，避免删出残缺路径。
   - 多行输入框支持 `↑` / `↓` 翻查历史时，**仅在无修饰键、无选区、非 IME 组合态、命令菜单未展开、且光标位于首/末视觉行**（兼顾软折行）时触发；首次上翻暂存当前草稿，退回底部完整还原。

10. **相对时间与悬停绝对时间戳**（`relative-time`）
    - 任务时间线、Git 提交记录、定时任务最近运行时间默认展示自然相对时间（超过 30 天退回简短绝对日期），包裹在 `<time dateTime={iso}>` 内；悬停或聚焦时通过共享 `Tooltip` 显示含完整年月日时分秒的 `tabular-nums` 绝对时间（不用慢响应的原生 `title` 替代）。

11. **树形三态联动勾选（`@headless-tree/react`）**（`tree-tri-state-check`）
    - Git 变更文件树等嵌套多选场景以**已选叶子路径集合为单一真源**，自底向上推导目录的 `checked` / `indeterminate` / `unchecked` 三态，配合 `core/checkbox.tsx` 的 `data-[state=indeterminate]`（减号图标）与 `aria-checked="mixed"` 呈现，折叠目录时父级仍准确反映内部半选/全选并显示计数。

12. **滚动感知边缘渐隐（渐进增强）**（`edge-fade-scroll`）
    - 长滚动导航（侧栏任务树、文档标签栏横向滚动）仅在对应方向仍有未滚内容时显现边缘渐隐，触顶/触底时取消遮罩避免误导；使用 `@supports (animation-timeline: scroll())` 零 JS 渐进增强，外层包裹容器负责边框与 `:focus-visible` 防止遮罩裁切焦点环。

13. **带色调中性灰 + 双层阴影与壁纸渐变遮罩**（`tinted-neutrals`、`layered-shadow-scrim`）
    - 延续 `theme-tokens.css` 的冷炭灰中性阶（`#23272e` ~ `#323943`），严禁引入无色调纯黑 `#000` 或纯灰 `#181818`；浮层阴影统一使用 `--ui-shadow-floating` / `--ui-shadow-panel` 双层结构（近距接触影 + 远距漫反射影）；工作台壁纸模式下通过 `--ui-color-wallpaper-overlay` 与多段非线性遮罩确保文字对比度 `>= 4.5:1` 且 `pointer-events: none`。

14. **按钮光学内边距与排版均衡折行**（`optical-button-padding`、`line-height-balance`）
    - 纯文字按钮水平内边距约为垂直内边距的 2 倍；带单侧图标按钮使用逻辑属性将图标侧内边距收窄 `2–4px` 消除 SVG 留白偏心；纯图标按钮保持正方形等距居中（`core/button.tsx` 的 `icon*` 变体）。
    - 多行短标题（`<= 6` 行，如弹窗标题、空态标题）使用 `text-wrap: balance` 消除孤词，正文长段禁用 `balance`（可用 `text-wrap: pretty`）。

15. **低频高级设置折叠披露**（`progressive-disclosure`、`width-reveal-no-reflow`）
    - 设置页与定时任务首屏只展示 80% 高频必填项，高级选项收入 `core/collapsible.tsx`（收起态隔离焦点，提交校验命中隐藏错误时自动展开并聚焦）；横向展开面板内层锁死目标定宽、外层 `overflow: hidden` 裁切，避免展开过程文字逐帧重排跳高。

---

## 5. 可选灵感参考（按需查阅，禁止强行堆砌）

仅在与当前工作台高度契合的专项迭代时按需查阅（`/cases/<id>.md`）：

- `thinking-tool-steps`：思考摘要与工具调用折叠行（对应 `packages/ui/src/agent/operation-group.tsx`）
- `terminal-approval` / `plan-approval`：高风险命令审批卡与可编辑计划审批卡（对应 `core/acp-permission-request.tsx`、`core/acp-plan-workspace.tsx`）
- `command-palette`：全局指令与模型搜索面板（对应 `cmdk` 全局搜索与 `core/acp-model-selector.tsx`）

---

## 6. 交付前直接检查清单（Pre-Ship Checklist）

### 6.1 静态代码审查

- [ ] 无业务代码直接导入 `@base-ui/react/dialog` / `drawer` 或手写 `role="dialog"`；所有 `DialogContent` / `DrawerContent` 均含本地化 `closeLabel`
- [ ] 无新增硬编码色值或自定义阴影，全部走 `--ui-*` / Tailwind `@theme inline` 语义令牌
- [ ] 同操作组 Primary 按钮 `<= 1`，按钮顺序符合锚边规则（右对齐左轻右重、左对齐左重右轻、竖排上重下轻）
- [ ] 无左侧 `3–4px` 装饰高亮竖条；无静态容器 `:hover` / `cursor-pointer`；正常状态不用高饱和彩色胶囊
- [ ] 所有 Flex 截断子项有 `min-w-0`，数字/耗时/计数有 `tabular-nums`，交互控件有 `select-none`（正文/代码未误加）
- [ ] 所有回车提交与输入快捷键均含 IME `isComposing || keyCode === 229` 防护
- [ ] 所有新增界面文案通过「去 AI 味 + 无尾句号 + 动宾明确」两步法检查

### 6.2 浏览器与跨端实测（桌面 + Web 移动）

- [ ] **双视口**：桌面宽屏（`1280px`）与移动窄屏（`360px` / `390px`）无横向溢出、无按钮挤压折行、触控热区 `>= 44×44px`
- [ ] **双主题**：浅色与深色（及壁纸模式）文字对比度 `>= 4.5:1`、控件边界 `>= 3:1`、切换主题无错位滞后帧
- [ ] **键盘与焦点**：纯键盘 Tab 走通主流程，焦点环清晰无裁切；弹窗锁焦点、Esc 逐层关闭并归还焦点；删除项后焦点顺延不掉回 `body`
- [ ] **滚动与零偏移**：弹层 `overscroll-contain` 不穿透；流式输出上滑不拉回；加载/切换/悬停/状态按钮切换 `0px` CLS
- [ ] **减弱动效**：开启 `prefers-reduced-motion: reduce` 后无位移/缩放眩晕且状态提示仍清晰

### 6.3 仓库自动化门禁

```bash
pnpm lint:architecture          # 含 tools/dialog-contract.test.mjs 弹窗契约与依赖边界检查
pnpm typecheck && pnpm lint     # 类型与 Oxlint 零警告检查
pnpm exec vitest run packages/ui/src
pnpm --dir desktop test:browser # Chromium / WebKit 跨端真实样式与布局回归
pnpm test:performance && pnpm bundle:check
```
