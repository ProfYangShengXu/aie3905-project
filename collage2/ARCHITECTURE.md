# collage2 架构

把 collage 从「用 PIL 在 Python 里光栅化」改成「用 HTML/CSS 排版，浏览器负责渲染」。

---

## 零、最终形态：摄像头 → 动态负形海报

**这不是一个静态海报生成器。最终产品是：打开摄像头，画面里的人和文字实时共处，人动，版面跟着动。**

那句话同时约束了三件事：

**一、抠图必须在浏览器里做，而且是每帧。** 不能靠构建期的 `sharp` 预处理。用 MediaPipe Selfie Segmentation（wasm / TF.js）在本地跑，不上传任何画面。

**二、掩码是每帧变的，所以界限服务必须便宜。** 把分割结果降采样到 192×256 再建积分图，单帧重建 2ms 以内。全分辨率建图 30ms 在这个场景下直接判死。

**三、解算不能每帧跑。** 版面解算（撒点 + 十三条打分）一帧 120ms，而渲染要 30fps。所以：

```
分割        ~20 Hz    192×256 积分图重建（与 6 Hz 解算错开帧）
解算        6 Hz      每个组件的目标位置 / 尺寸 / 角度
渲染        30 fps+   transform 插值（每个组件都是真 DOM 节点）
```

**解算与渲染解耦**是实时模式的全部要点。低频解算给目标坐标，高频渲染做插值，中间用 EMA 平滑，人眼看到的是连续的。

这条也澄清了一个被本文件早期版本写错的结论。`left/top/width/height` 每帧写一次确实会触发布局（layout），30fps 下必然掉帧；但 `transform`（`translate3d` / `rotate` / `scale`）和 `opacity` 是合成器友好属性，浏览器搬的是已有图层，不触发布局也不触发重绘。**所以实时模式不该退回 Canvas 重画像素，而应让每个组件成为真 DOM 节点**：`position:absolute` + `transform: translate3d(x,y,0) rotate(a) scale(s)`，并加 `will-change: transform` 让它在合成线程上被搬运。Canvas `fillText` 是错误降级——它把「排版」这件事又自己写了一遍，正好违背第一章的结论。

### 零·一、为什么是 transform：一次可复现的对照

同一份页面（约 400 个组件）、同一台机器（headless Chromium + SwiftShader）、同样的 10 秒稳态窗口，用 CDP `Performance.getMetrics` 取增量：

```
渲染方式                          ΔLayoutCount    每帧写入的内联样式
transform（本实现）               0 / 10 s        transform / opacity / background-color / color
left/top/width/height（负向构造）  177 / 3 s（≈590 / 10 s）  left / top / width / height
```

读数由 `scripts/realtime-test.mjs` 产出，落在 `out/realtime-check.json`（LayoutCount、RecalcStyleCount、层数、样式属性清单）与 `out/dom-check.json`。`?anim=layout` 是负向构造：同一批组件、同一份数据，只把渲染写法换回 left/top，计量器必须从 0 跳到几百，否则说明它根本没在测东西。

**必须说准的边界。** JS 在 rAF 里逐帧写 `style.transform`，在 Chromium 里**不算** CSS/WAAPI 的「合成器动画」：它仍然每帧做一次 Recalculate Style，主线程成本随组件数线性增长；它省掉的是 layout 和 paint。本文所有「0 重排」只指 `LayoutCount`；同一窗口的 `RecalcStyleCount` 约等于帧数（实测 591 / 10 s），报告里如实记录。要让动画真正跑在合成线程，得用 CSS animation / WAAPI，但那样就失去「6 Hz 解算 + EMA 插值」的控制。本项目选后者，并用实测帧时间证明它够用。

**静态导出不是主路径，是副产品。** 同一套求解器，喂一张静止的图而不是摄像头帧，输出就是 PNG。架构上两条线共用 `Boundary` 和 `Solve`，区别只在喂什么进去。

后面的章节描述的仍然是这套机制，只是把「每帧」换成「一次」来写。

---

## 一、为什么换

上一版丑，不是参数没调好，是**用错了工具**。

Python 版在手工重造浏览器本来就有的东西：

| 想做的事 | Python 版的做法 | 浏览器原生的做法 |
|---|---|---|
| 文字排进形状 | 四叉树分区 + 组件塞进矩形（`layout.py` 973 行） | `mask-image` |
| 文字避开主体 | `planner.py` 的 `plan_column` / `band_for` / `free_ratio` | `shape-outside` 一行 |
| 底纹质感 | numpy 手算 Worley / 半调，还要缓存小样防爆内存 | SVG `feTurbulence` |
| 字距 / 断行 / 对齐 | 自己写 `_wrap`，中英混排踩了一串坑 | 浏览器的布局引擎 |
| 改一个颜色看效果 | 改代码 → 重跑脚本 → 看图 | 改 CSS → 热更新 |

**结论：排版不是这个项目该写的代码，是这个项目该用的东西。**

cl2 的职责只剩两件：把画当成组件摆进去，把文案排得好看。剩下的交给 CSS。

---

## 二、两个范式

### 范式 A：背景版 —— 画是【装饰组件】

画的轮廓不参与排版，它就是画面上一个被摆放的元素。

```css
.art {
  position: absolute;
  inset-block-end: 0;
  inline-size: var(--art-w);
  filter: drop-shadow(0 24px 48px rgb(0 0 0 / .18));
  mix-blend-mode: multiply;   /* 让画的纸白和背景纸色融合，而不是硬切 */
}
```

关键在于 `mix-blend-mode` 和 `filter`。Python 版抠图后会留一圈白边，看起来像贴纸，根因是它**把画当成像素数据**；CSS 这边画是一个图层，用混合模式让它的边缘自然融进背景，白边问题在渲染层就没了。

背景层全部是 CSS 画的，不写死任何色值：

```css
.poster {
  background:
    radial-gradient(120% 90% at 20% 0%, var(--tint-1), transparent 60%),
    radial-gradient(90% 70% at 100% 100%, var(--tint-2), transparent 55%),
    var(--paper);
}
.grain {
  position: absolute; inset: 0;
  background-image: url("data:image/svg+xml,…feTurbulence…");
  opacity: .28;
  mix-blend-mode: multiply;
}
```

装饰碎片不再用四叉树切——直接 CSS Grid 摆，每块是一个 `<div>`，`grid-area` 决定位置，`aspect-ratio` 决定形状。要大小错落就给 Grid 手写不等分的轨道：

```css
.frags {
  display: grid;
  grid-template-columns: 0.48fr 0.9fr 0.32fr 1.4fr;
  grid-template-rows: repeat(7, minmax(24px, 1fr));
}
```

**碎片仍然由算法自动摆，不是手写坐标。** 但算法不再「找空地填空」——先按 Grid 定出等差的槽位，再用掩码筛掉压到画的那些。位置依旧自动，约束来自掩码和栅格，不来自随机搜索。

上一版「碎片像纸屑」的根因不是自动，是**没有栅格**：块的位置和尺寸全靠随机，读出来就是噪声。有栅格，自动摆出来的东西才有节奏。

### 范式 B：负形版 —— 画是【排布界限】

画的轮廓是**不能放内容的区域**，内容由排版引擎自动绕开。

```css
.art-frame {
  float: left;                       /* 或 right，决定文字从哪侧起排 */
  inline-size: var(--art-w);
  aspect-ratio: var(--art-ar);
  shape-outside: url("../masks/mage.png");
  shape-margin: 2.5rem;
  shape-image-threshold: 0.5;
}
```

`shape-outside` 直接读 PNG 的 alpha 通道，浏览器自己算绕行路径。**Python 版 `planner.py` 391 行在做的事，这里是一行 CSS。**

标题、正文、元信息全部是普通块级元素，放在同一个 float 旁边，浏览器自动让它们避开轮廓。

负形版还要处理轮廓内**完全挖空**的情况（画画在轮廓外、中心是内容）——那用 CSS Grid 定区，轮廓图作为一张 `mask` 盖在装饰层上：

```css
.masked-zone {
  mask-image: url("../masks/mage-inverse.png");
  mask-size: 100% 100%;
}
```

两个范式共用同一套组件和文案格式，只换一个模板文件。

---

## 三、掩码是动态排布界限（贯穿原则）

这一条比两个范式更基础：**掩码不是「抠出来的一张图」，是排版引擎的一个输入。**

静态的用法是：把图画出来的时候顺手抠掉背景。动态的用法是：**任何组件在决定自己放哪之前，先问掩码「这里能不能放」。**

区别在于方向。静态抠图是「先有排版，再看画挡不挡」；动态界限是「画先划出禁区，排版在剩下的地方求解」。后者才能让版式跟着画走，而不是画被版式将就。

### 浏览器里怎么做

`shape-outside` 只解决「文字绕着一个浮动元素流」这一种情况。组件要自由摆放时，需要的是一个空间查询接口：给一个矩形，回答这里有多空。

```js
const b = await Boundary.load("masks/mage.png", { w: 1080, h: 1620 });

b.freeRatio({ x, y, w, h })        // 0..1，这块地方有多少是空的
b.findBand({ x, w, h, yLo, yHi })  // 在这个竖向范围里，哪里有高度够的连续空带
b.edgeAt(y)                        // 第 y 行上，轮廓的左缘和右缘在哪
b.columns(n, minFree)              // 把画布切 n 栏，每栏的可用宽度
```

实现：掩码 alpha 读进一个离屏 canvas，建一次**积分图**（summed-area table，每个点到原点的前缀和），之后任意矩形的空白率都是 O(1) 查询，与画布大小无关。

这正是 Python 版 `planner.py` 里 `_integral` 在做的事，但那边它是一组内部函数，藏在 391 行的排版逻辑里；这里它是一个**公开的边界服务**，任何模板都能用。

### 动态的两层含义

**一、跟着视口变。** 画在不同断点下的尺寸不同，禁区也跟着变。用 `ResizeObserver` 监听画的实际渲染尺寸，重新采样掩码，边界随之更新。不能预先把坐标算死。

**二、跟着内容变。** 标题占了几行会影响正文能放哪。所以查询是**逐组件进行、按顺序推进**的，后一个组件问的是「前面那批占完之后」的剩余空间。这条是 Python 版 `plan_column` 的游标机制，保留，但接口化。

### 求解必须全自动

界限和求解要分开，而且**求解全自动**——作者只写文案和种子，不写坐标。

求解器按组件优先级依次推进：每个组件向 `Boundary` 要一个放得下的位置，占到的地方登记为已占用，后一个组件看到的是扣除之后的剩余空间。这就是 Python 版 `plan_column` 的游标机制，区别是它现在跑在浏览器里，用的是**真实的 CSS 盒模型尺寸**，不是预先估的字宽。

全自动的前提是把「约束」和「求解」分干净：

```
写给人的    栅格比例、组件优先级、留白下限、间距阶梯     ← 参数
写给算法的  每个组件具体落在哪个坐标                     ← 求解结果
```

**代码审查的硬规则：模板里出现 `left: 320px` 这类常量，就说明掩码没参与计算，判不通过。**

### 又快又好看：撒点加打分

「好看」如果要自动，就得能被计算。没有评分函数的求解器只能保证「放得下」，放得下和好看是两件事——上一版就是这个毛病：所有判据都过了，人一眼说丑。

所以求解分两步，先出足够多的候选，再用一个显式的评分函数挑。

**生成候选**：每个组件向 `Boundary` 撒 K 个候选位（K 取 40～80），撒点按栅格的列线和行高推进，不随机。积分图让每次「这块有多空」是 O(1)，所以 80 个候选 × 6 个组件 = 480 次查询，毫秒级。

**打分：遵循美学构成原理**

评分不能拍脑袋加权。下面这些原则是几百年的构图经验，每一条都要给出**可计算的代理量**——只写「要平衡」「要有张力」没有意义，得能算出数。

分四族，共十三条。

**一、构图：位置与平衡**

**光心。** 人的视觉重心在几何中心偏上，大约 0.44H 处。所有元素按视觉重量加权后的合成重心 y，应落在 0.40–0.48。

视觉重量不是一个数，是三个的乘积：占据面积、与底色的明度差、字号的对数。同等面积下，深色大字比浅色小字重得多。

**三分。** 主标题的左边或上边应落在 0.333 或 0.667 的三分线 ±3% 内。至少命中一条。

这不是规矩，是让「第一眼落在哪」可控。命中的那一刻，版面开始有秩序；不命中则全凭运气。

**非对称平衡。** 以竖中线为支点算左右力矩，比值要落在 0.6–1.4。完全对称（比值 1.0）反而呆板，所以区间给的是「接近但不相等」。

**张力。** 至少一个元素出血，超出画布 5% 以上。出血是版面和画框较劲的方式，没有它整张图会显得太听话。

**二、格式塔：分组与对齐**

这一族管的是「人一眼看出哪些东西是一伙的」，规则的源头是格式塔心理学。

**分组间距。** 同一组内元素的间距，必须小于组与组之间的间距，比值至少 1.6。上一版失败的核心原因就在这里：主标题、副标题、正文三个组件间距全都一样，读起来像三个不相干的东西。

**对齐。** 所有组件的左边界和右边界，加起来只能落在不超过四条竖直线上。超了就是「各自为政」，画面散。

**邻近度。** 同组元素之间的间距不超过组间间距的一半。

**三、排版：字阶与行宽**

**字阶。** 字号集合应该是一个等比数列，公比接近 1.333（四度音程，印刷业常用）或 1.25。层级总数控制在三到四层，第五层开始乱。

**行宽。** 正文每行 18–34 个汉字，或 45–75 个拉丁字符。太窄眼睛频繁换行，太宽找不到下一行的开头。Python 版自己写 `_wrap` 时从没管过这件事。

**行距。** 1.4–1.6 倍字号。低于 1.4 挤，高于 1.6 散。

**四、层次：对比与留白**

**尺寸对比。** 最大字号与正文的比值至少 3.0。差距不够，就没有「第一级」，读者不知道该先看哪。

**明度对比。** 正文与底色的 WCAG 对比度不低于 4.5。这条是硬门，不达标直接丢弃候选，不参与打分。

**留白。** 总留白面积 45%–65%，且留白应集中在不超过三块连通区域里。

第二句比第一句重要：**均匀的留白读作「空」，集中的留白才读作「呼吸」。** 上一版背景铺满画布、白块碎散各处，问题就在这里。

**硬门与目标要分开**

硬门不满足直接丢弃候选，不进入打分：不压主体、组件不重叠、WCAG 达标、不出画布（声明了出血的除外）。

剩下十二项打分，加权求和。**权重没有先验依据，只能靠人看图调——但必须一组权重通吃所有画，只对某一张有效的权重判过拟合。**

**目标值从哪来**

上面每个区间都必须能溯源，不能是我编的。初版的来源是公开的排版规范（WCAG 2.2 的对比度、Bringhurst 的 *The Elements of Typographic Style* 里的行宽与字阶、Müller-Brockmann 的网格系统），以及从参考成品上反测。

**拿不到出处的区间不许写进代码。** 这条是为了防止「看起来专业」的参数混进来。

**这样「又快」和「好看」不冲突**：快来自积分图和有限的候选数，好看来自评分函数。两者都不是靠把搜索做得更穷尽。

**性能预算**（1080×1620，Chromium，本机）：

```
掩码载入 + 建积分图      < 30 ms
单次 freeRatio 查询      < 0.01 ms
全部组件求解（480 候选）  < 120 ms
浏览器首屏渲染            < 200 ms
导出 PNG @2x             < 1.5 s
```

超了先看是不是查询退化成了 O(n) 扫描，再看是不是在循环里读了 DOM。

### 借用 analesthetics 的因子

能借，而且六个「构图 / 留白」项几乎是 1:1 对上的。但**不能塞进搜索循环**，原因在最后。

analesthetics 一共 20 个指标，分七族。其中 balance 和 color 正好覆盖我列的美学原则里最难量化的那几条：

```
balance.thirds_dist        →  三分         直接可用
balance.centroid_offset    →  光心         直接可用
balance.mass_ratio         →  非对称平衡    直接可用
balance.neg_space_frac     →  留白比例      直接可用
balance.neg_fragmentation  →  留白集中度    ★ 这条原来只能靠看图说丑，现在能算
color.hue_circstd          →  多色相离散度   直接可用
color.chroma_mean          →  饱和 / 纯度   直接可用
color.value_entropy        →  明度层次      直接可用
color.palette_k            →  色数         直接可用
```

`neg_fragmentation` 是这里面最值钱的一个。上一版留白碎散的问题，我改了四五轮参数都只能凭感觉判断，因为手上没有能算出「白块有多碎」的量。

**对不上的部分也很清楚：排版那几项它一个都没有。**

字阶、行宽、行距、分组间距、对齐——不是它做得不好，是它的定位就是评画不是评版面。画没有「字号」这个概念。这几条必须自己算，好在 DOM 里拿得到真实的盒模型，比从像素反推容易得多。

**还有三类明确不能用。**

`silhouette.*` 五个指标（面积占比、长宽比、实心度、顶点数、低频能量）描述的是**主体本身的形状**。那是画作者决定的，版面怎么排都改变不了它——放进分数里就是一个常数项，只会稀释其它项的权重。

`symmetry.mirror_score` 同理，它评的是画面对不对称。但排版要的是「接近但不相等」的非对称平衡，这条已经被 `mass_ratio` 覆盖了。

`density.*` 三个指标绑在 631 那条经验规则上。而你自己测出来的结论是 631 只在疏密这一维成立、AUC .94 那次也是单图层。**没有在版面上验证过的量，不能直接当版面判据用。**

### 正确的用法：标定真值，不是运行时打分

搜索循环要跑 480 个候选、120ms 内完成。analesthetics 读的是像素，单次大概 100–500ms —— 放进去直接慢八百倍。

所以分两层：

**第一层，几何分，循环内。** 十三条从 DOM 几何直接算，O(1) 查询，480 次毫秒级完成。

**第二层，CV 分，终局。** 最终渲染导出 PNG，跑一次 analesthetics，拿 20 个真实读数。

CV 分不参与挑选，它的用途是**校准几何分的权重**：离线跑一批候选，把几何的十三维和 CV 的九维做相关，拟合权重。之后循环里只用几何分，又快又有准头。

这也是「权重是玄学」唯一的出路——不靠我猜，靠 CV 读数反推。

对应到验收：同一批候选上，几何分与 CV 分的 Spearman 排名相关性必须 ≥ 0.7。低于这个数说明几何代理量没抓住 CV 在意的维度，权重得重拟。负向构造：把「三分」这一项的几何分写成常数，相关性必须掉到 0.7 以下。

### 两个范式怎么用它

**范式 A（画是装饰）**：掩码主要给 `freeRatio` 用，确保装饰碎片和文案不落到画的脸上。画本身不参与排版，只是一个占位禁区。

**范式 B（画是界限）**：掩码是主角。`shape-outside` 负责文字自然绕行，`Boundary` 负责块级组件的落位。两者同源——都读同一个 alpha，所以不会出现「文字绕开了但标题框压在脸上」。

### 这条原则对其它项目的意义

凡是「画面里有一个不规则主体，其余内容要跟它共处」的场景，都适用：

- 个人站的首页，插画不是背景板，是正文栏的边界
- 课程材料的配图，图注和图不是并排，图注绕着图走
- 任何海报/封面生成

**判据：如果你的排版代码里出现了硬编码的坐标常量（`left: 320px` 这种），就说明掩码没有作为界限参与计算。**

纯色硬块的矩形划分永远比不上掩码的轮廓贴合——这是上一版最根本的教训。

---

## 四、技术选型

**构建**：Vite。多页（每个海报一个 entry），开发热更新，产出纯静态。

**不要 UI 框架。** React/Vue 在这里没有价值——海报是静态布局，不是状态驱动。用原生 DOM + 模板字符串，产物就是 HTML。

**要用的库**：

- `splitting` —— 把标题/正文拆成 `<span>`，用来做逐字排版、逐字动画、逐字着色。Python 版做这件事要自己算每个字的 bbox。
- `sharp` —— 构建期从原图抠出 alpha 掩码（`masks/*.png`）。浏览器不负责抠图。
- `playwright` —— 导出 PNG。HTML 是作者界面，PNG 是交付物，得有个无头浏览器把两者接起来。
- `culori` —— 从原图采色后做 HSV/LCH 运算。**配色派生逻辑保留，但换成 CSS 变量输出**，不再输出 RGB 元组给 PIL。

**明确不用**：

- Tailwind —— 海报需要像素级控制，utility class 反而碍事
- 任何动画库 —— 需要的话 CSS `@keyframes` 够了
- 四叉树 / 分区算法 —— 整个删掉

---

## 五、目录结构

```
collage2/
├── ARCHITECTURE.md
├── package.json
├── vite.config.js
│
├── src/
│   ├── lib/
│   │   ├── mask.mjs        构建期：原图 → alpha 掩码（sharp）
│   │   ├── palette.mjs     原图 → CSS 变量（culori）
│   │   ├── rng.mjs         mulberry32，保证每次导出一致
│   │   ├── figure.mjs      实时：掩码 → 组件目标（bars + glyphs/chips）
│   │   └── fragments.mjs   装饰碎片的网格定义（作者可调）
│   │
│   ├── templates/
│   │   ├── decor.html      范式 A：画是装饰组件
│   │   └── negative.html   范式 B：画是排布界限
│   │
│   ├── styles/
│   │   ├── base.css        变量、字体栈、重置
│   │   ├── type.css        字阶层级（3 级，不许 4 级以上）
│   │   └── decor.css / negative.css
│   │
│   └── posters/
│       ├── mage-decor.json
│       └── mage-negative.json
│
├── masks/                  构建产物，勿手改
├── public/art/             原画（PNG，透明底最佳）
├── out/                    Playwright 导出的 PNG
└── scripts/
    ├── prepare.mjs         npm run prepare  → mask + palette
    └── export.mjs          npm run export  → PNG
```

---

## 六、海报的描述格式

一张海报 = 一个 JSON。作者只写内容和选择，不写像素。

```json
{
  "id": "mage-decor",
  "paradigm": "decor",
  "art": "art/mage.png",
  "canvas": { "w": 1080, "h": 1620 },
  "palette": { "from": "art/mage.png", "primary": "auto", "accent": "auto" },
  "copy": {
    "title": "触手",
    "kicker": "法师 · 第一流派",
    "lead": "层数上限 8",
    "leadEn": "TENTACLE",
    "body": "消耗层数换伤害",
    "meta": ["速度 4-7", "12 机制"]
  },
  "fragments": "auto",
  "seed": 17
}
```

`fragments: "auto"` 由 `lib/fragments.mjs` 按画布尺寸给一套网格定义；写显式数组就完全接管。

---

## 七、渲染管线

```
原画 PNG
  ├─ prepare.mjs ──→ masks/*.png      （alpha，shape-outside 要用）
  │                └─ palette.json    （CSS 变量）
  ↓
posters/*.json ──→ Vite 模板渲染 ──→ HTML
                                      ↓
                              playwright 截图 @2x
                                      ↓
                                  out/*.png
```

**构建期**做抠图和采色（重活、可缓存）。
**运行期**浏览器排版。
**导出期**无头浏览器截图。

开发时只看浏览器里的 HTML；只有要发图才跑 export。这一条是相对 Python 版最大的效率差别——迭代一次从「改代码重跑 8 秒」变成「改 CSS 0.1 秒」。

---

## 八、确定性

同一份 JSON + 同一个 seed，导出的 PNG 必须逐像素一致。做法：

- 所有随机数走 `lib/rng.mjs`，seed 来自 JSON
- 不使用 `Math.random`
- 字体必须显式声明，不用 `system-ui`（不同机器解析到不同字体）
- 导出前 `await document.fonts.ready`
- 关闭动画：导出时给 `<html>` 加 `.exporting`，`* { animation: none !important; transition: none !important }`

---

## 九、验收判据

判据要真会响——每条都能给出一个「做不到时应该失败」的构造。

**一、负形版的绕行真的生效。**
Playwright 取所有文本元素的 bounding box，与掩码 alpha 求交，重叠率必须低于 3%。负向构造：把 `shape-outside` 注释掉，同一份 JSON 重跑，重叠率必须超过 20% 并让检查失败。

**二、范式 A 里画没有被背景吃掉。**
在画的像素范围内采样，与背景色做差，必须有超过 40% 的像素显著不同于背景。负向构造：把 `.art` 的 `opacity` 设成 0.05，检查必须失败。

**三、CJK 文本没有掉进等宽字体。**
每个含中文的元素的 computed `font-family`，首选项必须解析到含 CJK 字形的字体。负向构造：强制 `font-family: Consolas`，检查必须失败。

**四、禁 JS 后依然能读。**
`javaScriptEnabled: false` 截图，所有文案仍然可见。**这是从上一版「`.reveal{opacity:0}` 让可见性依赖 JS」直接接过来的教训。**

**五、导出尺寸与设计稿一致。**
PNG 宽高 = JSON 里 `canvas` × 2，误差 0。

**六、换一张画，不改任何 CSS。**
`examples/` 里放三张构图完全不同的画（满画布 / 竖长条 / 横宽），三张都必须能出图且不重叠。负向构造：任何一张出现文字压在主体上，判失败。

**七、性能预算不超。**
按第七节的四档计时，任何一档超出即失败。负向构造：把 `freeRatio` 换成逐像素扫描，求解时间必须涨到 100 倍以上并让检查失败。

**八、美学十三条逐项可测。**
求解器输出的布局，十三条每一项都要能算出分数并记录，导出时写进 `out/<id>.score.json`。任一项落在目标区间外就打印告警，不算失败。负向构造：手动把标题挪到 0.1H（脱离三分线），三分项分数必须掉到 0。

**九、同一组权重能覆盖三张画。**
评分权重只调一次，三张画都出图且总分都不低于阈值。负向构造：给某一张单独调权重才达标，判过拟合失败。

**十、几何分与 CV 分排名一致。**
同一批候选上，几何十三维的加权总分与 analesthetics 九维的加权总分做 Spearman 排名相关，必须 ≥ 0.7。负向构造：把「三分」的几何分写成常数，相关性必须掉到 0.7 以下。

**十一、导出的分数可追溯。**
`out/<id>.score.json` 里同时记录几何分和 CV 分两套读数，以及拟合出的权重。只记录总分判失败——分数不可追溯的评分函数等于黑箱。

**十二、实时链路 30fps，且稳态 0 重排。**
摄像头模式连续跑 10 秒：`requestAnimationFrame` 采样 p50 ≤ 20ms、p95 ≤ 33.4ms、最长帧 ≤ 80ms；同一窗口 CDP `LayoutCount` 增量 ≤ 1（初始化之外不应再有 layout）。负向构造：同一批组件改用 `left/top/width/height`（`?anim=layout`），LayoutCount 必须涨到每秒几十次并让检查失败。

**十三、人动，组件跟着动，且不抖。**
pan 素材跑 3.5 秒间隔冻结两帧：掩码质心位移 ≥ 20px；可见组件的平均位移与掩码位移同向（方向余弦 ≥ 0.6）、位移量级比 0.3–2.5；两帧的人物轮廓覆盖率都 ≥ 0.9。单帧实际位移超过画布 8% 判抖动失败。负向构造：换回静态素材，「掩码质心位移 ≥ 20px」必须不成立。

**十四、人物外形由真 DOM 组件拼成。**
`document.querySelectorAll('[data-component]')` ≥ 400，每个节点有唯一 `data-slot`，标签覆盖 div / span / 文本块 / 色块；挑一个组件用一条 CSS 规则改色，元素截图的像素必须真的变化。负向构造：把同一批组件画回 canvas，count 必须为 0。

**十五、组件覆盖人物轮廓。**
把可见组件的包围盒栅格化到掩码网格，被至少一个组件覆盖的占用格比例 ≥ 0.9；pan 前后都保持。负向构造：把组件整体平移 10%W，覆盖率必须跌破 0.9。

---

## 十、里程碑

**M1 · 骨架**
`package.json` + Vite 跑起来，一个手写 HTML 海报能出图，export 脚本能把 HTML 截成 PNG。判据五先过。

**M2 · 掩码与配色**
`prepare.mjs` 从原图产出 alpha 掩码和 CSS 变量。`Boundary` 载入掩码、建积分图、暴露 `freeRatio` / `findBand` / `edgeAt`。判据二、三过。

**M3 · 范式 B**
`shape-outside` 落地，判据一过（含负向构造）。

**M4 · 求解器**
栅格撒点 + 美学十三条打分 + 硬门，导出时写 `score.json`。判据七（性能）、八（逐项可测）过。

**M5 · 范式 A**
装饰组件 + 网格碎片，全部走同一个求解器。判据四过。

**M6 · 换画验证**
三张构图不同的画跑通同一组权重，调模板。判据六、八过。

---

## 十一、已知风险

**`shape-outside` 在上古浏览器不生效。** 只支持 Chromium 系以外的部分版本会退化成一整块矩形挡着。缓解：导出走 Playwright 自己的 Chromium，发布页接受降级为「文字不绕行但可读」。

**`mix-blend-mode` 和 `filter` 一起用会触发离屏合成，导出变慢。** 1080×1620 @2x 的单张应该还在 1 秒内，超了再说。

**抠图仍然是难题。** 白丝袜跟白背景分不开这件事，换到浏览器一样存在——`sharp` 抠出来的掩码和 PIL 抠出来的会有同样的洞。区别是 CSS 这边可以用 `shape-outside` + `shape-image-threshold` 调容忍度，不必先做完美的掩码。

**全自动和好看之间的张力没解决。** 上一版每一轮都是全自动的，每一轮都被判丑。cl2 的判断是：丑的根因不是「自动」，是**自动的时候没有栅格、也没有评分**——块的位置和尺寸靠随机搜索，求解器只保证「放得下」，没有任何一项在管「好不好看」。

cl2 的做法是把「约束」交给人、把「求解」交给算法、把「好看」写成可计算的评分函数。三级都到位了还是丑，那就说明全自动的上限就在这里，需要重新讨论产品定位——而不是继续加参数。

**评分函数的权重是不是玄学。** 五项分数怎么加权没有先验依据，初版只能靠人看图调。缓解：权重全部外置成配置，同一组权重必须能同时把三张构图不同的画都摆得能看；只对一张画有效的权重判为过拟合。

---

## 十二、当前实现状态（2026-10-26）

这一节记录**代码实际做到什么**，与上面的设计文档分开看。以代码为准。

### 已落地

**实时链路（§零）**
`realtime.html` + `src/realtime.js`：`getUserMedia` → 256×256 帧喂 MediaPipe
`selfie_segmenter.tflite`（`@mediapipe/tasks-vision` 1.1.1，wasm 全本地）→
直接采样成 192×256 alpha → `Boundary` 积分图 → 6 Hz 解算 →
30 fps+ DOM 渲染。分割跑 ~20 Hz 且与解算错开帧（相机本身 15 fps，30 Hz 采样没有收益，而同帧相遇会把帧时推过 33 ms）。组件全部是真节点：
- `.cf-bar`：44 行 × 最多 3 段，覆盖每行被掩码占用的横向区间；以整行宽为基准盒，用 `scaleX` 拉成区间宽，不写 width。
- `.cf-glyph` / `.cf-chip`：14×20 的槽位，映射进平滑后的**人物 bbox**，按局部占用决定显隐/大小，角度取掩码边缘切线，颜色从当前视频帧的区域均值取样（glyph 则按亮度选深/浅前景）。
- `.rt-text`：6 个固定尺寸文本块，解算只选 x/y（宽高在启动时测一次），所以再解算也不会改盒模型。

渲染每帧只写 `transform`/`opacity`（`?anim=layout` 是负向构造：只改渲染写法为 left/top/width/height）。EMA 与单帧位移上限保留；解算目标本身再做 5%W/次的限速，避免掩码毛刺把组件甩出去。**掩码映射已修**：分割输入是 480×480 方形裁切，显示是 320×480 的 2:3 裁切，早期版本把方 mask 直接铺满画布，横向放大了 1.5×；现在 `Boundary.view` 显式记录方 mask 覆盖的画布矩形（640×480 相机下是 x=-270, y=0, w=1620, h=1620），组件与显示画面逐像素对齐。

HUD 数字不再周期刷新——文本写入本身就是一次 layout——按 `D` 刷新一次；实时读数走 `window.__realtime` 与 `out/*.json`。`window.__realtime` 额外提供
`resetMetrics() / frameDeltas() / freeze() / snapshot() / coverage() / maskAscii() / domCounts()`。

**静态链路（§七）**
`prepare`（art→alpha 掩码 + 192×256 grid + 调色板）→ `pages`（5 个
`poster-*.html`）→ `export`（Playwright @2x）→ `check`（13 条对表）。
`public/masks/*.png` 是 shape-outside 用的全尺寸掩码，`*.grid.bin`
是 Boundary 用的原始 alpha；两者由同一个 cover 裁切生成，和 `<img
object-fit:cover>` 对齐（此前按 alpha bbox 裁剪，comp-wide 上 49.8%
的可见墨迹和掩码错位）。

**验收脚本**
`scripts/export.mjs` 会先跑 `pages`、校验 PNG=canvas×2、errors>0 即失败；
`scripts/realtime-test.mjs` 用 Chromium 假摄像头（`out/camera-demo.y4m`，
真实人像）跑 10 s 稳态窗口；`scripts/check.mjs` 输出
`out/check-report.json`，把「能证明 / 不能证明」分开写。

### 与设计文档的差异

1. **§五 目录**：`vite.config.js` → `vite.config.mjs`；`src/lib/mask.mjs`
   不存在，抠图逻辑在 `scripts/prepare.mjs` 内；模板是 `.mjs` 不是 `.html`；
   掩码在 `public/masks/` 不在根 `masks/`；新增 `src/realtime.js`。
2. **§四 选型**：`splitting` 未安装也未使用（测量改用 canvas `measureText`，
   `src/lib/measure.mjs` 里写明这是对「真实 CSS 盒模型」的偏离）。
3. **§三 候选循环**：不逐个读 DOM，用 canvas 度量；候选生成在
   `solve.mjs` 里先按 K×4 预算裁 xs×ys，再采样 K 个打分。
4. **§九 判据**：1（静态负形）由 `check.mjs` 用真实 DOM 盒 + 掩码验证，
   负向构造把文案强制放进 art box；2/3/4/5 由 `check.mjs` 覆盖；6/9 用
   同一组权重跑 5 张画；7 记录冷/热两次 solve；8/11 检查 13 项与权重落盘；
   10（几何分 vs CV 分）**未实现**（仓库里没有 analesthetics 评分器，
   不伪造 Spearman）；12–15 由 `scripts/realtime-test.mjs` 给出，读数见
   `out/realtime-check.json`、`out/realtime-check-pan.json`、`out/dom-check.json`。
   静态 5 张画的 `scripts/check.mjs` 结果见 `out/check-report.json`。
5. **§九 判据一**：实时链路的文本仍是整块候选，不是逐行 `spansAt`；人物
   外形由 `figure.mjs` 的 bars/glyphs 负责，文本只负责周围的版面。
   当人物覆盖过大时 `solvePoster` 可能走 relaxed/forced，状态写进
   `window.__realtime`，不会因此停播。

### 已知问题（按影响）

- **本机没有 `/dev/video*`**：真实摄像头只能用 Windows 侧 Edge 打开
  `http://127.0.0.1:5188/realtime.html` 验证；自动化证据来自 Chromium
  假摄像头 + 真人素材，不是物理摄像头。
- **首帧 solve 冷启动**：comp-full-decor 冷 solve 实测 104 ms、热 solve 28.9 ms
  （预算 120 ms）；`check` 同时记录两者。构造更重的 11 组件页面时冷值可能
  接近上限，热值是稳定的。
- **人物外形由组件拼，文本仍是块级**：文本不做逐行绕行；人物占满画面时
  文本可能被挤到边角或走 relaxed/forced。
- **判据 10 无数据**：CV 评分层没有接入，`check` 明确标 FAIL/未覆盖。
- **判据 13 的读数**：`maxStepFrac` 是 EMA+截断后的实际单帧位移（观众看到
  的抖动），`maxTargetStepFrac` 是解算目标跳变（求解侧另有 5%W/次限速，
  所以它也不会超过 5%W）。两者都写进 `realtime-check.json`。
- **全尺寸 1080×1620 的帧时间**：软件渲染（SwiftShader）下实测 36.4–40.3 fps，
  因为 200+ 个字形图层要在 1.75M 设备像素上合成；实际展示视口
  （1280×900，stage 缩放 0.56）实测 59–60 fps / p50 16.7 ms / 1.7% 掉帧。
  硬件 GPU 上全尺寸应更快，但本机没有硬件 GPU 可证。
- **层数**：`will-change: transform` + `translate3d` 让每个可见组件成为
  独立合成层，实测约 430 层。MDN 明确警告层数过多会吃显存；低端设备上
  应下调 `FIGURE.rows/glyphCols/glyphRows`。
- **假摄像头素材的局限**：`out/camera-demo*.y4m` 是把 1280×534 的真人素材
  压进 640×480 画面中央的 360×150 条带，分割模型会在条带下方产生一条
  竖直误判；组件严格跟着这份 mask 走（覆盖率 0.99），所以拼出来的身材
  比例来自素材，不代表真实摄像头效果。演示前必须在 Windows Edge 用
  物理摄像头跑一次。
- **`npm run prepare` 仍是 npm 生命周期钩子**：`npm install` 会自动跑
  `scripts/prepare.mjs`；这是既有问题，本轮没改。
