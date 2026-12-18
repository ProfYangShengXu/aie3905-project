# 《倒影》—— 一个会向你提问的 AI

AIE3905 课程期末作品 · 2026 Fall · S05 组

站到摄像头前，屏幕上的你没有脸，只有字。轮廓由汉字拼成，字有质量、会堆叠；你对着麦克风说一句话，它只回你一个问题——不许给建议、不许总结、不许安慰。

![site](docs/site-screenshot.png)

## 三个模块

- **A｜眼中的人** — 摄像头 → 人体轮廓（MediaPipe Selfie Segmentation，浏览器本地跑、不上传画面）→ 汉字/组件从上方落下，堆进轮廓里；人动，字跟着动
- **B｜只提问，不解答** — 麦克风 → 语音识别 → 模型只准提问；给 8 段「只问不答」的示范，任何解释性输出会被判违规并重写一遍
- **C｜声音的形状** — 同一段语音，除文本外还抽出音量、音节密度、停顿，驱动画面里的环与字的疏密

## 仓库结构

```
aie3905-project/
├── site/                 ← 展示站（打开展示的就是它）
│   ├── index.html        ← 单页：滚动叙事 + 实时画面 + 演示区
│   ├── css/ js/ shaders/ ← three.js 场景、文字场、声纹、交互状态机
│   ├── vendor/           ← three.js r169（MIT，许可证随附）
│   └── collage2/         ← 实时渲染页的运行产物（iframe 嵌入；含 MediaPipe wasm + 词库/掩码资源）
├── collage2/             ← 实时「组件拼成的人」源码（Vite 工程）
│   ├── src/              ← realtime.js、edgeqa.mjs、figure/solve/score/…
│   ├── scripts/          ← 构建、检测、自检脚本
│   ├── public/           ← art / masks / assets（mediapipe wasm 见下文）
│   ├── ARCHITECTURE.md   ← 设计文档（为什么是 DOM 组件 + transform、解算/渲染解耦）
│   └── REPORT.md         ← 实测报告（读数与失败模式）
├── harness/              ← 「只提问」sidecar（Python 标准库；/health、/ask）
└── docs/                 ← 架构 v2、文案定稿、接口契约、首页截图
```

## 怎么跑

**展示站**（需要一个本地 HTTP 服务，ES module 不允许 file:// 加载）：

```bash
python -m http.server 8080 -d site
# 打开 http://localhost:8080/
```

Windows 下也可以双击 `site/start.cmd`。

**提问服务（可选）**——展示站的演示区调 `http://127.0.0.1:8790/ask`：

```bash
python3 -m harness.server --port 8790
# 需要 DEEPSEEK_API_KEY（或 secrets/deepseek.env）；语音识别走 SiliconFlow 可选
```

没有 key 时 `/health` 报 `degraded`、`/ask` 返回 503，页面显示「提问服务未启动」——其余部分照常工作。

**改实时渲染（collage2 源码）**：

```bash
cd collage2
npm install
npm run dev        # vite，/realtime.html
npm run build      # 产物在 dist/，复制到 site/collage2/ 即被展示站读取
```

`collage2/public/mediapipe/`（约 40 MB 的 MediaPipe wasm）没有放进源码目录——它已在
`site/collage2/mediapipe/` 里（展示站运行需要）。要单独跑 collage2 时，把那份拷回
`collage2/public/mediapipe/` 即可，或从 `@mediapipe/tasks-vision` 包里取。

## 设计要点（详见 docs/ 与 collage2/ARCHITECTURE.md）

- **分割在浏览器里做**：MediaPipe wasm，192×256 积分图，每帧重建边界；画面不上传
- **解算与渲染解耦**：解算 6 Hz 给目标位置，渲染 30 fps+ 用 `transform` 插值（每个字/组件是真 DOM 节点，不触发布局）
- **掩码协议**：一个目录 + `meta.json` + 每帧 1 bit 的 `.bin`，换分割模型下游不用动
- **只提问的硬约束**：8 组示范 + 后置校验，命中解释性词就带纠错提示重写一次；两次不过仍如实标 `violations`
- **降级链**：摄像头 → frames → 静态 poster → noscript 纯文字页

## 许可

代码 MIT（见 `LICENSE`）。three.js 为 MIT（`site/vendor/three.LICENSE`）。

## 说明

课程：AIE3905《AI 与社会实践》2026 秋 · S05 组。论文/艺术参照：徐冰《天书》、Zach Blas《Facial Weaponization Suite》、Kate Crawford & Vladan Joler《Anatomy of an AI System》。
