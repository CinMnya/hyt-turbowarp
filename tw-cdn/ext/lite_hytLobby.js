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
  const BW_QUOTA = { "4队4人": 4, "8队单人": 8, "8队双人": 16, "枪械起床": 8, "练习场": 1 };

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
  // ===== [only-4-maps] 只保留 4 张有官方点位的地图; 其余隐藏 =====
  const ONLY_MAPS = ["g1", "g7", "g13", "g16"];   // 中世纪遗迹/忆江南/水晶之庭/生命之源
  const ONLY_MODE = "4队4人";
  function filterMeta(meta) {
    if (!meta) return meta;
    const modes = {};
    // 只留一个模式, 里面只有 4 张图 (等待大厅随机进图只会从这 4 张取)
    modes[ONLY_MODE] = (meta.modes && meta.modes[ONLY_MODE] || []).filter(m => ONLY_MAPS.indexOf(m) >= 0);
    const titles = {};
    for (const k of ONLY_MAPS) if (meta.titles && meta.titles[k]) titles[k] = meta.titles[k];
    return { modes, titles, quota: meta.quota };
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
  const TEAM4 = [
    { key: "red",    name: "红队", hex: "#e33",    ink: "#ff6b6b" },
    { key: "blue",   name: "蓝队", hex: "#3a7bff", ink: "#6aa2ff" },
    { key: "green",  name: "绿队", hex: "#3fbf4a", ink: "#5fe06a" },
    { key: "yellow", name: "黄队", hex: "#f2c62b", ink: "#ffe14b" },
  ];
  const TEAM8 = [
    { key: "cyan",   name: "青队", hex: "#25c7c7", ink: "#4fe7e7" },
    { key: "yellow", name: "黄队", hex: "#f2c62b", ink: "#ffe14b" },
    { key: "orange", name: "橙队", hex: "#ef8b25", ink: "#ffab4d" },
    { key: "red",    name: "红队", hex: "#e33",    ink: "#ff6b6b" },
    { key: "blue",   name: "蓝队", hex: "#3a7bff", ink: "#6aa2ff" },
    { key: "purple", name: "紫队", hex: "#b15be0", ink: "#cf85f5" },
    { key: "white",  name: "白队", hex: "#e6e6e6", ink: "#ffffff" },
    { key: "green",  name: "绿队", hex: "#3fbf4a", ink: "#5fe06a" },
  ];

  // 玩家名字典 (暂停/等待玩家列表从此处按人数取)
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
  function bedIcon(x, y, color, alive) {
    ctx.save();
    ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(0,0,0,0.9)";
    if (alive) {
      ctx.fillStyle = "#8a5a30"; ctx.fillRect(x - 9, y - 4, 18, 9); ctx.strokeRect(x - 9, y - 4, 18, 9);
      ctx.fillStyle = color; ctx.fillRect(x - 7, y - 2, 14, 5);
      ctx.fillStyle = "#eee"; ctx.fillRect(x - 9, y - 6, 7, 4); ctx.strokeRect(x - 9, y - 6, 7, 4);
    } else {
      ctx.fillStyle = "#555"; ctx.fillRect(x - 9, y - 4, 18, 9); ctx.strokeRect(x - 9, y - 4, 18, 9);
      ctx.strokeStyle = "#e33"; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x - 8, y - 6); ctx.lineTo(x + 8, y + 6);
      ctx.moveTo(x + 8, y - 6); ctx.lineTo(x - 8, y + 6); ctx.stroke();
    }
    ctx.restore();
  }
  function teamsFor(st) {
    const is4 = /4队4人/.test(st.mode || "");
    return { list: is4 ? TEAM4 : TEAM8, is4 };
  }

  // ===== 村民商店: 分类 / 物品表 / 标准起床战争价格 =====
  // cur: i=铁锭 g=金锭 e=绿宝石 d=钻石(升级用, 由金/绿随时间折算, 简化为直接累计)
  const SHOP_TABS = ["方块", "武器", "护甲", "工具", "消耗", "升级"];
  const SHOP_ITEMS = [
    // 方块
    [ {n:"羊毛 x16", cur:"i", p:4, give:"wool", qty:16},
      {n:"硬化黏土 x16", cur:"i", p:12, give:"clay", qty:16},
      {n:"木板 x16", cur:"g", p:4, give:"plank", qty:16},
      {n:"防爆玻璃 x4", cur:"i", p:12, give:"glass", qty:4},
      {n:"末地石 x12", cur:"i", p:24, give:"endstone", qty:12},
      {n:"梯子 x8", cur:"i", p:4, give:"ladder", qty:8},
      {n:"黑曜石 x4", cur:"e", p:4, give:"obsidian", qty:4} ],
    // 武器
    [ {n:"石剑", cur:"i", p:10, give:"sword_stone", qty:1},
      {n:"铁剑", cur:"g", p:7, give:"sword_iron", qty:1},
      {n:"钻石剑", cur:"e", p:4, give:"sword_diamond", qty:1},
      {n:"击退棒", cur:"g", p:5, give:"knockback", qty:1},
      {n:"弓", cur:"g", p:12, give:"bow", qty:1},
      {n:"箭 x8", cur:"g", p:2, give:"arrow", qty:8} ],
    // 护甲
    [ {n:"锁链甲", cur:"i", p:24, give:"armor_chain", qty:1},
      {n:"铁甲", cur:"g", p:12, give:"armor_iron", qty:1},
      {n:"钻石甲", cur:"e", p:6, give:"armor_diamond", qty:1} ],
    // 工具
    [ {n:"剪刀", cur:"i", p:20, give:"shears", qty:1},
      {n:"石镐", cur:"i", p:10, give:"pick_stone", qty:1},
      {n:"铁镐", cur:"g", p:8, give:"pick_iron", qty:1},
      {n:"钻石镐", cur:"g", p:12, give:"pick_diamond", qty:1},
      {n:"钻石斧", cur:"g", p:12, give:"axe_diamond", qty:1} ],
    // 消耗
    [ {n:"金苹果", cur:"g", p:3, give:"apple", qty:1},
      {n:"速度II药水", cur:"e", p:1, give:"speed", qty:1},
      {n:"跳跃V药水", cur:"e", p:1, give:"jump", qty:1},
      {n:"隐身药水", cur:"e", p:2, give:"invis", qty:1},
      {n:"末影珍珠", cur:"e", p:4, give:"pearl", qty:1},
      {n:"火球", cur:"i", p:40, give:"fireball", qty:1},
      {n:"TNT", cur:"g", p:5, give:"tnt", qty:1},
      {n:"水桶", cur:"e", p:1, give:"water", qty:1} ],
    // 升级
    [ {n:"锋利 I", cur:"d", p:4, give:"sharp", qty:1},
      {n:"保护 I", cur:"d", p:5, give:"prot", qty:1},
      {n:"急速 I", cur:"d", p:4, give:"haste", qty:1} ],
  ];
  const CUR_COLOR = { i:"#d8dade", g:"#ffe066", e:"#3ff08a", d:"#8fe6ff" };
  const CUR_NAME  = { i:"铁", g:"金", e:"绿宝石", d:"钻石" };
  const CUR_KEY   = { i:"iron", g:"gold", e:"emerald", d:"diamond" };  // 货币缩写 -> 钱包字段

  // ===== 基岩版背包: 物品元数据 (显示名 + 像素图标类型) =====
  // kind: ingot 锭 / gem 宝石 / block 方块 / sword 剑 / bow 弓 / armor 护甲 /
  //       tool 工具 / potion 药水 / food 食物 / orb 球 / book 附魔书 / misc
  const ITEM_META = {
    iron:{n:"铁锭",kind:"ingot",c:"#e8eaed"}, gold:{n:"金锭",kind:"ingot",c:"#ffd23f"},
    emerald:{n:"绿宝石",kind:"gem",c:"#3fe08a"}, diamond:{n:"钻石",kind:"gem",c:"#5fe3ff"},
    wool:{n:"羊毛",kind:"block",c:"#f2f2f2"}, clay:{n:"硬化黏土",kind:"block",c:"#8a8fa0"},
    plank:{n:"木板",kind:"block",c:"#b98a52"}, glass:{n:"防爆玻璃",kind:"block",c:"#cfeaf5"},
    endstone:{n:"末地石",kind:"block",c:"#e6e2b8"}, ladder:{n:"梯子",kind:"misc",c:"#b98a52"},
    obsidian:{n:"黑曜石",kind:"block",c:"#2b2440"},
    sword_stone:{n:"石剑",kind:"sword",c:"#9a9a9a"}, sword_iron:{n:"铁剑",kind:"sword",c:"#e8eaed"},
    sword_diamond:{n:"钻石剑",kind:"sword",c:"#5fe3ff"}, knockback:{n:"击退棒",kind:"sword",c:"#c96b3a"},
    bow:{n:"弓",kind:"bow",c:"#b98a52"}, arrow:{n:"箭",kind:"arrow",c:"#c9c9c9"},
    armor_chain:{n:"锁链甲",kind:"armor",c:"#8f959e"}, armor_iron:{n:"铁甲",kind:"armor",c:"#e8eaed"},
    armor_diamond:{n:"钻石甲",kind:"armor",c:"#5fe3ff"},
    shears:{n:"剪刀",kind:"tool",c:"#d8dade"}, pick_stone:{n:"石镐",kind:"tool",c:"#9a9a9a"},
    pick_iron:{n:"铁镐",kind:"tool",c:"#e8eaed"}, pick_diamond:{n:"钻石镐",kind:"tool",c:"#5fe3ff"},
    axe_diamond:{n:"钻石斧",kind:"tool",c:"#5fe3ff"},
    apple:{n:"金苹果",kind:"food",c:"#ffd23f"}, speed:{n:"速度II",kind:"potion",c:"#6ec8ff"},
    jump:{n:"跳跃V",kind:"potion",c:"#7ee06a"}, invis:{n:"隐身",kind:"potion",c:"#b9b9d8"},
    pearl:{n:"末影珍珠",kind:"orb",c:"#a86fd6"}, fireball:{n:"火球",kind:"orb",c:"#ff7a3a"},
    tnt:{n:"TNT",kind:"block",c:"#d63a3a"}, water:{n:"水桶",kind:"misc",c:"#5aa7e8"},
    sharp:{n:"锋利I",kind:"book",c:"#7a5cc4"}, prot:{n:"保护I",kind:"book",c:"#5c8ac4"},
    haste:{n:"急速I",kind:"book",c:"#c4a85c"},
  };
  function metaOf(id) { return ITEM_META[id] || { n: id || "", kind: "misc", c: "#c9c9c9" }; }
  // 手绘 id -> 1.18 原版图集 id (都用真实原版贴图, 不再画几何图形)
  const MC_ID = {
    iron:"iron_ingot", gold:"gold_ingot", emerald:"emerald", diamond:"diamond",
    wool:"white_wool", clay:"light_gray_terracotta", plank:"oak_planks", glass:"glass",
    endstone:"end_stone", ladder:"ladder", obsidian:"obsidian",
    sword_stone:"stone_sword", sword_iron:"iron_sword", sword_diamond:"diamond_sword", knockback:"stick",
    bow:"bow", arrow:"arrow", armor_chain:"chainmail_chestplate", armor_iron:"iron_chestplate", armor_diamond:"diamond_chestplate",
    shears:"shears", pick_stone:"stone_pickaxe", pick_iron:"iron_pickaxe", pick_diamond:"diamond_pickaxe", axe_diamond:"diamond_axe",
    apple:"golden_apple", speed:"potion", jump:"potion", invis:"potion",
    pearl:"ender_pearl", fireball:"fire_charge", tnt:"tnt", water:"water_bucket",
    sharp:"enchanted_book", prot:"enchanted_book", haste:"enchanted_book",
  };
  function mcIdOf(id) {
    const mapped = MC_ID[id] || id;
    return HYT_ITEM_ATLAS_META[mapped] ? mapped : null;
  }

  // 把钱包货币 + inventory 物品排成 36 格 (前9=快捷栏, 后27=主存储), 基岩版 9+27 结构
  function invSlots() {
    const g = (typeof window !== "undefined" && window.__hytGui) || {};
    const items = [];
    // 4v4 模式没有绿宝石 (主人要求); 8队模式保留
    const is4v4 = (g.mode === "4队4人");
    const curOrder = [["iron","铁锭"],["gold","金锭"]];
    if (!is4v4) curOrder.push(["emerald","绿宝石"]);
    curOrder.push(["diamond","钻石"]);
    for (const c of curOrder) { const q = (g.wallet && g.wallet[c[0]]) | 0; if (q > 0) items.push({ id: c[0], qty: q }); }
    const inv = g.inventory || {};
    for (const id in inv) { const q = inv[id] | 0; if (q > 0) items.push({ id: id, qty: q }); }
    const slots = [];
    for (let i = 0; i < 36; i++) slots.push(i < items.length ? items[i] : null);
    return slots;
  }

  // [inv-drag] 从库存扣除指定物品 (钱包货币优先, 其次 inventory)
  function takeFromSlot(id, qty) {
    const g = (typeof window !== "undefined" && window.__hytGui) || {};
    let left = qty | 0;
    if (g.wallet && g.wallet[id]) {
      const take = Math.min(left, g.wallet[id] | 0);
      g.wallet[id] = (g.wallet[id] | 0) - take; left -= take;
    }
    if (left > 0 && g.inventory && g.inventory[id]) {
      const take = Math.min(left, g.inventory[id] | 0);
      g.inventory[id] = (g.inventory[id] | 0) - take; left -= take;
      if (g.inventory[id] <= 0) delete g.inventory[id];
    }
  }
  function addToSlot(id, qty) {
    const g = (typeof window !== "undefined" && window.__hytGui) || {};
    if (!g.inventory) g.inventory = {};
    g.inventory[id] = ((g.inventory[id] | 0) + (qty | 0));
  }

  // 在 (x,y) 画一个物品图标, 左上角对齐, size 建议 22~28
  // 优先用 1.18 原版图集贴图; 图集未就绪/缺 id 时才回退手绘几何图形
  function itemIcon(id, x, y, size) {
    const mid = mcIdOf(id);
    if (mid && hytAtlasReady && hytAtlasImg) {
      if (hytDrawItemIcon(ctx, mid, x, y, size)) return;
    }
    const m = metaOf(id), k = m.kind, c = m.c, u = size / 16;
    const px = (a, b, w, h, col) => { ctx.fillStyle = col; ctx.fillRect(x + a * u, y + b * u, w * u, h * u); };
    const shade = (col, f) => { // 简单明暗
      const n = parseInt(col.slice(1), 16), r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
      const q = v => Math.max(0, Math.min(255, Math.round(v * f)));
      return "rgb(" + q(r) + "," + q(g) + "," + q(b) + ")";
    };
    ctx.save();
    if (k === "ingot") {            // 锭: 梯形
      px(3,8,10,6,c); px(4,6,8,3,shade(c,1.15)); px(5,5,6,2,shade(c,1.25));
      px(3,13,10,1,shade(c,0.7));
    } else if (k === "gem") {       // 宝石: 菱形
      px(7,2,3,2,c); px(5,4,7,3,c); px(3,7,11,4,c); px(5,11,7,2,shade(c,0.85)); px(7,13,3,1,shade(c,0.7));
      px(6,5,2,2,shade(c,1.3)); px(4,8,2,2,shade(c,1.2));
    } else if (k === "block") {     // 方块: 等距立方体
      px(3,5,10,8,shade(c,0.82)); px(3,3,10,3,shade(c,1.12)); px(2,4,12,2,shade(c,1.0));
      px(4,4,8,2,shade(c,1.22)); px(3,11,10,2,shade(c,0.62));
    } else if (k === "sword") {     // 剑: 斜刃
      px(10,2,2,8,c); px(9,3,1,7,shade(c,1.2)); px(10,10,2,2,"#8a6a3a");
      px(6,10,4,2,"#c9a24a"); px(5,12,2,2,"#7a5a2a"); px(4,13,2,2,"#5a4020");
    } else if (k === "bow") {       // 弓
      px(9,2,2,3,"#8a6a3a"); px(7,4,2,3,"#a07e46"); px(6,7,2,4,"#a07e46"); px(7,11,2,3,"#8a6a3a");
      px(10,2,1,12,"#e8e8e8"); px(4,7,7,1,"#d8d8d8");
    } else if (k === "arrow") {     // 箭
      px(7,2,2,4,"#d8d8d8"); px(6,4,4,2,"#d8d8d8"); px(7,6,2,8,"#b98a52"); px(6,13,4,1,"#c9c9c9");
    } else if (k === "armor") {     // 胸甲
      px(5,3,6,2,c); px(3,4,3,3,c); px(10,4,3,3,c); px(4,6,8,6,c);
      px(5,12,2,2,shade(c,0.8)); px(9,12,2,2,shade(c,0.8)); px(6,4,4,2,shade(c,1.2));
    } else if (k === "tool") {      // 镐/斧
      px(3,3,10,2,c); px(4,2,2,2,shade(c,1.2)); px(10,2,2,2,shade(c,1.2));
      px(7,5,2,9,"#8a6a3a"); px(6,13,4,1,"#6a4a2a");
    } else if (k === "potion") {    // 药水
      px(7,2,2,3,"#d8d8d8"); px(6,5,4,2,"#c9c9c9"); px(5,7,6,7,c); px(6,9,4,4,shade(c,1.2));
      px(6,14,4,1,"#9a9a9a");
    } else if (k === "food") {      // 金苹果
      px(5,5,6,7,c); px(6,4,4,1,shade(c,0.9)); px(6,3,1,2,"#5a7a3a"); px(7,2,2,2,"#6a8a3a");
      px(6,7,2,2,shade(c,1.3));
    } else if (k === "orb") {       // 球
      px(6,4,4,2,c); px(4,6,8,5,c); px(5,11,6,2,shade(c,0.85)); px(6,5,2,2,shade(c,1.35));
    } else if (k === "book") {      // 附魔书
      px(3,4,10,9,c); px(4,3,8,2,shade(c,1.15)); px(5,5,6,6,"#f0e8d0"); px(6,6,4,1,c); px(6,8,4,1,c);
    } else if (k === "misc" && id === "ladder") {
      px(4,2,2,13,"#b98a52"); px(10,2,2,13,"#b98a52"); px(4,4,8,1,"#d8b078"); px(4,9,8,1,"#d8b078");
    } else if (k === "misc" && id === "water") {
      px(4,6,8,7,"#9aa0a6"); px(5,8,6,4,"#5aa7e8"); px(7,3,2,3,"#9aa0a6"); px(4,13,8,1,"#6a6f74");
    } else {                        // 默认方块
      px(4,4,8,8,c); px(5,5,6,2,shade(c,1.2)); px(4,11,8,1,shade(c,0.7));
    }
    ctx.restore();
  }

  // 资源随时间增长: 铁 1/2s, 金 1/10s, 绿宝石 1/30s, 钻石 1/60s
  let resAcc = 0;
  function tickResources(dt) {
    if (typeof window === "undefined") return;
    const g = window.__hytGui;
    if ((g.scene | 0) !== 3 || !g.wallet) return;
    resAcc += dt;
    while (resAcc >= 2)   { resAcc -= 2;  g.wallet.iron++; }
    // 金/绿/钻用独立计数 (基于游戏开始时间, 换图重来)
    const sec = g.gameStart ? (Date.now() - g.gameStart) / 1000 : 0;
    g.wallet.gold = Math.floor(sec / 10);
    g.wallet.emerald = (g.mode === "4队4人") ? 0 : Math.floor(sec / 30);  // 4v4 不刷绿宝石
    g.wallet.diamond = Math.floor(sec / 60);
  }
  function openShop() {
    if (typeof window === "undefined") return;
    initGuiBridge();
    window.__hytGui.shop.open = true;
    window.__hytGui.shop.tab = 0;
    window.__hytGui.shop.hover = -1;
    try { if (document.pointerLockElement) document.exitPointerLock(); } catch (e) {}
  }
  function closeShop() {
    if (typeof window === "undefined") return;
    window.__hytGui.shop.open = false;
    window.__hytGui.shop.hover = -1;
  }
  function buyItem(tab, idx) {
    if (typeof window === "undefined") return false;
    const g = window.__hytGui;
    const it = SHOP_ITEMS[tab] && SHOP_ITEMS[tab][idx];
    if (!it) return false;
    const w = g.wallet;
    const key = CUR_KEY[it.cur];
    const have = w[key] != null ? w[key] : 0;
    if (have < it.p) return false;
    w[key] -= it.p;
    g.inventory[it.give] = (g.inventory[it.give] || 0) + it.qty;
    return true;
  }
  // 商店点击命中: sx/sy 为 0..1 画布坐标, 返回 true=消费这次点击
  function shopClick(sx, sy) {
    if (typeof window === "undefined") return false;
    const g = window.__hytGui;
    if (!g || !g.shop || !g.shop.open) return false;
    const x = sx * VW, y = sy * VH;
    // 关闭按钮
    if (x > 470 && x < 508 && y > 26 && y < 54) { closeShop(); return true; }
    // 分类标签
    const tabX0 = 40, tabW = 92;
    for (let t = 0; t < SHOP_TABS.length; t++) {
      const tx = tabX0 + t * tabW;
      if (x >= tx && x < tx + tabW && y >= 54 && y < 82) {
        g.shop.tab = t; g.shop.hover = -1; return true;
      }
    }
    // 物品格子: 3 列 x 3 行
    const items = SHOP_ITEMS[g.shop.tab] || [];
    const gx0 = 48, gy0 = 92, cw = 182, ch = 62;
    for (let i = 0; i < items.length; i++) {
      const col = i % 3, row = (i / 3) | 0;
      const bx = gx0 + col * cw, by = gy0 + row * ch;
      if (x >= bx && x < bx + cw - 6 && y >= by && y < by + ch - 6) {
        buyItem(g.shop.tab, i); return true;
      }
    }
    return true;   // 商店打开时, 空白处点击也算消费 (不穿透放方块)
  }

  // HH:MM:SS (对局倒计时 1:00:00)
  function fmtClock(sec) {
    sec = Math.max(0, sec | 0);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h + ":" + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  }

  // 统一房间花名册: 玩家列表 / 队伍人数 / 记分板 全部从这里取, 保证数字一致
  // 等待时 total = 当前人数(count); 对局时 total = 满员人数(need)
  function rosterOf(st) {
    const list = teamsFor(st).list;
    const nTeam = list.length;
    const per = nTeam === 4 ? 4 : 2;
    const isWait = (st.scene | 0) === 2;
    // 对局满员数按模式定: 4队4人=16, 8队双人=16, 其余=8 (不能用 wait.need, 切图时被重置)
    const fullTeam = nTeam === 4 ? 16 : (/双人/.test(st.mode || "") ? 16 : 8);
    const cnt = isWait ? Math.max(1, (st.wait && st.wait.count) | 0) : fullTeam;
    const total = Math.min(cnt, nTeam * per);
    const names = orderedNames();
    const teams = list.map(function (tm) { return { name: tm.name, hex: tm.hex, ink: tm.ink, players: [] }; });
    for (let k = 0; k < total; k++) teams[k % nTeam].players.push(names[k % names.length]);
    return { teams: teams, total: total, names: names.slice(0, total), nTeam: nTeam, per: per };
  }

  function drawWait(st) {
    const wait = st.wait || {};
    const mode = wait.mode || st.mode || "起床战争";
    const count = Math.max(1, wait.count | 0);
    const need = Math.max(1, wait.need | 0);
    const R = rosterOf(st);
    const teams = R.teams, perTeam = R.per;
    txt("起床战争 · 等待中", VW / 2, 20, 18, "#ffe14b");
    txt("房间: " + mode + "   |   地图随机", VW / 2, 39, 11, "#e8e8e8");
    const px = 168, py = 54, pw = 304, ph = 196;
    ctx.fillStyle = "rgba(8,12,20,0.42)"; ctx.fillRect(px, py, pw, ph);
    txt("队伍分配  (" + count + " / " + need + ")", VW / 2, py + 14, 13, "#7dffb4");
    const cols = R.nTeam === 4 ? 2 : 4;
    const cellW = (pw - 24) / cols;
    const cellH = R.nTeam === 4 ? 78 : 62;
    const myTeam = st.teamIdx | 0;
    teams.forEach(function (tm, i) {
      const c = i % cols, r = (i / cols) | 0;
      const x0 = px + 12 + c * cellW, y0 = py + 30 + r * cellH;
      ctx.fillStyle = tm.hex; ctx.beginPath(); ctx.arc(x0 + 7, y0 + 6, 5, 0, Math.PI * 2); ctx.fill();
      const isMine = i === myTeam;
      txt(tm.name + (isMine ? " · 你" : "") + "  " + tm.players.length + "/" + perTeam,
          x0 + 17, y0 + 6, 11, isMine ? "#ffe14b" : tm.ink, "left");
      // 玩家名 = 统一花名册里该队真实分配的名字 (总数 = count)
      for (let k = 0; k < tm.players.length; k++) {
        txt((k === 0 && isMine ? "★ " : "") + tm.players[k], x0 + 8, y0 + 21 + k * 12, 10,
            k === 0 && isMine ? "#ffe14b" : "#e0e0e0", "left");
      }
    });
    let label = count + " 位玩家正在加入…";
    if (wait.startAt) {
      const left = Math.max(0, Math.ceil((wait.startAt - Date.now()) / 1000));
      label = "游戏将在 " + left + " 秒后开始";
    }
    ctx.fillStyle = "rgba(10,10,14,0.5)"; ctx.fillRect(186, 262, 268, 30);
    txt(label, VW / 2, 277, 13, wait.startAt ? "#ff6b6b" : "#c8c8c8");
  }

  function drawGame(st, hideHud) {
    const myTeam = st.teamIdx | 0;
    const mapTitle = st.mapTitle || "起床战争";
    const mode = st.mode || "起床战争";
    const R = rosterOf(st);
    const n = R.nTeam;
    const sx = 462, sy = 40, sw = 174;
    const rowH = n === 4 ? 27 : 20;
    const sh = 92 + n * rowH + 24;
    ctx.fillStyle = "rgba(10,12,18,0.52)"; ctx.fillRect(sx, sy, sw, sh);
    txt("起床战争", sx + sw / 2, sy + 13, 12, "#ffdc46");
    const remain = st.remain != null ? st.remain : 3600;
    txt("剩余 " + fmtClock(remain), sx + sw / 2, sy + 29, 11, "#7dff9a");
    ctx.strokeStyle = "rgba(150,150,150,0.5)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(sx + 8, sy + 40); ctx.lineTo(sx + sw - 8, sy + 40); ctx.stroke();
    txt("地图: " + mapTitle, sx + 8, sy + 51, 9, "#ddd", "left");
    txt("模式: " + mode, sx + 8, sy + 63, 9, "#ddd", "left");
    ctx.beginPath(); ctx.moveTo(sx + 8, sy + 73); ctx.lineTo(sx + sw - 8, sy + 73); ctx.stroke();
    R.teams.forEach(function (tm, i) {
      const y = sy + 85 + i * rowH;
      const isMine = i === myTeam;
      if (isMine) { ctx.fillStyle = "rgba(255,255,255,0.10)"; ctx.fillRect(sx + 5, y - rowH / 2 + 2, sw - 10, rowH - 2); }
      ctx.fillStyle = tm.hex; ctx.beginPath(); ctx.arc(sx + 16, y, 5, 0, Math.PI * 2); ctx.fill();
      // 对局开局: 所有床都存活 (真实床状态未来从游戏状态读); 不再用假数据随机打叉
      const alive = true;
      bedIcon(sx + 40, y, tm.hex, alive);
      const cnt = tm.players.length;   // 真实人数 = 花名册该队人数; 四队相加 = 满员总数(16)
      txt(String(cnt), sx + 62, y, 11, "#fff", "left");
      txt(tm.name, sx + sw - 10, y, 10, isMine ? "#ffe14b" : tm.ink, "right");
    });
    ctx.beginPath(); ctx.moveTo(sx + 8, sy + 85 + n * rowH); ctx.lineTo(sx + sw - 8, sy + 85 + n * rowH); ctx.stroke();
    const kills = st.kills != null ? st.kills : 0, deaths = st.deaths != null ? st.deaths : 0;
    txt("击杀 " + kills + "  /  死亡 " + deaths, sx + sw / 2, sy + 92 + n * rowH, 9, "#eee");
    // ===== 基岩版 HUD: 生命/饥饿条 + 9 格快捷栏 (居中) =====
    if (!hideHud) drawSurvivalHud(st);
    // [attack] 命中反馈: 准星处红色 X 闪烁 150ms (原版打击感)
    try {
      const lh = window.__hytLastHit;
      if (lh && (performance.now() - lh.at) < 150) {
        ctx.strokeStyle = "rgba(255,60,60,0.95)"; ctx.lineWidth = 3;
        const cx = VW/2, cy = VH/2;
        ctx.beginPath(); ctx.moveTo(cx-8,cy-8); ctx.lineTo(cx+8,cy+8);
        ctx.moveTo(cx+8,cy-8); ctx.lineTo(cx-8,cy+8); ctx.stroke();
      }
    } catch(e){}
  }

  // 物品格子通用绘制 (背包面板与 HUD 共用): 画格子底 + 图标 + 数量
  function slotBox(x, y, sz, item, selected) {
    ctx.fillStyle = selected ? "rgba(255,255,255,0.28)" : "rgba(20,20,24,0.55)";
    ctx.fillRect(x, y, sz, sz);
    ctx.strokeStyle = selected ? "#ffffff" : "rgba(0,0,0,0.85)";
    ctx.lineWidth = selected ? 2.5 : 1.5;
    ctx.strokeRect(x + 0.5, y + 0.5, sz - 1, sz - 1);
    if (item && item.id) {
      itemIcon(item.id, x + sz * 0.06, y + sz * 0.04, sz * 0.88);
      if (item.qty > 1) txt(String(item.qty), x + sz - 2, y + sz - 3, Math.max(9, sz * 0.44), "#fff", "right");
    }
  }

  // 基岩版生存 HUD: 快捷栏(9格)居中 + 上方生命(心)/饥饿(鸡腿)/护甲
  function drawSurvivalHud(st) {
    const slots = invSlots();
    const sz = 26, gap = 2, n = 9;
    const totalW = n * sz + (n - 1) * gap;
    const x0 = Math.round((VW - totalW) / 2), y0 = VH - sz - 4;
    const sel = st.sel | 0;
    for (let i = 0; i < n; i++) slotBox(x0 + i * (sz + gap), y0, sz, slots[i], i === sel);
    // 生命/饥饿条 (快捷栏上方, 基岩版样式)
    const barY = y0 - 20;
    // 心 (红)
    for (let i = 0; i < 10; i++) heartIcon(x0 + i * 10 + 5, barY, i < 10);
    // 饥饿 (鸡腿, 绿黄)
    for (let i = 0; i < 10; i++) foodIcon(x0 + 105 + i * 10 + 5, barY, true);
  }
  function heartIcon(cx, cy, full) {
    ctx.fillStyle = full ? "#e02a2a" : "#333"; ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx - 4, cy - 1); ctx.lineTo(cx - 4, cy - 3); ctx.lineTo(cx - 2, cy - 4);
    ctx.lineTo(cx, cy - 3); ctx.lineTo(cx + 2, cy - 4); ctx.lineTo(cx + 4, cy - 3);
    ctx.lineTo(cx + 4, cy - 1); ctx.lineTo(cx, cy + 4); ctx.closePath(); ctx.fill(); ctx.stroke();
    if (full) { ctx.fillStyle = "#ff7a7a"; ctx.fillRect(cx - 3, cy - 3, 2, 1); }
  }
  function foodIcon(cx, cy, full) {
    ctx.fillStyle = full ? "#c8862a" : "#333"; ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.ellipse(cx, cy + 1, 3.5, 3, 0, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    ctx.fillStyle = full ? "#f0d06a" : "#444"; ctx.fillRect(cx - 1, cy - 4, 2, 3);
  }

  // 村民商店界面 ( Minecraft 箱子风格, 分类 + 3x3 物品格 )
  function drawShop(st) {
    const sh = st.shop || {};
    // 背景遮罩
    ctx.fillStyle = "rgba(0,0,0,0.55)"; ctx.fillRect(0, 0, VW, VH);
    const px = 32, py = 20, pw = 576, ph = 306;
    ctx.fillStyle = "#c6c6c6"; ctx.fillRect(px, py, pw, ph);
    ctx.strokeStyle = "#4a4a4a"; ctx.lineWidth = 4; ctx.strokeRect(px + 2, py + 2, pw - 4, ph - 4);
    ctx.fillStyle = "#8b5a2b"; ctx.fillRect(px + 6, py + 6, pw - 12, 30);
    txt("村民商店", px + pw / 2, py + 21, 16, "#fff");
    // 关闭按钮
    ctx.fillStyle = "#c0392b"; ctx.fillRect(470, 26, 38, 28);
    txt("X", 489, 40, 15, "#fff");
    // 分类标签
    const tabX0 = 40, tabW = 92;
    for (let t = 0; t < SHOP_TABS.length; t++) {
      const tx = tabX0 + t * tabW, active = t === (sh.tab | 0);
      ctx.fillStyle = active ? "#5a8f3c" : "#9a9a9a";
      ctx.fillRect(tx, 54, tabW - 4, 28);
      ctx.strokeStyle = "#3a3a3a"; ctx.lineWidth = 1; ctx.strokeRect(tx, 54, tabW - 4, 28);
      txt(SHOP_TABS[t], tx + (tabW - 4) / 2, 68, 12, "#fff");
    }
    // 物品格
    const items = SHOP_ITEMS[sh.tab | 0] || [];
    const gx0 = 48, gy0 = 92, cw = 182, ch = 62;
    const w = st.wallet || {};
    for (let i = 0; i < items.length; i++) {
      const it = items[i], col = i % 3, row = (i / 3) | 0;
      const bx = gx0 + col * cw, by = gy0 + row * ch;
      const afford = (w[CUR_KEY[it.cur]] || 0) >= it.p;
      ctx.fillStyle = afford ? "#efefef" : "#c0c0c0";
      ctx.fillRect(bx, by, cw - 6, ch - 6);
      ctx.strokeStyle = "#6a6a6a"; ctx.lineWidth = 1; ctx.strokeRect(bx, by, cw - 6, ch - 6);
      // 物品图标 (简易方块)
      ctx.fillStyle = it.cur === "i" ? "#d8dade" : it.cur === "g" ? "#ffe066" :
                      it.cur === "e" ? "#3ff08a" : "#8fe6ff";
      ctx.fillRect(bx + 8, by + 14, 26, 26);
      ctx.strokeStyle = "#333"; ctx.strokeRect(bx + 8, by + 14, 26, 26);
      txt(it.n, bx + 42, by + 19, 12, "#1a1a1a", "left", "rgba(255,255,255,0.9)");
      txt(it.p + " " + CUR_NAME[it.cur], bx + 42, by + 40, 12,
          afford ? CUR_COLOR[it.cur] : "#a33", "left", "rgba(255,255,255,0.9)");
    }
    txt("点击购买  ·  余额: 铁 " + (w.iron|0) + "  金 " + (w.gold|0) +
        "  绿 " + (w.emerald|0) + "  钻 " + (w.diamond|0), VW / 2, 311, 11, "#3a2a12", "center", "rgba(255,255,255,0.8)");
  }

  // ===== MC 1.18 全物品图集 (709 个原版物品/方块, 官方 16x16 贴图) 内嵌备用 =====
  // 只提供数据/绘制接口, 不在背包显示 (背包保持实机截图原样)
  const HYT_ITEM_ATLAS_DATA = "data:image/png;base64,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";
  const HYT_ITEM_ATLAS_META = {"acacia_boat":{"n":"金合欢木船","x":0,"y":0},"acacia_door":{"n":"金合欢木门","x":16,"y":0},"acacia_leaves":{"n":"金合欢树叶","x":32,"y":0},"acacia_log":{"n":"金合欢原木","x":48,"y":0},"acacia_planks":{"n":"金合欢木板","x":64,"y":0},"acacia_sapling":{"n":"金合欢树苗","x":80,"y":0},"acacia_sign":{"n":"金合欢木告示牌","x":96,"y":0},"acacia_trapdoor":{"n":"金合欢木活板门","x":112,"y":0},"activator_rail":{"n":"激活铁轨","x":128,"y":0},"allium":{"n":"绒球葱","x":144,"y":0},"amethyst_block":{"n":"紫水晶块","x":160,"y":0},"amethyst_cluster":{"n":"紫水晶簇","x":176,"y":0},"amethyst_shard":{"n":"紫水晶碎片","x":192,"y":0},"andesite":{"n":"安山岩","x":208,"y":0},"anvil":{"n":"铁砧","x":224,"y":0},"apple":{"n":"苹果","x":240,"y":0},"armor_stand":{"n":"盔甲架","x":256,"y":0},"arrow":{"n":"箭","x":272,"y":0},"attached_melon_stem":{"n":"结果的西瓜茎","x":288,"y":0},"attached_pumpkin_stem":{"n":"结果的南瓜茎","x":304,"y":0},"axolotl_bucket":{"n":"美西螈桶","x":320,"y":0},"azalea_leaves":{"n":"杜鹃树叶","x":336,"y":0},"azure_bluet":{"n":"蓝花美耳草","x":352,"y":0},"baked_potato":{"n":"烤马铃薯","x":368,"y":0},"bamboo":{"n":"竹子","x":384,"y":0},"barrier":{"n":"屏障","x":400,"y":0},"beacon":{"n":"信标","x":416,"y":0},"bedrock":{"n":"基岩","x":432,"y":0},"beef":{"n":"生牛肉","x":448,"y":0},"beetroot":{"n":"甜菜根","x":464,"y":0},"beetroot_seeds":{"n":"甜菜种子","x":480,"y":0},"beetroot_soup":{"n":"甜菜汤","x":496,"y":0},"bell":{"n":"钟","x":0,"y":16},"big_dripleaf_stem":{"n":"大型垂滴叶茎","x":16,"y":16},"birch_boat":{"n":"白桦木船","x":32,"y":16},"birch_door":{"n":"白桦木门","x":48,"y":16},"birch_leaves":{"n":"白桦树叶","x":64,"y":16},"birch_log":{"n":"白桦原木","x":80,"y":16},"birch_planks":{"n":"白桦木板","x":96,"y":16},"birch_sapling":{"n":"白桦树苗","x":112,"y":16},"birch_sign":{"n":"白桦木告示牌","x":128,"y":16},"birch_trapdoor":{"n":"白桦木活板门","x":144,"y":16},"black_candle":{"n":"黑色蜡烛","x":160,"y":16},"black_concrete":{"n":"黑色混凝土","x":176,"y":16},"black_concrete_powder":{"n":"黑色混凝土粉末","x":192,"y":16},"black_dye":{"n":"黑色染料","x":208,"y":16},"black_glazed_terracotta":{"n":"黑色带釉陶瓦","x":224,"y":16},"black_shulker_box":{"n":"黑色潜影盒","x":240,"y":16},"black_stained_glass":{"n":"黑色染色玻璃","x":256,"y":16},"black_terracotta":{"n":"黑色陶瓦","x":272,"y":16},"black_wool":{"n":"黑色羊毛","x":288,"y":16},"blackstone":{"n":"黑石","x":304,"y":16},"blaze_powder":{"n":"烈焰粉","x":320,"y":16},"blaze_rod":{"n":"烈焰棒","x":336,"y":16},"blue_candle":{"n":"蓝色蜡烛","x":352,"y":16},"blue_concrete":{"n":"蓝色混凝土","x":368,"y":16},"blue_concrete_powder":{"n":"蓝色混凝土粉末","x":384,"y":16},"blue_dye":{"n":"蓝色染料","x":400,"y":16},"blue_glazed_terracotta":{"n":"蓝色带釉陶瓦","x":416,"y":16},"blue_ice":{"n":"蓝冰","x":432,"y":16},"blue_orchid":{"n":"兰花","x":448,"y":16},"blue_shulker_box":{"n":"蓝色潜影盒","x":464,"y":16},"blue_stained_glass":{"n":"蓝色染色玻璃","x":480,"y":16},"blue_terracotta":{"n":"蓝色陶瓦","x":496,"y":16},"blue_wool":{"n":"蓝色羊毛","x":0,"y":32},"bone":{"n":"骨头","x":16,"y":32},"bone_meal":{"n":"骨粉","x":32,"y":32},"book":{"n":"书","x":48,"y":32},"bookshelf":{"n":"书架","x":64,"y":32},"bow":{"n":"弓","x":80,"y":32},"bowl":{"n":"碗","x":96,"y":32},"brain_coral":{"n":"脑纹珊瑚","x":112,"y":32},"brain_coral_block":{"n":"脑纹珊瑚块","x":128,"y":32},"brain_coral_fan":{"n":"脑纹珊瑚扇","x":144,"y":32},"bread":{"n":"面包","x":160,"y":32},"brewing_stand":{"n":"酿造台","x":176,"y":32},"brick":{"n":"红砖","x":192,"y":32},"bricks":{"n":"红砖块","x":208,"y":32},"brown_candle":{"n":"棕色蜡烛","x":224,"y":32},"brown_concrete":{"n":"棕色混凝土","x":240,"y":32},"brown_concrete_powder":{"n":"棕色混凝土粉末","x":256,"y":32},"brown_dye":{"n":"棕色染料","x":272,"y":32},"brown_glazed_terracotta":{"n":"棕色带釉陶瓦","x":288,"y":32},"brown_mushroom":{"n":"棕色蘑菇","x":304,"y":32},"brown_mushroom_block":{"n":"棕色蘑菇方块","x":320,"y":32},"brown_shulker_box":{"n":"棕色潜影盒","x":336,"y":32},"brown_stained_glass":{"n":"棕色染色玻璃","x":352,"y":32},"brown_terracotta":{"n":"棕色陶瓦","x":368,"y":32},"brown_wool":{"n":"棕色羊毛","x":384,"y":32},"bubble_coral":{"n":"气泡珊瑚","x":400,"y":32},"bubble_coral_block":{"n":"气泡珊瑚块","x":416,"y":32},"bubble_coral_fan":{"n":"气泡珊瑚扇","x":432,"y":32},"bucket":{"n":"桶","x":448,"y":32},"budding_amethyst":{"n":"紫水晶母岩","x":464,"y":32},"bundle":{"n":"收纳袋","x":480,"y":32},"cake":{"n":"蛋糕","x":496,"y":32},"calcite":{"n":"方解石","x":0,"y":48},"campfire":{"n":"营火","x":16,"y":48},"candle":{"n":"蜡烛","x":32,"y":48},"carrot":{"n":"胡萝卜","x":48,"y":48},"carrot_on_a_stick":{"n":"胡萝卜钓竿","x":64,"y":48},"carved_pumpkin":{"n":"雕刻过的南瓜","x":80,"y":48},"cauldron":{"n":"炼药锅","x":96,"y":48},"cave_vines":{"n":"洞穴藤蔓","x":112,"y":48},"cave_vines_plant":{"n":"洞穴藤蔓植株","x":128,"y":48},"chain":{"n":"锁链","x":144,"y":48},"chainmail_boots":{"n":"锁链靴子","x":160,"y":48},"chainmail_chestplate":{"n":"锁链胸甲","x":176,"y":48},"chainmail_helmet":{"n":"锁链头盔","x":192,"y":48},"chainmail_leggings":{"n":"锁链护腿","x":208,"y":48},"charcoal":{"n":"木炭","x":224,"y":48},"chest_minecart":{"n":"运输矿车","x":240,"y":48},"chicken":{"n":"生鸡肉","x":256,"y":48},"chiseled_deepslate":{"n":"錾制深板岩","x":272,"y":48},"chiseled_nether_bricks":{"n":"錾制下界砖块","x":288,"y":48},"chiseled_polished_blackstone":{"n":"錾制磨制黑石","x":304,"y":48},"chiseled_quartz_block":{"n":"錾制石英块","x":320,"y":48},"chiseled_red_sandstone":{"n":"錾制红砂岩","x":336,"y":48},"chiseled_sandstone":{"n":"錾制砂岩","x":352,"y":48},"chiseled_stone_bricks":{"n":"錾制石砖","x":368,"y":48},"chorus_flower":{"n":"紫颂花","x":384,"y":48},"chorus_fruit":{"n":"紫颂果","x":400,"y":48},"chorus_plant":{"n":"紫颂植株","x":416,"y":48},"clay":{"n":"黏土块","x":432,"y":48},"clay_ball":{"n":"黏土球","x":448,"y":48},"clock":{"n":"时钟","x":464,"y":48},"coal":{"n":"煤炭","x":480,"y":48},"coal_block":{"n":"煤炭块","x":496,"y":48},"coal_ore":{"n":"煤矿石","x":0,"y":64},"coarse_dirt":{"n":"砂土","x":16,"y":64},"cobbled_deepslate":{"n":"深板岩圆石","x":32,"y":64},"cobblestone":{"n":"圆石","x":48,"y":64},"cobweb":{"n":"蜘蛛网","x":64,"y":64},"cocoa_beans":{"n":"可可豆","x":80,"y":64},"cod":{"n":"生鳕鱼","x":96,"y":64},"cod_bucket":{"n":"鳕鱼桶","x":112,"y":64},"command_block_minecart":{"n":"命令方块矿车","x":128,"y":64},"comparator":{"n":"红石比较器","x":144,"y":64},"compass":{"n":"指南针","x":160,"y":64},"conduit":{"n":"潮涌核心","x":176,"y":64},"cooked_beef":{"n":"牛排","x":192,"y":64},"cooked_chicken":{"n":"熟鸡肉","x":208,"y":64},"cooked_cod":{"n":"熟鳕鱼","x":224,"y":64},"cooked_mutton":{"n":"熟羊肉","x":240,"y":64},"cooked_porkchop":{"n":"熟猪排","x":256,"y":64},"cooked_rabbit":{"n":"熟兔肉","x":272,"y":64},"cooked_salmon":{"n":"熟鲑鱼","x":288,"y":64},"cookie":{"n":"曲奇","x":304,"y":64},"copper_block":{"n":"铜块","x":320,"y":64},"copper_ingot":{"n":"铜锭","x":336,"y":64},"copper_ore":{"n":"铜矿石","x":352,"y":64},"cornflower":{"n":"矢车菊","x":368,"y":64},"cracked_deepslate_bricks":{"n":"裂纹深板岩砖","x":384,"y":64},"cracked_deepslate_tiles":{"n":"裂纹深板岩瓦","x":400,"y":64},"cracked_nether_bricks":{"n":"裂纹下界砖块","x":416,"y":64},"cracked_polished_blackstone_bricks":{"n":"裂纹磨制黑石砖","x":432,"y":64},"cracked_stone_bricks":{"n":"裂纹石砖","x":448,"y":64},"creeper_banner_pattern":{"n":"旗帜图案","x":464,"y":64},"crimson_door":{"n":"绯红木门","x":480,"y":64},"crimson_fungus":{"n":"绯红菌","x":496,"y":64},"crimson_nylium":{"n":"绯红菌岩","x":0,"y":80},"crimson_planks":{"n":"绯红木板","x":16,"y":80},"crimson_roots":{"n":"绯红菌索","x":32,"y":80},"crimson_sign":{"n":"绯红木告示牌","x":48,"y":80},"crimson_stem":{"n":"绯红菌柄","x":64,"y":80},"crimson_trapdoor":{"n":"绯红木活板门","x":80,"y":80},"crying_obsidian":{"n":"哭泣的黑曜石","x":96,"y":80},"cut_copper":{"n":"切制铜块","x":112,"y":80},"cut_red_sandstone":{"n":"切制红砂岩","x":128,"y":80},"cut_sandstone":{"n":"切制砂岩","x":144,"y":80},"cyan_candle":{"n":"青色蜡烛","x":160,"y":80},"cyan_concrete":{"n":"青色混凝土","x":176,"y":80},"cyan_concrete_powder":{"n":"青色混凝土粉末","x":192,"y":80},"cyan_dye":{"n":"青色染料","x":208,"y":80},"cyan_glazed_terracotta":{"n":"青色带釉陶瓦","x":224,"y":80},"cyan_shulker_box":{"n":"青色潜影盒","x":240,"y":80},"cyan_stained_glass":{"n":"青色染色玻璃","x":256,"y":80},"cyan_terracotta":{"n":"青色陶瓦","x":272,"y":80},"cyan_wool":{"n":"青色羊毛","x":288,"y":80},"dandelion":{"n":"蒲公英","x":304,"y":80},"dark_oak_boat":{"n":"深色橡木船","x":320,"y":80},"dark_oak_door":{"n":"深色橡木门","x":336,"y":80},"dark_oak_leaves":{"n":"深色橡树树叶","x":352,"y":80},"dark_oak_log":{"n":"深色橡木原木","x":368,"y":80},"dark_oak_planks":{"n":"深色橡木木板","x":384,"y":80},"dark_oak_sapling":{"n":"深色橡树树苗","x":400,"y":80},"dark_oak_sign":{"n":"深色橡木告示牌","x":416,"y":80},"dark_oak_trapdoor":{"n":"深色橡木活板门","x":432,"y":80},"dark_prismarine":{"n":"暗海晶石","x":448,"y":80},"dead_brain_coral":{"n":"失活的脑纹珊瑚","x":464,"y":80},"dead_brain_coral_block":{"n":"失活的脑纹珊瑚块","x":480,"y":80},"dead_brain_coral_fan":{"n":"失活的脑纹珊瑚扇","x":496,"y":80},"dead_bubble_coral":{"n":"失活的气泡珊瑚","x":0,"y":96},"dead_bubble_coral_block":{"n":"失活的气泡珊瑚块","x":16,"y":96},"dead_bubble_coral_fan":{"n":"失活的气泡珊瑚扇","x":32,"y":96},"dead_bush":{"n":"枯萎的灌木","x":48,"y":96},"dead_fire_coral":{"n":"失活的火珊瑚","x":64,"y":96},"dead_fire_coral_block":{"n":"失活的火珊瑚块","x":80,"y":96},"dead_fire_coral_fan":{"n":"失活的火珊瑚扇","x":96,"y":96},"dead_horn_coral":{"n":"失活的鹿角珊瑚","x":112,"y":96},"dead_horn_coral_block":{"n":"失活的鹿角珊瑚块","x":128,"y":96},"dead_horn_coral_fan":{"n":"失活的鹿角珊瑚扇","x":144,"y":96},"dead_tube_coral":{"n":"失活的管珊瑚","x":160,"y":96},"dead_tube_coral_block":{"n":"失活的管珊瑚块","x":176,"y":96},"dead_tube_coral_fan":{"n":"失活的管珊瑚扇","x":192,"y":96},"deepslate":{"n":"深板岩","x":208,"y":96},"deepslate_bricks":{"n":"深板岩砖","x":224,"y":96},"deepslate_coal_ore":{"n":"深层煤矿石","x":240,"y":96},"deepslate_copper_ore":{"n":"深层铜矿石","x":256,"y":96},"deepslate_diamond_ore":{"n":"深层钻石矿石","x":272,"y":96},"deepslate_emerald_ore":{"n":"深层绿宝石矿石","x":288,"y":96},"deepslate_gold_ore":{"n":"深层金矿石","x":304,"y":96},"deepslate_iron_ore":{"n":"深层铁矿石","x":320,"y":96},"deepslate_lapis_ore":{"n":"深层青金石矿石","x":336,"y":96},"deepslate_redstone_ore":{"n":"深层红石矿石","x":352,"y":96},"deepslate_tiles":{"n":"深板岩瓦","x":368,"y":96},"detector_rail":{"n":"探测铁轨","x":384,"y":96},"diamond":{"n":"钻石","x":400,"y":96},"diamond_axe":{"n":"钻石斧","x":416,"y":96},"diamond_block":{"n":"钻石块","x":432,"y":96},"diamond_boots":{"n":"钻石靴子","x":448,"y":96},"diamond_chestplate":{"n":"钻石胸甲","x":464,"y":96},"diamond_helmet":{"n":"钻石头盔","x":480,"y":96},"diamond_hoe":{"n":"钻石锄","x":496,"y":96},"diamond_horse_armor":{"n":"钻石马铠","x":0,"y":112},"diamond_leggings":{"n":"钻石护腿","x":16,"y":112},"diamond_ore":{"n":"钻石矿石","x":32,"y":112},"diamond_pickaxe":{"n":"钻石镐","x":48,"y":112},"diamond_shovel":{"n":"钻石锹","x":64,"y":112},"diamond_sword":{"n":"钻石剑","x":80,"y":112},"diorite":{"n":"闪长岩","x":96,"y":112},"dirt":{"n":"泥土","x":112,"y":112},"dragon_breath":{"n":"龙息","x":128,"y":112},"dragon_egg":{"n":"龙蛋","x":144,"y":112},"dried_kelp":{"n":"干海带","x":160,"y":112},"dripstone_block":{"n":"滴水石块","x":176,"y":112},"egg":{"n":"鸡蛋","x":192,"y":112},"elytra":{"n":"鞘翅","x":208,"y":112},"emerald":{"n":"绿宝石","x":224,"y":112},"emerald_block":{"n":"绿宝石块","x":240,"y":112},"emerald_ore":{"n":"绿宝石矿石","x":256,"y":112},"enchanted_book":{"n":"附魔书","x":272,"y":112},"end_crystal":{"n":"末地水晶","x":288,"y":112},"end_rod":{"n":"末地烛","x":304,"y":112},"end_stone":{"n":"末地石","x":320,"y":112},"end_stone_bricks":{"n":"末地石砖","x":336,"y":112},"ender_eye":{"n":"末影之眼","x":352,"y":112},"ender_pearl":{"n":"末影珍珠","x":368,"y":112},"experience_bottle":{"n":"附魔之瓶","x":384,"y":112},"exposed_copper":{"n":"斑驳的铜块","x":400,"y":112},"exposed_cut_copper":{"n":"斑驳的切制铜块","x":416,"y":112},"farmland":{"n":"耕地","x":432,"y":112},"feather":{"n":"羽毛","x":448,"y":112},"fermented_spider_eye":{"n":"发酵蛛眼","x":464,"y":112},"fern":{"n":"蕨","x":480,"y":112},"filled_map":{"n":"地图","x":496,"y":112},"fire_charge":{"n":"火焰弹","x":0,"y":128},"fire_coral":{"n":"火珊瑚","x":16,"y":128},"fire_coral_block":{"n":"火珊瑚块","x":32,"y":128},"fire_coral_fan":{"n":"火珊瑚扇","x":48,"y":128},"firework_rocket":{"n":"烟花火箭","x":64,"y":128},"firework_star":{"n":"烟火之星","x":80,"y":128},"fishing_rod":{"n":"钓鱼竿","x":96,"y":128},"flint":{"n":"燧石","x":112,"y":128},"flint_and_steel":{"n":"打火石","x":128,"y":128},"flower_banner_pattern":{"n":"旗帜图案","x":144,"y":128},"flower_pot":{"n":"花盆","x":160,"y":128},"flowering_azalea_leaves":{"n":"盛开的杜鹃树叶","x":176,"y":128},"furnace_minecart":{"n":"动力矿车","x":192,"y":128},"ghast_tear":{"n":"恶魂之泪","x":208,"y":128},"gilded_blackstone":{"n":"镶金黑石","x":224,"y":128},"glass":{"n":"玻璃","x":240,"y":128},"glass_bottle":{"n":"玻璃瓶","x":256,"y":128},"glistering_melon_slice":{"n":"闪烁的西瓜片","x":272,"y":128},"globe_banner_pattern":{"n":"旗帜图案","x":288,"y":128},"glow_berries":{"n":"发光浆果","x":304,"y":128},"glow_ink_sac":{"n":"荧光墨囊","x":320,"y":128},"glow_item_frame":{"n":"荧光物品展示框","x":336,"y":128},"glow_lichen":{"n":"发光地衣","x":352,"y":128},"glowstone":{"n":"荧石","x":368,"y":128},"glowstone_dust":{"n":"荧石粉","x":384,"y":128},"gold_block":{"n":"金块","x":400,"y":128},"gold_ingot":{"n":"金锭","x":416,"y":128},"gold_nugget":{"n":"金粒","x":432,"y":128},"gold_ore":{"n":"金矿石","x":448,"y":128},"golden_apple":{"n":"金苹果","x":464,"y":128},"golden_axe":{"n":"金斧","x":480,"y":128},"golden_boots":{"n":"金靴子","x":496,"y":128},"golden_carrot":{"n":"金胡萝卜","x":0,"y":144},"golden_chestplate":{"n":"金胸甲","x":16,"y":144},"golden_helmet":{"n":"金头盔","x":32,"y":144},"golden_hoe":{"n":"金锄","x":48,"y":144},"golden_horse_armor":{"n":"金马铠","x":64,"y":144},"golden_leggings":{"n":"金护腿","x":80,"y":144},"golden_pickaxe":{"n":"金镐","x":96,"y":144},"golden_shovel":{"n":"金锹","x":112,"y":144},"golden_sword":{"n":"金剑","x":128,"y":144},"granite":{"n":"花岗岩","x":144,"y":144},"grass":{"n":"草","x":160,"y":144},"gravel":{"n":"沙砾","x":176,"y":144},"gray_candle":{"n":"灰色蜡烛","x":192,"y":144},"gray_concrete":{"n":"灰色混凝土","x":208,"y":144},"gray_concrete_powder":{"n":"灰色混凝土粉末","x":224,"y":144},"gray_dye":{"n":"灰色染料","x":240,"y":144},"gray_glazed_terracotta":{"n":"灰色带釉陶瓦","x":256,"y":144},"gray_shulker_box":{"n":"灰色潜影盒","x":272,"y":144},"gray_stained_glass":{"n":"灰色染色玻璃","x":288,"y":144},"gray_terracotta":{"n":"灰色陶瓦","x":304,"y":144},"gray_wool":{"n":"灰色羊毛","x":320,"y":144},"green_candle":{"n":"绿色蜡烛","x":336,"y":144},"green_concrete":{"n":"绿色混凝土","x":352,"y":144},"green_concrete_powder":{"n":"绿色混凝土粉末","x":368,"y":144},"green_dye":{"n":"绿色染料","x":384,"y":144},"green_glazed_terracotta":{"n":"绿色带釉陶瓦","x":400,"y":144},"green_shulker_box":{"n":"绿色潜影盒","x":416,"y":144},"green_stained_glass":{"n":"绿色染色玻璃","x":432,"y":144},"green_terracotta":{"n":"绿色陶瓦","x":448,"y":144},"green_wool":{"n":"绿色羊毛","x":464,"y":144},"gunpowder":{"n":"火药","x":480,"y":144},"hanging_roots":{"n":"垂根","x":496,"y":144},"heart_of_the_sea":{"n":"海洋之心","x":0,"y":160},"honey_bottle":{"n":"蜂蜜瓶","x":16,"y":160},"honeycomb":{"n":"蜜脾","x":32,"y":160},"honeycomb_block":{"n":"蜜脾块","x":48,"y":160},"hopper":{"n":"漏斗","x":64,"y":160},"hopper_minecart":{"n":"漏斗矿车","x":80,"y":160},"horn_coral":{"n":"鹿角珊瑚","x":96,"y":160},"horn_coral_block":{"n":"鹿角珊瑚块","x":112,"y":160},"horn_coral_fan":{"n":"鹿角珊瑚扇","x":128,"y":160},"ice":{"n":"冰","x":144,"y":160},"ink_sac":{"n":"墨囊","x":160,"y":160},"iron_axe":{"n":"铁斧","x":176,"y":160},"iron_bars":{"n":"铁栏杆","x":192,"y":160},"iron_block":{"n":"铁块","x":208,"y":160},"iron_boots":{"n":"铁靴子","x":224,"y":160},"iron_chestplate":{"n":"铁胸甲","x":240,"y":160},"iron_door":{"n":"铁门","x":256,"y":160},"iron_helmet":{"n":"铁头盔","x":272,"y":160},"iron_hoe":{"n":"铁锄","x":288,"y":160},"iron_horse_armor":{"n":"铁马铠","x":304,"y":160},"iron_ingot":{"n":"铁锭","x":320,"y":160},"iron_leggings":{"n":"铁护腿","x":336,"y":160},"iron_nugget":{"n":"铁粒","x":352,"y":160},"iron_ore":{"n":"铁矿石","x":368,"y":160},"iron_pickaxe":{"n":"铁镐","x":384,"y":160},"iron_shovel":{"n":"铁锹","x":400,"y":160},"iron_sword":{"n":"铁剑","x":416,"y":160},"iron_trapdoor":{"n":"铁活板门","x":432,"y":160},"item_frame":{"n":"物品展示框","x":448,"y":160},"jack_o_lantern":{"n":"南瓜灯","x":464,"y":160},"jungle_boat":{"n":"丛林木船","x":480,"y":160},"jungle_door":{"n":"丛林木门","x":496,"y":160},"jungle_leaves":{"n":"丛林树叶","x":0,"y":176},"jungle_log":{"n":"丛林原木","x":16,"y":176},"jungle_planks":{"n":"丛林木板","x":32,"y":176},"jungle_sapling":{"n":"丛林树苗","x":48,"y":176},"jungle_sign":{"n":"丛林木告示牌","x":64,"y":176},"jungle_trapdoor":{"n":"丛林木活板门","x":80,"y":176},"kelp":{"n":"海带","x":96,"y":176},"kelp_plant":{"n":"海带植株","x":112,"y":176},"knowledge_book":{"n":"知识之书","x":128,"y":176},"ladder":{"n":"梯子","x":144,"y":176},"lantern":{"n":"灯笼","x":160,"y":176},"lapis_block":{"n":"青金石块","x":176,"y":176},"lapis_lazuli":{"n":"青金石","x":192,"y":176},"lapis_ore":{"n":"青金石矿石","x":208,"y":176},"large_amethyst_bud":{"n":"大型紫晶芽","x":224,"y":176},"lava_bucket":{"n":"熔岩桶","x":240,"y":176},"lead":{"n":"拴绳","x":256,"y":176},"leather":{"n":"皮革","x":272,"y":176},"leather_boots":{"n":"皮革靴子","x":288,"y":176},"leather_chestplate":{"n":"皮革外套","x":304,"y":176},"leather_helmet":{"n":"皮革帽子","x":320,"y":176},"leather_horse_armor":{"n":"皮革马铠","x":336,"y":176},"leather_leggings":{"n":"皮革裤子","x":352,"y":176},"lever":{"n":"拉杆","x":368,"y":176},"light":{"n":"光源方块","x":384,"y":176},"light_blue_candle":{"n":"淡蓝色蜡烛","x":400,"y":176},"light_blue_concrete":{"n":"淡蓝色混凝土","x":416,"y":176},"light_blue_concrete_powder":{"n":"淡蓝色混凝土粉末","x":432,"y":176},"light_blue_dye":{"n":"淡蓝色染料","x":448,"y":176},"light_blue_glazed_terracotta":{"n":"淡蓝色带釉陶瓦","x":464,"y":176},"light_blue_shulker_box":{"n":"淡蓝色潜影盒","x":480,"y":176},"light_blue_stained_glass":{"n":"淡蓝色染色玻璃","x":496,"y":176},"light_blue_terracotta":{"n":"淡蓝色陶瓦","x":0,"y":192},"light_blue_wool":{"n":"淡蓝色羊毛","x":16,"y":192},"light_gray_candle":{"n":"淡灰色蜡烛","x":32,"y":192},"light_gray_concrete":{"n":"淡灰色混凝土","x":48,"y":192},"light_gray_concrete_powder":{"n":"淡灰色混凝土粉末","x":64,"y":192},"light_gray_dye":{"n":"淡灰色染料","x":80,"y":192},"light_gray_glazed_terracotta":{"n":"淡灰色带釉陶瓦","x":96,"y":192},"light_gray_shulker_box":{"n":"淡灰色潜影盒","x":112,"y":192},"light_gray_stained_glass":{"n":"淡灰色染色玻璃","x":128,"y":192},"light_gray_terracotta":{"n":"淡灰色陶瓦","x":144,"y":192},"light_gray_wool":{"n":"淡灰色羊毛","x":160,"y":192},"lightning_rod":{"n":"避雷针","x":176,"y":192},"lily_of_the_valley":{"n":"铃兰","x":192,"y":192},"lily_pad":{"n":"睡莲","x":208,"y":192},"lime_candle":{"n":"黄绿色蜡烛","x":224,"y":192},"lime_concrete":{"n":"黄绿色混凝土","x":240,"y":192},"lime_concrete_powder":{"n":"黄绿色混凝土粉末","x":256,"y":192},"lime_dye":{"n":"黄绿色染料","x":272,"y":192},"lime_glazed_terracotta":{"n":"黄绿色带釉陶瓦","x":288,"y":192},"lime_shulker_box":{"n":"黄绿色潜影盒","x":304,"y":192},"lime_stained_glass":{"n":"黄绿色染色玻璃","x":320,"y":192},"lime_terracotta":{"n":"黄绿色陶瓦","x":336,"y":192},"lime_wool":{"n":"黄绿色羊毛","x":352,"y":192},"lingering_potion":{"n":"滞留药水","x":368,"y":192},"magenta_candle":{"n":"品红色蜡烛","x":384,"y":192},"magenta_concrete":{"n":"品红色混凝土","x":400,"y":192},"magenta_concrete_powder":{"n":"品红色混凝土粉末","x":416,"y":192},"magenta_dye":{"n":"品红色染料","x":432,"y":192},"magenta_glazed_terracotta":{"n":"品红色带釉陶瓦","x":448,"y":192},"magenta_shulker_box":{"n":"品红色潜影盒","x":464,"y":192},"magenta_stained_glass":{"n":"品红色染色玻璃","x":480,"y":192},"magenta_terracotta":{"n":"品红色陶瓦","x":496,"y":192},"magenta_wool":{"n":"品红色羊毛","x":0,"y":208},"magma_cream":{"n":"岩浆膏","x":16,"y":208},"map":{"n":"空地图","x":32,"y":208},"medium_amethyst_bud":{"n":"中型紫晶芽","x":48,"y":208},"melon_seeds":{"n":"西瓜种子","x":64,"y":208},"melon_slice":{"n":"西瓜片","x":80,"y":208},"melon_stem":{"n":"西瓜茎","x":96,"y":208},"milk_bucket":{"n":"奶桶","x":112,"y":208},"minecart":{"n":"矿车","x":128,"y":208},"mojang_banner_pattern":{"n":"旗帜图案","x":144,"y":208},"moss_block":{"n":"苔藓块","x":160,"y":208},"mossy_cobblestone":{"n":"苔石","x":176,"y":208},"mossy_stone_bricks":{"n":"苔石砖","x":192,"y":208},"mushroom_stem":{"n":"蘑菇柄","x":208,"y":208},"mushroom_stew":{"n":"蘑菇煲","x":224,"y":208},"music_disc_11":{"n":"音乐唱片","x":240,"y":208},"music_disc_13":{"n":"音乐唱片","x":256,"y":208},"music_disc_blocks":{"n":"音乐唱片","x":272,"y":208},"music_disc_cat":{"n":"音乐唱片","x":288,"y":208},"music_disc_chirp":{"n":"音乐唱片","x":304,"y":208},"music_disc_far":{"n":"音乐唱片","x":320,"y":208},"music_disc_mall":{"n":"音乐唱片","x":336,"y":208},"music_disc_mellohi":{"n":"音乐唱片","x":352,"y":208},"music_disc_otherside":{"n":"音乐唱片","x":368,"y":208},"music_disc_pigstep":{"n":"音乐唱片","x":384,"y":208},"music_disc_stal":{"n":"音乐唱片","x":400,"y":208},"music_disc_strad":{"n":"音乐唱片","x":416,"y":208},"music_disc_wait":{"n":"音乐唱片","x":432,"y":208},"music_disc_ward":{"n":"音乐唱片","x":448,"y":208},"mutton":{"n":"生羊肉","x":464,"y":208},"name_tag":{"n":"命名牌","x":480,"y":208},"nautilus_shell":{"n":"鹦鹉螺壳","x":496,"y":208},"nether_brick":{"n":"下界砖","x":0,"y":224},"nether_bricks":{"n":"下界砖块","x":16,"y":224},"nether_gold_ore":{"n":"下界金矿石","x":32,"y":224},"nether_portal":{"n":"下界传送门","x":48,"y":224},"nether_quartz_ore":{"n":"下界石英矿石","x":64,"y":224},"nether_sprouts":{"n":"下界苗","x":80,"y":224},"nether_star":{"n":"下界之星","x":96,"y":224},"nether_wart":{"n":"下界疣","x":112,"y":224},"nether_wart_block":{"n":"下界疣块","x":128,"y":224},"netherite_axe":{"n":"下界合金斧","x":144,"y":224},"netherite_block":{"n":"下界合金块","x":160,"y":224},"netherite_boots":{"n":"下界合金靴子","x":176,"y":224},"netherite_chestplate":{"n":"下界合金胸甲","x":192,"y":224},"netherite_helmet":{"n":"下界合金头盔","x":208,"y":224},"netherite_hoe":{"n":"下界合金锄","x":224,"y":224},"netherite_ingot":{"n":"下界合金锭","x":240,"y":224},"netherite_leggings":{"n":"下界合金护腿","x":256,"y":224},"netherite_pickaxe":{"n":"下界合金镐","x":272,"y":224},"netherite_scrap":{"n":"下界合金碎片","x":288,"y":224},"netherite_shovel":{"n":"下界合金锹","x":304,"y":224},"netherite_sword":{"n":"下界合金剑","x":320,"y":224},"netherrack":{"n":"下界岩","x":336,"y":224},"note_block":{"n":"音符盒","x":352,"y":224},"oak_boat":{"n":"橡木船","x":368,"y":224},"oak_door":{"n":"橡木门","x":384,"y":224},"oak_leaves":{"n":"橡树树叶","x":400,"y":224},"oak_log":{"n":"橡木原木","x":416,"y":224},"oak_planks":{"n":"橡木木板","x":432,"y":224},"oak_sapling":{"n":"橡树树苗","x":448,"y":224},"oak_sign":{"n":"橡木告示牌","x":464,"y":224},"oak_trapdoor":{"n":"橡木活板门","x":480,"y":224},"obsidian":{"n":"黑曜石","x":496,"y":224},"orange_candle":{"n":"橙色蜡烛","x":0,"y":240},"orange_concrete":{"n":"橙色混凝土","x":16,"y":240},"orange_concrete_powder":{"n":"橙色混凝土粉末","x":32,"y":240},"orange_dye":{"n":"橙色染料","x":48,"y":240},"orange_glazed_terracotta":{"n":"橙色带釉陶瓦","x":64,"y":240},"orange_shulker_box":{"n":"橙色潜影盒","x":80,"y":240},"orange_stained_glass":{"n":"橙色染色玻璃","x":96,"y":240},"orange_terracotta":{"n":"橙色陶瓦","x":112,"y":240},"orange_tulip":{"n":"橙色郁金香","x":128,"y":240},"orange_wool":{"n":"橙色羊毛","x":144,"y":240},"oxeye_daisy":{"n":"滨菊","x":160,"y":240},"oxidized_copper":{"n":"氧化的铜块","x":176,"y":240},"oxidized_cut_copper":{"n":"氧化的切制铜块","x":192,"y":240},"packed_ice":{"n":"浮冰","x":208,"y":240},"painting":{"n":"画","x":224,"y":240},"paper":{"n":"纸","x":240,"y":240},"phantom_membrane":{"n":"幻翼膜","x":256,"y":240},"piglin_banner_pattern":{"n":"旗帜图案","x":272,"y":240},"pink_candle":{"n":"粉红色蜡烛","x":288,"y":240},"pink_concrete":{"n":"粉红色混凝土","x":304,"y":240},"pink_concrete_powder":{"n":"粉红色混凝土粉末","x":320,"y":240},"pink_dye":{"n":"粉红色染料","x":336,"y":240},"pink_glazed_terracotta":{"n":"粉红色带釉陶瓦","x":352,"y":240},"pink_shulker_box":{"n":"粉红色潜影盒","x":368,"y":240},"pink_stained_glass":{"n":"粉红色染色玻璃","x":384,"y":240},"pink_terracotta":{"n":"粉红色陶瓦","x":400,"y":240},"pink_tulip":{"n":"粉红色郁金香","x":416,"y":240},"pink_wool":{"n":"粉红色羊毛","x":432,"y":240},"pointed_dripstone":{"n":"滴水石锥","x":448,"y":240},"poisonous_potato":{"n":"毒马铃薯","x":464,"y":240},"polished_andesite":{"n":"磨制安山岩","x":480,"y":240},"polished_blackstone":{"n":"磨制黑石","x":496,"y":240},"polished_blackstone_bricks":{"n":"磨制黑石砖","x":0,"y":256},"polished_deepslate":{"n":"磨制深板岩","x":16,"y":256},"polished_diorite":{"n":"磨制闪长岩","x":32,"y":256},"polished_granite":{"n":"磨制花岗岩","x":48,"y":256},"popped_chorus_fruit":{"n":"爆裂紫颂果","x":64,"y":256},"poppy":{"n":"虞美人","x":80,"y":256},"porkchop":{"n":"生猪排","x":96,"y":256},"potato":{"n":"马铃薯","x":112,"y":256},"potion":{"n":"药水","x":128,"y":256},"powder_snow":{"n":"细雪","x":144,"y":256},"powder_snow_bucket":{"n":"细雪桶","x":160,"y":256},"powered_rail":{"n":"动力铁轨","x":176,"y":256},"prismarine":{"n":"海晶石","x":192,"y":256},"prismarine_bricks":{"n":"海晶石砖","x":208,"y":256},"prismarine_crystals":{"n":"海晶砂粒","x":224,"y":256},"prismarine_shard":{"n":"海晶碎片","x":240,"y":256},"pufferfish":{"n":"河豚","x":256,"y":256},"pufferfish_bucket":{"n":"河豚桶","x":272,"y":256},"pumpkin_pie":{"n":"南瓜派","x":288,"y":256},"pumpkin_seeds":{"n":"南瓜种子","x":304,"y":256},"pumpkin_stem":{"n":"南瓜茎","x":320,"y":256},"purple_candle":{"n":"紫色蜡烛","x":336,"y":256},"purple_concrete":{"n":"紫色混凝土","x":352,"y":256},"purple_concrete_powder":{"n":"紫色混凝土粉末","x":368,"y":256},"purple_dye":{"n":"紫色染料","x":384,"y":256},"purple_glazed_terracotta":{"n":"紫色带釉陶瓦","x":400,"y":256},"purple_shulker_box":{"n":"紫色潜影盒","x":416,"y":256},"purple_stained_glass":{"n":"紫色染色玻璃","x":432,"y":256},"purple_terracotta":{"n":"紫色陶瓦","x":448,"y":256},"purple_wool":{"n":"紫色羊毛","x":464,"y":256},"purpur_block":{"n":"紫珀块","x":480,"y":256},"purpur_pillar":{"n":"紫珀柱","x":496,"y":256},"quartz":{"n":"下界石英","x":0,"y":272},"quartz_bricks":{"n":"石英砖","x":16,"y":272},"quartz_pillar":{"n":"石英柱","x":32,"y":272},"rabbit":{"n":"生兔肉","x":48,"y":272},"rabbit_foot":{"n":"兔子脚","x":64,"y":272},"rabbit_hide":{"n":"兔子皮","x":80,"y":272},"rabbit_stew":{"n":"兔肉煲","x":96,"y":272},"rail":{"n":"铁轨","x":112,"y":272},"raw_copper":{"n":"粗铜","x":128,"y":272},"raw_copper_block":{"n":"粗铜块","x":144,"y":272},"raw_gold":{"n":"粗金","x":160,"y":272},"raw_gold_block":{"n":"粗金块","x":176,"y":272},"raw_iron":{"n":"粗铁","x":192,"y":272},"raw_iron_block":{"n":"粗铁块","x":208,"y":272},"red_candle":{"n":"红色蜡烛","x":224,"y":272},"red_concrete":{"n":"红色混凝土","x":240,"y":272},"red_concrete_powder":{"n":"红色混凝土粉末","x":256,"y":272},"red_dye":{"n":"红色染料","x":272,"y":272},"red_glazed_terracotta":{"n":"红色带釉陶瓦","x":288,"y":272},"red_mushroom":{"n":"红色蘑菇","x":304,"y":272},"red_mushroom_block":{"n":"红色蘑菇方块","x":320,"y":272},"red_nether_bricks":{"n":"红色下界砖块","x":336,"y":272},"red_sand":{"n":"红沙","x":352,"y":272},"red_sandstone":{"n":"红砂岩","x":368,"y":272},"red_shulker_box":{"n":"红色潜影盒","x":384,"y":272},"red_stained_glass":{"n":"红色染色玻璃","x":400,"y":272},"red_terracotta":{"n":"红色陶瓦","x":416,"y":272},"red_tulip":{"n":"红色郁金香","x":432,"y":272},"red_wool":{"n":"红色羊毛","x":448,"y":272},"redstone":{"n":"红石粉","x":464,"y":272},"redstone_block":{"n":"红石块","x":480,"y":272},"redstone_lamp":{"n":"红石灯","x":496,"y":272},"redstone_ore":{"n":"红石矿石","x":0,"y":288},"redstone_torch":{"n":"红石火把","x":16,"y":288},"repeater":{"n":"红石中继器","x":32,"y":288},"rooted_dirt":{"n":"缠根泥土","x":48,"y":288},"rotten_flesh":{"n":"腐肉","x":64,"y":288},"saddle":{"n":"鞍","x":80,"y":288},"salmon":{"n":"生鲑鱼","x":96,"y":288},"salmon_bucket":{"n":"鲑鱼桶","x":112,"y":288},"sand":{"n":"沙子","x":128,"y":288},"sandstone":{"n":"砂岩","x":144,"y":288},"scute":{"n":"鳞甲","x":160,"y":288},"sea_lantern":{"n":"海晶灯","x":176,"y":288},"sea_pickle":{"n":"海泡菜","x":192,"y":288},"seagrass":{"n":"海草","x":208,"y":288},"shears":{"n":"剪刀","x":224,"y":288},"shroomlight":{"n":"菌光体","x":240,"y":288},"shulker_box":{"n":"潜影盒","x":256,"y":288},"shulker_shell":{"n":"潜影壳","x":272,"y":288},"skull_banner_pattern":{"n":"旗帜图案","x":288,"y":288},"slime_ball":{"n":"黏液球","x":304,"y":288},"slime_block":{"n":"黏液块","x":320,"y":288},"small_amethyst_bud":{"n":"小型紫晶芽","x":336,"y":288},"smooth_basalt":{"n":"平滑玄武岩","x":352,"y":288},"smooth_stone":{"n":"平滑石头","x":368,"y":288},"snow":{"n":"雪","x":384,"y":288},"snowball":{"n":"雪球","x":400,"y":288},"soul_campfire":{"n":"灵魂营火","x":416,"y":288},"soul_lantern":{"n":"灵魂灯笼","x":432,"y":288},"soul_sand":{"n":"灵魂沙","x":448,"y":288},"soul_soil":{"n":"灵魂土","x":464,"y":288},"soul_torch":{"n":"灵魂火把","x":480,"y":288},"spawner":{"n":"刷怪笼","x":496,"y":288},"spectral_arrow":{"n":"光灵箭","x":0,"y":304},"spider_eye":{"n":"蜘蛛眼","x":16,"y":304},"splash_potion":{"n":"喷溅药水","x":32,"y":304},"sponge":{"n":"海绵","x":48,"y":304},"spore_blossom":{"n":"孢子花","x":64,"y":304},"spruce_boat":{"n":"云杉木船","x":80,"y":304},"spruce_door":{"n":"云杉木门","x":96,"y":304},"spruce_leaves":{"n":"云杉树叶","x":112,"y":304},"spruce_log":{"n":"云杉原木","x":128,"y":304},"spruce_planks":{"n":"云杉木板","x":144,"y":304},"spruce_sapling":{"n":"云杉树苗","x":160,"y":304},"spruce_sign":{"n":"云杉木告示牌","x":176,"y":304},"spruce_trapdoor":{"n":"云杉木活板门","x":192,"y":304},"spyglass":{"n":"望远镜","x":208,"y":304},"stick":{"n":"木棍","x":224,"y":304},"stone":{"n":"石头","x":240,"y":304},"stone_axe":{"n":"石斧","x":256,"y":304},"stone_bricks":{"n":"石砖","x":272,"y":304},"stone_hoe":{"n":"石锄","x":288,"y":304},"stone_pickaxe":{"n":"石镐","x":304,"y":304},"stone_shovel":{"n":"石锹","x":320,"y":304},"stone_sword":{"n":"石剑","x":336,"y":304},"string":{"n":"线","x":352,"y":304},"stripped_acacia_log":{"n":"去皮金合欢原木","x":368,"y":304},"stripped_birch_log":{"n":"去皮白桦原木","x":384,"y":304},"stripped_crimson_stem":{"n":"去皮绯红菌柄","x":400,"y":304},"stripped_dark_oak_log":{"n":"去皮深色橡木原木","x":416,"y":304},"stripped_jungle_log":{"n":"去皮丛林原木","x":432,"y":304},"stripped_oak_log":{"n":"去皮橡木原木","x":448,"y":304},"stripped_spruce_log":{"n":"去皮云杉原木","x":464,"y":304},"stripped_warped_stem":{"n":"去皮诡异菌柄","x":480,"y":304},"structure_block":{"n":"结构方块","x":496,"y":304},"structure_void":{"n":"结构空位","x":0,"y":320},"sugar":{"n":"糖","x":16,"y":320},"sugar_cane":{"n":"甘蔗","x":32,"y":320},"suspicious_stew":{"n":"迷之炖菜","x":48,"y":320},"sweet_berries":{"n":"甜浆果","x":64,"y":320},"terracotta":{"n":"陶瓦","x":80,"y":320},"tinted_glass":{"n":"遮光玻璃","x":96,"y":320},"tnt_minecart":{"n":"TNT矿车","x":112,"y":320},"torch":{"n":"火把","x":128,"y":320},"totem_of_undying":{"n":"不死图腾","x":144,"y":320},"trident":{"n":"三叉戟","x":160,"y":320},"tripwire":{"n":"绊线","x":176,"y":320},"tripwire_hook":{"n":"绊线钩","x":192,"y":320},"tropical_fish":{"n":"热带鱼","x":208,"y":320},"tropical_fish_bucket":{"n":"热带鱼桶","x":224,"y":320},"tube_coral":{"n":"管珊瑚","x":240,"y":320},"tube_coral_block":{"n":"管珊瑚块","x":256,"y":320},"tube_coral_fan":{"n":"管珊瑚扇","x":272,"y":320},"tuff":{"n":"凝灰岩","x":288,"y":320},"turtle_egg":{"n":"海龟蛋","x":304,"y":320},"turtle_helmet":{"n":"海龟壳","x":320,"y":320},"twisting_vines":{"n":"缠怨藤","x":336,"y":320},"twisting_vines_plant":{"n":"缠怨藤植株","x":352,"y":320},"vine":{"n":"藤蔓","x":368,"y":320},"warped_door":{"n":"诡异木门","x":384,"y":320},"warped_fungus":{"n":"诡异菌","x":400,"y":320},"warped_fungus_on_a_stick":{"n":"诡异菌钓竿","x":416,"y":320},"warped_nylium":{"n":"诡异菌岩","x":432,"y":320},"warped_planks":{"n":"诡异木板","x":448,"y":320},"warped_roots":{"n":"诡异菌索","x":464,"y":320},"warped_sign":{"n":"诡异木告示牌","x":480,"y":320},"warped_stem":{"n":"诡异菌柄","x":496,"y":320},"warped_trapdoor":{"n":"诡异木活板门","x":0,"y":336},"warped_wart_block":{"n":"诡异疣块","x":16,"y":336},"water_bucket":{"n":"水桶","x":32,"y":336},"weathered_copper":{"n":"锈蚀的铜块","x":48,"y":336},"weathered_cut_copper":{"n":"锈蚀的切制铜块","x":64,"y":336},"weeping_vines":{"n":"垂泪藤","x":80,"y":336},"weeping_vines_plant":{"n":"垂泪藤植株","x":96,"y":336},"wet_sponge":{"n":"湿海绵","x":112,"y":336},"wheat":{"n":"小麦","x":128,"y":336},"wheat_seeds":{"n":"小麦种子","x":144,"y":336},"white_candle":{"n":"白色蜡烛","x":160,"y":336},"white_concrete":{"n":"白色混凝土","x":176,"y":336},"white_concrete_powder":{"n":"白色混凝土粉末","x":192,"y":336},"white_dye":{"n":"白色染料","x":208,"y":336},"white_glazed_terracotta":{"n":"白色带釉陶瓦","x":224,"y":336},"white_shulker_box":{"n":"白色潜影盒","x":240,"y":336},"white_stained_glass":{"n":"白色染色玻璃","x":256,"y":336},"white_terracotta":{"n":"白色陶瓦","x":272,"y":336},"white_tulip":{"n":"白色郁金香","x":288,"y":336},"white_wool":{"n":"白色羊毛","x":304,"y":336},"wither_rose":{"n":"凋零玫瑰","x":320,"y":336},"wooden_axe":{"n":"木斧","x":336,"y":336},"wooden_hoe":{"n":"木锄","x":352,"y":336},"wooden_pickaxe":{"n":"木镐","x":368,"y":336},"wooden_shovel":{"n":"木锹","x":384,"y":336},"wooden_sword":{"n":"木剑","x":400,"y":336},"writable_book":{"n":"书与笔","x":416,"y":336},"written_book":{"n":"成书","x":432,"y":336},"yellow_candle":{"n":"黄色蜡烛","x":448,"y":336},"yellow_concrete":{"n":"黄色混凝土","x":464,"y":336},"yellow_concrete_powder":{"n":"黄色混凝土粉末","x":480,"y":336},"yellow_dye":{"n":"黄色染料","x":496,"y":336},"yellow_glazed_terracotta":{"n":"黄色带釉陶瓦","x":0,"y":352},"yellow_shulker_box":{"n":"黄色潜影盒","x":16,"y":352},"yellow_stained_glass":{"n":"黄色染色玻璃","x":32,"y":352},"yellow_terracotta":{"n":"黄色陶瓦","x":48,"y":352},"yellow_wool":{"n":"黄色羊毛","x":64,"y":352}};  // id -> {n:中文名, x, y}
  let hytAtlasImg = null, hytAtlasReady = false;
  try {
    const _ai = new Image();
    _ai.onload = function () { hytAtlasImg = _ai; hytAtlasReady = true; };
    _ai.onerror = function () { hytAtlasReady = false; };
    _ai.src = HYT_ITEM_ATLAS_DATA;
  } catch (e) {}
  // 从图集取物品图标文字信息: 支持 id 精确 / 中文名模糊
  function hytItemInfo(q) {
    if (HYT_ITEM_ATLAS_META[q]) return { id: q, name: HYT_ITEM_ATLAS_META[q].n, x: HYT_ITEM_ATLAS_META[q].x, y: HYT_ITEM_ATLAS_META[q].y };
    for (const id in HYT_ITEM_ATLAS_META) {
      if (HYT_ITEM_ATLAS_META[id].n === q) return { id: id, name: HYT_ITEM_ATLAS_META[id].n, x: HYT_ITEM_ATLAS_META[id].x, y: HYT_ITEM_ATLAS_META[id].y };
    }
    return null;
  }
  // 在给定 ctx 上画一个原版物品图标 (16x16 图集格 -> size), 供后续功能调用
  function hytDrawItemIcon(targetCtx, id, dx, dy, size) {
    if (!hytAtlasReady || !hytAtlasImg) return false;
    const m = HYT_ITEM_ATLAS_META[id];
    if (!m) return false;
    try { targetCtx.drawImage(hytAtlasImg, m.x, m.y, 16, 16, dx, dy, size, size); return true; }
    catch (e) { return false; }
  }
  // 备用验证钩子
  if (typeof window !== "undefined") {
    window.__hytItems = HYT_ITEM_ATLAS_META;
    window.__hytItemInfo = hytItemInfo;
    window.__hytAtlasReady = function () { return hytAtlasReady; };
    window.__hytItemCount = function () { return Object.keys(HYT_ITEM_ATLAS_META).length; };
  }

  // ===== 基岩版 携带版 UI (Pocket UI) 背包: 按实机截图 1:1 还原 =====
  // 原图逻辑分辨率 352x332, 坐标系即截图像素, 整体居中缩放映射到画布
  // ===== 实机背包贴图: 用户提供的携带版 UI 截图 (352x332) base64 内嵌, 1:1 照搬 =====
  const INV_BG_URL = "data:image/png;base64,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";
  let invBgImg = null, invBgReady = false;
  try {
    const _im = new Image();
    _im.onload = function () { invBgImg = _im; invBgReady = true; };
    _im.onerror = function () { invBgReady = false; };
    _im.src = INV_BG_URL;
  } catch (e) {}
  // 物品画进贴图空格子 (叠加真实数据)
  function drawItemInSlot(item, x, y, sz) {
    if (!item || !item.id) return;
    itemIcon(item.id, x + sz * 0.06, y + sz * 0.04, sz * 0.88);
    if (item.qty > 1) txt(String(item.qty), x + sz - 2, y + sz - 2, Math.max(10, sz * 0.44), "#ffffff", "right");
  }
  const INV_W = 352, INV_H = 332;
  const INV_S = 1.05;
  const INV_OX = (VW - INV_W * INV_S) / 2;
  const INV_OY = (VH - INV_H * INV_S) / 2;

  // MC 凹陷格子 (原图坐标): 深灰填充 + 上/左高光 + 下/右暗边
  function mcSlot(x, y, sz, item, selected) {
    ctx.fillStyle = selected ? "#a0a0a0" : "#8b8b8b"; ctx.fillRect(x, y, sz, sz);
    ctx.fillStyle = selected ? "#ffffff" : "#d8d8d8";
    ctx.fillRect(x, y, sz, 1.5); ctx.fillRect(x, y, 1.5, sz);
    ctx.fillStyle = "#5a5a5a";
    ctx.fillRect(x, y + sz - 1.5, sz, 1.5); ctx.fillRect(x + sz - 1.5, y, 1.5, sz);
    if (selected) { ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 1.5; ctx.strokeRect(x + 1, y + 1, sz - 2, sz - 2); }
    if (item && item.id) {
      itemIcon(item.id, x + sz * 0.06, y + sz * 0.04, sz * 0.88);
      if (item.qty > 1) txt(String(item.qty), x + sz - 2, y + sz - 2, Math.max(10, sz * 0.44), "#ffffff", "right");
    }
  }
  // 未装备护甲槽的灰色剪影 (0头盔 1胸甲 2护腿 3靴子)
  function armorSilhouette(x, y, sz, part) {
    ctx.save(); ctx.fillStyle = "rgba(55,55,55,0.5)";
    const P = (a,b,w,h) => ctx.fillRect(x + a*sz, y + b*sz, w*sz, h*sz);
    if (part === 0) { P(0.28,0.22,0.44,0.34); P(0.22,0.34,0.56,0.16); }
    else if (part === 1) { P(0.28,0.16,0.44,0.16); P(0.20,0.30,0.60,0.42); P(0.30,0.72,0.14,0.14); P(0.56,0.72,0.14,0.14); }
    else if (part === 2) { P(0.28,0.14,0.44,0.16); P(0.24,0.32,0.22,0.54); P(0.54,0.32,0.22,0.54); }
    else { P(0.26,0.24,0.48,0.34); P(0.26,0.58,0.48,0.20); }
    ctx.restore();
  }
  // Steve 皮肤立绘 (黑底, 棕发/青衣/紫裤), 居中绘制在 (x,y,w,h) 内
  function drawSteve(x, y, w, h) {
    ctx.fillStyle = "#000000"; ctx.fillRect(x, y, w, h);
    const u = h / 16, ox = x + (w - 8 * u) / 2;
    const P = (a,b,cw,ch,col) => { ctx.fillStyle = col; ctx.fillRect(ox + a*u, y + b*u, cw*u, ch*u); };
    P(5,1,6,2,"#3f2e1e"); P(4,2,8,1,"#3f2e1e");            // 头发
    P(5,3,6,4,"#c98e5a");                                    // 脸
    P(6,4,1,1,"#3a6fd8"); P(9,4,1,1,"#3a6fd8");            // 眼
    P(5,7,6,5,"#2f9e8f");                                    // 上衣(teal)
    P(3,7,2,5,"#c98e5a"); P(13,7,2,5,"#c98e5a");            // 手臂
    P(5,12,3,4,"#4b3a8f"); P(8,12,3,4,"#4b3a8f");          // 裤子(purple)
  }

  function drawInventory(st) {
    // 携带版 UI 全屏: 不透明 MC 灰底铺满整个画面 (不透出游戏)
    ctx.fillStyle = "#c6c6c6"; ctx.fillRect(0, 0, VW, VH);
    ctx.save();
    ctx.translate(INV_OX, INV_OY); ctx.scale(INV_S, INV_S);
    const slots = invSlots(), sel = st.sel | 0;

    // ===== 实机贴图底 + 叠加真实物品 (原版图标+数量), 可点击选中/悬停提示 =====
    if (invBgReady && invBgImg) {
      ctx.drawImage(invBgImg, 0, 0, INV_W, INV_H);
      // 27 格主存储: x=16+36c, y=158+36r ; 9 格快捷栏: y=282 ; 格子 32px
      const SZ = 32, CELL = 36;
      const cellItem = [];
      for (let i = 0; i < 27; i++) {
        const r = (i / 9) | 0, c = i % 9;
        const it = slots[9 + i];
        if (it && it.id) drawItemInSlot(it, 16 + c * CELL, 158 + r * CELL, SZ);
      }
      for (let i = 0; i < 9; i++) {
        const x = 16 + i * CELL, y = 282;
        const it = slots[i];
        if (it && it.id) drawItemInSlot(it, x, y, SZ);
        if (i === sel) { ctx.strokeStyle = "#ffffff"; ctx.lineWidth = 2.5; ctx.strokeRect(x + 1, y + 1, SZ - 2, SZ - 2); }
      }
      // 悬停提示: 记录格子->物品映射给 mousemove, 在画布上画中文名 tooltip
      window.__hytInvHoverCells = cellItem;
      const hv = st.invHover | 0;
      if (hv >= 0 && hv < 36) {
        const it = slots[hv];
        if (it && it.id) {
          const r = hv < 9 ? -1 : ((hv - 9) / 9) | 0;
          const c = hv < 9 ? hv : (hv - 9) % 9;
          const cx = 16 + c * CELL + SZ / 2;
          const cy = (hv < 9 ? 282 : 158 + r * CELL) - 6;
          const nm = metaOf(it.id).n + (it.qty > 1 ? " ×" + it.qty : "");
          ctx.fillStyle = "rgba(8,8,12,0.88)";
          const tw = nm.length * 11 + 12;
          ctx.fillRect(cx - tw / 2, cy - 18, tw, 17);
          txt(nm, cx, cy - 9, 11, "#fff", "center");
        }
      }
      ctx.restore();
      return;
    }
    // fallback: 手绘 (贴图未就绪时)

    // 携带版 UI 全屏: 无独立面板外壳, 灰底已铺满画布 (对应截图 #c6c6c6)

    // ---- 左上: 4 护甲槽竖排 (x=16, y=14/50/86/122, 32格) ----
    const ASZ = 32, AX = 16;
    for (let i = 0; i < 4; i++) { const ay = 14 + i * 36; mcSlot(AX, ay, ASZ, null, false); armorSilhouette(AX, ay, ASZ, i); }

    // ---- 中上: Steve 皮肤 (黑底立绘), x=52 y=14 w=98 h=140 ----
    drawSteve(52, 14, 98, 140);

    // ---- 皮肤右下两个小格: 副手盾牌 + 附魔书 (x=152/188, y=122) ----
    mcSlot(152, 122, 32, null, false);
    // 盾牌图标
    ctx.fillStyle = "#9aa0a6";
    ctx.beginPath(); ctx.moveTo(168,128); ctx.lineTo(180,128); ctx.lineTo(180,140);
    ctx.lineTo(174,150); ctx.lineTo(168,140); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = "#5a5a5a"; ctx.lineWidth = 1; ctx.stroke();
    mcSlot(188, 122, 32, null, false);
    itemIcon("sharp", 188 + 32*0.12, 122 + 32*0.08, 32*0.8);  // 附魔书装饰格

    // ---- 右上: 合成区 (标题 + 2x2 + 箭头 + 输出) ----
    txt("合成", 232, 30, 13, "#3a3a3a", "center", "rgba(255,255,255,0.7)");
    for (let r = 0; r < 2; r++) for (let c = 0; c < 2; c++) mcSlot(196 + c*36, 44 + r*36, ASZ, null, false);
    txt("→", 278, 96, 26, "#7a7a7a", "center", "rgba(255,255,255,0.7)");
    mcSlot(300, 80, ASZ, null, false);

    // ---- 下方: 27 格主存储 (3行 x9列, x=16+36c, y=158+36r) ----
    for (let i = 0; i < 27; i++) {
      const r = (i / 9) | 0, c = i % 9;
      mcSlot(16 + c*36, 158 + r*36, ASZ, slots[9 + i], false);
    }
    // ---- 底部: 9 格快捷栏 (y=282) ----
    for (let i = 0; i < 9; i++) mcSlot(16 + i*36, 282, ASZ, slots[i], i === sel);

    ctx.restore();
  }

  // ===== 资源点记录工具 (主人带到地图里, 走到资源点点按钮记录坐标, 导给本喵) =====
  // 状态: __hytGui.recorder = { on, resType, points: [{t,x,y,z,map,mode}], hover }
  const REC_TYPES = ["diamond", "iron", "gold"];   // 钻石/铁锭/金锭 (4v4 无绿宝石)
  const REC_CN = { diamond: "钻石", iron: "铁锭", gold: "金锭", emerald: "绿宝石" };
  function recInit() {
    const g = window.__hytGui;
    if (g && !g.recorder) g.recorder = { on: false, resType: "diamond", points: [] };
  }
  recInit();
  function recPlayerPos() {
    const io = stageVarIO();
    return { x: +io.get("px") || 0, y: +io.get("py") || 0, z: +io.get("pz") || 0 };
  }
  function recAdd() {
    recInit();
    const g = window.__hytGui, r = g.recorder;
    const p = recPlayerPos();
    r.points.push({ t: r.resType, x: +p.x.toFixed(2), y: +p.y.toFixed(2), z: +p.z.toFixed(2),
                    map: g.map || "", mode: g.mode || "" });
    console.log("[REC] add", r.points[r.points.length - 1]);
    return r.points.length;
  }
  function recUndo() {
    recInit(); const r = window.__hytGui.recorder;
    if (r.points.length) r.points.pop();
  }
  function recClear() { recInit(); window.__hytGui.recorder.points = []; }
  function recExport() {
    recInit();
    const g = window.__hytGui, r = g.recorder;
    const payload = JSON.stringify({ map: g.map || "", mode: g.mode || "", points: r.points }, null, 2);
    window.__hytRecData = payload;
    try { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(payload); } catch (e) {}
    console.log("[REC] EXPORT ===\n" + payload + "\n=== END EXPORT");
    return payload;
  }
  // 记录面板布局 (画布坐标)
  const REC_PANEL = { x: 12, y: 40, w: 250, h: 250 };
  function recBtnRects() {
    const P = REC_PANEL;
    const r = [];
    // 资源类型三按钮
    REC_TYPES.forEach((t, i) => r.push({ id: "type:" + t, x: P.x + 12 + i * 76, y: P.y + 36, w: 70, h: 26 }));
    // 记录 / 撤销 / 清空 / 导出
    r.push({ id: "add",   x: P.x + 12, y: P.y + 72,  w: 110, h: 30 });
    r.push({ id: "undo",  x: P.x + 130, y: P.y + 72,  w: 50,  h: 30 });
    r.push({ id: "clear", x: P.x + 188, y: P.y + 72,  w: 50,  h: 30 });
    r.push({ id: "export",x: P.x + 12, y: P.y + 108, w: 226, h: 28 });
    return r;
  }
  function recClick(sx, sy) {
    recInit();
    const g = window.__hytGui;
    if (!g.recorder.on) return false;
    const x = sx * VW, y = sy * VH;
    for (const b of recBtnRects()) {
      if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
        if (b.id.indexOf("type:") === 0) g.recorder.resType = b.id.slice(5);
        else if (b.id === "add") recAdd();
        else if (b.id === "undo") recUndo();
        else if (b.id === "clear") recClear();
        else if (b.id === "export") recExport();
        return true;
      }
    }
    // 点面板内任意处(非按钮)消费掉; 点面板外不消费
    const P = REC_PANEL;
    return (x >= P.x && x <= P.x + P.w && y >= P.y && y <= P.y + P.h);
  }
  function drawRecorder() {
    recInit();
    const g = window.__hytGui, r = g.recorder, P = REC_PANEL;
    ctx.fillStyle = "rgba(8,12,20,0.90)"; ctx.fillRect(P.x, P.y, P.w, P.h);
    ctx.strokeStyle = "#5fd0ff"; ctx.lineWidth = 2; ctx.strokeRect(P.x + 1, P.y + 1, P.w - 2, P.h - 2);
    txt("资源点记录 (F9 开关)", P.x + 12, P.y + 18, 13, "#7fe0ff", "left");
    txt("地图: " + (g.map || "-") + "  " + (g.mode || ""), P.x + 12, P.y + 32, 9, "#aaa", "left");
    // 资源类型按钮
    REC_TYPES.forEach((t, i) => {
      const b = recBtnRects()[i];
      const on = r.resType === t;
      ctx.fillStyle = on ? "#2a7a3a" : "#33404f"; ctx.fillRect(b.x, b.y, b.w, b.h);
      ctx.strokeStyle = on ? "#8fffa8" : "#66788a"; ctx.lineWidth = 1; ctx.strokeRect(b.x, b.y, b.w, b.h);
      const col = t === "diamond" ? "#8fe6ff" : t === "gold" ? "#ffe066" : "#e8eaed";
      txt(REC_CN[t], b.x + b.w / 2, b.y + b.h / 2 + 4, 12, col, "center");
    });
    // add / undo / clear / export
    const B = recBtnRects();
    const acts = [
      { b: B[3], label: "● 记录当前坐标", bg: "#2f6fd0" },
      { b: B[4], label: "撤销", bg: "#5a4a2a" },
      { b: B[5], label: "清空", bg: "#7a2a2a" },
      { b: B[6], label: "导出数据 (复制+下载)", bg: "#2a7a5a" },
    ];
    for (const a of acts) {
      ctx.fillStyle = a.bg; ctx.fillRect(a.b.x, a.b.y, a.b.w, a.b.h);
      ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.lineWidth = 1; ctx.strokeRect(a.b.x, a.b.y, a.b.w, a.b.h);
      txt(a.label, a.b.x + a.b.w / 2, a.b.y + a.b.h / 2 + 4, 11, "#fff", "center");
    }
    // 已记录点列表 (最多显示 5 条)
    txt("已记录 " + r.points.length + " 点:", P.x + 12, P.y + 148, 11, "#ffd23f", "left");
    const show = r.points.slice(-5);
    show.forEach((pt, i) => {
      txt((REC_CN[pt.t] || pt.t) + " (" + pt.x + ", " + pt.y + ", " + pt.z + ")",
          P.x + 20, P.y + 165 + i * 15, 10, "#ddd", "left");
    });
    if (r.points.length > 5) txt("...还有 " + (r.points.length - 5) + " 点 (导出查看全部)",
          P.x + 20, P.y + 165 + 5 * 15, 9, "#888", "left");
  }

  function drawGuiOverlay() {
    // 主城信息面板精灵只在主城(scene==0)显示, 等待/对局时隐藏 (JS 控制, 绕开坏掉的 Scratch 块)
    try {
      const rt = Scratch.vm && Scratch.vm.runtime;
      const ct = rt && rt.targets.find(function (t) { return t.getName && t.getName() === "主城面板"; });
      if (ct) {
        const st0 = (typeof window !== "undefined" && window.__hytGui) || {};
        const want = (st0.scene | 0) === 0;
        if (ct.visible !== want) ct.setVisible(want);
      }
    } catch (e) {}
    // 对局场景: 强制隐藏 sb3 原生"物品栏"精灵 (9造型), 避免与 overlay 的 drawSurvivalHud 双快捷栏重叠。
    // 原生物品栏精灵靠 state==0&&hideHUD==0 就 show 在 (0,-167), 两套叠加导致"物品栏重复"。
    try {
      const rt = Scratch.vm && Scratch.vm.runtime;
      // [dedup] 对局时把原生 HUD 精灵全部隐藏 (物品栏 + 状态栏), 只留 overlay 一套
      const sc = (window.__hytGui && window.__hytGui.scene) | 0;
      ["物品栏", "状态栏"].forEach(function (nm) {
        const it = rt && rt.targets.find(function (t) { return t.getName && t.getName() === nm; });
        if (it) {
          const want = sc !== 3;   // 只有非对局才允许原生精灵显示
          if (it.visible !== want) it.setVisible(want);
        }
      });
    } catch (e) {}
    if (!ensureCanvas()) return;
    const st = (typeof window !== "undefined" && window.__hytGui) || {};
    const scene = st.scene | 0;
    ctx.clearRect(0, 0, VW, VH);
    if (scene === 2) { closeShop(); drawWait(st); return; }
    if (scene === 3) {
      tickResources(1 / 60);
      recInit();
      if (st.invOpen) {
        // 背包全屏: 不画记分板/HUD, 整个 overlay 就是携带版 UI 背包
        drawInventory(st);
      } else {
        drawGame(st, false);
        if (st.shop && st.shop.open) drawShop(st);
      }
      // 资源点记录面板 (浮在最上, 与背包/商店并存也能看坐标)
      if (st.recorder && st.recorder.on) drawRecorder();
      // [inv-drag] 光标持有物跟随鼠标 (原版手感)
      if (st.invOpen && st.held && st.held.id) {
        const mx = window.__hytMouseX, my = window.__hytMouseY;
        if (mx != null && my != null) {
          const cvEl = (typeof vm !== "undefined" && vm.runtime && vm.runtime.renderer) ? vm.runtime.renderer.canvas : null;
          if (cvEl) {
            const r = cvEl.getBoundingClientRect();
            const gx = ((mx - r.left) / r.width) * VW, gy = ((my - r.top) / r.height) * VH;
            drawItemInSlot(st.held, gx - 16, gy - 16, 32);
          }
        }
      }
      return;
    }
    closeShop();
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
    // [only-4-maps] 白名单: 流程图(lobby/bwlobby/wait) + 4 张官方图, 其余拒绝加载
    const FLOW_MAPS = ["lobby", "bwlobby", "wait"];
    if (typeof name === "string" && name.indexOf("g") === 0 && ONLY_MAPS.indexOf(name) < 0) {
      console.warn("[only-4-maps] 隐藏地图已拦截, 降级到 g1:", name);
      name = "g1";   // 不直接 return, 否则 ?map=g0 会让流程卡在 scene=0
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
  window.__hytStartWaiting = (mode) => { pendingWaitMode = mode; startWaiting(mode); };

  // 点 NPC 进入对应流程 (crosshair 射线 vs 竖直圆柱)
  let lastEntClick = 0;
  // [attack] 近战攻击状态: 冷却 + 血量 (原版 20 血 = 10 心)
  let lastAttackAt = 0;
  const ATTACK_CD = 500;   // ms, 原版剑 0.5s
  const ENT_HP = {};       // name -> 剩余血 (默认 20)
  function hpOf(e) { if (ENT_HP[e.name] == null) ENT_HP[e.name] = 20; return ENT_HP[e.name]; }
  function tryAttack(sx, sy) {
    const g = (typeof window !== "undefined" && window.__hytGui) || {};
    if ((g.scene | 0) !== 3) return false;
    const now = performance.now();
    if (now - lastAttackAt < ATTACK_CD) return false;
    const io = stageVarIO();
    const px = io.get("px"), py = io.get("py") + 1.62, pz = io.get("pz");
    const yaw = io.get("yaw") * Math.PI / 180, pitch = io.get("pitch") * Math.PI / 180;
    const cp = Math.cos(pitch);
    const fX = Math.sin(yaw) * cp, fY = Math.sin(pitch), fZ = -Math.cos(yaw) * cp;
    let best = null, bd = 4.0;   // 原版近战距离 3 格
    for (const e of entities) {
      if (e.kind !== "player" || e.teamIdx === (g.teamIdx | 0)) continue; // 不打队友
      const dx = e.x - px, dy = (e.y + 0.9) - py, dz = e.z - pz;
      const t = dx * fX + dy * fY + dz * fZ;
      if (t < 0 || t > 3.2) continue;
      const cx = dx - fX * t, cy = dy - fY * t, cz = dz - fZ * t;
      if (Math.hypot(cx, cy, cz) > 1.15) continue;
      if (t < bd) { bd = t; best = e; }
    }
    if (!best) return false;
    lastAttackAt = now;
    // 伤害: 手持剑更高, 空手 1 心
    const heldId = (function(){ const sl = invSlots(), k = g.sel|0; return sl[k] && sl[k].id; })();
    const dmg = /sword/.test(heldId||"") ? 3 : (/knockback/.test(heldId||"") ? 2 : 1);
    ENT_HP[best.name] = Math.max(0, hpOf(best) - dmg);
    // 击退: 沿视线方向推开
    if (best.x != null) { best.x += fX * 0.9; best.z += fZ * 0.9; }
    g.kills = (g.kills|0) + (ENT_HP[best.name] <= 0 ? 1 : 0);
    window.__hytLastHit = { name: best.name, hp: ENT_HP[best.name], dmg, at: now };
    return true;
  }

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
    else if (a.mode) { pendingWaitMode = a.mode; bootMap("wait"); }
    else if (a.shop) openShop();
    return true;   // 命中实体: 调用方拦截事件, 不触发放方块
  }
  // NPC 交互: 右键 (主人指定) / 左键点按 (触屏模式 tap 也是 button 0) 都触发;
  // 点击哪个屏幕位置就从那里发射线 (点到哪交互哪, 不要求对准中心准星);
  // 命中实体时 stopPropagation, 这次按压既不挖矿也不放方块
  window.addEventListener("mousedown", (e) => {
    if (e.button !== 2 && e.button !== 0) return;
    DIAG.clicks++; DIAG.lastBtn = e.button;
    let sx, sy;
    try {
      const cv = vm.runtime.renderer.canvas;
      const r = cv.getBoundingClientRect();
      sx = (e.clientX - r.left) / r.width;
      sy = (e.clientY - r.top) / r.height;
      DIAG.lastPos = sx.toFixed(2) + "," + sy.toFixed(2);
    } catch (err) { DIAG.lastPos = "err"; return; }
    DIAG.uiState = (function () { try { return +stageVarIO().get("uiState") || 0; } catch (er) { return "?"; } })();
    // 资源点记录面板打开时: 点击由记录面板消费 (最高优先级)
    if (recClick(sx, sy)) { e.stopPropagation(); e.preventDefault(); return; }
    // 商店打开时: 点击由商店消费(购买/切页/关闭), 不穿透到挖矿/放方块/NPC
    if (shopClick(sx, sy)) { e.stopPropagation(); e.preventDefault(); return; }
    // 背包打开时: 点格子选中, 点面板外关闭, 点面板内消费掉不穿透挖矿/NPC
    try {
      const g0 = window.__hytGui;
      if (g0 && g0.invOpen && (g0.scene | 0) === 3) {
        const x = sx * VW, y = sy * VH;
        const inPanel = x >= INV_OX && x <= INV_OX + INV_W * INV_S &&
                        y >= INV_OY && y <= INV_OY + INV_H * INV_S;
        if (!inPanel) { g0.invOpen = false; }
        else {
          // [inv-drag] 原版背包交互: 点格拾起/放下, 空格拆半, 点击空白放回
          try {
            const ix = (x - INV_OX) / INV_S, iy = (y - INV_OY) / INV_S;
            const CELL = 36, SZ = 32;
            let slot = -1;
            if (iy >= 282 && iy <= 282 + SZ) {
              const c = Math.floor((ix - 16) / CELL);
              if (c >= 0 && c < 9 && (ix - 16) - c * CELL <= SZ) slot = c;
            } else if (iy >= 158 && iy <= 158 + 3 * CELL) {
              const rr = Math.floor((iy - 158) / CELL), c = Math.floor((ix - 16) / CELL);
              if (rr >= 0 && rr < 3 && c >= 0 && c < 9 && (ix - 16) - c * CELL <= SZ) slot = 9 + rr * 9 + c;
            }
            // 点到格子: 拾起/放下
            if (slot >= 0) {
              const cur = invSlots()[slot];
              const half = !!(window.__hytSpaceHeld);
              if (!g.held || !g.held.id) {
                // 空手点击 -> 拾起整叠 (按住空格拾一半)
                if (cur && cur.id) {
                  const take = half ? Math.max(1, Math.ceil((cur.qty|0)/2)) : (cur.qty|0);
                  g.held = { id: cur.id, qty: take };
                  takeFromSlot(cur.id, take);
                }
              } else {
                // 手持物品点击 -> 放下 (同物品叠加, 不同物品交换)
                if (!cur || !cur.id) {
                  addToSlot(g.held.id, g.held.qty); g.held = null;
                } else if (cur.id === g.held.id) {
                  addToSlot(g.held.id, g.held.qty); g.held = null;
                } else {
                  // 交换: 把格子物品捡起, 放下手里的
                  const oldId = cur.id, oldQty = cur.qty | 0;
                  takeFromSlot(oldId, oldQty);
                  addToSlot(g.held.id, g.held.qty);
                  g.held = { id: oldId, qty: oldQty };
                }
              }
              e.stopPropagation(); e.preventDefault(); return;
            }
            // 点到背包外 (但还在画布): 丢弃手持物
            if (g.held && g.held.id) {
              g.held = null;  // 原版: 拖出背包松开 = 丢弃
              e.stopPropagation(); e.preventDefault(); return;
            }
          } catch (er) {}
          // 屏幕坐标 -> 贴图内坐标 (原 hover 逻辑)
          const ix = (x - INV_OX) / INV_S, iy = (y - INV_OY) / INV_S;
          const CELL = 36, SZ = 32;
          // 快捷栏 9 格: y=282..314
          if (iy >= 282 && iy <= 282 + SZ) {
            const c = Math.floor((ix - 16) / CELL);
            if (c >= 0 && c < 9 && (ix - 16) - c * CELL <= SZ) g0.sel = c;
          } else if (iy >= 158 && iy <= 158 + 3 * CELL) {
            // 27 格存储: y=158..266 ; 映射到快捷栏选中格 (前9)
            const rr = Math.floor((iy - 158) / CELL), c = Math.floor((ix - 16) / CELL);
            if (rr >= 0 && rr < 3 && c >= 0 && c < 9) g0.invHover = 9 + rr * 9 + c;
          }
        }
        e.stopPropagation(); e.preventDefault(); return;
      }
    } catch (er) {}
    // [attack] 对局中左键: 优先攻击准星前的敌队玩家
    try {
      const gg = window.__hytGui || {};
      if ((gg.scene|0) === 3 && e.button === 0 && tryAttack(sx, sy)) {
        e.stopPropagation(); e.preventDefault(); return;
      }
    } catch (er) {}
    const okHit = onEntClick(false, sx, sy);
    DIAG.hit = okHit ? "命中!" : "未命中";
    if (okHit) e.stopPropagation();
  }, true);
  // 背包格子悬停: 计算 hover 格索引, 由 drawInventory 画中文名 tooltip
  window.addEventListener("mousemove", (e) => {
    window.__hytMouseX = e.clientX; window.__hytMouseY = e.clientY;
    const g = window.__hytGui;
    if (!g || !g.invOpen || (g.scene | 0) !== 3) { if (g) g.invHover = -1; return; }
    try {
      const cv = vm.runtime.renderer.canvas, r = cv.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * VW;
      const y = ((e.clientY - r.top) / r.height) * VH;
      const ix = (x - INV_OX) / INV_S, iy = (y - INV_OY) / INV_S;
      const CELL = 36, SZ = 32;
      let h = -1;
      if (iy >= 282 && iy <= 282 + SZ) { const c = Math.floor((ix - 16) / CELL); if (c >= 0 && c < 9) h = c; }
      else if (iy >= 158 && iy <= 158 + 3 * CELL) {
        const rr = Math.floor((iy - 158) / CELL), c = Math.floor((ix - 16) / CELL);
        if (rr >= 0 && rr < 3 && c >= 0 && c < 9) h = 9 + rr * 9 + c;
      }
      g.invHover = h;
    } catch (er) {}
  }, true);
  // [inv-drag] 追踪空格 (按住点击 = 拆分半堆)
  window.addEventListener("keydown", e => { if (e.code === "Space") window.__hytSpaceHeld = true; }, true);
  window.addEventListener("keyup",   e => { if (e.code === "Space") window.__hytSpaceHeld = false; }, true);
  window.addEventListener("blur", () => { window.__hytSpaceHeld = false; });
  // E 开关背包 / 数字键切换快捷栏 / ESC 关闭商店或背包
  window.addEventListener("keydown", (e) => {
    const g = window.__hytGui;
    if (!g) return;
    const inGame = (g.scene | 0) === 3;
    const k = e.key;
    // 数字键 1-9: 切换快捷栏选中格 (背包界面和游戏中都可用)
    if (inGame && /^[1-9]$/.test(k)) {
      g.sel = parseInt(k, 10) - 1;
      if (g.invOpen || (g.shop && g.shop.open)) { e.stopPropagation(); e.preventDefault(); }
      return;
    }
    // F9: 开关资源点记录工具 (仅对局)
    if (k === "F9") {
      recInit();
      const r = window.__hytGui.recorder;
      r.on = !r.on;
      console.log("[REC] recorder", r.on ? "ON" : "OFF");
      e.stopPropagation(); e.preventDefault();
      return;
    }
    // E 键: 开关完整背包 (与商店互斥)
    if (inGame && (k === "e" || k === "E")) {
      if (g.shop && g.shop.open) closeShop();
      // [inv-drag] 关背包时把光标持有物归还库存, 防止物品丢失
      if (g.invOpen && g.held && g.held.id) {
        const id = g.held.id, q = g.held.qty | 0;
        g.inventory[id] = ((g.inventory[id] | 0) + q);
        g.held = null;
      }
      g.invOpen = !g.invOpen;
      if (g.invOpen) { try { if (document.pointerLockElement) document.exitPointerLock(); } catch (er) {} }
      e.stopPropagation(); e.preventDefault();
      return;
    }
    // ESC: 先关商店, 再关背包
    if (k === "Escape") {
      if (g.shop && g.shop.open) { closeShop(); e.stopPropagation(); return; }
      if (g.invOpen) { g.invOpen = false; e.stopPropagation(); return; }
    }
  }, true);

  // [no-recorder] 坐标上报已禁用: 点位已固化进扩展, 不再需要记录器
  // (原上报定时器移除; /api/pos 不再被本扩展调用)

  // 验证钩子: 无头浏览器拿不到 pointer lock, 自动化测试直接调这个触发 NPC 点击
  window.__hytClickEnt = () => onEntClick("test");
  // 验证钩子: 商店/资源状态 (无头浏览器自动化用)
  window.__hytShop = () => {
    const g = (typeof window !== "undefined" && window.__hytGui) || {};
    return { open: !!(g.shop && g.shop.open), tab: g.shop && g.shop.tab,
             wallet: JSON.parse(JSON.stringify(g.wallet || {})),
             inventory: JSON.parse(JSON.stringify(g.inventory || {})) };
  };
  window.__hytBeds = () => (data && data.beds) ? data.beds.map(b => ({ team: b.team, x: b.x, y: b.y, z: b.z, head: b.head })) : [];
  window.__hytOpenShop = () => openShop();
  window.__hytBuy = (tab, idx) => buyItem(tab, idx);
  window.__hytClickShop = (sx, sy) => shopClick(sx, sy);
  // 验证钩子: 基岩版背包状态
  window.__hytInv = () => {
    const g = (typeof window !== "undefined" && window.__hytGui) || {};
    return { open: !!g.invOpen, sel: g.sel | 0, slots: invSlots() };
  };
  window.__hytToggleInv = () => { const g = window.__hytGui; if (g) g.invOpen = !g.invOpen; };
  // 验证钩子: 资源点记录工具
  window.__hytRec = () => { recInit(); return JSON.parse(JSON.stringify(window.__hytGui.recorder)); };
  window.__hytRecOn = (v) => { recInit(); window.__hytGui.recorder.on = !!v; };
  window.__hytRecSetType = (t) => { recInit(); if (REC_TYPES.indexOf(t) >= 0) window.__hytGui.recorder.resType = t; };
  window.__hytRecAdd = () => recAdd();
  window.__hytRecExport = () => recExport();
  window.__hytRecClick = (sx, sy) => recClick(sx, sy);
  // 验证钩子: 直接切图 (测加载性能用)
  window.__hytBootMap = (n) => bootMap(n);
  // 验证钩子: 已建网格分区数 (测画面填满速度用)
  window.__hytBuilt = () => built.size;
  window.__hytPartDiag = () => {
    const io = stageVarIO();
    const px = io.get("px"), py = io.get("py"), pz = io.get("pz");
    const cx = Math.floor(px / PART), cz = Math.floor(pz / PART);
    const seg = Math.floor((py - data.minY) / SEG_H);
    const key = cx + "," + cz + "," + seg;
    const b = built.get(key);
    let total = 0; for (const v of built.values()) total += v.faces || 0;
    return { cam: [px, py, pz], partKey: key, partFaces: b ? b.faces : -1,
             totalFaces: total, builtCount: built.size,
             dataRange: data ? [data.minX, data.minY, data.minZ, data.W, data.H, data.D] : null };
  };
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
  // BW 大厅 5 根玻璃台座 (主人圈出的柱子, 玻璃块顶面 y=53): 中间「4队4人」, 两侧其余模式
  // 名牌样式对照实机: 上行小字「在线: 0 | 房间: N」(白字绿数字), 下行黄色模式名
  const BW_MODE_NPCS_ALL = [
    { name: "8队单人", x: -22.5, y: 53.0, z: -3.5, room: 2, mode: "8队单人" },
    { name: "4队4人",  x: -22.5, y: 53.0, z:  0.5, room: 21, mode: "4队4人" },
    { name: "8队双人", x: -22.5, y: 53.0, z:  4.5, room: 3, mode: "8队双人" },
    { name: "枪械起床", x: -21.5, y: 53.0, z: -6.5, room: 7, mode: "枪械起床" },
    { name: "练习场",  x: -21.5, y: 53.0, z:  7.5, room: 1, mode: "练习场" },
  ];
  // [only-4-maps] 只保留「4队4人」模式 NPC (其他模式没有官方点位地图)
  const BW_MODE_NPCS = BW_MODE_NPCS_ALL.filter(n => n.mode === "4队4人");
  // 等待大厅: 玩家陆续加入 (每 1.2-3s 一人), 人齐后 3 秒倒计时 -> 随机进该模式的一张地图
  // 状态机用独立 setInterval 驱动, 不挂在 drawEntities/Scratch 帧循环上——
  // 玩家掉出地图等异常不会中断等待 (之前挂帧循环上, 玩家掉虚空时等待永远卡住)
  let waitTimer = null;
  function stopWaitingTimer() { if (waitTimer) { clearInterval(waitTimer); waitTimer = null; } }
  function startWaiting(mode) {
    const mm = mapMeta();
    const need = (mm && mm.quota && mm.quota[mode]) || BW_QUOTA[mode] || 8;
    waitState = { mode, need, count: 1,
                  nextJoin: performance.now() + 1500 + Math.random() * 1200, startAt: 0 };
    nameDirty = true;
    stopWaitingTimer();
    waitTimer = setInterval(() => updateWaiting(performance.now()), 150);
  }
  function updateWaiting(now) {
    const w = waitState; if (!w) return;
    if (w.count < w.need && now >= w.nextJoin) {
      w.count++;
      w.nextJoin = now + 1200 + Math.random() * 1800;
      nameDirty = true;
    }
    if (w.count >= w.need) {
      if (!w.startAt) { w.startAt = now + 3000; nameDirty = true; }
      else if (now >= w.startAt) {
        const mm = mapMeta();
        const list = (mm && mm.modes && mm.modes[w.mode]) || [];
        waitState = null;
        stopWaitingTimer();
        if (list.length) bootMap(list[(Math.random() * list.length) | 0]);
        return;
      }
    }
    // 动态 GUI: 等待人数/倒计时实时同步
    syncGui({ wait: { on: true, count: w.count, need: w.need, startAt: w.startAt, mode: w.mode } });
    // 等待大厅真人: 人数随 count 变化 -> 动态增删实体 + 重建名牌纹理
    if (mapName === "wait" && api && data) syncWaitEntities(w.count);
  }

  // 等待大厅: 让玩家实体数量跟随房间人数 (多于就隐藏, 少于就补上)
  function syncWaitEntities(count) {
    if (!entities.length && entReady) return;
    const want = Math.min(16, Math.max(1, count | 0));
    const players = entities.filter(function (e) { return e.kind === "player"; });
    if (players.length === want && entNames && entNames.length === want) return;
    const sx0 = data.spawn.x, sy = data.spawn.y, sz0 = data.spawn.z;
    // 增删到目标数量
    while (players.length < want) {
      const i = players.length;
      let p = walkable.length ? walkable[(i * 7) % walkable.length] : null;
      if (!p) p = { x: sx0 + Math.cos(i * 1.3) * (4 + i), y: sy + 0.1, z: sz0 + Math.sin(i * 1.3) * (4 + i) };
      const e = { kind: "player", name: orderedNames()[i % orderedNames().length], nameIdx: i,
                  x: p.x, y: p.y, z: p.z, tx: p.x, ty: p.y, tz: p.z,
                  yaw: Math.atan2(sx0 - p.x, -(sz0 - p.z)),
                  speed: 1.6 + (i % 3) * 0.4, phase: Math.random() * 6.28, wait: 0, moving: false };
      entities.push(e); players.push(e);
    }
    while (players.length > want) {
      const e = players.pop();
      const idx = entities.indexOf(e); if (idx >= 0) entities.splice(idx, 1);
    }
    // 重建名牌纹理 (名字列表 = 当前玩家)
    entNames = players.map(function (p, i) { return { player: true, text: p.name }; });
    players.forEach(function (p, i) { p.nameIdx = i; });
    nameDirty = true;
    try { buildEntityTexture(entNames); } catch (e) {}
  }
  // 名牌改为两行 (红名 + 在线人数), tile 放大到 192x48
  const ENT_W = 768, ENT_H = 256, NAME_W = 192, NAME_H = 48, NAME_PER_ROW = 4;
  let entImg = null, entReady = false, entBodyMesh = null, entNameMesh = null;
  let entities = [], walkable = [], entLastT = 0;
  let entNames = null, entFlip = 3;   // 名牌纹理翻转: 实测 Simple3D UV 需 H+V 翻转才是正字
  let onlineDirty = false;            // 每 10 秒刷新一次「在线玩家: N」(面板 + NPC 名牌同步)
  let nameDirty = false;              // 等待大厅状态文字变了 -> 下一帧重建名牌纹理
  let pendingWaitMode = null;         // 在 BW 大厅点模式 NPC 时记下要玩的模式
  let waitState = null;               // 等待大厅状态机 {mode,need,count,nextJoin,startAt}
  let signEnt = null;                 // 等待大厅中央的悬浮状态牌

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
  function initGameEntities() {
    // 床分组: 有些地图 beds 的 team 字段全错(如 g14 全是1), 改按空间位置聚类。
    // 距离 <8 格的床归为同一队(一张床的 head/foot 相邻), 得到最多 4 个岛。
    const allBeds = (data.beds || []).slice();
    const clusters = [];
    for (const b of allBeds) {
      let hit = clusters.find(c => Math.hypot(c.x - b.x, c.z - b.z) < 8);
      if (!hit) { hit = { x: b.x, z: b.z, beds: [] }; clusters.push(hit); }
      hit.beds.push(b);
    }
    // 按到地图中心的方向排序: 北/西/南/东 -> 红/蓝/绿/黄 (与 BED_TEAMS 一致)
    const cx0 = (data.minX + data.W / 2), cz0 = (data.minZ + data.D / 2);
    clusters.sort((a, b) => {
      const ang = c => Math.atan2(c.z - cz0, c.x - cx0);
      return ang(a) - ang(b);
    });
    const bedsByTeam = {};
    clusters.slice(0, 4).forEach((c, i) => { bedsByTeam[i] = c.beds; });
    const names = [];
    const TEAM_NAME = ["红队", "蓝队", "绿队", "黄队"];
    for (let t = 0; t < 4; t++) {
      const tb = bedsByTeam[t];
      if (!tb || !tb.length) continue;
      const foot = tb.find(b => !b.head) || tb[0];
      // 找床周围的可站立点 (3 格内), 村民站这里; 找不到就用床上方
      const spots = [];
      for (let dx = -3; dx <= 3 && spots.length < 8; dx++)
        for (let dz = -3; dz <= 3 && spots.length < 8; dz++) {
          const x = foot.x + dx, z = foot.z + dz;
          for (let y = foot.y + 3; y >= foot.y - 2; y--) {
            const e = entryAt(x, y, z);
            if (e && !e.water && e.shape !== "skip" && !blockedHere(x, y + 1, z) && !blockedHere(x, y + 2, z)) {
              spots.push({ x: x + 0.5, y: y + 1, z: z + 0.5 }); break;
            }
          }
        }
      if (!spots.length) spots.push({ x: foot.x + 0.5, y: foot.y + 1, z: foot.z + 1.5 });
      // 村民: 床边第一个点 (名牌由 buildEntityTexture 画)
      names.push({ villager: true, text: "村民" });
    }
    // 名牌纹理先建好 (村民 tile)
    buildEntityTexture(names);
    let villagerIdx = 0;
    for (let t = 0; t < 4; t++) {
      const tb = bedsByTeam[t];
      if (!tb || !tb.length) continue;
      const foot = tb.find(b => !b.head) || tb[0];
      const cx = (data.minX + data.W / 2), cz = (data.minZ + data.D / 2);
      const dirx = Math.sign(cx - foot.x) || 1, dirz = Math.sign(cz - foot.z) || 1;
      // 村民站位: 床头朝中心方向 2 格, 站地面
      let vx = foot.x + dirx * 2, vz = foot.z + dirz * 2, vy = foot.y + 1;
      for (let y = foot.y + 3; y >= foot.y - 2; y--) {
        const e = entryAt(vx, y, vz);
        if (e && !e.water && e.shape !== "skip") { vy = y + 1; break; }
      }
      entities.push({ kind: "villager", name: "村民", nameIdx: villagerIdx++,
                      teamIdx: t, action: { shop: true },
                      x: vx + 0.5, y: vy, z: vz + 0.5, tx: vx + 0.5, ty: vy, tz: vz + 0.5,
                      yaw: Math.atan2(-dirx, -dirz), speed: 0, phase: 0, moving: false });
      // 每队 2 个人机: 穿队服, 在床附近来回走
      const around = [];
      for (let dx = -5; dx <= 5; dx += 2) for (let dz = -5; dz <= 5; dz += 2) {
        const x = foot.x + dx, z = foot.z + dz;
        for (let y = foot.y + 3; y >= foot.y - 2; y--) {
          const e = entryAt(x, y, z);
          if (e && !e.water && e.shape !== "skip" && !blockedHere(x, y + 1, z)) {
            around.push({ x: x + 0.5, y: y + 1, z: z + 0.5 }); break;
          }
        }
      }
      if (!around.length) around.push({ x: vx + 0.5, y: vy, z: vz + 0.5 });
      for (let k = 0; k < 2; k++) {
        const p = around[(k * 3 + 1) % around.length];
        const e2 = { kind: "player", name: (TEAM_NAME[t] + "人机" + (k + 1)),
                     nameIdx: t * 2 + k + 4, teamIdx: t, bot: true,
                     x: p.x, y: p.y, z: p.z, tx: p.x, ty: p.y, tz: p.z,
                     yaw: Math.random() * 6.28, speed: 1.4 + Math.random() * 0.8,
                     phase: Math.random() * 6.28, wait: 0, moving: false, roam: around };
        entities.push(e2);
      }
    }
    // 人机名牌: 村民 tile 在前, 再来人机名字 (玩家名字典)
    const botNames = names.slice();
    for (let t = 0; t < 4; t++) for (let k = 0; k < 2; k++)
      botNames.push({ player: true, text: orderedNames()[(t * 2 + k + 1) % orderedNames().length] });
    buildEntityTexture(botNames);
    // mesh
    if (!api) { entities.length = 0; return; }
    entBodyMesh = new api.Mesh("hyt_entities_body");
    entBodyMesh.uploadUsage = api.gl.DYNAMIC_DRAW;
    const tb = entBodyMesh.myData.texture ?? (entBodyMesh.myData.texture = new api.Texture2D(entBodyMesh));
    tb.main.setTexture(entImg, ENT_W, ENT_H, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
    entBodyMesh.myData.blending = "overwrite color (fastest for opaque)";
    api.meshes.set(entBodyMesh.name, entBodyMesh); entBodyMesh.update();
    entNameMesh = new api.Mesh("hyt_entities_name");
    entNameMesh.uploadUsage = api.gl.DYNAMIC_DRAW;
    const tn = entNameMesh.myData.texture ?? (entNameMesh.myData.texture = new api.Texture2D(entNameMesh));
    tn.main.setTexture(entImg, ENT_W, ENT_H, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
    entNameMesh.myData.blending = "default";
    api.meshes.set(entNameMesh.name, entNameMesh); entNameMesh.update();
    window.__hytEnt = () => entities.map(e => ({ n: e.name, k: e.kind, team: e.teamIdx,
                                                  x: +e.x.toFixed(2), z: +e.z.toFixed(2) }));
  }

  function initEntities() {
    if (!data || entities.length) return;
    const sx = Math.round(data.spawn.x), sz = Math.round(data.spawn.z);
    const baseY = groundYLocal(sx, sz);
    // 对局地图 (g*): 布各队人机 + 床边村民商店 (不再跳过)
    const isGame = /^g\d+$/.test(mapName);
    if (isGame) { initGameEntities(); return; }
    if (mapName !== "lobby" && mapName !== "bwlobby" && mapName !== "wait") return;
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
    } else if (mapName === "bwlobby") {
      BW_MODE_NPCS.forEach(n => names.push({ bw: true, name: n.name, room: n.room }));
    } else if (mapName === "wait") {
      // 等待大厅: 玩家陆续加入 -> 生成真实人形实体 (不再用悬浮状态牌)
      // 名牌只放真实玩家名字, 人数跟随 waitState.count 动态增减
      const wc = (waitState && waitState.count) || 1;
      const shown = Math.min(16, Math.max(1, wc));
      for (let i = 0; i < shown; i++) names.push({ player: true, text: orderedNames()[i % orderedNames().length] });
    }
    buildEntityTexture(names);
    if (mapName === "lobby") {
      // NPC_SLOTS 里剩下的 4 个 null 槽位: 不生成实体也不占名牌, 位置先空着
      // 玩家: 前 2 位留在出生点附近 (一进大厅就能看到人), 其余散布整张地图
      PLAYER_IDS.forEach((t, i) => {
        const p = i < 2 ? pickAngle(i * 180 + Math.random() * 30, 5 + Math.random() * 2)
                        : pickAny();
        const q = wanderTarget(p);
        entities.push({ kind: "player", name: t, nameIdx: i,
                        x: p.x, y: p.y, z: p.z, tx: q.x, ty: q.y, tz: q.z,
                        yaw: Math.random() * Math.PI * 2, speed: 2.2 + Math.random() * 1.6,
                        phase: Math.random() * 6.28, wait: 0, moving: false });
      });
      // NPC: 外观暂时统一用史蒂夫人形, 站到红羊毛广场原装的海晶灯柱台座上 (主人指定「搞到这些柱子上」)
      // 12 个槽 (8 个有名字 + 4 个空) 依次落座, 剩下 2 根柱子完全空着
      // 点「起床战争」NPC -> 进入起床战争大厅 (中国版: 点击进入小游戏)
      const pillars = buildPillars();
      const fallback = { x: data.spawn.x, y: groundYLocal(sx, sz) + 3, z: data.spawn.z - 5 };
      NPC_IDS.forEach((t, i) => {
        const p = pillars[i] || fallback;
        entities.push({ kind: "npc", name: t, nameIdx: PLAYER_IDS.length + i,
                        online: NPC_ONLINE[i],
                        action: t === "起床战争" ? { map: "bwlobby" } : null,
                        x: p.x, y: p.y, z: p.z, tx: p.x, ty: p.y, tz: p.z,
                        yaw: Math.atan2(data.spawn.x - p.x, data.spawn.z - p.z),
                        speed: 0, phase: Math.random() * 6.28, moving: false });
      });
    } else if (mapName === "bwlobby") {
      // 模式 NPC 站在玻璃台座顶 (y=53), 点谁就玩哪个模式
      BW_MODE_NPCS.forEach((n, i) => {
        entities.push({ kind: "npc", name: n.name, nameIdx: i, online: 0,
                        action: { mode: n.mode },
                        x: n.x, y: n.y, z: n.z, tx: n.x, ty: n.y, tz: n.z,
                        yaw: Math.atan2(data.spawn.x - n.x, data.spawn.z - n.z),
                        speed: 0, phase: Math.random() * 6.28, moving: false });
      });
    } else if (mapName === "wait") {
      // 等待大厅真人: 玩家以出生点为中心围成半圆站开, 面朝中心; 数量随 count 动态增减
      const sy = data.spawn.y, sx0 = data.spawn.x, sz0 = data.spawn.z;
      const shown = Math.min(16, Math.max(1, (waitState && waitState.count) || 1));
      for (let i = 0; i < shown; i++) {
        let p = walkable.length ? pickAngle(i * (360 / Math.max(6, shown)), 4 + (i % 3) * 2) : null;
        if (!p) p = { x: sx0 + Math.cos(i * 1.3) * (4 + i), y: sy + 0.1, z: sz0 + Math.sin(i * 1.3) * (4 + i) };
        entities.push({ kind: "player", name: orderedNames()[i % orderedNames().length], nameIdx: i,
                        x: p.x, y: p.y, z: p.z, tx: p.x, ty: p.y, tz: p.z,
                        yaw: Math.atan2(sx0 - p.x, -(sz0 - p.z)),
                        speed: 1.6 + (i % 3) * 0.4, phase: Math.random() * 6.28,
                        wait: 0, moving: false });
      }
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
    // 等待状态机已改为独立 setInterval 驱动 (startWaiting), 不再挂在这里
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
    // 花雨庭起床地图: 烘焙时把所有队伍颜色的床都压成 red_wool, 这里按岛屿象限恢复队伍色 + 真实床形
    data.beds = recolorBeds(data);
    console.log("HYT lobby loaded:", W + "x" + H + "x" + D, "pal", data.pal.length, magic,
                "beds", data.beds ? data.beds.length : 0);
  }

  // 起床战争四队: 按岛屿所在象限恢复床的真实队伍颜色 + 编码床头朝向。
  // 烘焙脚本把 16 种床色全写成 red_wool(tile52), 原始 meta 丢了, 只能用坐标象限还原。
  // 花雨庭 4 队配色 = 红 / 蓝 / 绿 / 黄 (主人明确要求)。床尾朝中心, 床头朝外。
  // wool tile: 红52 蓝49 绿51 黄42 (MC 16 色羊毛顺序 38=白起)
  //   北(z>0)=红 tile52, 床头朝 z+ ; 西(x<0)=蓝 tile49, 床头朝 x-
  //   南(z<0)=绿 tile51, 床头朝 z- ; 东(x>0)=黄 tile42, 床头朝 x+
  const BED_TEAMS = [
    { name: "red",    cloth: 52, axis: "z", sign:  1, backArg: 1 },  // 北 = 红
    { name: "blue",   cloth: 49, axis: "x", sign: -1, backArg: 2 },  // 西 = 蓝
    { name: "green",  cloth: 51, axis: "z", sign: -1, backArg: 0 },  // 南 = 绿
    { name: "yellow", cloth: 42, axis: "x", sign:  1, backArg: 3 },  // 东 = 黄
  ];
  function teamOfCell(wx, wz) {
    // 用相对地图中心的偏移判断象限; 主轴取 |dx|>|dz| 为东西, 否则南北
    const cx = (data.minX + data.W / 2), cz = (data.minZ + data.D / 2);
    const dx = wx - cx, dz = wz - cz;
    if (Math.abs(dx) > Math.abs(dz)) return dx < 0 ? 1 : 3;  // 西 / 东
    return dz > 0 ? 0 : 2;                                    // 北 / 南
  }
  function recolorBeds(d) {
    const bedBase = d.pal.findIndex(e => e.name === "bed");
    if (bedBase < 0) return null;
    const oldIdx = bedBase + 1;   // grid 里的 palette 索引 (1-based)
    // 收集所有床格子的线性索引
    const cells = [];
    for (let q = 0; q < d.grid.length; q++) if (d.grid[q] === oldIdx) cells.push(q);
    if (!cells.length) return null;
    const WD = d.W * d.D;
    const posOf = q => {
      const gy = (q / WD) | 0, rem = q - gy * WD;
      return { gx: rem % d.W, gy, gz: (rem / d.W) | 0 };
    };
    // 为每队造 head/foot 两个条目 (arg 编码床头靠背朝向), palette 索引记下来
    const teamIdx = BED_TEAMS.map(() => [0, 0]);
    for (let t = 0; t < BED_TEAMS.length; t++) {
      const tm = BED_TEAMS[t];
      for (let head = 0; head < 2; head++) {
        const src = d.pal[bedBase];
        const entry = Object.assign({}, src, {
          name: "bed_" + tm.name + (head ? "_head" : "_foot"),
          top: tm.cloth, side: tm.cloth, bottom: 15,   // 底=木板 oak_planks
          shape: "bed", arg: tm.backArg, opaque: true, water: false,
          bedCloth: tm.cloth, bedHead: !!head, bedTeam: t,
        });
        teamIdx[t][head] = d.pal.push(entry);   // push 返回新长度 = 1-based 索引
      }
    }
    // 每队的两格床: 沿主轴离中心更远的是床头
    const byTeam = BED_TEAMS.map(() => []);
    for (const q of cells) {
      const p = posOf(q);
      const t = teamOfCell(d.minX + p.gx, d.minZ + p.gz);
      byTeam[t].push({ q, ...p });
    }
    const beds = [];
    for (let t = 0; t < BED_TEAMS.length; t++) {
      const arr = byTeam[t];
      if (!arr.length) continue;
      const tm = BED_TEAMS[t];
      const far = p => tm.axis === "x" ? (d.minX + p.gx) * tm.sign : (d.minZ + p.gz) * tm.sign;
      const sorted = arr.slice().sort((a, b) => far(b) - far(a));  // 最远=床头
      for (let i = 0; i < sorted.length; i++) {
        const head = i < Math.ceil(sorted.length / 2) ? 1 : 0;
        const cell = sorted[i];
        d.grid[cell.q] = teamIdx[t][head];
        beds.push({ team: t, name: tm.name, color: tm.cloth, head: !!head,
                    x: d.minX + cell.gx, y: d.minY + cell.gy, z: d.minZ + cell.gz });
      }
    }
    return beds;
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
    signEnt = null; waitState = null; nameDirty = true; stopWaitingTimer();
    if (override) override.clear();
    for (const tid of restoreTimers.values()) clearTimeout(tid);   // 换图: 取消待复原
    restoreTimers.clear();
    pendingParts.length = 0; pendingSet.clear(); boxCache.clear();   // 换图: 清空队列与形状缓存
    parseBin(new DataView(buf));
    startAtlas();
    initEntities();
    if (name === "wait" && pendingWaitMode) startWaiting(pendingWaitMode);
    // 起床战争游戏地图: 随机分配队伍, 传送到该队岛屿的床边出生 (不再用落在虚空里的原 spawn)
    const io = stageVarIO();
    let spawn = data.spawn;
    const isGameMap = /^g\d+$/.test(name);
    if (isGameMap && data.beds && data.beds.length) {
      const byTeam = {};
      for (const b of data.beds) (byTeam[b.team] = byTeam[b.team] || []).push(b);
      const teams = Object.keys(byTeam);
      const pick = teams[(Math.random() * teams.length) | 0];
      const tb = byTeam[pick];
      // 找床头旁边的可站立地面: 从床格出发向上找地面, 取床边 2~3 格
      const foot = tb.find(b => !b.head) || tb[0];
      const gy = foot.y;
      let sx = foot.x, sz = foot.z, sy = gy + 1;
      // 朝地图中心方向偏移 2 格 (床尾朝中心 = 玩家 Island 站位)
      const cx = (data.minX + data.W / 2), cz = (data.minZ + data.D / 2);
      const dirx = Math.sign(cx - foot.x), dirz = Math.sign(cz - foot.z);
      const cand = [[foot.x + dirx*2, foot.z + dirz*2], [foot.x + dirx, foot.z],
                    [foot.x, foot.z + dirz*2], [foot.x, foot.z]];
      for (const [tx, tz] of cand) {
        for (let y = gy + 4; y >= data.minY; y--) {
          const e = entryAt(Math.round(tx), y, Math.round(tz));
          if (e && !e.water && e.shape !== "skip") { sx = tx; sz = tz; sy = y + 1; break; }
        }
        if (sy !== gy + 1 || (sx === tx && sz === tz)) break;
      }
      // 让玩家面向床 (床头方向), 便于看到队伍颜色
      const yaw = Math.atan2(foot.x - sx, -(foot.z - sz)) * 180 / Math.PI;
      spawn = { x: sx + 0.5, y: sy, z: sz + 0.5, yaw };
      window.__hytTeam = BED_TEAMS[pick] ? BED_TEAMS[pick].name : "unknown";
      window.__hytTeamIdx = pick;
      console.log("HYT 分队:", window.__hytTeam, "出生", spawn.x.toFixed(1), spawn.z.toFixed(1));
    } else {
      window.__hytTeam = null; window.__hytTeamIdx = -1;
    }
    io.put("px", spawn.x); io.put("py", spawn.y); io.put("pz", spawn.z);
    io.put("yaw", spawn.yaw || 0);
    io.put("pitch", isGameMap && data.beds && data.beds.length ? -18 : 0);  // 对局: 低头看清岛屿与床
    io.put("vy", 0); io.put("vx", 0); io.put("vz", 0); io.put("launch", 0);
    // 场景标记: GUI 精灵据此切换 (0=主城 1=起床大厅 2=等待大厅 3=对局)
    const scene = name === "lobby" ? 0 : name === "bwlobby" ? 1 : name === "wait" ? 2 : isGameMap ? 3 : 0;
    io.put("scene", scene);
    // 进入对局: 重置本局资源(铁/金/绿/钻)与背包/商店状态
    if (scene === 3) {
      resAcc = 0;
      syncGui({ wallet: { iron: 0, gold: 0, emerald: 0, diamond: 0 },
                inventory: {}, armor: {},
                shop: { open: false, tab: 0, hover: -1 },
                invOpen: false, sel: 0, invHover: -1 });
    }
    // 动态 GUI: 同步场景/模式/地图/队伍/倒计时起点
    syncGui({
      scene,
      mode: isGameMap ? modeOfMap(name) : (name === "wait" ? (pendingWaitMode || "") : ""),
      map: name,
      mapTitle: titleOfMap(name),
      team: window.__hytTeam || null,
      teamIdx: window.__hytTeamIdx != null ? window.__hytTeamIdx : -1,
      gameStart: scene === 3 ? Date.now() : 0,
      remain: 3600,
      wait: { on: scene === 2, count: 1, need: 4, startAt: 0, mode: pendingWaitMode || "" },
    });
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

  // ===== [embedded-res] 官方资源点标记 (固化进扩展, 进图即见, 无需记录) =====
  (function(){
    const RES = /*__EMBEDDED_RES__*/{"g7":[{"t":"diamond","x":12.5,"y":84.0,"z":-11.5,"from":"official"},{"t":"diamond","x":-11.5,"y":84.0,"z":-11.5,"from":"official"},{"t":"diamond","x":-11.5,"y":84.0,"z":12.5,"from":"official"},{"t":"diamond","x":12.5,"y":84.0,"z":12.5,"from":"official"},{"t":"diamond","x":0.5,"y":79.0,"z":0.5,"from":"official"},{"t":"gold","x":31.5,"y":84.0,"z":31.5,"from":"official"},{"t":"gold","x":-30.5,"y":84.0,"z":31.5,"from":"official"},{"t":"gold","x":-30.5,"y":84.0,"z":-30.5,"from":"official"},{"t":"gold","x":31.5,"y":84.0,"z":-30.5,"from":"official"},{"t":"iron","x":62.5,"y":84.0,"z":5.5,"from":"official"},{"t":"iron","x":61.5,"y":84.0,"z":5.5,"from":"official"},{"t":"iron","x":-4.5,"y":84.0,"z":62.5,"from":"official"},{"t":"iron","x":-4.5,"y":84.0,"z":61.5,"from":"official"},{"t":"iron","x":-61.5,"y":84.0,"z":-4.5,"from":"official"},{"t":"iron","x":-60.5,"y":84.0,"z":-4.5,"from":"official"},{"t":"iron","x":5.5,"y":84.0,"z":-61.5,"from":"official"},{"t":"iron","x":5.5,"y":84.0,"z":-60.5,"from":"official"},{"t":"bed","x":52.0,"y":84.0,"z":0.0,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":0.0,"y":84.0,"z":-52.0,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-52.0,"y":84.0,"z":0.0,"color":"YELLOW","team":"黄之队","from":"official"},{"t":"bed","x":0.0,"y":84.0,"z":52.0,"color":"BLUE","team":"蓝之队","from":"official"},{"t":"villager","x":3,"y":99,"z":-59},{"t":"villager","x":-59,"y":99,"z":-3},{"t":"villager","x":59,"y":99,"z":3},{"t":"villager","x":-3,"y":99,"z":59}],"g13":[{"t":"iron","x":79.5,"y":41.0,"z":-4.5,"from":"official"},{"t":"iron","x":-4.5,"y":41.0,"z":-78.5,"from":"official"},{"t":"iron","x":-78.5,"y":41.0,"z":5.5,"from":"official"},{"t":"gold","x":54.5,"y":38.0,"z":-53.5,"from":"official"},{"t":"diamond","x":0.5,"y":45.0,"z":0.5,"from":"official"},{"t":"diamond","x":0.5,"y":31.0,"z":0.5,"from":"official"},{"t":"gold","x":-53.5,"y":38.0,"z":54.5,"from":"official"},{"t":"gold","x":54.5,"y":38.0,"z":54.5,"from":"official"},{"t":"diamond","x":-13.5,"y":43.0,"z":-13.5,"from":"official"},{"t":"diamond","x":14.5,"y":43.0,"z":14.5,"from":"official"},{"t":"iron","x":5.5,"y":41.0,"z":79.5,"from":"official"},{"t":"gold","x":-53.5,"y":38.0,"z":-53.5,"from":"official"},{"t":"iron","x":79.5,"y":41.0,"z":0.5,"from":"official"},{"t":"iron","x":0.5,"y":41.0,"z":79.5,"from":"official"},{"t":"iron","x":-78.5,"y":41.0,"z":0.5,"from":"official"},{"t":"iron","x":0.5,"y":41.0,"z":-78.5,"from":"official"},{"t":"bed","x":67.0,"y":41.0,"z":-5.0,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":5.0,"y":41.0,"z":67.0,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-5.0,"y":41.0,"z":-67.0,"color":"YELLOW","team":"黄之队","from":"official"},{"t":"bed","x":-67.0,"y":41.0,"z":5.0,"color":"BLUE","team":"蓝之队","from":"official"},{"t":"villager","x":-2,"y":40,"z":-75},{"t":"villager","x":75,"y":40,"z":-2},{"t":"villager","x":-75,"y":40,"z":2},{"t":"villager","x":2,"y":40,"z":75}],"g1":[{"t":"diamond","x":-2.5,"y":80.0,"z":-14.5,"from":"official"},{"t":"diamond","x":8.5,"y":95.0,"z":-26.5,"from":"official"},{"t":"diamond","x":8.5,"y":95.0,"z":-5.0,"from":"official"},{"t":"diamond","x":-13.5,"y":95.0,"z":-4.5,"from":"official"},{"t":"diamond","x":-13.0,"y":95.0,"z":-26.5,"from":"official"},{"t":"gold","x":-2.5,"y":96.0,"z":-54.5,"from":"official"},{"t":"gold","x":36.5,"y":96.0,"z":-15.5,"from":"official"},{"t":"gold","x":-2.5,"y":96.0,"z":23.5,"from":"official"},{"t":"gold","x":-41.5,"y":96.0,"z":-15.5,"from":"official"},{"t":"iron","x":-49.5,"y":79.0,"z":23.5,"from":"official"},{"t":"iron","x":-49.5,"y":79.0,"z":22.5,"from":"official"},{"t":"iron","x":36.5,"y":79.0,"z":31.5,"from":"official"},{"t":"iron","x":35.5,"y":79.0,"z":31.5,"from":"official"},{"t":"iron","x":-41.5,"y":79.0,"z":-62.5,"from":"official"},{"t":"iron","x":-40.5,"y":79.0,"z":-62.5,"from":"official"},{"t":"iron","x":44.5,"y":79.0,"z":-54.5,"from":"official"},{"t":"iron","x":44.5,"y":79.0,"z":-53.5,"from":"official"},{"t":"bed","x":-39.0,"y":80.0,"z":17.0,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":33.0,"y":80.0,"z":-49.0,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-36.0,"y":80.0,"z":-52.0,"color":"YELLOW","team":"黄之队","from":"official"},{"t":"bed","x":30.0,"y":80.0,"z":20.0,"color":"BLUE","team":"蓝之队","from":"official"}],"g16":[{"t":"gold","x":60.5,"y":70.0,"z":25.5,"from":"official"},{"t":"diamond","x":-1.5,"y":74.0,"z":-14.5,"from":"official"},{"t":"diamond","x":-14.5,"y":74.0,"z":2.5,"from":"official"},{"t":"diamond","x":2.5,"y":74.0,"z":15.5,"from":"official"},{"t":"diamond","x":15.5,"y":74.0,"z":-1.5,"from":"official"},{"t":"gold","x":-59.5,"y":70.0,"z":-24.5,"from":"official"},{"t":"gold","x":25.5,"y":70.0,"z":-59.5,"from":"official"},{"t":"gold","x":-24.5,"y":70.0,"z":60.5,"from":"official"},{"t":"iron","x":68.5,"y":70.0,"z":-26.5,"from":"official"},{"t":"iron","x":68.5,"y":70.0,"z":-18.5,"from":"official"},{"t":"iron","x":-26.5,"y":70.0,"z":-67.5,"from":"official"},{"t":"iron","x":-18.5,"y":70.0,"z":-67.5,"from":"official"},{"t":"iron","x":-67.5,"y":70.0,"z":27.5,"from":"official"},{"t":"iron","x":-67.5,"y":70.0,"z":19.5,"from":"official"},{"t":"iron","x":27.5,"y":70.0,"z":68.5,"from":"official"},{"t":"iron","x":19.5,"y":70.0,"z":68.5,"from":"official"},{"t":"bed","x":23.0,"y":68.0,"z":73.0,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":-73.0,"y":68.0,"z":23.0,"color":"BLUE","team":"蓝之队","from":"official"},{"t":"bed","x":73.0,"y":68.0,"z":-23.0,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-23.0,"y":68.0,"z":-73.0,"color":"YELLOW","team":"黄之队","from":"official"}]};
    const COL = {iron:"#e8eaed",gold:"#ffd23f",diamond:"#5fe3ff",emerald:"#3fe08a",villager:"#7fe0a0",bed:"#ff9db0"};
    const NM  = {iron:"铁",gold:"金",diamond:"钻",emerald:"绿",villager:"村民",bed:"床/蛋糕"};
    let show = true;
    window.__hytResOn = v => { if(v===undefined) return show; show=!!v; return show; };
    window.__hytResToggle = () => { show=!show; return show; };  // V 键切换
    window.__hytResData = RES;
    window.__hytResCount = () => { const g=window.__hytGui||{}; return (RES[g.map]||[]).length; };
    let cv=null, ctx=null;
    function ensure(){
      const stage=Array.from(document.querySelectorAll("canvas"))
        .filter(c=>c.id!=="hyt-res-overlay" && c.id!=="hyt-gui-overlay")
        .sort((a,b)=>(b.width*b.height)-(a.width*a.height))[0];
      if(!stage) return false;
      if(!cv){
        // [dedup] 清理重复的资源标记 overlay
        Array.from(document.querySelectorAll('canvas[id="hyt-res-overlay"]')).forEach(function(c){ c.remove(); });
        cv=document.createElement("canvas"); cv.id="hyt-res-overlay";
        cv.style.position="absolute"; cv.style.pointerEvents="none"; cv.style.zIndex="6";
        const par=stage.parentElement||document.body;
        if(getComputedStyle(par).position==="static") par.style.position="relative";
        par.appendChild(cv);
      }
      const r=stage.getBoundingClientRect(), w=Math.max(1,Math.round(r.width)), h=Math.max(1,Math.round(r.height));
      if(cv.width!==w||cv.height!==h){
        cv.width=w; cv.height=h; cv.style.width=w+"px"; cv.style.height=h+"px";
        cv.style.left=(stage.offsetLeft||0)+"px"; cv.style.top=(stage.offsetTop||0)+"px";
        ctx=cv.getContext("2d");
      }
      return !!ctx;
    }
    function proj(px,py,pz,yaw,pitch,fov,wx,wy,wz,W,H){
      const cp=Math.cos(pitch),sp=Math.sin(pitch);
      const fX=Math.sin(yaw)*cp,fY=sp,fZ=-Math.cos(yaw)*cp;
      const rX=Math.cos(yaw),rZ=Math.sin(yaw);
      const rY=0;
      const uX=rY*fZ-rZ*fY, uY=rZ*fX-rX*fZ, uZ=rX*fY-rY*fX;
      const dx=wx-px,dy=wy-py,dz=wz-pz;
      const depth=dx*fX+dy*fY+dz*fZ;
      if(depth<=0.3) return null;
      const cx=dx*rX+dy*rY+dz*rZ, cy=dx*uX+dy*uY+dz*uZ;
      const tY=Math.tan(fov/2), tX=tY*(W/H);
      return {sx:(cx/(depth*tX)+1)/2*W, sy:(1-cy/(depth*tY))/2*H, depth};
    }
    function tick(){
      try{
        const g=window.__hytGui||{}, sc=g.scene|0;
        if(!show || sc!==3 || !g.map || !RES[g.map]){
          if(cv&&ctx) ctx.clearRect(0,0,cv.width,cv.height);
          requestAnimationFrame(tick); return;
        }
        if(!ensure()){ requestAnimationFrame(tick); return; }
        const io=stageVarIO();
        const px=+io.get("px")||0, py=(+io.get("py")||0)+1.62, pz=+io.get("pz")||0;
        const yaw=(+io.get("yaw")||0)*Math.PI/180, pitch=(+io.get("pitch")||0)*Math.PI/180;
        const fov=((+io.get("fov")||70)*Math.PI/180);
        const W=cv.width,H=cv.height;
        ctx.clearRect(0,0,W,H);
        let drawn=0;
        for(const p of RES[g.map]){
          const pr=proj(px,py,pz,yaw,pitch,fov,p.x+0.5,p.y+0.6,p.z+0.5,W,H);
          if(!pr||pr.sx<-40||pr.sx>W+40||pr.sy<-40||pr.sy>H+40||pr.depth>90) continue;
          drawn++;
          const col=COL[p.t]||"#fff", nm=NM[p.t]||p.t;
          const sc2=Math.max(0.65,Math.min(1.35,1.15-pr.depth*0.006));
          const x=pr.sx,sy=pr.sy;
          ctx.save();
          ctx.lineWidth=2; ctx.strokeStyle="rgba(0,0,0,.9)";
          ctx.globalAlpha=.22; ctx.fillStyle=col;
          const bw=Math.max(3,10*sc2);
          ctx.fillRect(x-bw/2,sy-40*sc2,bw,40*sc2);
          ctx.globalAlpha=1;
          ctx.beginPath(); ctx.arc(x,sy,6*sc2,0,Math.PI*2);
          ctx.fillStyle=col; ctx.fill(); ctx.stroke();
          const dist=Math.round(pr.depth);
          ctx.font="bold "+Math.round(12*sc2)+"px Microsoft YaHei,sans-serif";
          ctx.textAlign="center"; ctx.textBaseline="bottom";
          ctx.lineWidth=3; ctx.strokeStyle="rgba(0,0,0,.92)";
          ctx.strokeText(nm+" "+dist+"m",x,sy-9*sc2);
          ctx.fillStyle=col; ctx.fillText(nm+" "+dist+"m",x,sy-9*sc2);
          ctx.restore();
        }
        window.__hytResDrawn=drawn;
      }catch(e){}
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
    window.addEventListener("keydown",e=>{
      if(e.code==="KeyV" || e.key==="v" || e.key==="V") window.__hytResToggle();
    },true);
  })();

  window.__hytExtInst = new HytLobby();
  
  // ============ [recorder-tool] 记录器专用: 飞行 + 秒挖 + 整数坐标 ============
  (function(){
    // 钩子先定义, 保证即使后面出错也可见
    let flyOn = true;
    window.__hytFly = (v)=>{ if(v===undefined) return flyOn; flyOn=!!v; return flyOn; };
    window.__hytInstantDig = true;

    // 惰性取 stageVarIO: register 时机 getTargetForStage() 可能为 null, 不能提前缓存
    function IO(){
      try { return typeof stageVarIO==="function" ? stageVarIO() : null; } catch(e){ return null; }
    }
    const KEY = {};
    window.addEventListener("keydown", e=>{ KEY[e.code||e.key]=1; }, true);
    window.addEventListener("keyup",   e=>{ KEY[e.code||e.key]=0; }, true);
    window.addEventListener("blur", ()=>{ for(const k in KEY) KEY[k]=0; });
    const down = (...names)=> names.some(n=>KEY[n]===1);

    // ---- 飞行控制: rAF 每帧覆盖 Y (无重力/无落地) ----
    const FLYSPEED = 0.45;
    function flyTick(){
      try{
        const g = window.__hytGui||{};
        const io = IO();
        if(io && flyOn && (g.scene|0)===3){
          const up   = down("Space","space") || io.get("spaceHeld")>0;
          const dn   = down("ShiftLeft","ShiftRight","Shift","shift") || io.get("sneak")>0;
          const sprint = down("ControlLeft","ControlRight") || io.get("sprint")>0;
          const sp = FLYSPEED*(sprint?2.2:1);
          if(up) io.put("py", io.get("py")+sp);
          if(dn) io.put("py", io.get("py")-sp);
          io.put("vy", 0);
          io.put("onGround", 0);
        }
      }catch(e){}
      requestAnimationFrame(flyTick);
    }
    requestAnimationFrame(flyTick);

    // ---- 秒挖: 左键按住 + 视线命中 -> 直接破坏 (不等硬度累积) ----
    let digging=false;
    document.addEventListener("mousedown", e=>{ if(e.button===0) digging=true; }, true);
    document.addEventListener("mouseup",   e=>{ if(e.button===0) digging=false; }, true);
    setInterval(()=>{
      try{
        if(!window.__hytInstantDig || !digging) return;
        if((window.__hytGui||{}).scene!==3) return;
        const io=IO(); if(!io) return;
        if(io.get("targetHit")!==1) return;
        const x=io.get("targetX"), y=io.get("targetY"), z=io.get("targetZ");
        const inst = window.__hytExtInst;
        if(inst && typeof inst.setBlock==="function") inst.setBlock({X:x,Y:y,Z:z,T:0});
      }catch(e){}
    }, 40);

    // ---- 资源点标记: 把推断点位投影到 2D overlay, 进图即可见 ----
    const RES = {"g7":[{"t":"diamond","x":12.5,"y":84,"z":-11.5,"from":"official"},{"t":"diamond","x":-11.5,"y":84,"z":-11.5,"from":"official"},{"t":"diamond","x":-11.5,"y":84,"z":12.5,"from":"official"},{"t":"diamond","x":12.5,"y":84,"z":12.5,"from":"official"},{"t":"diamond","x":0.5,"y":79,"z":0.5,"from":"official"},{"t":"gold","x":31.5,"y":84,"z":31.5,"from":"official"},{"t":"gold","x":-30.5,"y":84,"z":31.5,"from":"official"},{"t":"gold","x":-30.5,"y":84,"z":-30.5,"from":"official"},{"t":"gold","x":31.5,"y":84,"z":-30.5,"from":"official"},{"t":"iron","x":62.5,"y":84,"z":5.5,"from":"official"},{"t":"iron","x":61.5,"y":84,"z":5.5,"from":"official"},{"t":"iron","x":-4.5,"y":84,"z":62.5,"from":"official"},{"t":"iron","x":-4.5,"y":84,"z":61.5,"from":"official"},{"t":"iron","x":-61.5,"y":84,"z":-4.5,"from":"official"},{"t":"iron","x":-60.5,"y":84,"z":-4.5,"from":"official"},{"t":"iron","x":5.5,"y":84,"z":-61.5,"from":"official"},{"t":"iron","x":5.5,"y":84,"z":-60.5,"from":"official"},{"t":"bed","x":52,"y":84,"z":0,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":0,"y":84,"z":-52,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-52,"y":84,"z":0,"color":"YELLOW","team":"黄之队","from":"official"},{"t":"bed","x":0,"y":84,"z":52,"color":"BLUE","team":"蓝之队","from":"official"},{"t":"villager","x":3,"y":99,"z":-59},{"t":"villager","x":-59,"y":99,"z":-3},{"t":"villager","x":59,"y":99,"z":3},{"t":"villager","x":-3,"y":99,"z":59}],"g13":[{"t":"iron","x":79.5,"y":41,"z":-4.5,"from":"official"},{"t":"iron","x":-4.5,"y":41,"z":-78.5,"from":"official"},{"t":"iron","x":-78.5,"y":41,"z":5.5,"from":"official"},{"t":"gold","x":54.5,"y":38,"z":-53.5,"from":"official"},{"t":"diamond","x":0.5,"y":45,"z":0.5,"from":"official"},{"t":"diamond","x":0.5,"y":31,"z":0.5,"from":"official"},{"t":"gold","x":-53.5,"y":38,"z":54.5,"from":"official"},{"t":"gold","x":54.5,"y":38,"z":54.5,"from":"official"},{"t":"diamond","x":-13.5,"y":43,"z":-13.5,"from":"official"},{"t":"diamond","x":14.5,"y":43,"z":14.5,"from":"official"},{"t":"iron","x":5.5,"y":41,"z":79.5,"from":"official"},{"t":"gold","x":-53.5,"y":38,"z":-53.5,"from":"official"},{"t":"iron","x":79.5,"y":41,"z":0.5,"from":"official"},{"t":"iron","x":0.5,"y":41,"z":79.5,"from":"official"},{"t":"iron","x":-78.5,"y":41,"z":0.5,"from":"official"},{"t":"iron","x":0.5,"y":41,"z":-78.5,"from":"official"},{"t":"bed","x":67,"y":41,"z":-5,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":5,"y":41,"z":67,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-5,"y":41,"z":-67,"color":"YELLOW","team":"黄之队","from":"official"},{"t":"bed","x":-67,"y":41,"z":5,"color":"BLUE","team":"蓝之队","from":"official"},{"t":"villager","x":-2,"y":40,"z":-75},{"t":"villager","x":75,"y":40,"z":-2},{"t":"villager","x":-75,"y":40,"z":2},{"t":"villager","x":2,"y":40,"z":75}],"g1":[{"t":"diamond","x":-2.5,"y":80,"z":-14.5,"from":"official"},{"t":"diamond","x":8.5,"y":95,"z":-26.5,"from":"official"},{"t":"diamond","x":8.5,"y":95,"z":-5,"from":"official"},{"t":"diamond","x":-13.5,"y":95,"z":-4.5,"from":"official"},{"t":"diamond","x":-13,"y":95,"z":-26.5,"from":"official"},{"t":"gold","x":-2.5,"y":96,"z":-54.5,"from":"official"},{"t":"gold","x":36.5,"y":96,"z":-15.5,"from":"official"},{"t":"gold","x":-2.5,"y":96,"z":23.5,"from":"official"},{"t":"gold","x":-41.5,"y":96,"z":-15.5,"from":"official"},{"t":"iron","x":-49.5,"y":79,"z":23.5,"from":"official"},{"t":"iron","x":-49.5,"y":79,"z":22.5,"from":"official"},{"t":"iron","x":36.5,"y":79,"z":31.5,"from":"official"},{"t":"iron","x":35.5,"y":79,"z":31.5,"from":"official"},{"t":"iron","x":-41.5,"y":79,"z":-62.5,"from":"official"},{"t":"iron","x":-40.5,"y":79,"z":-62.5,"from":"official"},{"t":"iron","x":44.5,"y":79,"z":-54.5,"from":"official"},{"t":"iron","x":44.5,"y":79,"z":-53.5,"from":"official"},{"t":"bed","x":-39,"y":80,"z":17,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":33,"y":80,"z":-49,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-36,"y":80,"z":-52,"color":"YELLOW","team":"黄之队","from":"official"},{"t":"bed","x":30,"y":80,"z":20,"color":"BLUE","team":"蓝之队","from":"official"}],"g16":[{"t":"gold","x":60.5,"y":70,"z":25.5,"from":"official"},{"t":"diamond","x":-1.5,"y":74,"z":-14.5,"from":"official"},{"t":"diamond","x":-14.5,"y":74,"z":2.5,"from":"official"},{"t":"diamond","x":2.5,"y":74,"z":15.5,"from":"official"},{"t":"diamond","x":15.5,"y":74,"z":-1.5,"from":"official"},{"t":"gold","x":-59.5,"y":70,"z":-24.5,"from":"official"},{"t":"gold","x":25.5,"y":70,"z":-59.5,"from":"official"},{"t":"gold","x":-24.5,"y":70,"z":60.5,"from":"official"},{"t":"iron","x":68.5,"y":70,"z":-26.5,"from":"official"},{"t":"iron","x":68.5,"y":70,"z":-18.5,"from":"official"},{"t":"iron","x":-26.5,"y":70,"z":-67.5,"from":"official"},{"t":"iron","x":-18.5,"y":70,"z":-67.5,"from":"official"},{"t":"iron","x":-67.5,"y":70,"z":27.5,"from":"official"},{"t":"iron","x":-67.5,"y":70,"z":19.5,"from":"official"},{"t":"iron","x":27.5,"y":70,"z":68.5,"from":"official"},{"t":"iron","x":19.5,"y":70,"z":68.5,"from":"official"},{"t":"bed","x":23,"y":68,"z":73,"color":"RED","team":"红之队","from":"official"},{"t":"bed","x":-73,"y":68,"z":23,"color":"BLUE","team":"蓝之队","from":"official"},{"t":"bed","x":73,"y":68,"z":-23,"color":"GREEN","team":"绿之队","from":"official"},{"t":"bed","x":-23,"y":68,"z":-73,"color":"YELLOW","team":"黄之队","from":"official"}]};
    const RES_COL = {iron:"#e8eaed",gold:"#ffd23f",diamond:"#5fe3ff",emerald:"#3fe08a",villager:"#7fe0a0",bed:"#ff9db0"};
    const RES_NAME = {iron:"铁",gold:"金",diamond:"钻",emerald:"绿",villager:"村民",bed:"床/蛋糕"};
    let showRes = true;
    window.__hytResOn = (v)=>{ if(v===undefined) return showRes; showRes=!!v; return showRes; };
    window.__hytResCount = ()=>{ const g=window.__hytGui||{}; return (RES[g.map]||[]).length; };
    window.__hytResData = RES;
    let rcv=null, rctx=null;
    function ensureResCanvas(){
      const stage = Array.from(document.querySelectorAll("canvas"))
        .filter(c=>c.id!=="hyt-gui-overlay" && c.id!=="hyt-res-overlay")
        .sort((a,b)=>(b.width*b.height)-(a.width*a.height))[0];
      if(!stage) return false;
      if(!rcv){
        rcv=document.createElement("canvas");
        rcv.id="hyt-res-overlay";
        rcv.style.position="absolute"; rcv.style.pointerEvents="none"; rcv.style.zIndex="6";
        const par=stage.parentElement||document.body;
        if(getComputedStyle(par).position==="static") par.style.position="relative";
        par.appendChild(rcv);
      }
      const r=stage.getBoundingClientRect(), w=Math.max(1,Math.round(r.width)), h=Math.max(1,Math.round(r.height));
      if(rcv.width!==w||rcv.height!==h){
        rcv.width=w; rcv.height=h; rcv.style.width=w+"px"; rcv.style.height=h+"px";
        rcv.style.left=(stage.offsetLeft||0)+"px"; rcv.style.top=(stage.offsetTop||0)+"px";
        rctx=rcv.getContext("2d");
      }
      return !!rctx;
    }
    // 世界点 -> 屏幕 (复用 raycast 的相机坐标系)
    function project(px,py,pz, yaw,pitch,fov, wx,wy,wz, W,H){
      const cp=Math.cos(pitch), sp=Math.sin(pitch);
      const fX=Math.sin(yaw)*cp, fY=sp, fZ=-Math.cos(yaw)*cp;
      const rX=Math.cos(yaw), rY=0, rZ=Math.sin(yaw);
      const uX=rY*fZ-rZ*fY, uY=rZ*fX-rX*fZ, uZ=rX*fY-rY*fX;
      const dx=wx-px, dy=wy-py, dz=wz-pz;
      const depth=dx*fX+dy*fY+dz*fZ;
      if(depth<=0.3) return null;
      const cx=dx*rX+dy*rY+dz*rZ, cy=dx*uX+dy*uY+dz*uZ;
      const tanY=Math.tan(fov/2), tanX=tanY*(W/H);
      const nx=cx/(depth*tanX), ny=cy/(depth*tanY);
      return {sx:(nx+1)/2*W, sy:(1-ny)/2*H, depth};
    }
    function resTick(){
      try{
        const g=window.__hytGui||{};
        const scene=g.scene|0;
        if(!showRes || scene!==3 || !g.map || !RES[g.map]){
          if(rcv&&rctx) rctx.clearRect(0,0,rcv.width,rcv.height);
          requestAnimationFrame(resTick); return;
        }
        if(!ensureResCanvas()){ requestAnimationFrame(resTick); return; }
        const io=IO(); if(!io){ requestAnimationFrame(resTick); return; }
        const px=io.get("px"), py=io.get("py")+1.62, pz=io.get("pz");
        const yaw=io.get("yaw")*Math.PI/180, pitch=io.get("pitch")*Math.PI/180;
        const fov=((+io.get("fov")||70)*Math.PI/180);
        const W=rcv.width, H=rcv.height;
        rctx.clearRect(0,0,W,H);
        const pts=RES[g.map];
        let drawn=0;
        for(const p of pts){
          const pr=project(px,py,pz, yaw,pitch,fov, p.x+0.5,p.y+0.6,p.z+0.5, W,H);
          if(!pr || pr.sx<-40||pr.sx>W+40||pr.sy<-40||pr.sy>H+40) continue;
          if(pr.depth>90) continue;
          drawn++;
          const col=RES_COL[p.t]||"#fff", nm=RES_NAME[p.t]||p.t;
          const sc=Math.max(0.65,Math.min(1.35, 1.15-pr.depth*0.006));
          const s=pr.sy, x=pr.sx;
          rctx.save();
          rctx.lineWidth=2; rctx.strokeStyle="rgba(0,0,0,.9)";
          // 光柱
          rctx.fillStyle=col.replace(")",",.35)").replace("rgb","rgba");
          rctx.globalAlpha=.22;
          const bw=Math.max(3,10*sc);
          rctx.fillRect(x-bw/2, s-40*sc, bw, 40*sc);
          rctx.globalAlpha=1;
          // 图标圆点
          rctx.beginPath(); rctx.arc(x,s,6*sc,0,Math.PI*2);
          rctx.fillStyle=col; rctx.fill(); rctx.stroke();
          // 名称+距离
          const dist=Math.round(pr.depth);
          rctx.font="bold "+Math.round(12*sc)+"px Microsoft YaHei,sans-serif";
          rctx.textAlign="center"; rctx.textBaseline="bottom";
          rctx.lineWidth=3; rctx.strokeStyle="rgba(0,0,0,.92)";
          rctx.strokeText(nm+" "+dist+"m", x, s-9*sc);
          rctx.fillStyle=col; rctx.fillText(nm+" "+dist+"m", x, s-9*sc);
          rctx.restore();
        }
        window.__hytResDrawn=drawn;
      }catch(e){}
      requestAnimationFrame(resTick);
    }
    requestAnimationFrame(resTick);
  })();
  
  Scratch.extensions.register(window.__hytExtInst); // [recorder-tool]
  console.log("HYT Lobby build R28 (coord reporter for standalone recorder)");  // 版本标记: 确认加载的是新扩展

  setInterval(earlyBeat, 1000);   // 心跳: 气泡数字每秒+1 = 扩展完整活着
  earlyPut("扩展状态", "OK 0");

  } catch (fatal) {
    // 顶层崩溃 (例如沙箱里 window/document 不存在): 把死因写到屏幕气泡
    earlyPut("扩展状态", "错误: " + String(fatal && fatal.message || fatal).slice(0, 60));
    try { console.error("HYT Lobby fatal:", fatal); } catch (e) {}
  }
})(Scratch);
