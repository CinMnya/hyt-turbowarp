window.__HYT_MAPS__ = {"modes":{"4队4人":["g1","g7","g13","g16"]},"titles":{"g1":"中世纪遗迹","g7":"忆江南","g13":"水晶之庭","g16":"生命之源"}};
// hytLobby.js — 花雨庭大厅完整地图扩展
// 读取 lobby_data.bin (由 bake_lobby.py 烘焙), 在 JS 里做面剔除/建网格/碰撞查询。
// 网格通过 Simple3D 官方逃生通道 API 直接上传 (毫秒级), Scratch 只做游戏逻辑。
(function (Scratch) {
  "use strict";

  // —— 黑匣子: 无论沙箱/非沙箱, Scratch.vm 都能读写舞台变量。扩展一启动就写状态,
  //    顶层任何一步崩溃都会把死因显示到屏幕气泡 (诊断期用, 问题解决后删) ——
  const earlyPut = (n, v) => {
    try {
      const s = Scratch.vm.runtime.getTargetForStage();
      for (const k in s.variables) {
        const q = s.variables[k];
        if (q.name === n && q.type === "") { q.value = v; return; }
      }
    } catch (e) {}
  };
  earlyPut("扩展状态", "启动中");
  let earlyTicks = 0;
  const earlyBeat = () => { earlyTicks++; earlyPut("扩展状态", "OK " + earlyTicks); };

  try {

  const PART = 16;                 // 分区水平边长 (格)
  const SEG_H = 24;                // 分段高度: 每段单独建 mesh (单次建网格量 1/3, 帧内不超预算)
  // wiki: 火把 / 地毯 / 梯子无碰撞箱, 不能把玩家挤开
  const NO_COLLISION = new Set(["torch", "carpet", "ladder"]);
  let vm = null;
  let api = null;                  // Simple3D escape hatch
  let data = null;                 // {minX,minY,minZ,W,H,D,pal,tiles,atlasTileW,grid(Uint16Array)}
  let texReady = false, atlasImg = null;
  let crackMesh = null, handMesh = null;
  const boxCache = new Map();     // palette 索引 -> boxesFor 结果 (形状模板, 避免每体素分配)
  const built = new Map();         // "cx,cz" -> {o:meshName, w:meshName, faces:N}
  const pendingParts = [];         // 分帧建网格队列 (按离玩家远近排序)
  const pendingSet = new Set();    // 防重复入队
  let override = null;             // Map "x,y,z" -> palIdx (玩家修改)
  // 起床战争: 原生方块被破坏后自动复原。restoreTimers: key -> timeout id
  const RESTORE_MS = 0; // [recorder-tool] no restore         // 3.5 秒后复原 (起床战争方块会缓慢恢复)
  const restoreTimers = new Map();

  // ---------------- 多地图支持 ----------------
  // make_turbowarp.py 注入 window.__HYT_MAPS__ = { bins:{name:base64zlib}, modes:{...},
  //   titles:{key:地图名}, quota:{模式:所需人数} }; 没有就回退 fetch("lobby_data.bin") (本地 html 模式)。
  // 地图流程: 主城 lobby --点起床战争NPC--> bwlobby --点模式NPC--> wait(等待大厅,冰→水)
  //          --等待人齐倒计时--> 随机一张该模式的游戏地图。
  let mapName = null;
  const MAPS_PKG = (typeof window !== "undefined" && window.__HYT_MAPS__) || null;

  async function inflateB64(b64) {
    const u8 = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream("deflate"));
    return await new Response(stream).arrayBuffer();
  }
  // 地图 base64 来源优先级: 内嵌 MAPS_PKG.bins (打包HTML) → 舞台列表 mapMaps (sb3内嵌版)
  //   → 网络 CDN 按需加载 (sb3 URL 版: 扩展/地图都托管在 jsDelivr, 项目文件只有几百 KB)
  const MAPS_CDNS = [
    "https://cdn.jsdelivr.net/gh/CinMnya/hyt-turbowarp@main/tw-cdn/maps/",
    "https://raw.githubusercontent.com/CinMnya/hyt-turbowarp/main/tw-cdn/maps/",
    "http://localhost:8000/maps2/"
  ];
  let netManifest = undefined;   // undefined=未请求, false=失败, object=已取到
  async function ensureManifest() {
    if (netManifest !== undefined) return netManifest;
    netManifest = false;
    for (const cdn of MAPS_CDNS) {
      try {
        const r = await fetch(cdn + "manifest.json", { cache: "force-cache" });
        if (r.ok) { netManifest = await r.json(); break; }
      } catch (e) {}
    }
    return netManifest;
  }
  function mapMeta() {   // modes/titles/quota 元数据: 内嵌包优先, 其次网络 manifest (已裁剪为 4 图)
    const raw = (MAPS_PKG && MAPS_PKG.modes) ? MAPS_PKG : (netManifest || null);
    return filterMeta(raw);
  }

  // ---------------- 动态 GUI 状态桥 (供 hytGui.js 每帧读取真实数据) ----------------
  // 所有 GUI 数据从这里来, 不再用假数据贴图。scene 由 switchMap 写入。
  function initGuiBridge() {
    if (typeof window === "undefined") return;
    if (!window.__hytGui) window.__hytGui = {
      scene: 0, mode: "", map: "", mapTitle: "", team: null, teamIdx: -1,
      wait: { on: false, count: 0, need: 0, startAt: 0, mode: "" },
      remain: 3600, gameStart: 0, kills: 0, deaths: 0,
      // ===== 村民商店 / 对局资源 =====
      wallet: { iron: 0, gold: 0, emerald: 0, diamond: 0 },
      shop: { open: false, tab: 0, hover: -1 },
      inventory: {},          // 物品名 -> 数量
      armor: {},              // 装备槽
      // ===== 基岩版背包 =====
      invOpen: false,         // E 键开关的完整背包面板
      sel: 0,                 // 快捷栏选中格 0..8
      invHover: -1,           // 背包格子悬停索引 -1/0..35
      held: null,             // [inv-drag] 光标持有的物品 {id,qty} 或 null
      hotbar: null,           // 9 格快捷栏 [{id,qty}|null]; null=按 inventory 自动填充
    };
  }
  initGuiBridge();
  // 根据 map name 反推所属模式 (从 manifest.modes)
  function modeOfMap(name) {
    const mm = mapMeta();
    if (mm && mm.modes) {
      for (const mode in mm.modes) if (mm.modes[mode].indexOf(name) >= 0) return mode;
    }
    return "";
  }
  function titleOfMap(name) {
    const mm = mapMeta();
    return (mm && mm.titles && mm.titles[name]) || name || "";
  }
  function syncGui(patch) {
    if (typeof window === "undefined") return;
    initGuiBridge();
    Object.assign(window.__hytGui, patch || {});
  }

  // ===== GUI_MERGED: 动态 GUI 绘制引擎 (从 hytGui.js 合并) =====
  const VW = 640, VH = 360;

  // 4v4 = 红/蓝/绿/黄 (主人要求); 8队模式用花雨庭经典8色
  const NAME_POOL = [
    "Steve", "墨染青衫", "夜雨听风", "星河入梦", "半糖去冰", "孤影逐月", "云间小筑",
    "追风少年", "小小辰辰", "一只咸鱼", "奶油小方", "南巷旧人", "北岛未晴", "月下独酌",
    "清风徐来", "浅笑安然", "落花有意", "流年似水", "薄荷微凉", "柠檬不酸", "柚子茶",
    "初见倾心", "久别重逢", "七月流火", "八月未央", "九月星空", "十月微凉", "寒江雪",
    "执笔画眉", "听雨眠", "醉花阴", "踏雪寻梅", "烟雨江南", "醉卧沙场", "一剑霜寒",
    "吃猫的鱼", "会飞的猪", "柠檬精", "小可爱", "摸鱼达人", "肝帝本帝", "欧皇附体",
    "非酋本酋", "手残党", "快乐源泉", "滴水穿石", "沉默的羔羊", "行走的风景", "追光者",
  ];
  let poolOrder = null;
  function orderedNames() {
    if (!poolOrder) {
      poolOrder = NAME_POOL.slice();
      let s = 20261121;
      const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      for (let i = poolOrder.length - 1; i > 0; i--) {
        const j = (rnd() * (i + 1)) | 0;
        const tmp = poolOrder[i]; poolOrder[i] = poolOrder[j]; poolOrder[j] = tmp;
      }
      const me = poolOrder.indexOf("Steve");
      if (me > 0) { poolOrder.splice(me, 1); poolOrder.unshift("Steve"); }
    }
    return poolOrder;
  }

  let cv = null, ctx = null, stageCanvas = null, lastW = 0, lastH = 0;
  function ensureCanvas() {
    if (typeof document === "undefined") return false;
    if (!stageCanvas || !stageCanvas.isConnected) {
      const cs = Array.from(document.querySelectorAll("canvas"));
      stageCanvas = cs.sort((a, b) => (b.width * b.height) - (a.width * a.height))[0] || null;
    }
    if (!stageCanvas) return false;
    if (!cv) {
      // [dedup] 清理历史遗留的同名 overlay (扩展被重载/缓存双份时避免 HUD 画两遍)
      Array.from(document.querySelectorAll('canvas[id="hyt-gui-overlay"]')).forEach(function(c){ c.remove(); });
      cv = document.createElement("canvas");
      cv.style.position = "absolute";
      cv.style.pointerEvents = "none";
      cv.style.zIndex = "5";
      cv.id = "hyt-gui-overlay";
      const parent = stageCanvas.parentElement || document.body;
      if (getComputedStyle(parent).position === "static") parent.style.position = "relative";
      parent.appendChild(cv);
    }
    const r = stageCanvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
    if (w !== lastW || h !== lastH) {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      cv.style.width = w + "px"; cv.style.height = h + "px";
      cv.style.left = (stageCanvas.offsetLeft || 0) + "px";
      cv.style.top = (stageCanvas.offsetTop || 0) + "px";
      ctx = cv.getContext("2d");
      ctx.setTransform(dpr * (w / VW), 0, 0, dpr * (h / VH), 0, 0);
      lastW = w; lastH = h;
    }
    return !!ctx;
  }

  function txt(s, x, y, size, color, align, stroke) {
    ctx.font = 'bold ' + size + 'px "Microsoft YaHei","SimHei","PingFang SC",sans-serif';
    ctx.textAlign = align || "center";
    ctx.textBaseline = "middle";
    ctx.lineJoin = "round"; ctx.lineWidth = Math.max(2, size * 0.22);
    ctx.strokeStyle = stroke || "rgba(0,0,0,0.92)";
    ctx.strokeText(s, x, y);
    ctx.fillStyle = color; ctx.fillText(s, x, y);
  }
  function drawGuiOverlay() {
    // [lobby-only] 大厅场景: 只保留"主城面板"精灵显隐控制
    try {
      const rt = Scratch.vm && Scratch.vm.runtime;
      const ct = rt && rt.targets.find(function (t) { return t.getName && t.getName() === "主城面板"; });
      if (ct) {
        const st0 = (typeof window !== "undefined" && window.__hytGui) || {};
        const want = (st0.scene | 0) === 0;
        if (ct.visible !== want) ct.setVisible(want);
      }
    } catch (e) {}
    if (!ensureCanvas()) return;
    ctx.clearRect(0, 0, VW, VH);
  }
  // ===== /GUI_MERGED =====
  function findMapB64(name) {
    if (MAPS_PKG && MAPS_PKG.bins && MAPS_PKG.bins[name]) return MAPS_PKG.bins[name];
    try {
      const s = vm.runtime.getTargetForStage();
      const pfx = name + ":";
      for (const k in s.variables) {
        const v = s.variables[k];
        if (v.name === "mapMaps" && v.type === "list") {
          for (const item of v.value) if (typeof item === "string" && item.startsWith(pfx)) return item.slice(pfx.length);
        }
      }
    } catch (e) {}
    return null;
  }
  let bootSeq = 0;   // 切图竞态锁: 多次 bootMap 只有最后一次生效 (防止模式串台/停在旧地图)
  async function bootMap(name) {
    // [lobby-only] 大厅专用: 任何非 lobby 请求一律降级到 lobby
    if (name !== "lobby") {
      console.warn("[lobby-only] 已降级到 lobby:", name);
      name = "lobby";
    }
    const seq = ++bootSeq;
    let b64 = findMapB64(name);
    if (!b64) {                              // 网络加载 (sb3 URL 版)
      for (const cdn of MAPS_CDNS) {
        try {
          const r = await fetch(cdn + name + ".b64", { cache: "force-cache" });
          if (r.ok) { b64 = (await r.text()).trim(); break; }
        } catch (e) {}
      }
    }
    if (seq !== bootSeq) return;             // 期间又发了切图请求 -> 丢弃本次结果
    if (!b64) { console.warn("map not available:", name); return; }
    const buf = await inflateB64(b64);
    if (seq !== bootSeq) return;             // 解压完成后再校验一次
    switchMap(name, buf);
  }
  // 测试钩子: 直接触发某模式的等待流程 (验证模式-地图匹配用)

  // 点 NPC 进入对应流程 (crosshair 射线 vs 竖直圆柱)
  let lastEntClick = 0;
  function onEntClick(bypass, sx, sy) {
    if (!api || !vm || !data || !entities.length) return false;
    // 守卫改用 uiState (0=游戏 1=暂停菜单 2=设置): TurboWarp Desktop 里 pointer lock
    // 可能拿不到, 以前依赖 __hytPointerLocked 会导致右键永远没反应
    let uiState = 0;
    try { uiState = +stageVarIO().get("uiState") || 0; } catch (e) {}
    if (uiState !== 0 && bypass !== "test") return false;
    const now = performance.now();
    if (now - lastEntClick < 600) return false;
    const io = stageVarIO();
    const px = io.get("px"), py = io.get("py"), pz = io.get("pz");
    const yaw = io.get("yaw") * Math.PI / 180, pitch = io.get("pitch") * Math.PI / 180;
    const cp = Math.cos(pitch);
    // 射线方向: 默认从屏幕中心准星; 给了点击位置 (触屏/鼠标点到哪交互哪) 则按 FOV 反推
    let dX, dY, dZ;
    if (sx === undefined) {
      dX = Math.sin(yaw) * cp; dY = Math.sin(pitch); dZ = -Math.cos(yaw) * cp;
    } else {
      const fov = ((+io.get("fov") || 70) * Math.PI / 180);
      const tanY = Math.tan(fov / 2), tanX = tanY * (640 / 360);
      const nx = sx * 2 - 1, ny = 1 - sy * 2;
      const fX = Math.sin(yaw) * cp, fY = Math.sin(pitch), fZ = -Math.cos(yaw) * cp;
      const rX = Math.cos(yaw), rY = 0, rZ = Math.sin(yaw);
      const uX = rY * fZ - rZ * fY, uY = rZ * fX - rX * fZ, uZ = rX * fY - rY * fX;
      let vx = fX + nx * tanX * rX + ny * tanY * uX;
      let vy = fY + nx * tanX * rY + ny * tanY * uY;
      let vz = fZ + nx * tanX * rZ + ny * tanY * uZ;
      const L = Math.hypot(vx, vy, vz) || 1;
      dX = vx / L; dY = vy / L; dZ = vz / L;
    }
    const ex = px, ey = py + 1.62, ez = pz;
    let best = null, bd = Infinity;
    for (const e of entities) {
      if ((e.kind !== "npc" && e.kind !== "villager") || !e.action) continue;
      const horiz = dX * dX + dZ * dZ;
      if (horiz < 1e-6) continue;
      const t = (dX * (e.x - ex) + dZ * (e.z - ez)) / horiz;   // 最近接近点
      if (t < 0.05 || t > 6.5) continue;   // 贴脸 (t<0.4) 也要能点中: 主人常贴脸点 NPC
      const qx = ex + dX * t - e.x, qz = ez + dZ * t - e.z;
      if (Math.hypot(qx, qz) > 0.75) continue;
      const yAt = ey + dY * t;
      if (yAt < e.y - 0.1 || yAt > e.y + 2.2) continue;
      if (t < bd) { bd = t; best = e; }
    }
    if (!best) return false;
    lastEntClick = now;
    const a = best.action;
    if (a.map) bootMap(a.map);
    return true;   // 命中实体: 调用方拦截事件, 不触发放方块
  }
  // NPC 交互: 右键 (主人指定) / 左键点按 (触屏模式 tap 也是 button 0) 都触发;
  // 点击哪个屏幕位置就从那里发射线 (点到哪交互哪, 不要求对准中心准星);
  // 命中实体时 stopPropagation, 这次按压既不挖矿也不放方块
  window.addEventListener("mousedown", (e) => {
    if (e.button !== 2 && e.button !== 0) return;
    let sx, sy;
    try {
      const cv = vm.runtime.renderer.canvas;
      const r = cv.getBoundingClientRect();
      sx = (e.clientX - r.left) / r.width;
      sy = (e.clientY - r.top) / r.height;
    } catch (err) { return; }
    const okHit = onEntClick(false, sx, sy);
    if (okHit) e.stopPropagation();
  }, true);
  window.addEventListener("mousemove", (e) => {
    window.__hytMouseX = e.clientX; window.__hytMouseY = e.clientY;
  }, true);
  // [no-recorder] 坐标上报已禁用: 点位已固化进扩展, 不再需要记录器
  // (原上报定时器移除; /api/pos 不再被本扩展调用)

  // 验证钩子: 无头浏览器拿不到 pointer lock, 自动化测试直接调这个触发 NPC 点击
  window.__hytClickEnt = () => onEntClick("test");
  // 诊断钩子: 纹理就绪 / 面数 / 网格是否挂载 (定位画面空白)
  window.__hytRenderDiag = () => {
    let faces = 0, meshes = 0;
    for (const b of built.values()) { faces += b.faces || 0; if (b.o && api && api.meshes.has(b.o)) meshes++; }
    return { texReady, hasAtlas: !!atlasImg, built: built.size, faces, meshes,
             pending: pendingParts.length, map: mapName };
  };

  // ---- R7 诊断条 (定位"点了没反应/有碰撞"用, 问题解决后删) ----
  const DIAG = { ver: "R7+diag", clicks: 0, lastBtn: "-", lastPos: "-",
                 uiState: "-", hit: "-", ents: 0, pos: "-", nearest: "-" };
  window.__hytDiag = DIAG;
  function diagPanel() {
    try {
      // 启动脚本依赖的两个信号变量 (不显示, 只做握手):
      //   诊断版本=7 -> 扩展已注册完成 (R9 等待循环用它, 之前漏写导致每次白等 35 秒)
      //   就绪=1     -> 地图数据+图集已可渲染
      try { stageVarIO().put("诊断版本", 7); } catch (e) {}
      try { stageVarIO().put("就绪", (data && texReady && api) ? 1 : 0); } catch (e) {}
    } catch (e) {}
  }
  setInterval(diagPanel, 100);   // 100ms: 让"就绪"变量尽早置 1, 缩短启动等待
  function diagNearest(px, py, pz) {
    let best = null, bd = 1e9;
    for (const e of entities) {
      const d = Math.hypot(e.x - px, e.z - pz);
      if (d < bd) { bd = d; best = e; }
    }
    DIAG.ents = entities.length;
    DIAG.nearest = best ? best.name + " " + bd.toFixed(1) + "格" : "-";
  }


  // ---- 形状 -> 盒子列表 (单位: 格, [x0,y0,z0,x1,y1,z1, topTile,sideTile,bottomTile]) ----
  const FACE_N = [[0,1,0],[0,-1,0],[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
  // 面角点 (与 build_sb3.py FACES 完全一致), 三角剖分 0,1,2,0,2,3
  const FACE_QUAD = [
    [[0,1,0],[1,1,0],[1,1,1],[0,1,1]],
    [[0,0,0],[1,0,0],[1,0,1],[0,0,1]],
    [[1,0,0],[1,1,0],[1,1,1],[1,0,1]],
    [[0,0,0],[0,1,0],[0,1,1],[0,0,1]],
    [[0,0,1],[0,1,1],[1,1,1],[1,0,1]],
    [[0,0,0],[0,1,0],[1,1,0],[1,0,0]],
  ];
  const KIND_MULT = [1.0, 0.5, 0.66, 0.82];
  const FACE_KIND = [0, 1, 2, 2, 3, 3];

  function boxesFor(e, cx, cy, cz) {
    // 返回 [x0,y0,z0,x1,y1,z1] 列表 (相对格子原点), 以及该盒子的贴图行选择
    const s = e.shape;
    // 起床战争床: 每格床由「木床架 + 彩色床垫 + 白枕头(床头格)」组成。
    // box 第 7 项 = 该 box 专用贴图 tile (覆盖 e.top/side/bottom), 见 buildPartition。
    if (s === "bed") {
      const cloth = e.bedCloth || 52, WOOD = 15, PILLOW = 38;
      // box 布局: [x0,y0,z0,x1,y1,z1, tiltX, tiltZ, tileOverride]
      const boxes = [
        [0.0625,0,0.0625,0.9375,0.1875,0.9375, 0,0, WOOD],  // 床架底座 (木板)
        [0,0.1875,0,1,0.5625,1, 0,0, cloth],                 // 彩色床垫
      ];
      if (e.bedHead) boxes.push([0.125,0.5,0.125,0.875,0.75,0.5, 0,0, PILLOW]);  // 白枕头
      // 床头立板 (朝向由 arg 决定: 0=z- 1=z+ 2=x- 3=x+)
      const a = e.arg | 0;
      if (a === 0) boxes.push([0,0.1875,0,1,0.9375,0.125, 0,0, WOOD]);
      else if (a === 1) boxes.push([0,0.1875,0.875,1,0.9375,1, 0,0, WOOD]);
      else if (a === 2) boxes.push([0,0.1875,0,0.125,0.9375,1, 0,0, WOOD]);
      else boxes.push([0.875,0.1875,0,1,0.9375,1, 0,0, WOOD]);
      return boxes;
    }
    if (s === "full") return [[0,0,0,1,1,1]];
    if (s === "slabB") return [[0,0,0,1,0.5,1]];
    if (s === "slabT") return [[0,0.5,0,1,1,1]];
    if (s === "carpet") return [[0,0,0,1,0.0625,1]];
    if (s === "stairs") {
      const dir = e.arg & 3, up = e.arg & 8;
      // dir: 0=东 1=西 2=南 3=北 (上升方向 = 背板所在侧)
      // 上半背板必须是"沿该方向的一半"且横向/纵向占满整格 (旧版 2/3 写成 1/4 角柱 -> 竖起的柱子)
      const back = [[0.5,0.5,0,1,1,1],[0,0.5,0,0.5,1,1],
                    [0,0.5,0.5,1,1,1],[0,0.5,0,1,1,0.5]][dir];
      if (up) { // 倒置: 上板全 + 下半背板
        const low = [back[0],0,back[2],back[3],0.5,back[5]];
        return [[0,0.5,0,1,1,1], low];
      }
      return [[0,0,0,1,0.5,1], back];
    }
    if (s === "pane" || s === "trapdoor") {
      // 玻璃板: wiki 规定孤立时只有一根中心竖线 (2x2 像素细柱), 连到邻居才展开成板
      if (s === "trapdoor") return [[0,0,0,1,0.0625,1]];
      const lo = 0.4375, hi = 0.5625;
      const dirs = [[1,0],[-1,0],[0,1],[0,-1]];
      const conn = dirs.map(([dx,dz]) => {
        const ne = entryAt(cx+dx, cy, cz+dz);
        return !!ne && (ne.shape === "pane" || /glass|bars/i.test(ne.name) ||
                        (ne.opaque && ne.shape === "full" && !ne.water));
      });
      const boxes = [[lo,0,lo,hi,1,hi]];   // 中心细柱 (竖线状)
      if (conn[0]) boxes.push([hi,0,lo,1,1,hi]);
      if (conn[1]) boxes.push([0,0,lo,lo,1,hi]);
      if (conn[2]) boxes.push([lo,0,hi,hi,1,1]);
      if (conn[3]) boxes.push([lo,0,0,hi,1,lo]);
      return boxes;
    }
    if (s === "fence" || s === "wall") {
      const w = s === "fence" ? 0.25 : 0.375, o = (1-w)/2;
      const boxes = [[o,0,o,1-o,1,1-o]];
      const conns = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
      for (const [dx,dy,dz] of conns) {
        if (entryAt(cx+dx,cy+dy,cz+dz) === e) {
          if (dx === 1) boxes.push([1-o,0,o,1,1,1-o]);
          if (dx === -1) boxes.push([0,0,o,o,1,1-o]);
          if (dz === 1) boxes.push([o,0,1-o,1-o,1,1]);
          if (dz === -1) boxes.push([o,0,0,1-o,1,o]);
        }
      }
      return boxes;
    }
    if (s === "gate") return [[0.4375,0,0,0.5625,1,1]];
    if (s === "torch") {
      // wiki: 火把是十字交叉的 2D 平面模型 (非实体、无碰撞箱), 高 10/16 格
      const a = e.arg, w = 0.0156, c0 = 0.4375, c1 = 0.5625;
      const y0 = (a === 5 || a === 0) ? 0 : 0.15, y1 = y0 + 0.625;
      // 存档实测: meta1 墙在 x-1, 2 在 x+1, 3 在 z-1, 4 在 z+1 -> 把十字推到贴墙侧
      // wiki: 墙上火把是倾斜的 (底端贴墙、顶端向格内斜伸), 避免整列火把连成一根长杆
      let ox = 0, oz = 0, tx = 0, tz = 0;
      if (a === 1) { ox = -0.40; tx = 0.18; }
      else if (a === 2) { ox = 0.40; tx = -0.18; }
      else if (a === 3) { oz = -0.40; tz = 0.18; }
      else if (a === 4) { oz = 0.40; tz = -0.18; }
      return [
        [c0+ox, y0, 0.5-w+oz, c1+ox, y1, 0.5+w+oz, tx, tz],   // 沿 x 的薄片
        [0.5-w+ox, y0, c0+oz, 0.5+w+ox, y1, c1+oz, tx, tz],   // 沿 z 的薄片 (十字)
      ];
    }
    if (s === "ladder") {
      // 存档实测贴附面: meta2->z+1, 3->z-1, 4->x+1, 5->x-1 (旧版四面全贴反 -> 浮空)
      const d = e.arg;
      if (d === 2) return [[0,0,0.9375,1,1,1]];
      if (d === 3) return [[0,0,0,1,1,0.0625]];
      if (d === 4) return [[0.9375,0,0,1,1,1]];
      return [[0,0,0,0.0625,1,1]];   // d === 5
    }
    return []; // skip / 未知
  }

  function paneAxis(cx, cy, cz, e) {
    let n = 0, px = 0, pz = 0;
    for (const [dx,dz] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      if (entryAt(cx+dx,cy,cz+dz) === e) { n++; if (dx) px++; else pz++; }
    }
    return pz > px ? "z" : "x";
  }

  function cellIndex(x, y, z) {
    const d = data;
    if (x < d.minX || y < d.minY || z < d.minZ) return 0;
    if (x >= d.minX + d.W || y >= d.minY + d.H || z >= d.minZ + d.D) return 0;
    return ((y - d.minY) * d.W * d.D + (z - d.minZ) * d.W + (x - d.minX)) + 1;
  }
  function gridAt(x, y, z) {
    const k = override ? override.get(x + "," + y + "," + z) : undefined;
    if (k !== undefined) return k;
    const i = cellIndex(x, y, z);
    return i ? data.grid[i - 1] : 0;
  }
  function entryAt(x, y, z) { const p = gridAt(x, y, z); return p ? data.pal[p - 1] : null; }

  // 带镂空/半透明贴图的方块分类 (1.18 官方材质):
  //  - translucent: 水/冰/染色玻璃 = 半透明, 用 alpha 混合
  //  - cutout: 玻璃/玻璃板/树叶/铁栏杆等 = alpha 只有 0/255 (或近二值), 用 alphaTest 丢弃镂空像素
  //  - 其余: 实心不透明
  // 基岩版玻璃与树叶走 cutout 而不是半透明混合, 否则透明像素会"写深度不写颜色" -> 透视穿帮。
  function isTranslucent(e) {
    return !!e && (e.water || /ice|frosted|stained_glass/i.test(e.name));
  }
  function isCutout(e) {
    if (!e || e.water || isTranslucent(e)) return false;
    return !e.opaque || /glass|pane|leaves|vine|iron_bars|torch|ladder/i.test(e.name);
  }
  function sameGroup(a, b) {
    if (!a || !b) return false;
    if (a.water || b.water) return a.water && b.water;
    if (a === b) return true;
    const n1 = a.name, n2 = b.name;
    if (n1.includes("leaves") && n2.includes("leaves")) return true;  // 树叶之间不画内部面
    if (n1.includes("glass") && n2.includes("glass")) return true;    // 玻璃之间不画内部面
    return false;
  }
  function occludes(x, y, z) {
    const e = entryAt(x, y, z);
    // 镂空方块不能遮挡邻居: 透过玻璃/树叶孔洞要能看到后面的墙
    return !!(e && e.opaque && e.shape === "full" && !isCutout(e) && !isTranslucent(e));
  }

  // ---------------- 网格生成 ----------------
  function buildPartition(pcx, pcz, seg) {
    if (!data || !api || !atlasImg) return;   // atlasImg: 换图后异步重建, 未就绪先跳过本帧
    const key = pcx + "," + pcz + "," + seg;
    destroyPartition(key);
    const d = data;
    const x0 = pcx * PART, z0 = pcz * PART;
    const pos = [], col = [], uv = [];        // 实心不透明
    const cpos = [], ccol = [], cuv = [];    // cutout: 玻璃/树叶 (alphaTest 丢弃镂空)
    const wpos = [], wcol = [], wuv = [];    // 半透明: 水/冰 (alpha 混合)
    let faces = 0;
    const yA = d.minY + seg * SEG_H;
    const yB = Math.min(yA + SEG_H, d.minY + d.H);
    for (let y = yA; y < yB; y++) {
      for (let lz = 0; lz < PART; lz++) {
        const z = z0 + lz;
        for (let lx = 0; lx < PART; lx++) {
          const x = x0 + lx;
          const p = gridAt(x, y, z);
          if (!p) continue;
          const e = d.pal[p - 1];
          let boxes = boxCache.get(p);
          if (!boxes) { boxes = boxesFor(e, x, y, z); boxCache.set(p, boxes); }
          const blend = isTranslucent(e), cut = isCutout(e);   // 体素级判定, 不再每面重复
          for (const b of boxes) {
            for (let f = 0; f < 6; f++) {
              const n = FACE_N[f];
              const nx = x + n[0], ny = y + n[1], nz = z + n[2];
              let visible;
              if (blend || cut) {
                const ne = entryAt(nx, ny, nz);
                // 同类透明方块之间不画内部面 (水-水, 玻璃-玻璃, 树叶-树叶), 被实心墙挡住也不画
                visible = !sameGroup(e, ne) && !occludes(nx, ny, nz);
              } else {
                visible = !occludes(nx, ny, nz);
              }
              if (!visible) continue;
              faces++;
              // 贴图 tile: box 级覆盖 (床架/床垫/枕头各用不同 tile) 优先, 否则顶/底/侧
              const t = (b[8] !== undefined) ? b[8]
                      : (f === 0 ? e.top : f === 1 ? e.bottom : e.side);
              const tcol = t % d.atlasTileW, trow = Math.floor(t / d.atlasTileW);
              const kind = FACE_KIND[f];
              const m = KIND_MULT[kind] * 255;
              const P = blend ? wpos : cut ? cpos : pos;
              const C = blend ? wcol : cut ? ccol : col;
              const U = blend ? wuv : cut ? cuv : uv;
              const quad = FACE_QUAD[f];
              const seq = [0,1,2,0,2,3];
              for (let k = 0; k < 6; k++) {
                const c = quad[seq[k]];
                const tiltX = b[6] || 0, tiltZ = b[7] || 0;
                P.push(x + b[0] + c[0]*(b[3]-b[0]) + tiltX*c[1],
                       y + b[1] + c[1]*(b[4]-b[1]),
                       z + b[2] + c[2]*(b[5]-b[2]) + tiltZ*c[1]);
                C.push(m, m, m, 255);
                // UV: 顶/底 u=x, v=z; 侧面 u=横向 v=1-y
                let pu, pv;
                if (f === 0) { pu = c[0]; pv = c[2]; }
                else if (f === 1) { pu = c[0]; pv = c[2]; }
                else { pu = (n[0] !== 0) ? c[2] : c[0]; pv = 1 - c[1]; }
                U.push((tcol*16 + 0.125 + pu*15.75) / (d.atlasTileW*16),
                       (trow*16 + 0.125 + pv*15.75) / atlasImg.height);
              }
            }
          }
        }
      }
    }
    const oName = "hyt_p" + key + "_o";
    const cName = "hyt_p" + key + "_c", wName = "hyt_p" + key + "_w";
    makeMesh(oName, pos, col, uv, "opaque");
    makeMesh(cName, cpos, ccol, cuv, "cutout");
    makeMesh(wName, wpos, wcol, wuv, "blend");
    built.set(key, { o: oName, c: cpos.length ? cName : null,
                     w: wpos.length ? wName : null, faces });
    syncList();
  }

  // 建网格队列消费: 用时间预算批量建 (单段约 0.2ms)。
  // 由 drawAll 每帧调用, 保证玩家不动时网格也能填满 (原来只在跨分区时建, 画面残缺)。
  function drainPending() {
    if (!pendingParts.length || !atlasImg) return;   // 纹理未就绪时别消费队列 (否则任务丢失, 网格全空)
    const deadline = performance.now() + 5;
    let made = 0;
    while (pendingParts.length && made < 4 && performance.now() < deadline) {
      const it = pendingParts.shift();
      pendingSet.delete(it.key);
      if (!built.has(it.key)) { buildPartition(it.a, it.b, it.seg); made++; }
    }
  }

  // 切图后把出生点周围的分区段入队 (纹理就绪后由 drainPending 逐帧建成)。
  // 原来 switchMap 只直接建脚下 1 段且未入队, 纹理异步就绪后这段也丢了 -> 画面近乎空白。
  function enqueueSpawn() {
    if (!data) return;
    // 用玩家实际出生位置 (分队后已写入 px/py/pz), 不能用 data.spawn —— 分队传送到了队伍岛屿,
    // data.spawn 还在原虚空点, 用它入队会导致脚下分区永不建成 (画面全天空)。
    let ex = data.spawn.x, ey = data.spawn.y, ez = data.spawn.z;
    try {
      const io = stageVarIO();
      const vx = io.get("px"), vy = io.get("py"), vz = io.get("pz");
      if (Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz)) {
        ex = vx; ey = vy; ez = vz;
      }
    } catch (e) {}
    const scx = Math.floor(ex / PART), scz = Math.floor(ez / PART);
    const segPy = Math.floor((ey - data.minY) / SEG_H);
    const segs = Math.max(1, Math.ceil(data.H / SEG_H));
    const queue = [];
    for (let dx = -2; dx <= 2; dx++)
      for (let dz = -2; dz <= 2; dz++)
        for (let sg = 0; sg < segs; sg++) {
          const ax = scx + dx, az = scz + dz;
          const key = ax + "," + az + "," + sg;
          if (built.has(key) || pendingSet.has(key)) continue;
          queue.push({ key, a: ax, b: az, seg: sg,
                       d: Math.abs(sg - segPy) * 1000 + dx*dx + dz*dz });
        }
    queue.sort((p, q) => p.d - q.d);
    for (const it of queue) { pendingSet.add(it.key); pendingParts.push(it); }
  }

  function makeMesh(name, pos, col, uv, mode) {
    if (!pos.length) return;
    const mesh = new api.Mesh(name);
    api.meshes.set(name, mesh);
    api.uploadBuffer(mesh, "position", new Float32Array(pos), 3, 0);
    api.uploadBuffer(mesh, "colors", new Uint8Array(col), 4, 0);
    api.uploadBuffer(mesh, "texCoords", new Float32Array(uv), 2, 0);
    if (texReady) attachTexture(mesh);
    // Simple3D 默认开启 alpha 混合; 实心/镂空网格必须显式关掉,
    // 否则贴图 alpha=0 的镂空像素"不写颜色却写深度" -> 透视穿帮。
    mesh.myData.blending = (mode === "blend") ? "default" : "overwrite color (fastest for opaque)";
    if (mode === "cutout") mesh.myData.alphaTest = 0.5;  // 丢弃镂空像素 (基岩版 cutout)
    mesh.update();
    return mesh;
  }

  function attachTexture(mesh) {
    const tex = mesh.myData.texture ?? (mesh.myData.texture = new api.Texture2D(mesh));
    tex.main.setTexture(atlasImg, atlasImg.width, atlasImg.height,
                        api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
  }

  function destroyPartition(key) {
    const b = built.get(key);
    if (!b) return;
    for (const n of [b.o, b.c, b.w]) {
      if (n && api.meshes.has(n)) { api.meshes.get(n).destroy(); api.meshes.delete(n); }
    }
    built.delete(key);
    syncList();
  }

  // ---------------- 大厅实体: 其他玩家 (中文ID名牌) / 服务器NPC ----------------
  // 名字与 build_sb3.py 暂停菜单「当前世界」玩家列表保持一致。
  // NPC 名牌取自参考视频里出现的小游戏入口名, 不沿用历史会话中的旧设定。
  const PLAYER_IDS = ["墨染青衫", "夜雨听风", "星河入梦", "半糖去冰", "孤影逐月", "云间小筑"];
  // 主人指定的 8 个小游戏入口 NPC, 顺序固定, 「起床战争」永远第一个; 后面 4 个槽位先空着
  const NPC_SLOTS = [
    "起床战争", "空岛战争", "职业战争", "温泉服",
    "竞技场", "枪械起床战争", "天坑乱斗", "狼人杀",
    null, null, null, null
  ];
  const NPC_IDS = NPC_SLOTS.filter(Boolean);
  // 名牌第二行「在线玩家: N」, 固定值不逐帧乱跳 (参考实机截图: 起床战争 在线玩家 2)
  const NPC_ONLINE = [2, 5, 3, 8, 1, 4, 6, 0];
  const ENT_W = 768, ENT_H = 256, NAME_W = 192, NAME_H = 48, NAME_PER_ROW = 4;
  let entImg = null, entReady = false, entBodyMesh = null, entNameMesh = null;
  let entities = [], walkable = [], entLastT = 0;
  let entNames = null, entFlip = 3;   // 名牌纹理翻转: 实测 Simple3D UV 需 H+V 翻转才是正字
  let onlineDirty = false;            // 每 10 秒刷新一次「在线玩家: N」(面板 + NPC 名牌同步)
  let nameDirty = false;              // 等待大厅状态文字变了 -> 下一帧重建名牌纹理

  function nameTileBox(i) {
    return { x: (i % NAME_PER_ROW) * NAME_W,
             y: 24 + Math.floor(i / NAME_PER_ROW) * NAME_H,
             w: NAME_W, h: NAME_H };
  }

  function buildEntityTexture(names) {
    entNames = names;
    const cv = document.createElement("canvas");
    cv.width = ENT_W; cv.height = ENT_H;
    const g = cv.getContext("2d");
    g.imageSmoothingEnabled = false;
    const tile = (i, fn) => { g.save(); g.translate(i * 16, 0); fn(g); g.restore(); };
    const SKIN = "#c69c6d", HAIR = "#3a2617", SHIRT = "#00a6a6", PANTS = "#3b3bb5";
    tile(0, c => { c.fillStyle = "#ffffff"; c.fillRect(0, 0, 16, 16); });
    tile(1, c => {                              // 史蒂夫正脸
      c.fillStyle = SKIN; c.fillRect(0, 0, 16, 16);
      c.fillStyle = HAIR; c.fillRect(0, 0, 16, 4); c.fillRect(0, 4, 2, 5); c.fillRect(14, 4, 2, 5);
      c.fillStyle = "#ffffff"; c.fillRect(3, 6, 4, 2); c.fillRect(9, 6, 4, 2);
      c.fillStyle = "#3b4a8c"; c.fillRect(4, 6, 2, 2); c.fillRect(10, 6, 2, 2);
      c.fillStyle = "#9d6b4a"; c.fillRect(7, 8, 2, 3);
      c.fillStyle = "#6b4430"; c.fillRect(5, 12, 6, 1);
    });
    tile(2, c => { c.fillStyle = HAIR; c.fillRect(0, 0, 16, 16); });
    tile(3, c => { c.fillStyle = SHIRT; c.fillRect(0, 0, 16, 16);
                   c.fillStyle = "#008a8a"; c.fillRect(0, 0, 16, 2); });
    tile(4, c => { c.fillStyle = PANTS; c.fillRect(0, 0, 16, 16);
                   c.fillStyle = "#2b2b8a"; c.fillRect(0, 0, 16, 2); });
    tile(5, c => { c.fillStyle = SKIN; c.fillRect(0, 0, 16, 16); });
    // 对局专用 tile: 6-9 = 红/蓝/绿/黄队服上衣; 10 = 村民绿袍; 11 = 村民脸(白胡子)
    const TEAM_SHIRT = ["#c0392b", "#2e5fbf", "#278a3a", "#c9a227"];
    TEAM_SHIRT.forEach((col, i) => tile(6 + i, c => {
      c.fillStyle = col; c.fillRect(0, 0, 16, 16);
      c.fillStyle = "rgba(0,0,0,0.28)"; c.fillRect(0, 0, 16, 2);
      c.fillStyle = "rgba(255,255,255,0.18)"; c.fillRect(0, 13, 16, 3);
    }));
    tile(10, c => { c.fillStyle = "#4a7c3f"; c.fillRect(0, 0, 16, 16);
                    c.fillStyle = "#6b9c58"; c.fillRect(0, 0, 16, 3);
                    c.fillStyle = "#c9a24a"; c.fillRect(7, 0, 2, 16); });           // 村民袍
    tile(11, c => { c.fillStyle = SKIN; c.fillRect(0, 0, 16, 16);
                    c.fillStyle = "#8c6244"; c.fillRect(6, 8, 4, 4);              // 大鼻子
                    c.fillStyle = "#e8e2d0"; c.fillRect(3, 10, 10, 5);             // 白胡子
                    c.fillStyle = "#3b4a8c"; c.fillRect(4, 6, 2, 2); c.fillRect(10, 6, 2, 2);
                    c.fillStyle = "#6b4430"; c.fillRect(5, 4, 6, 1); });           // 村民脸
    // 名牌: 玩家 = 半透明黑底 + 白字; NPC = 无底板, 红色游戏名 + 白字「在线玩家: N」(绿数字), 均带黑描边
    // 对照实机截图: 起床战争 (红) / 在线玩家: 2 (白+绿), 悬浮在 NPC 头顶, 没有背景板
    const FONT_P = 'bold 21px "Microsoft YaHei","SimHei","PingFang SC",sans-serif';
    const FONT_N = 'bold 23px "Microsoft YaHei","SimHei","PingFang SC",sans-serif';
    const FONT_O = 'bold 20px "Microsoft YaHei","SimHei","PingFang SC",sans-serif';
    const FONT_B = 'bold 15px "Microsoft YaHei","SimHei","PingFang SC",sans-serif';
    // 富文本一行: parts = [{t, c}], 居中合成, 黑描边
    const rich = (parts, cx, y, font) => {
      g.font = font;
      const total = parts.reduce((s, p) => s + g.measureText(p.t).width, 0);
      let x = cx - total / 2;
      for (const p of parts) {
        g.font = font;
        g.strokeText(p.t, x, y);
        g.fillStyle = p.c; g.fillText(p.t, x, y);
        x += g.measureText(p.t).width;
      }
    };
    names.forEach((n, i) => {
      const t = nameTileBox(i);
      // Simple3D 的 texCoords 采样方向由 entFlip 决定: 0 无 / 1 水平 / 2 垂直 / 3 两者
      // 画布内做一次 H+V 翻转, 采样时再翻一次, 两次抵消 => 最终文字是正的
      g.save();
      const hx = (entFlip & 1) ? -1 : 1, vy = (entFlip & 2) ? -1 : 1;
      g.translate((entFlip & 1) ? t.x + t.w : t.x, (entFlip & 2) ? t.y + t.h : t.y);
      g.scale(hx, vy);
      g.textBaseline = "middle"; g.lineJoin = "round"; g.lineWidth = 4;
      g.strokeStyle = "rgba(0,0,0,0.95)";
      const label = (txt, x, y, font, color, align) => {
        g.font = font; g.textAlign = align || "center";
        g.strokeText(txt, x, y);
        g.fillStyle = color; g.fillText(txt, x, y);
      };
      if (n.sign) {
        // 等待大厅状态牌: 第一行模式名 (黄), 第二行状态 (白/绿/红)
        const [l1, l2] = n.lines;
        label(l1.text, t.w / 2, 13, FONT_N, l1.color || "#ffe14b");
        rich(l2.parts, t.w / 2, 36, FONT_O);
      } else if (n.bw) {
        // BW 模式 NPC: 上行「在线: 0 | 房间: N」白字绿数字小号, 下行黄色模式名
        rich([{ t: "在线: ", c: "#ffffff" }, { t: "0", c: "#5dff5d" },
              { t: " | 房间: ", c: "#ffffff" }, { t: String(n.room), c: "#5dff5d" }],
             t.w / 2, 13, FONT_B);
        label(n.name, t.w / 2, 36, FONT_N, "#ffe14b");
      } else if (n.villager) {
        // 村民: 上行绿名「村民」, 下行黄字「右键交易」
        label("村民", t.w / 2, 14, FONT_N, "#7dff8a");
        label("右键交易", t.w / 2, 36, FONT_O, "#ffe14b");
      } else if (n.npc) {
        label(n.text, t.w / 2, 13, FONT_N, "#ff4b4b");
        const a = "在线玩家: ", b = String(n.online);
        g.font = FONT_O;
        const wa = g.measureText(a).width, wb = g.measureText(b).width;
        const x0 = (t.w - wa - wb) / 2;
        label(a, x0, 36, FONT_O, "#ffffff", "left");
        label(b, x0 + wa, 36, FONT_O, "#5dff5d", "left");
      } else {
        // 玩家名牌只占 tile 中间一段, 避免两行 tile 让白底变成一条过宽的长板
        g.fillStyle = "rgba(0,0,0,0.62)";
        g.fillRect((t.w - 132) / 2, 5, 132, t.h - 10);
        label(n.text, t.w / 2, t.h / 2 + 1, FONT_P, "#ffffff");
      }
      g.restore();
    });
    entImg = cv; entReady = true;
  }

  function groundYLocal(x, z) {
    if (!data) return 67;
    for (let y = data.minY + data.H - 1; y >= data.minY; y--) {
      const e = entryAt(x, y, z);
      if (e && !e.water && e.shape !== "skip") return y;
    }
    return data.minY;
  }
  function blockedHere(x, y, z) {
    const e = entryAt(x, y, z);
    return !!(e && !e.water && e.shape !== "skip" && !NO_COLLISION.has(e.shape));
  }

  // 全图漫游: 目标点从整张地图的可站立点里选, 多数就近游走, 少数跨区域远征
  function wanderTarget(from) {
    if (Math.random() < 0.72) {
      for (let k = 0; k < 40; k++) {
        const p = walkable[(Math.random() * walkable.length) | 0];
        if (Math.hypot(p.x - from.x, p.z - from.z) <= 28) return p;
      }
    }
    return walkable[(Math.random() * walkable.length) | 0];
  }

  // 主人指定的台座 = 地图原装的红羊毛广场灯柱, 不再新搭方块 (退回上一个版本的地形)。
  // 广场: y61 红羊毛地台 (x1..39, z-8..22), 14 根灯柱绕广场一圈:
  //   结构 = y62 海晶灯 + y63 stone 半砖顶, NPC 站在半砖顶面 y63.5。
  // 顺序: 从最靠出生点的柱子开始逆时针绕圈, 起床战争 (槽 0) 落在最前面那根。
  function buildPillars() {
    const POSTS = [
      [33, 7], [32, 11], [31, 15], [27, 21], [23, 19], [20, 16], [18, 12],
      [17, 7], [18, 2], [20, -2], [23, -5], [27, -7], [31, -1], [32, 3],
    ];
    return POSTS.map(([x, z]) => ({ x: x + 0.5, y: 63.5, z: z + 0.5 }));
  }

  // ===== 对局地图实体: 各队会走动的人机 + 床边村民商店 =====
  // 玩家自己的队伍由 switchMap 随机选并传送; 这里 4 队全布, 保证每队岛上都能看到人机和村民。
  function initEntities() {
    if (!data || entities.length) return;
    const sx = Math.round(data.spawn.x), sz = Math.round(data.spawn.z);
    const baseY = groundYLocal(sx, sz);
    if (mapName !== "lobby") return;
    const needPlayers = mapName === "lobby" || mapName === "wait";
    if (needPlayers) {
    // 扫描整个存档 (277x257), 步长 3; 高度只取出生地面 ±18 层, 避免地下/高塔里的怪点
    const yTop = Math.min(data.minY + data.H - 1, baseY + 18);
    const yBot = Math.max(data.minY, baseY - 18);
    walkable = [];
    for (let x = data.minX + 1; x < data.minX + data.W - 1; x += 3) {
      for (let z = data.minZ + 1; z < data.minZ + data.D - 1; z += 3) {
        let gy = null;
        for (let y = yTop; y >= yBot; y--) {
          const e = entryAt(x, y, z);
          if (e && !e.water && e.shape !== "skip") { gy = y; break; }
        }
        if (gy === null) continue;
        if (blockedHere(x, gy + 1, z) || blockedHere(x, gy + 2, z)) continue;
        if (!entryAt(x, gy, z)) continue;
        walkable.push({ x: x + 0.5, y: gy + 1, z: z + 0.5 });
      }
    }
    if (walkable.length < 6) {
      walkable = [{ x: sx + 0.5, y: baseY + 1, z: sz + 0.5 },
                  { x: sx + 2.5, y: baseY + 1, z: sz + 0.5 },
                  { x: sx - 2.5, y: baseY + 1, z: sz + 0.5 },
                  { x: sx + 0.5, y: baseY + 1, z: sz + 2.5 },
                  { x: sx + 0.5, y: baseY + 1, z: sz - 2.5 },
                  { x: sx + 3.5, y: baseY + 1, z: sz + 3.5 }];
    }
    }   // end needPlayers
    // 按方位均匀布点: 保证一进大厅就能看到玩家/NPC
    const pickAngle = (deg, r) => {
      const a = deg * Math.PI / 180;
      const tx = data.spawn.x + Math.cos(a) * r, tz = data.spawn.z + Math.sin(a) * r;
      let best = walkable[0], bd = Infinity;
      for (const p of walkable) {
        const d = Math.hypot(p.x - tx, p.z - tz);
        if (d < bd) { bd = d; best = p; }
      }
      return best;
    };
    const pickAny = () => walkable[(Math.random() * walkable.length) | 0];
    const names = [];
    if (mapName === "lobby") {
      PLAYER_IDS.forEach(t => names.push({ player: true, text: t }));
      NPC_IDS.forEach((t, i) => names.push({ npc: true, text: t, online: NPC_ONLINE[i] }));
    }
    // mesh: 人体 (不透明, 状态牌没有身体) + 名牌 (半透明混合)
    if (!api) { entities.length = 0; return; }   // Simple3D 未就绪: 清空, 等 drawAll 重新初始化
    const hasBody = entities.some(e => e.kind !== "sign");
    if (hasBody) {
      entBodyMesh = new api.Mesh("hyt_entities_body");
      entBodyMesh.uploadUsage = api.gl.DYNAMIC_DRAW;
      const tb = entBodyMesh.myData.texture ?? (entBodyMesh.myData.texture = new api.Texture2D(entBodyMesh));
      tb.main.setTexture(entImg, ENT_W, ENT_H, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
      entBodyMesh.myData.blending = "overwrite color (fastest for opaque)";
      api.meshes.set(entBodyMesh.name, entBodyMesh);
      entBodyMesh.update();
    }
    entNameMesh = new api.Mesh("hyt_entities_name");
    entNameMesh.uploadUsage = api.gl.DYNAMIC_DRAW;
    const tn = entNameMesh.myData.texture ?? (entNameMesh.myData.texture = new api.Texture2D(entNameMesh));
    tn.main.setTexture(entImg, ENT_W, ENT_H, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
    entNameMesh.myData.blending = "default";
    api.meshes.set(entNameMesh.name, entNameMesh);
    entNameMesh.update();
    // 调试钩子: 实体坐标 (验证漫游) + 运行时切换名牌纹理翻转模式
    window.__hytEnt = () => entities.map(e => ({ n: e.name, x: +e.x.toFixed(2), z: +e.z.toFixed(2) }));
    window.__hytWalk = () => {
      let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
      for (const p of walkable) {
        if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
        if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z;
      }
      return { n: walkable.length, x0, x1, z0, z1 };
    };
    window.__hytFlip = (m) => {
      entFlip = m | 0;
      buildEntityTexture(entNames);
      for (const mesh of [entBodyMesh, entNameMesh]) {
        const tex = mesh.myData.texture;
        tex.main.setTexture(entImg, ENT_W, ENT_H, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
        mesh.update();
      }
    };
  }

  function stepEntities(dt, t) {
    const io = stageVarIO(), camX = io.get("px"), camZ = io.get("pz");
    for (const e of entities) {
      // 中国版设定: 玩家与其他玩家/NPC 之间没有实体碰撞, 可以直接穿过, 对方不受影响
      // sign (等待大厅悬浮状态牌) / 村民 (站桩商人) 静止, 不参与漫游
      if (e.kind === "npc" || e.kind === "sign" || e.kind === "villager") { e.moving = false; continue; }
      // 漫游玩家离主人 <1.3 格时原地站住: 免得贴脸跟随产生"被我推着走"的错觉
      if (Math.hypot(e.x - camX, e.z - camZ) < 1.3) { e.moving = false; continue; }
      const dx = e.tx - e.x, dz = e.tz - e.z, d = Math.hypot(dx, dz);
      if (d < 0.16) {
        e.moving = false; e.wait += dt;
        if (e.wait > 0.9) {
          e.wait = 0;
          // 对局人机在本岛 roam 点里游走; 大厅玩家用全图 walkable
          const pool = e.roam || walkable;
          const p = pool.length ? pool[(Math.random() * pool.length) | 0] : e;
          e.tx = p.x; e.ty = p.y; e.tz = p.z;
        }
      } else {
        const step = Math.min(d, e.speed * dt);
        e.x += dx / d * step; e.z += dz / d * step;
        e.y += (e.ty - e.y) * Math.min(1, dt * 3);
        e.yaw = Math.atan2(dx, dz);
        e.moving = true;
      }
    }
  }

  function entUV(U, tx, ty, tw, th, pu, pv) {
    U.push((tx + 0.5 + pu * (tw - 1)) / ENT_W, (ty + 0.5 + pv * (th - 1)) / ENT_H);
  }

  function entAddBox(P, C, U, e, b, yaw, swing, pivotY, tiles) {
    const cs = Math.cos(yaw), sn = Math.sin(yaw), ca = Math.cos(swing), sa = Math.sin(swing);
    const V = [];
    for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) for (let k = 0; k < 2; k++) {
      const dx = i ? b[3] : b[0], dy = j ? b[4] : b[1], dz = k ? b[5] : b[2];
      const ry = dy - pivotY;
      const y2 = ry * ca - dz * sa, z2 = ry * sa + dz * ca;
      V[i * 4 + j * 2 + k] = [e.x + dx * cs + z2 * sn, e.y + y2 + pivotY, e.z - dx * sn + z2 * cs];
    }
    const seq = [0, 1, 2, 0, 2, 3];
    for (let f = 0; f < 6; f++) {
      const quad = FACE_QUAD[f], shade = KIND_MULT[FACE_KIND[f]];
      const tileX = (tiles[f] ?? tiles[0] ?? 0) * 16;
      for (const k of seq) {
        const c = quad[k], v = V[c[0] * 4 + c[1] * 2 + c[2]];
        P.push(v[0], v[1], v[2]);
        const m = Math.round(shade * 255); C.push(m, m, m, 255);
        let pu, pv;
        if (f === 0 || f === 1) { pu = c[0]; pv = c[2]; }
        else { pu = FACE_N[f][0] !== 0 ? c[2] : c[0]; pv = 1 - c[1]; }
        entUV(U, tileX, 0, 16, 16, pu, pv);
      }
    }
  }

  function entAddName(NP, NC, NU, e, camYaw) {
    // 名牌始终正对相机 (billboard, 只绕 Y 轴): 避免交叉平面把中文字左右镜像
    // 两行名牌 (192x48 tile, 宽高比 4:1); 玩家/NPC 共用同一 quad 尺寸
    const t = nameTileBox(e.nameIdx), w = 2.35, h = 0.59;
    // 状态牌: 名牌就在牌位本体 (y 已含抬高); 角色: 名牌在头顶
    const y = e.kind === "sign" ? e.y + 0.3 : e.y + 2.45;
    const rx = Math.cos(camYaw) * w / 2, rz = Math.sin(camYaw) * w / 2;
    const q = [[e.x - rx, y - h/2, e.z - rz], [e.x + rx, y - h/2, e.z + rz],
               [e.x + rx, y + h/2, e.z + rz], [e.x - rx, y + h/2, e.z - rz]];
    const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
    // 正面 + 反面 (背面 UV 水平翻转, 从后面看文字也是正的)
    const faces = [[[0,1,2,0,2,3], true], [[0,2,1,0,3,2], false]];
    for (const [order, flip] of faces) for (const ci of order) {
      const c = q[ci];
      NP.push(c[0], c[1], c[2]);
      NC.push(255, 255, 255, 255);
      const pu = flip ? 1 - corners[ci][0] : corners[ci][0];
      entUV(NU, t.x, t.y, t.w, t.h, pu, corners[ci][1]);
    }
  }

  function uploadEnt(mesh, P, C, U) {
    api.uploadBuffer(mesh, "position", new Float32Array(P), 3, 0);
    api.uploadBuffer(mesh, "colors", new Uint8Array(C), 4, 0);
    api.uploadBuffer(mesh, "texCoords", new Float32Array(U), 2, 0);
    mesh.update();
  }

  // 每 10 秒给所有 NPC 的「在线玩家: N」重新摇一次随机数并重建名牌纹理
  function rollOnlineNames() {
    if (!entNames || !entImg || !api) return;
    for (const n of entNames) if (n.npc) n.online = (Math.random() * 14) | 0;
    for (const e of entities) if (e.kind === "npc" && entNames[e.nameIdx])
      e.online = entNames[e.nameIdx].online;
    buildEntityTexture(entNames);
    for (const m of [entBodyMesh, entNameMesh]) {
      if (!m || !m.myData.texture) continue;
      m.myData.texture.main.setTexture(entImg, ENT_W, ENT_H,
                                       api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
      m.update();
    }
  }

  // 每帧在 JS 内重算实体位置/摆臂并上传网格 (不占用 Scratch 解释器帧)
  function drawEntities() {
    if (!api || !vm || !entReady || !entities.length) return;
    if (onlineDirty || nameDirty) { onlineDirty = false; nameDirty = false; rollOnlineNames(); }
    const now = performance.now(), t = now / 1000;
    const dt = Math.min(0.05, entLastT ? (now - entLastT) / 1000 : 0.016);
    entLastT = now;
    stepEntities(dt, t);
      const camYaw = stageVarIO().get("yaw") * Math.PI / 180;
    const P = [], C = [], U = [], NP = [], NC = [], NU = [];
    for (const e of entities) {
      if (e.kind !== "sign") {
        const swing = e.kind === "npc"
          ? Math.sin(t * 1.5 + e.phase) * 0.05
          : Math.sin(t * 7 * e.speed + e.phase) * (e.moving ? 0.55 : 0.06);
        const yaw = e.yaw;
        // 皮肤 tile: 普通玩家/NPC 用史蒂夫(头1/衣3/腿4); 村民(头11/袍10); 人机按队伍穿队服(6~9)
        const isVil = e.kind === "villager";
        const headT = isVil ? 11 : 1;
        const bodyT = isVil ? 10 : (e.teamIdx >= 0 && e.teamIdx < 4 ? 6 + e.teamIdx : 3);
        const legT  = isVil ? 10 : 4;
        // 头 (正面贴脸) / 身体 / 双臂 / 双腿, 史蒂夫 1.8 格比例
        entAddBox(P, C, U, e, [-0.25, 1.50, -0.25, 0.25, 2.00, 0.25], yaw, 0, 0, [2, 5, 2, 2, headT, 2]);
        entAddBox(P, C, U, e, [-0.25, 0.75, -0.13, 0.25, 1.50, 0.13], yaw, 0, 0, [bodyT, bodyT, bodyT, bodyT, bodyT, bodyT]);
        entAddBox(P, C, U, e, [-0.50, 0.75, -0.13, -0.25, 1.50, 0.13], yaw, swing, 1.45, [bodyT, 5, bodyT, bodyT, bodyT, bodyT]);
        entAddBox(P, C, U, e, [ 0.25, 0.75, -0.13,  0.50, 1.50, 0.13], yaw, -swing, 1.45, [bodyT, 5, bodyT, bodyT, bodyT, bodyT]);
        entAddBox(P, C, U, e, [-0.25, 0.00, -0.13, -0.01, 0.75, 0.13], yaw, -swing, 0.75, [legT, 5, legT, legT, legT, legT]);
        entAddBox(P, C, U, e, [ 0.01, 0.00, -0.13,  0.25, 0.75, 0.13], yaw, swing, 0.75, [legT, 5, legT, legT, legT, legT]);
      }
      entAddName(NP, NC, NU, e, camYaw);
    }
    if (P.length) uploadEnt(entBodyMesh, P, C, U);
    if (NP.length) uploadEnt(entNameMesh, NP, NC, NU);
    const draw = vm.runtime._primitives["xeltallivSimple3D_drawMesh"];
    if (!draw) return;
    const util = { target: vm.runtime.getTargetForStage() };
    if (P.length) draw({ NAME: "hyt_entities_body" }, util);
    if (NP.length) draw({ NAME: "hyt_entities_name" }, util);
  }

  // ---------------- 扩展定义 ----------------
  class HytLobby {
    getInfo() {
      return {
        id: "hytLobby", name: "HYT Lobby", color1: "#8B5A2B", color2: "#6E451F",
        blocks: [
          { opcode: "init", blockType: Scratch.BlockType.COMMAND, text: "初始化大厅地图" },
          { opcode: "ready", blockType: Scratch.BlockType.BOOLEAN, text: "地图就绪?" },
          { opcode: "updatePartitions", blockType: Scratch.BlockType.COMMAND,
            text: "加载分区 [CX] [CZ] 半径 [R]",
            arguments: { CX: {type:Scratch.ArgumentType.NUMBER, defaultValue:6},
                         CZ: {type:Scratch.ArgumentType.NUMBER, defaultValue:-1},
                         R:  {type:Scratch.ArgumentType.NUMBER, defaultValue:2} } },
          { opcode: "solidAt", blockType: Scratch.BlockType.BOOLEAN,
            text: "格 [X] [Y] [Z] 有碰撞?",
            arguments: {X:{type:Scratch.ArgumentType.NUMBER},Y:{type:Scratch.ArgumentType.NUMBER},Z:{type:Scratch.ArgumentType.NUMBER}} },
          { opcode: "typeAt", blockType: Scratch.BlockType.REPORTER,
            text: "格 [X] [Y] [Z] 类型",
            arguments: {X:{type:Scratch.ArgumentType.NUMBER},Y:{type:Scratch.ArgumentType.NUMBER},Z:{type:Scratch.ArgumentType.NUMBER}} },
          { opcode: "groundY", blockType: Scratch.BlockType.REPORTER,
            text: "列 [X] [Z] 地表高度",
            arguments: {X:{type:Scratch.ArgumentType.NUMBER},Z:{type:Scratch.ArgumentType.NUMBER}} },
          { opcode: "setBlock", blockType: Scratch.BlockType.COMMAND,
            text: "设格 [X] [Y] [Z] 为类型 [T]",
            arguments: {X:{type:Scratch.ArgumentType.NUMBER},Y:{type:Scratch.ArgumentType.NUMBER},Z:{type:Scratch.ArgumentType.NUMBER},T:{type:Scratch.ArgumentType.NUMBER}} },
          { opcode: "stats", blockType: Scratch.BlockType.REPORTER, text: "地图统计" },
          { opcode: "onLadder", blockType: Scratch.BlockType.BOOLEAN, text: "贴着梯子?" },
          { opcode: "drawAll", blockType: Scratch.BlockType.COMMAND, text: "绘制所有大厅网格" },
          { opcode: "drawHand", blockType: Scratch.BlockType.COMMAND, text: "绘制 3D 第一人称手" },
          { opcode: "collide", blockType: Scratch.BlockType.COMMAND, text: "三轴碰撞解算 (JS 内一次算完)" },
          { opcode: "raycast", blockType: Scratch.BlockType.COMMAND, text: "视线射线检测 (写入 targetX/Y/Z/Type/Hardness)" },
          { opcode: "hotbarPal", blockType: Scratch.BlockType.REPORTER,
            text: "槽 [N] 的类型",
            arguments: {N:{type:Scratch.ArgumentType.NUMBER, defaultValue:1}} },
        ],
      };
    }

    init() {
      if (data) return;
      // 地图来源: 内嵌 MAPS_PKG.bins / 舞台列表 mapMaps (sb3) → 都没有才走本地 fetch (离线 html 开发模式)
      ensureManifest();   // URL 版: 预取模式元数据 (modes/titles)
      if ((MAPS_PKG && MAPS_PKG.bins) || findMapB64("lobby") || true) { bootMap("lobby"); return; }
      fetch("lobby_data.bin?t=" + Date.now()).then(r => r.arrayBuffer()).then(buf => {
        switchMap("lobby", buf);
      });
    }

    ready() { return !!(data && texReady && api); }

    updatePartitions(args) {
      if (!this.ready()) return;
      const io = stageVarIO();
      const cx = Math.floor(Scratch.Cast.toNumber(args.CX));
      const cz = Math.floor(Scratch.Cast.toNumber(args.CZ));
      const r = Math.max(0, Math.min(4, Scratch.Cast.toNumber(args.R) | 0));
      const px = io.get("px"), pz = io.get("pz");
      const yawR = io.get("yaw") * Math.PI / 180;
      const fx = Math.sin(yawR), fz = -Math.cos(yawR);
      // 收集需求分区: 视野背后 (>120°) 且较远的分区不建 (视锥预剔除, 建网格量约 -45%)
      const queue = [];
      const segs = Math.max(1, Math.ceil((data ? data.H : 1) / SEG_H));
      const py = io.get("py");
      const segPy = data ? Math.floor((py - data.minY) / SEG_H) : 0;
      for (let dx = -r; dx <= r; dx++)
        for (let dz = -r; dz <= r; dz++) {
          const ax = cx + dx, az = cz + dz;
          const wx = ax * PART + PART / 2 - px, wz = az * PART + PART / 2 - pz;
          const dist = Math.hypot(wx, wz);
          if (dist > 22) {
            const dot = (wx * fx + wz * fz) / (dist || 1);
            if (dot < -0.5) continue;          // 背后 120° 外: 先不建 (转身会补建)
          }
          const horiz = dx * dx + dz * dz;
          for (let sg = 0; sg < segs; sg++) {
            const key = ax + "," + az + "," + sg;
            if (built.has(key) || pendingSet.has(key)) continue;
            queue.push({ key, a: ax, b: az, seg: sg,
                         d: Math.abs(sg - segPy) * 1000 + horiz });   // 层段优先: 先建玩家所在层
          }
        }
      queue.sort((p, q) => p.d - q.d);
      for (const it of queue) { pendingSet.add(it.key); pendingParts.push(it); }
      // 离开范围的分区销毁 (只处理玩家周围 2 个分区外的)
      for (const key of [...built.keys()]) {
        const [a, b] = key.split(",").map(Number);
        if (Math.abs(a - cx) > r + 1 || Math.abs(b - cz) > r + 1) destroyPartition(key);
      }
      // 立即消费一批, 让切图当帧就有网格 (其余在 drawAll 每帧继续)
      drainPending();
    }

    solidAt(args) {
      if (!data) return false;
      const e = entryAt(Math.round(args.X), Math.round(args.Y), Math.round(args.Z));
      if (!e || e.water || e.shape === "skip" || NO_COLLISION.has(e.shape)) return false;
      return true;
    }

    typeAt(args) { return data ? gridAt(Math.round(args.X), Math.round(args.Y), Math.round(args.Z)) : 0; }

    groundY(args) {
      if (!data) return 67;
      const x = Math.round(args.X), z = Math.round(args.Z);
      for (let y = data.minY + data.H - 1; y >= data.minY; y--) {
        const e = entryAt(x, y, z);
        if (e && !e.water && e.shape !== "skip") return y;
      }
      return data.minY;
    }

    setBlock(args) {
      if (!this.ready()) return;
      // ===== 放置方块已整体移除 (空手放置 bug 反复出现, 以后重做) =====
      // 这里只保留"破坏方块"(T=0); 任何 T>0 的写入一律拒绝,
      // 即使 sb3 脚本里还残留旧的放置调用也绝对不会放出方块。
      if ((Scratch.Cast.toNumber(args.T) | 0) !== 0) return;
      const x = Math.round(args.X), y = Math.round(args.Y), z = Math.round(args.Z);
      const i = cellIndex(x, y, z);
      if (!i) return;
      const key = x + "," + y + "," + z;
      const prev = data.grid[i - 1];
      if (!override) override = new Map();
      override.set(key, 0);
      data.grid[i - 1] = 0;
      // 起床战争: 破坏原生方块 -> 3.5 秒后自动复原
      if (false && prev > 0 && !restoreTimers.has(key)) { // [recorder-tool] disable restore
        const tid = setTimeout(() => {
          restoreTimers.delete(key);
          if (!data || !this.ready()) return;
          const j = cellIndex(x, y, z);
          if (j && data.grid[j - 1] === 0) {
            override.set(key, prev);
            data.grid[j - 1] = prev;
            const pcx = Math.floor(x / PART), pcz = Math.floor(z / PART);
            const seg0 = Math.floor((y - data.minY) / SEG_H);
            buildPartition(pcx, pcz, seg0);
          }
        }, RESTORE_MS);
        restoreTimers.set(key, tid);
      }
      const pcx = Math.floor(x / PART), pcz = Math.floor(z / PART);
      const seg0 = Math.floor((y - data.minY) / SEG_H);
      buildPartition(pcx, pcz, seg0);
      const segs = Math.ceil(data.H / SEG_H);
      if ((y - data.minY) % SEG_H === 0 && seg0 > 0) buildPartition(pcx, pcz, seg0 - 1);
      else if ((y - data.minY) % SEG_H === SEG_H - 1 && seg0 < segs - 1) buildPartition(pcx, pcz, seg0 + 1);
      const lx = ((x % PART) + PART) % PART, lz = ((z % PART) + PART) % PART;
      if (lx === 0) rebuildIf(pcx - 1, pcz);
      if (lx === PART - 1) rebuildIf(pcx + 1, pcz);
      if (lz === 0) rebuildIf(pcx, pcz - 1);
      if (lz === PART - 1) rebuildIf(pcx, pcz + 1);
    }

    stats() {
      if (!data) return "";
      let f = 0; for (const b of built.values()) f += b.faces;
      return "pal:" + data.pal.length + " built:" + built.size + " faces:" + f;
    }

    // 一次 Scratch 积木调用里在 JS 侧画完所有分区网格:
    // 避免 Scratch 解释器里 repeat 每迭代让出一帧 (50 网格 = 50 帧)
    drawAll() {
      if (!api || !vm) return;
      drainPending();   // 每帧推进建网格队列, 玩家不移动也能填满视野
      if (!built.size) return;
      const draw = vm.runtime._primitives["xeltallivSimple3D_drawMesh"];
      if (!draw) return;
      const stage = vm.runtime.getTargetForStage();
      const util = { target: stage };
      for (const b of built.values()) draw({ NAME: b.o }, util);
      // 镂空(cutout)与半透明网格必须在不透明之后绘制, 否则深度/混合顺序穿帮
      for (const b of built.values()) if (b.c) draw({ NAME: b.c }, util);
      for (const b of built.values()) if (b.w) draw({ NAME: b.w }, util);
      drawCrack();   // 破坏裂纹覆盖在最上层
      if (vm.runtime._primitives) {
        if (!entities.length && api && data) initEntities();
        drawEntities();   // 其他玩家 / NPC (含中文名牌), 每帧在 JS 内重算位置
      }
      // 动态 GUI: 对局倒计时 (1:00:00) + 每帧重绘 2D overlay
      if (typeof window !== "undefined" && window.__hytGui) {
        const g = window.__hytGui;
        if (g.scene === 3 && g.gameStart) g.remain = Math.max(0, 3600 - Math.floor((Date.now() - g.gameStart) / 1000));
      }
      if (typeof window !== "undefined") { try { drawGuiOverlay(); } catch (e) {} }
    }

    // 第一人称手已改为 2D 精灵 (主人提供的原图抠图), 不再画 3D 手
    drawHand() {}

    // 三轴 AABB 碰撞 + 冰面滑行 + 潜行防掉落, 一次算完 (避免 Scratch 嵌套 repeat 逐帧让出)
    collide() {
      if (!data || !vm) return;
      const { get, put } = stageVarIO();
      let px = get("px"), py = get("py"), pz = get("pz");
      let vy = get("vy"), dx = get("dx"), dz = get("dz");
      let vx = get("vx"), vz = get("vz");
      const sneak = get("sneak"), launch = get("launch");
      let onGround = 0;
      const solid = (x, y, z) => {
        const e = entryAt(Math.round(x), Math.round(y), Math.round(z));
        return !!e && !e.water && e.shape !== "skip" && !NO_COLLISION.has(e.shape);
      };
      const overlap = (nx, ny, nz) =>
        px + 0.3 > nx && px - 0.3 < nx + 1 &&
        pz + 0.3 > nz && pz - 0.3 < nz + 1 &&
        py < ny + 1 && py + 1.8 > ny;
      const scan = (onHit) => {
        for (let i = 0; i < 2; i++)
          for (let j = 0; j < 3; j++)
            for (let k = 0; k < 2; k++) {
              const nx = Math.floor(px - 0.3) + i;
              const ny = Math.floor(py) + j;
              const nz = Math.floor(pz - 0.3) + k;
              if (solid(nx, ny, nz) && overlap(nx, ny, nz)) onHit(nx, ny, nz);
            }
      };
      // Y: 落地 / 顶头 (抛物线落地时 onGround=1, Scratch 侧据此结束抛射)
      scan((nx, ny, nz) => {
        if (vy > 0) { py = ny - 0.8; vy = 0; }
        else { py = ny + 1; onGround = 1; vy = 0; }
      });
      // 冰面低摩擦 (wiki: 冰 0.91 / 普通 0.546) -> 松手后继续滑行
      const foot = entryAt(Math.floor(px), Math.floor(py) - 1, Math.floor(pz));
      const icy = !!foot && /ice|frosted/i.test(foot.name);
      const oldPx = px, oldPz = pz;
      if (launch) {
        // 抛射中: 水平位移由 Scratch 的抛物线直接给出, 不做摩擦平滑 (全程不可控)
        vx = 0; vz = 0;
        px += dx; pz += dz;
      } else {
        const rate = icy ? 0.06 : 0.55;
        vx += (dx - vx) * rate;
        vz += (dz - vz) * rate;
        px += vx; pz += vz;
      }
      scan((nx) => { px = dx > 0 ? nx - 0.3 : nx + 1.3; vx = 0; });
      scan((nx, ny, nz) => { pz = dz > 0 ? nz - 0.3 : nz + 1.3; vz = 0; });
      // 潜行: 脚下无支撑时不允许迈出边缘
      if (sneak && onGround) {
        const support = (x, z) => solid(Math.floor(x), Math.floor(py) - 1, Math.floor(z));
        if (!support(px, pz)) { px = oldPx; pz = oldPz; vx = 0; vz = 0; }
      }
      put("px", px); put("py", py); put("pz", pz);
      put("vy", vy); put("onGround", onGround);
      put("vx", vx); put("vz", vz);
    }

    // 贴着梯子时给向上攀爬速度 (wiki: 梯子是可攀爬的非完整方块)
    onLadder() {
      if (!data || !vm) return false;
      const { get } = stageVarIO();
      const px = Math.floor(get("px")), py = Math.floor(get("py")), pz = Math.floor(get("pz"));
      for (const [dx,dy,dz] of [[0,0,0],[0,1,0],[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]]) {
        const e = entryAt(px+dx, py+dy, pz+dz);
        if (e && e.shape === "ladder") return true;
      }
      return false;
    }

    // 视线射线: JS 内小步长步进, 一次写入 target* 变量 (替换逐帧让出的广播射线脚本)
    raycast() {
      if (!data || !vm) return;
      const { get, put } = stageVarIO();
      const px = get("px"), py = get("py"), pz = get("pz");
      const yaw = get("yaw") * Math.PI / 180, pitch = get("pitch") * Math.PI / 180;
      const cp = Math.cos(pitch);
      const dX = Math.sin(yaw) * cp, dY = Math.sin(pitch), dZ = -Math.cos(yaw) * cp;
      const ex = px, ey = py + 1.62, ez = pz;
      let lx = Math.floor(ex), ly = Math.floor(ey), lz = Math.floor(ez);
      let hit = false, hx = 0, hy = 0, hz = 0, nx = 0, ny = 0, nz = 0;
      for (let s = 1; s <= 120; s++) {
        const t = s * 0.05;
        const cx = Math.floor(ex + dX * t), cy = Math.floor(ey + dY * t), cz = Math.floor(ez + dZ * t);
        if (cx === lx && cy === ly && cz === lz) continue;
        const e = entryAt(cx, cy, cz);
        if (e && !e.water && e.shape !== "skip") {
          hit = true; hx = cx; hy = cy; hz = cz;
          nx = lx - cx; ny = ly - cy; nz = lz - cz;
          break;
        }
        lx = cx; ly = cy; lz = cz;
      }
      put("targetHit", hit ? 1 : 0);
      put("tgNX", nx); put("tgNY", ny); put("tgNZ", nz);
      if (hit) {
        const pi = gridAt(hx, hy, hz);
        put("targetX", hx); put("targetY", hy); put("targetZ", hz);
        put("targetType", pi); put("targetIdx", pi);
        put("targetHardness", hardnessOf(pi));
      } else {
        put("targetType", 0); put("targetIdx", 0); put("targetHardness", 0);
      }
    }

    hotbarPal(args) {
      const n = Scratch.Cast.toNumber(args.N) | 0;
      if (n < 1 || n > 6) return 0;   // 7-9 是服务器功能道具, 不能放置
      const names = ["98:0", "155:0", "2:0", "5:0", "159:14", "1:0"];
      const key = names[n - 1].split(":").map(Number);
      return pal_idx0(key[0], key[1]) + 1;   // grid 用 1-based
    }
  }

  // ---------------- 破坏裂纹 (wiki crumbling: destroy_stage_0~9) ----------------
  // 目标方块 6 面外扩一点点贴裂纹, 顶点色固定白、alphaTest 丢弃透明背景
  function drawCrack() {
    if (!api || !vm || !data || !atlasImg) return;
    const { get } = stageVarIO();
    const p = get("breakProgress"), hit = get("targetHit");
    const x = get("breakX"), y = get("breakY"), z = get("breakZ");
    const show = p > 0 && hit === 1 && x > -1000 && data.crackTile0 != null;
    if (!show) {
      if (crackMesh) { crackMesh.destroy(); api.meshes.delete("hyt_crack"); crackMesh = null; }
      return;
    }
    const stage = Math.max(0, Math.min(9, Math.floor(p * 10)));
    const tile = data.crackTile0 + stage;
    const tcol = tile % data.atlasTileW, trow = Math.floor(tile / data.atlasTileW);
    const e = 0.0025;   // 深度偏移, 防 z-fighting
    const pos = [], col = [], uv = [];
    for (let f = 0; f < 6; f++) {
      const n = FACE_N[f], quad = FACE_QUAD[f], seq = [0, 1, 2, 0, 2, 3];
      for (let k = 0; k < 6; k++) {
        const c = quad[seq[k]];
        pos.push(x + c[0]*(1 + 2*e) - e + n[0]*e,
                 y + c[1]*(1 + 2*e) - e + n[1]*e,
                 z + c[2]*(1 + 2*e) - e + n[2]*e);
        col.push(255, 255, 255, 255);
        let pu, pv;
        if (f === 0 || f === 1) { pu = c[0]; pv = c[2]; }
        else { pu = (n[0] !== 0) ? c[2] : c[0]; pv = 1 - c[1]; }
        uv.push((tcol*16 + 0.125 + pu*15.75)/(data.atlasTileW*16),
                (trow*16 + 0.125 + pv*15.75)/atlasImg.height);
      }
    }
    if (crackMesh) { crackMesh.destroy(); api.meshes.delete("hyt_crack"); }
    const mesh = new api.Mesh("hyt_crack");
    api.meshes.set("hyt_crack", mesh);
    api.uploadBuffer(mesh, "position", new Float32Array(pos), 3, 0);
    api.uploadBuffer(mesh, "colors", new Uint8Array(col), 4, 0);
    api.uploadBuffer(mesh, "texCoords", new Float32Array(uv), 2, 0);
    attachTexture(mesh);
    mesh.myData.blending = "overwrite color (fastest for opaque)";
    mesh.myData.alphaTest = 0.5;
    mesh.update();
    crackMesh = mesh;
    const draw = vm.runtime._primitives["xeltallivSimple3D_drawMesh"];
    if (draw) draw({ NAME: "hyt_crack" }, { target: vm.runtime.getTargetForStage() });
  }

  // ---------------- 真 3D 第一人称手 (基岩版 Steve 手臂长方体) ----------------
  // view space 固定坐标: 不上传 texCoords => shader 只用顶点色, 不会被图集染色
  function buildHand() {
    if (!api || handMesh || !data || !atlasImg || data.handTile == null) return;
    const pos = [], col = [], uv = [];
    const CX = 0.32, CY = -0.23, ANG = -0.26;
    const ca = Math.cos(ANG), sa = Math.sin(ANG);
    const tile = data.handTile;
    const tcol = tile % data.atlasTileW, trow = Math.floor(tile / data.atlasTileW);
    // v0~v1 选择贴图子区间: 上半(0~0.5)=肤色手臂, 下半(0.5~1)=深紫袖
    const addBox = (x0, y0, z0, x1, y1, z1) => {
      const v0 = 0, v1 = 1;   // 整张主人贴图铺满整只手
      for (let f = 0; f < 6; f++) {
        const n = FACE_N[f], quad = FACE_QUAD[f], seq = [0, 1, 2, 0, 2, 3];
        const m = KIND_MULT[FACE_KIND[f]];
        const g = Math.round(255 * m);   // 灰度顶点色只做面明暗, 颜色由贴图决定
        for (let k = 0; k < 6; k++) {
          const c = quad[seq[k]];
          const bx = x0 + c[0]*(x1-x0), by = y0 + c[1]*(y1-y0);
          pos.push(CX + (bx-CX)*ca - (by-CY)*sa,
                   CY + (bx-CX)*sa + (by-CY)*ca,
                   z0 + c[2]*(z1-z0));
          col.push(g, g, g, 255);
          let pu, pv;
          if (f === 0 || f === 1) { pu = c[0]; pv = c[2]; }
          else { pu = (n[0] !== 0) ? c[2] : c[0]; pv = 1 - c[1]; }
          uv.push((tcol*16 + 0.125 + pu*15.75)/(data.atlasTileW*16),
                  (trow*16 + 0.125 + (v0 + pv*(v1-v0))*15.75)/atlasImg.height);
        }
      }
    };
    // 袖口 (贴图下半) + 前臂/指节 (贴图上半)
    addBox(0.26, -0.34, -0.62, 0.38, -0.30, -0.50, 0.5, 1.0);
    addBox(0.26, -0.30, -0.62, 0.38, -0.26, -0.50, 0.5, 1.0);
    addBox(0.26, -0.26, -0.62, 0.38, -0.21, -0.50, 0.0, 0.5);
    addBox(0.26, -0.21, -0.62, 0.38, -0.16, -0.50, 0.0, 0.5);
    addBox(0.26, -0.16, -0.62, 0.38, -0.12, -0.50, 0.0, 0.5);
    addBox(0.28, -0.22, -0.498, 0.31, -0.19, -0.497, 0.0, 0.5);
    addBox(0.33, -0.17, -0.498, 0.36, -0.14, -0.497, 0.0, 0.5);
    addBox(0.30, -0.12, -0.60, 0.36, -0.10, -0.52, 0.0, 0.5);
    const mesh = new api.Mesh("hyt_hand");
    api.meshes.set("hyt_hand", mesh);
    api.uploadBuffer(mesh, "position", new Float32Array(pos), 3, 0);
    api.uploadBuffer(mesh, "colors", new Uint8Array(col), 4, 0);
    api.uploadBuffer(mesh, "texCoords", new Float32Array(uv), 2, 0);
    attachTexture(mesh);              // 复用大厅图集 (内含 hand_skin tile)
    mesh.myData.blending = "overwrite color (fastest for opaque)";
    mesh.update();
    handMesh = mesh;
  }
  function drawHandMesh() {
    if (!api || !vm) return;
    const { get } = stageVarIO();
    if (get("state") !== 0 || get("hideHUD") !== 0) return;
    if (!handMesh) buildHand();
    if (handMesh) {
      const draw = vm.runtime._primitives["xeltallivSimple3D_drawMesh"];
      if (draw) draw({ NAME: "hyt_hand" }, { target: vm.runtime.getTargetForStage() });
    }
  }

  // 舞台全局变量的读写工具 (collide / raycast 共用)
  function stageVarIO() {
    const vars = vm.runtime.getTargetForStage().variables;
    const find = (name) => {
      for (const k in vars) {
        const v = vars[k];
        if (v.name === name && v.type === "") return v;
      }
      return null;
    };
    return {
      get: (n) => { const v = find(n); return v ? +v.value : 0; },
      put: (n, val) => { const v = find(n); if (v) v.value = val; },
    };
  }

  // 方块硬度 (Minecraft Wiki, 徒手破坏秒数 = 硬度 x 5)
  function hardnessOf(pi) {
    if (!pi || !data) return 0.2;
    const n = data.pal[pi - 1].name;
    if (/bedrock|barrier|command_block|structure_block/.test(n)) return -1;
    if (n.indexOf("bed_") === 0 || n === "bed") return 0.2;   // 起床战争床: MC 原版硬度 0.2 (徒手 1 秒)
    if (/glass|pane|glowstone|sea_lantern|beacon/.test(n)) return 0.3;
    if (/leaves|grass|flower|vine|sapling|mushroom|tall_/.test(n)) return 0.2;
    if (/wool|carpet|hay/.test(n)) return 0.8;
    if (/dirt|sand|gravel|clay|farmland|podzol|mycelium|snow/.test(n)) return 0.5;
    if (/planks|log|wood|stairs|slab|fence|gate|door|trapdoor|bookshelf|chest|crafting|ladder/.test(n)) return 2.0;
    if (/ice/.test(n)) return 0.5;
    if (/quartz|purpur|end_stone|nether/.test(n)) return 0.8;
    return 1.5;   // 石质/矿物默认
  }

  function pal_idx0(id, meta) {
    for (let i = 0; i < data.pal.length; i++) {
      const e = data.pal[i];
      if (e.id === id && e.meta === meta) return i;
    }
    return 0;
  }
  function rebuildIf(cx, cz) {
    for (const key of [...built.keys()]) {
      const [a, b, sg] = key.split(",").map(Number);
      if (a === cx && b === cz) buildPartition(cx, cz, sg);
    }
  }

  function syncList() {
    try {
      const stage = vm.runtime.getTargetForStage();
      for (const k in stage.variables) {
        const v = stage.variables[k];
        if (v.name === "lobbyMeshes" && v.type === "list") {
          v.value.length = 0;
          for (const b of built.values()) {
            v.value.push(b.o);
            if (b.c) v.value.push(b.c);
            if (b.w) v.value.push(b.w);
          }
          return;
        }
      }
    } catch (e) {}
  }

  // ---------------- bin 解析 ----------------
  function parseBin(view) {
    let off = 0;
    const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
    if (magic !== "HYT1" && magic !== "HYT2") throw new Error("bad magic " + magic);
    off = 4 + 2;
    const minX = view.getInt16(off, true), minY = view.getInt16(off+2, true), minZ = view.getInt16(off+4, true);
    const W = view.getInt16(off+6, true), H = view.getInt16(off+8, true), D = view.getInt16(off+10, true);
    off += 12;
    const palLen = view.getUint32(off, true); off += 4;
    const palBytes = new Uint8Array(view.buffer, off, palLen);
    const obj = JSON.parse(new TextDecoder().decode(palBytes));
    const meta = obj.meta;
    off += palLen;
    const pngLen = view.getUint32(off, true); off += 4;
    const pngBuf = view.buffer.slice(off, off + pngLen); off += pngLen;
    let grid;
    if (magic === "HYT2") {
      // RLE 游程展开: runCount(u32) 后每个游程 = value(u16)+count(u32)。
      // 展开进 dense Uint16Array, 碰撞/射线/邻面判定/建网格全部 O(1)。
      const runs = view.getUint32(off, true); off += 4;
      grid = new Uint16Array(W * H * D);
      let p = 0;
      for (let i = 0; i < runs; i++) {
        const v = view.getUint16(off, true), c = view.getUint32(off + 2, true); off += 6;
        if (v) grid.fill(v, p, p + c);   // value=0 是空气, 数组本来就是 0, 跳过
        p += c;
      }
    } else {
      grid = new Uint16Array(view.buffer.slice(off));   // 旧版 HYT1 兼容
    }
    data = { minX, minY, minZ, W, H, D, pal: obj.palette,
             tiles: meta.tiles, atlasTileW: meta.atlasTileW,
             crackTile0: meta.crackTile0, handTile: meta.handTile,
             spawn: meta.spawn, grid, pngBuf };
    data.beds = null;   // [lobby-only] 大厅版不需要床
    console.log("HYT lobby loaded:", W + "x" + H + "x" + D, "pal", data.pal.length, magic);
  }

  function pngToB64(u8) {
    let s = "", CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH)
      s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }

  // 每张地图有自己的图集 (tile 布局随 palette 不同), 换图后必须重新上传纹理
  function startAtlas() {
    atlasImg = null; texReady = false;
    const img = new Image();
    img.onload = () => {
      atlasImg = img; tryUploadTexture();
      enqueueSpawn();   // 纹理就绪: 立刻入队出生点周围分区, 由 drawAll 逐帧建成
    };
    img.src = "data:image/png;base64," + pngToB64(new Uint8Array(data.pngBuf));
  }

  // 切换地图: 清空分区/实体/覆盖块, 重新解析、建图集、布实体、传送到出生点
  function switchMap(name, buf) {
    mapName = name;
    window.__hytMap = name;   // 调试/验证钩子
    for (const key of [...built.keys()]) destroyPartition(key);
    if (crackMesh) { crackMesh.destroy(); if (api) api.meshes.delete("hyt_crack"); crackMesh = null; }
    if (entBodyMesh) { entBodyMesh.destroy(); if (api) api.meshes.delete("hyt_entities_body"); entBodyMesh = null; }
    if (entNameMesh) { entNameMesh.destroy(); if (api) api.meshes.delete("hyt_entities_name"); entNameMesh = null; }
    entities.length = 0; walkable.length = 0; entReady = false;
    nameDirty = true;
    if (override) override.clear();
    for (const tid of restoreTimers.values()) clearTimeout(tid);   // 换图: 取消待复原
    restoreTimers.clear();
    pendingParts.length = 0; pendingSet.clear(); boxCache.clear();   // 换图: 清空队列与形状缓存
    parseBin(new DataView(buf));
    startAtlas();
    initEntities();
    const io = stageVarIO();
    let spawn = data.spawn;
    io.put("px", spawn.x); io.put("py", spawn.y); io.put("pz", spawn.z);
    io.put("yaw", spawn.yaw || 0);
    io.put("pitch", 0);
    io.put("vy", 0); io.put("vx", 0); io.put("vz", 0); io.put("launch", 0);
    // 场景标记: GUI 精灵据此切换 (0=主城 1=起床大厅 2=等待大厅 3=对局)
    const scene = 0;   // [lobby-only] 恒为大厅
    io.put("scene", scene);
    // 动态 GUI: 同步大厅状态
    syncGui({ scene: 0, mode: "", map: name, mapTitle: "花雨庭大厅",
              team: null, teamIdx: -1, gameStart: 0, remain: 3600,
              wait: { on: false, count: 0, need: 0, startAt: 0, mode: "" } });
    // 立刻建好出生点周围的分区 (不用等下一次跨分区事件)
    const scx = Math.floor(spawn.x / PART), scz = Math.floor(spawn.z / PART);
    const segPy0 = Math.floor((spawn.y - data.minY) / SEG_H);
    buildPartition(scx, scz, segPy0);   // 先建脚下这一段, 立即出画面; 其余由分帧队列补齐
    syncList();
  }

  function tryUploadTexture() {
    if (!api || !atlasImg) return;
    texReady = true;
    for (const b of built.values()) {
      for (const n of [b.o, b.c, b.w]) {
        const m = n && api.meshes.get(n);
        if (m) { attachTexture(m); m.update(); }
      }
    }
  }

  // Simple3D 就绪后取逃生通道 API (hytLobby 在 simple3D 之后加载)
  const tryHook = () => {
    vm = Scratch.vm || window.vm;
    const rt = vm && vm.runtime;
    const pa = rt && rt.ext_xeltallivSimple3Dapi;
    if (pa && pa.i_will_not_ask_for_help_when_these_break) {
      api = pa.i_will_not_ask_for_help_when_these_break();
      return true;
    }
    return false;
  };
  if (!tryHook()) {
    const iv = setInterval(() => { if (tryHook()) clearInterval(iv); }, 200);
    setTimeout(() => clearInterval(iv), 30000);
  }

  // 主人要求: 在线人数每 10 秒随机变化一次
  //  - 右侧信息面板「在线 N人」: 随机切到「经典触控」精灵的 10 个造型变体之一
  //  - NPC 名牌「在线玩家: N」: 标脏, 下一帧由 rollOnlineNames() 重建纹理
  setInterval(() => {
    try {
      const rt = vm && vm.runtime;
      const t = rt && rt.targets.find(t =>
        (t.sprite && t.sprite.name === "经典触控") ||
        (t.getName && t.getName() === "经典触控"));
      if (t && t.getCostumes) {
        const n = t.getCostumes().length;
        if (n > 1) t.setCostume((Math.random() * n) | 0);
      }
    } catch (e) {}
    onlineDirty = true;
  }, 10000);

  // GUI 自驱动循环 (不依赖 drawAll, 保证 overlay 一定刷新)
  if (typeof window !== "undefined" && typeof requestAnimationFrame === "function") {
    const guiLoop = function () { try { drawGuiOverlay(); } catch (e) {} requestAnimationFrame(guiLoop); };
    requestAnimationFrame(guiLoop);
    window.__hytGuiDraw = drawGuiOverlay;  // 兼容旧引用
  }

  window.__hytExtInst = new HytLobby();
  
  Scratch.extensions.register(window.__hytExtInst); // [recorder-tool]
  console.log("HYT Lobby LOBBY-ONLY build (bedwars stripped)");  // 版本标记: 确认加载的是新扩展

  setInterval(earlyBeat, 1000);   // 心跳: 气泡数字每秒+1 = 扩展完整活着
  earlyPut("扩展状态", "OK 0");

  } catch (fatal) {
    // 顶层崩溃 (例如沙箱里 window/document 不存在): 把死因写到屏幕气泡
    earlyPut("扩展状态", "错误: " + String(fatal && fatal.message || fatal).slice(0, 60));
    try { console.error("HYT Lobby fatal:", fatal); } catch (e) {}
  }
})(Scratch);
