// hytVoxelRender — 花雨庭大厅地图「体素渲染」扩展
// 职责: 方块模型/面剔除/光照与AO/分块网格/图集纹理/三维视锥剔除/绘制/水花粒子/F3 调试
// 依赖: hytWorldData (只读体素与图集数据, globalThis.__HYT_WORLD__) + xeltallivSimple3D (WebGL 引擎)
// 本扩展不含任何解码/碰撞逻辑; 游戏逻辑(相机矩阵/循环/移动/重力)仍由 sb3 可见积木负责。
(function (Scratch) {
  "use strict";
  if (!Scratch.extensions.unsandboxed) {
    throw new Error("hytVoxelRender extension must be run unsandboxed");
  }
  function getVM(){ return Scratch.vm || (typeof window !== "undefined" && window.vm) || null; }
  // 扩展加载打点（不覆盖数据扩展已写入的进度）
  try {
    const _st = getVM() && getVM().runtime.getTargetForStage();
    if (_st) for (const k in _st.variables) {
      const q = _st.variables[k];
      if (q && q.name === "地图状态" && !q.value) { q.value = "渲染扩展已加载"; break; }
    }
  } catch (e) {}
  // 与 hytWorldData 共享同一份只读数据（不复制体素/光照数组；world 就绪后绑定一次）
  let world = null, data = null, atlasImg = null;
  function bindWorld(){
    if (world) return true;
    const w = globalThis.__HYT_WORLD__;
    if (!w || !w.isReady || !w.isReady()) return false;
    world = w; data = w.data; atlasImg = w.atlasImg;
    return true;
  }
  let api = null, flagStarted = false, renderStarted = false;
  const built = new Map();

  const FACE_N = [[0,1,0],[0,-1,0],[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
  const FACE_QUAD = [
    [[0,1,0],[1,1,0],[1,1,1],[0,1,1]],
    [[0,0,0],[1,0,0],[1,0,1],[0,0,1]],
    [[1,0,0],[1,1,0],[1,1,1],[1,0,1]],
    [[0,0,0],[0,1,0],[0,1,1],[0,0,1]],
    [[0,0,1],[0,1,1],[1,1,1],[1,0,1]],
    [[0,0,0],[0,1,0],[1,1,0],[1,0,0]],
  ];
  // FACE_QUAD 原始绕序六个面不统一（实测 top/-X/+Z 外侧为 CW、bottom/+X/-Z 为 CCW）。
  // 只渲染外表面（背面剔除）前按面翻转索引，使外表面统一 CCW。
  const WINDING_FLIP = [1, 0, 0, 1, 1, 0];
  // MC 1.12.2 FaceBakery.getFaceBrightness / getFaceShadeColor（ FaceBakery.java:84-110 ）：
  // UP=1.0, DOWN=0.5, NORTH/SOUTH=0.8, WEST/EAST=0.6；作为 baked quad 顶点色与 AO、光照贴图相乘。
  // 上一版只核对了 BlockModelRenderer.EnumNeighborInfo.shadeWeight（确实未读取），漏掉 FaceBakery，
  // 导致误关方向明暗、建筑发白缺少立体感，此处按源码恢复。
  const KIND_MULT = [1.0, 0.5, 0.6, 0.8];
  const FACE_KIND = [0, 1, 2, 2, 3, 3];
  const TAN1 = [0, 0, 2, 2, 0, 0];   // 每个面顶点两切轴 (0=x,1=y,2=z)
  const TAN2 = [2, 2, 1, 1, 1, 1];
  const QUAD_SEQ = [0, 1, 2, 0, 2, 3];

  // ================= 性能优化 / 对照调试配置（默认全部保持原画质与功能）=================
  const PERF = {
    // ---- 七个临时调试开关：逐项开关做 A/B 对照定位渲染异常 ----
    enableFrustumCulling: true,     // 6 平面 + 完整 AABB 三维视锥剔除（修正为相机世界坐标平面）
    enableOcclusionCulling: false,  // 保守遮挡剔除：基础渲染正确前默认关闭；无可靠证明时永不剔除
    enableDistanceCulling: true,    // 到 AABB 最近点平方距离剔除
    enableGreedyMeshing: false,     // 回退：实测仅省 4.8% 顶点，却多传 44MB hytTileRect + textureGrad，净负收益
    enableAsyncMeshing: true,       // 20ms 分片异步构建（false = 同步一次构建，用于对照）
    enableLOD: false,               // 渲染异常修复前禁止启用；当前无 LOD 网格，开启也只画完整网格
    enableStateCache: true,         // Simple3D 侧 WebGL uniform 状态缓存（program/texture 共享上下文强制绑定）
    enableSurfaceOnly: true,        // 只渲染方块外表面：背面剔除 + 同格子盒内部接缝剔除
    // ---- 底层实现参数 ----
    // 索引网格固定开启（WebGL2 原生支持；每四边形 4 顶点 + 6 索引，关闭会导致几何不完整）
    CHUNK_XZ: 32,                   // 水平分块边长；可设 16 做 16x16x16 等方案对照
    CHUNK_Y: 0,                     // 0 = 完整高度；可设 16/32 做 32x16x32 / 32x32x32 对照
    CACHE_VARS: true,               // 舞台变量对象引用缓存，零每帧全表遍历
    STATS: false,                   // 性能统计默认关闭
    INTEGRITY_MS: 2000,             // 网格完整性低频兜底检查(ms)
    OVERLAY: false,                 // F3 区块边界可视化
  };
  const DEBUG_FLAGS = [
    "enableFrustumCulling","enableOcclusionCulling","enableDistanceCulling",
    "enableGreedyMeshing","enableAsyncMeshing","enableLOD","enableStateCache","enableSurfaceOnly",
  ];

  const lastCam = new Float64Array(6);
  let lastCamValid = false;
  const drawArg = { NAME: null };   // 复用绘制参数对象，消除每帧百余次对象分配

  // 预分配 TypedArray 几何累加器：避免数千万 JS number 装箱、数组扩容与 commit 时二次拷贝
  // R = 可选 hytTileRect(vec4: 图集内 tile 起点与尺寸)，仅贪心合并的重复 UV 面需要
  class GeoBuf {
    constructor(cap) {
      this.cap = cap || 2048;
      this.P = new Float32Array(this.cap * 3);
      this.C = new Uint8Array(this.cap * 4);
      this.U = new Float32Array(this.cap * 2);
      this.R = null;
      this.iCap = 0;
      this.I = null;
      this.v = 0;   // 顶点数
      this.nI = 0;  // 索引数
    }
    ensure(vNeed, iNeed, withRect) {
      if (vNeed > this.cap) {
        let c = this.cap;
        while (c < vNeed) c = c * 2;
        this.cap = c;
        const P = new Float32Array(c * 3); P.set(this.P.subarray(0, this.v * 3)); this.P = P;
        const C = new Uint8Array(c * 4); C.set(this.C.subarray(0, this.v * 4)); this.C = C;
        const U = new Float32Array(c * 2); U.set(this.U.subarray(0, this.v * 2)); this.U = U;
        if (this.R) { const R = new Float32Array(c * 4); R.set(this.R.subarray(0, this.v * 4)); this.R = R; }
      }
      if (withRect && !this.R) {
        this.R = new Float32Array(this.cap * 4);
        // 本缓冲区之前的非合并顶点全部使用标准单块 UV：tileRect 设为 (0,0,0,0)，着色器按原 UV 分支处理
        for (let i = 0; i < this.v; i++) { this.R[i*4] = 0; this.R[i*4+1] = 0; this.R[i*4+2] = 0; this.R[i*4+3] = 0; }
      }
      if (iNeed > this.iCap) {
        let c = this.iCap || 4096;
        while (c < iNeed) c *= 2;
        this.iCap = c;
        const I = new Uint32Array(c);
        if (this.nI) I.set(this.I.subarray(0, this.nI));
        this.I = I;
      }
    }
  }

  // 2D 十字交叉植物（花/草/甘蔗/蕨）：1.12 存档里是 31/37/38/83/175 等 id
  function isCrossPlant(e) {
    return !!e && (e.shape === "cross" || (e.shape === "skip" &&
      /^(tall_grass|large_fern|peony_bottom|peony|dandelion|flower_poppy|flower_azure_bluet|flower_red_tulip|flower_orange_tulip|flower_white_tulip|flower_pink_tulip|flower_oxeye_daisy|sugar_cane)$/.test(e.name || "")));
  }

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
    if (e.water) { const above=entryAt(cx,cy+1,cz); return [[0,0,0,1,(above&&above.water)?1:0.8888889,1]]; }   // 1.12 源水液面 8/9 格，上方还有水则填满
    if (s === "full") return [[0,0,0,1,1,1]];
    if (s === "slabB") return [[0,0,0,1,0.5,1]];
    if (s === "slabT") return [[0,0.5,0,1,1,1]];
    if (s === "carpet") {
      // 存档里荷叶位于水面上一格(其下方才是水): 按 1.18 lily_pad.json 模型画成格底 y=0.0156 处的薄片
      // (之前放在格子顶部 15/16..1，比水面高出一整格 → 浮空)；水面的顶面由下方水格自己绘制。
      if (e.name === "lily_pad") return [[0, 0.0156, 0, 1, 0.0312, 1]];
      return [[0,0,0,1,0.0625,1]];
    }
    if (s === "stairs") {
      // 1.12 楼梯 meta: bit0-1 = 整格背面朝向(0东 1西 2南 3北), bit2(0x4) = 上下颠倒, bit3 未用
      const f = e.arg & 3, up = (e.arg & 4) !== 0;
      const D = [[1,0],[-1,0],[0,1],[0,-1]][f];
      const at = (dx, dz) => entryAt(cx + dx, cy, cz + dz);
      const sameHalf = (n) => !!(n && n.shape === "stairs" && (((n.arg || 0) & 4) !== 0) === up);
      const canTake = (dx, dz) => {
        const n = at(dx, dz);
        return !(n && n.shape === "stairs" && (n.arg & 3) === f && (((n.arg || 0) & 4) !== 0) === up);
      };
      // 照原版 StairsBlock.getStairsShape: 同半高的相邻楼梯决定 直 / 外角 / 内角
      let shape = "straight", S = null;
      const nF = at(D[0], D[1]);
      if (sameHalf(nF) && (f < 2) !== ((nF.arg & 3) < 2)) {
        const D2 = [[1,0],[-1,0],[0,1],[0,-1]][nF.arg & 3];
        if (canTake(-D2[0], -D2[1])) { shape = "outer"; S = D2; }
      }
      if (shape === "straight") {
        const nB = at(-D[0], -D[1]);
        if (sameHalf(nB) && (f < 2) !== ((nB.arg & 3) < 2)) {
          const D3 = [[1,0],[-1,0],[0,1],[0,-1]][nB.arg & 3];
          if (canTake(D3[0], D3[1])) { shape = "inner"; S = D3; }
        }
      }
      // back: 整格背面(F 侧)的半格 [x0,z0,x1,z1]; quarter(A,B): 取 A、B 两个方向指的半格交集
      const back = D[0] > 0 ? [0.5,0,1,1] : D[0] < 0 ? [0,0,0.5,1]
                 : D[1] > 0 ? [0,0.5,1,1] : [0,0,1,0.5];
      const quarter = (A, B) => {
        let x0 = 0, x1 = 1, z0 = 0, z1 = 1;
        for (const V of [A, B]) {
          if (V[0] > 0) x0 = 0.5; else if (V[0] < 0) x1 = 0.5;
          else if (V[1] > 0) z0 = 0.5; else z1 = 0.5;
        }
        return [x0, z0, x1, z1];
      };
      let parts;
      if (shape === "outer") parts = [quarter(D, S)];
      else if (shape === "inner") parts = [back, quarter([-D[0], -D[1]], S)];
      else parts = [back];
      // b[9]=1: 楼梯子盒用整格对齐 UV（与原版模型一致，不再把整张贴图压进半格/角块）
      const mk = (b, y0, y1) => [b[0], y0, b[1], b[2], y1, b[3], 0, 0, undefined, 1];
      if (up) { // 倒置: 上半整板 + 下半部分的背面/角
        return [mk([0,0,1,1], 0.5, 1), ...parts.map(b => mk(b, 0, 0.5))];
      }
      return [mk([0,0,1,1], 0, 0.5), ...parts.map(b => mk(b, 0.5, 1))];
    }
    if (s === "pane") {
      // 玻璃板照原版 multipart 模型：2px 薄墙，连接方向伸出臂；
      // 大面用玻璃贴图边缘 7px 切片(消掉每格白框)，端面/上下细边用 pane_top 贴图。
      const edge = e.top, glass = e.side;
      const dirs = [[1,0],[-1,0],[0,1],[0,-1]]; // E W S N
      const conn = dirs.map(([dx,dz]) => {
        const ne = entryAt(cx+dx, cy, cz+dz);
        return !!ne && (ne.shape === "pane" || /glass|bars/i.test(ne.name) ||
                        (ne.opaque && ne.shape === "full" && !ne.water));
      });
      const P = (box, fs) => { const b = box.slice(); b[9] = 4; b[10] = fs; return b; };
      const E = (u0,v0,u1,v1) => [edge,u0,v0,u1,v1];
      const G = (u0,v0,u1,v1) => [glass,u0,v0,u1,v1];
      const boxes = [];
      // 中心柱 (f: 0上 1下 2+X 3-X 4+Z 5-Z)
      boxes.push(P([0.4375,0,0.4375, 0.5625,1,0.5625], [
        E(7,0,9,7), E(7,0,9,7),
        conn[0]?null:G(7,0,9,16),
        conn[1]?null:G(7,0,9,16),
        conn[2]?null:G(7,0,9,16),
        conn[3]?null:G(7,0,9,16),
      ]));
      if (conn[3]) boxes.push(P([0.4375,0,0, 0.5625,1,0.4375], [
        E(7,0,9,7), E(7,0,9,7), G(9,0,16,16), G(16,0,9,16), null, E(7,0,9,16)
      ]));
      if (conn[2]) boxes.push(P([0.4375,0,0.5625, 0.5625,1,1], [
        E(7,0,9,7), E(7,0,9,7), G(0,0,7,16), G(7,0,0,16), E(7,0,9,16), null
      ]));
      if (conn[1]) boxes.push(P([0,0,0.4375, 0.4375,1,0.5625], [
        E(7,0,9,7), E(7,0,9,7), null, E(7,0,9,16), G(9,0,16,16), G(9,0,16,16)
      ]));
      if (conn[0]) boxes.push(P([0.5625,0,0.4375, 1,1,0.5625], [
        E(7,0,9,7), E(7,0,9,7), E(7,0,9,16), null, G(0,0,7,16), G(0,0,7,16)
      ]));
      return boxes;
    }
    if (s === "trapdoor") return [[0,0,0,1,0.0625,1]];
    if (s === "fence") {
      // MC 1.12.2 原版栅栏/铁栏杆模型: 中心柱 + 每方向两根细横杆 (之前错做成 6px 宽整高实心臂)
      // 栅栏木柱 [6,0,6]..[10,16,10] (4px); 铁栏杆 BlockPane 细柱 [7,0,7]..[9,16,9] (2px)
      // 横杆: 2px 厚 (7..9), 3px 高 (y 6..9 / 12..15), 从格中心(x/z=8px)伸到格边(0/16)
      // 连接规则按 1.12.2:
      //   栅栏 BlockFence.canFenceConnectTo: 同种栅栏 / 任何栅栏门 / 不透明整方块(除瓜类)
      //   铁栏杆 BlockPane: 同类、玻璃/玻璃板、不透明整方块
      const isBars = /bars/i.test(e.name || "");
      const boxes = [isBars ? [0.4375, 0, 0.4375, 0.5625, 1, 0.5625] : [0.375, 0, 0.375, 0.625, 1, 0.625]];
      const conn = (n) => {
        if (!n) return false;
        if (isBars) return n.name === e.name || n.shape === "pane" || /glass|bars/i.test(n.name || "") ||
                            (n.opaque && n.shape === "full" && !n.water);
        if (n === e) return true;
        if (n.shape === "gate") return true;
        return !!(n.opaque && n.shape === "full" && !n.water && !/gourd|melon|pumpkin/i.test(n.name || ""));
      };
      if (conn(entryAt(cx + 1, cy, cz))) boxes.push([0.5, 0.375, 0.4375, 1, 0.5625, 0.5625], [0.5, 0.75, 0.4375, 1, 0.9375, 0.5625]);
      if (conn(entryAt(cx - 1, cy, cz))) boxes.push([0, 0.375, 0.4375, 0.5, 0.5625, 0.5625], [0, 0.75, 0.4375, 0.5, 0.9375, 0.5625]);
      if (conn(entryAt(cx, cy, cz + 1))) boxes.push([0.4375, 0.375, 0.5, 0.5625, 0.5625, 1], [0.4375, 0.75, 0.5, 0.5625, 0.9375, 1]);
      if (conn(entryAt(cx, cy, cz - 1))) boxes.push([0.4375, 0.375, 0, 0.5625, 0.5625, 0.5], [0.4375, 0.75, 0, 0.5625, 0.9375, 0.5]);
      // b[9]=1: 整格对齐 UV，按子盒在整格中的位置裁贴图（木板/圆石纹理连续，等价原版 uvlock）
      for (const b of boxes) b[9] = 1;
      return boxes;
    }
    if (s === "wall") {
      const w = 0.375, o = (1-w)/2;
      const boxes = [[o,0,o,1-o,1,1-o]];
      // 连接判定按 1.12.2 BlockWall.canConnectTo/getActualState（连接不在 meta，是动态计算）：
      //   同种墙 / 其他墙(MIDDLE_POLE_THICK) / 栅栏门(MIDDLE_POLE) / 不透明完整方块(SOLID)
      const conn = (n) => {
        if (!n) return false;
        if (n === e) return true;
        if (n.shape === "wall" || n.shape === "gate") return true;
        return !!(n.opaque && n.shape === "full" && !n.water);
      };
      const conns = [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1]];
      for (const [dx,dy,dz] of conns) {
        if (conn(entryAt(cx+dx,cy+dy,cz+dz))) {
          if (dx === 1) boxes.push([1-o,0,o,1,1,1-o]);
          if (dx === -1) boxes.push([0,0,o,o,1,1-o]);
          if (dz === 1) boxes.push([o,0,1-o,1-o,1,1]);
          if (dz === -1) boxes.push([o,0,0,1-o,1,o]);
        }
      }
      return boxes;
    }
    if (s === "gate") {
      // 原版 1.12.2 fence_gate 模型(8 个盒): 两侧柱[0,5,7..2,16,9]/[14,5,7..16,16,9] + 门板竖条与上下横条，
      // 厚 2px、高 1 格、底离地 5px。meta&3 朝向(0南 1西 2北 3东)，bit2 开启，bit3 上墙(整体低 3px)。
      // 之前只画成一块 1x1 的薄板墙(整张贴图拉满) => 像木板梁/墙，且不分朝向。
      const r = e.arg & 3, open = (e.arg & 4) !== 0, wall = (e.arg & 8) !== 0;
      const dy = wall ? -3 : 0;
      const E = open ? [
        [0,5,7,2,16,9],[14,5,7,16,16,9],
        [0,6,13,2,15,15],[14,6,13,16,15,15],
        [0,6,9,2,9,13],[0,12,9,2,15,13],
        [14,6,9,16,9,13],[14,12,9,16,15,13],
      ] : [
        [0,5,7,2,16,9],[14,5,7,16,16,9],
        [6,6,7,8,15,9],[8,6,7,10,15,9],
        [2,6,7,6,9,9],[2,12,7,6,15,9],
        [10,6,7,14,9,9],[10,12,7,14,15,9],
      ];
      const out = [];
      for (const q of E) {
        const x0=q[0]/16, y0=q[1]/16, z0=q[2]/16, x1=q[3]/16, y1=q[4]/16, z1=q[5]/16;
        let X0,X1,Z0,Z1;
        if (r === 0) { X0=x0; X1=x1; Z0=z0; Z1=z1; }             // 南
        else if (r === 1) { X0=1-z1; X1=1-z0; Z0=x0; Z1=x1; }     // 西 (y=90)
        else if (r === 2) { X0=1-x1; X1=1-x0; Z0=1-z1; Z1=1-z0; } // 北 (y=180)
        else { X0=z0; X1=z1; Z0=1-x1; Z1=1-x0; }                  // 东 (y=270)
        // b[9]=1: 整格对齐 UV，按盒在格内的位置裁木板贴图（等价原版 uvlock，木纹连续）
        out.push([X0, y0+dy/16, Z0, X1, y1+dy/16, Z1, 0, 0, undefined, 1]);
      }
      return out;
    }
    if (s === "torch") {
      // MC 1.12.2 / 1.18 原版火把模型: 2×10×2 px 细柱 (不是十字薄片)
      // torch.png 贴图区: 侧边 u7..9,v6..16；顶 u7..9,v6..8；底 u7..9,v13..15
      // 面序 0:+Y 1:-Y 2:+X 3:-X 4:+Z 5:-Z (与 FACE_N 一致)
      // b[11]=1: 原版火把元素 shade=false / ambientocclusion=false → 不乘面方向压暗、不套 AO
      const tile = e.side;
      const SIDE = [tile, 7, 6, 9, 16], TOP = [tile, 7, 6, 9, 8], BOT = [tile, 7, 13, 9, 15];
      const faces = [TOP, BOT, SIDE, SIDE, SIDE, SIDE];
      const box = (x0, y0, z0, x1, y1, z1, tx, tz) => [x0, y0, z0, x1, y1, z1, tx || 0, tz || 0, undefined, 4, faces, 1];
      const a = e.arg;
      if (a === 0 || a === 5) {
        return [box(0.4375, 0, 0.4375, 0.5625, 0.625, 0.5625)];   // 立式 [7,0,7]..[9,10,9]
      }
      // 墙式按原版 template_torch_wall: 柱体中心跨在格边墙面上 (2px 宽, 跨 x/z=0 边线),
      // 底端 y=3.5px 向上 10px, 绕底端向格内倾斜 22.5° (顶心偏移 10*sin22.5≈3.83px → 剪切 0.24)
      // 1.12.2 BlockTorch meta: 1=EAST(贴 x-1 墙) 2=WEST(贴 x+1) 3=SOUTH(贴 z-1) 4=NORTH(贴 z+1)
      const W = 0.0625, Y0 = 0.21875, Y1 = 0.84375, TILT = 0.24;
      if (a === 1) return [box(-W, Y0, 0.4375, W, Y1, 0.5625, TILT, 0)];
      if (a === 2) return [box(1 - W, Y0, 0.4375, 1 + W, Y1, 0.5625, -TILT, 0)];
      if (a === 3) return [box(0.4375, Y0, -W, 0.5625, Y1, W, 0, TILT)];
      if (a === 4) return [box(0.4375, Y0, 1 - W, 0.5625, Y1, 1 + W, 0, -TILT)];
      return [box(0.4375, 0, 0.4375, 0.5625, 0.625, 0.5625)];
    }
    if (s === "ladder") {
      // 存档实测贴附面: meta2->z+1, 3->z-1, 4->x+1, 5->x-1 (旧版四面全贴反 -> 浮空)
      const d = e.arg;
      if (d === 2) return [[0,0,0.9375,1,1,1]];
      if (d === 3) return [[0,0,0,1,1,0.0625]];
      if (d === 4) return [[0.9375,0,0,1,1,1]];
      return [[0,0,0,0.0625,1,1]];   // d === 5
    }
    if (s === "skip" && /button/i.test(e.name || "")) {
      // MC 1.12.2 BlockButton: meta&7 = FACING (getStateFromMeta / AABB_*_OFF)
      //   5=UP(贴地面) 0=DOWN(贴天花板) 1=EAST(贴西墙 x-1) 2=WEST(贴东墙 x+1) 3=SOUTH(贴北墙 z-1) 4=NORTH(贴南墙 z+1)
      // 尺寸: 贴墙 2px厚×6px宽×4px高；贴地/顶 6×2×4 px。
      // 贴附校验 (原版 neighborChanged: 支撑面不是 SOLID 按钮会掉落): 存档底层 y=25 水下的
      // 4.7 万个 meta0 残留按钮在原版本就不显示，这里同样跳过，避免满屏悬空按钮。
      const a = e.arg & 7;
      const sup = a === 5 ? [0, -1, 0] : a === 0 ? [0, 1, 0] : a === 1 ? [-1, 0, 0] : a === 2 ? [1, 0, 0] : a === 3 ? [0, 0, -1] : [0, 0, 1];
      const n = entryAt(cx + sup[0], cy + sup[1], cz + sup[2]);
      const solidSup = !!n && !n.water && n.shape !== "skip" && n.shape !== "cross" && n.shape !== "torch" &&
                       n.shape !== "ladder" && n.shape !== "carpet" && n.shape !== "trapdoor" &&
                       (n.opaque || n.shape === "stairs");
      if (!solidSup) return [];
      let b;
      if (a === 5) b = [0.3125, 0, 0.375, 0.6875, 0.125, 0.625];
      else if (a === 0) b = [0.3125, 0.875, 0.375, 0.6875, 1, 0.625];
      else if (a === 1) b = [0, 0.375, 0.3125, 0.125, 0.625, 0.6875];
      else if (a === 2) b = [0.875, 0.375, 0.3125, 1, 0.625, 0.6875];
      else if (a === 3) b = [0.3125, 0.375, 0, 0.6875, 0.625, 0.125];
      else b = [0.3125, 0.375, 0.875, 0.6875, 0.625, 1];
      b[9] = 1;   // 整格对齐 UV
      return [b];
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

  function gridIndex(x, y, z) {
    const d = data;
    if (!d || x < d.minX || y < d.minY || z < d.minZ) return -1;
    if (x >= d.minX + d.W || y >= d.minY + d.H || z >= d.minZ + d.D) return -1;
    return (y - d.minY) * d.W * d.D + (z - d.minZ) * d.W + (x - d.minX);
  }
  function gridAt(x, y, z) { const i = gridIndex(x, y, z); return i < 0 ? 0 : data.grid[i]; }
  function entryAt(x, y, z) { const p = gridAt(x, y, z); return p ? data.pal[p - 1] : null; }
  // 分类必须照搬旧版 hytLobby.js：树叶/玻璃虽然 opaque=true 但贴图带镂空，
  // 必须走 cutout(alphaTest)，否则透明像素变黑白格；半砖/楼梯等非 full 形状
  // 不能算遮挡，否则邻居的面被误剔除 -> 墙面条纹、穿透重影。
  const COLORED_GLASS_RE = /^(?:glass|pane)_(?:white|orange|magenta|light_blue|yellow|lime|pink|gray|light_gray|cyan|purple|blue|brown|green|red|black)$/;
  function isTranslucent(e) {
    // 染色玻璃/染色玻璃板在 1.18 贴图里带半透明 alpha(约0.4~0.6)，必须走 blend 层；
    // 之前只匹配名字含 stained_glass，而调色板名是 glass_white / pane_white，导致被当 cutout。
    return !!e && (e.water || /ice|frosted|stained_glass/i.test(e.name || "") || COLORED_GLASS_RE.test(e.name || ""));
  }
  function isCutout(e) {
    if (!e || e.water || isTranslucent(e)) return false;
    return !e.opaque || /glass|pane|leaves|vine|iron_bars|torch|ladder/i.test(e.name);
  }
  function sameGroup(a, b) {
    if (!a || !b) return false;
    if (a.water || b.water) return a.water && b.water;
    // 楼梯/台阶/栅栏等非整格形状：相邻格并不一定覆盖同一块面，不能按“同组”整面剔除
    // （否则楼梯的立面 x=0.5 会被邻居同款楼梯误剔掉 -> 成排台阶出现镂空/缺口）
    if (a.shape === "stairs" || b.shape === "stairs") return false;
    const n1 = a.name || "", n2 = b.name || "";
    if (/leaves/i.test(n1) && /leaves/i.test(n2)) return true;
    if (/glass|pane/i.test(n1) && /glass|pane/i.test(n2)) return true;
    if (a.shape === "full" && b.shape === "full") return a === b;
    return false;
  }
  function occludes(x, y, z) {
    const e = entryAt(x, y, z);
    return !!(e && e.opaque && e.shape === "full" && !isCutout(e) && !isTranslucent(e));
  }


  // 所有分块共用同一张图集纹理：此前每个 mesh 各自 new Texture2D + texImage2D + 2×generateMipmap，
  // 81 块 × 3 层 = 243 份重复图集(~160MB VRAM, 486 次 mipmap 生成)，是建网格/渲染卡住的主因。
  let sharedTex = null;
  function initSharedTex(firstMesh) {
    if (!atlasImg || !api) return;
    // Simple3D 的 resetEverything()（PROJECT_LOADED 时触发）或 WebGL 上下文丢失会销毁旧图集纹理。
    // 只判断 sharedTex 非空不够：此时它指向的 GL 纹理已失效，继续复用它会让后来建好的网格绑定
    // 已删除纹理（WebGL 忽略这次绑定，沿用上一张绑定纹理 = 手部 Steve 贴图）→ 整片青白花屏。
    if (sharedTex && api.gl && api.gl.isTexture && !api.gl.isTexture(sharedTex.texture)) sharedTex = null;
    if (sharedTex) return;
    const tex = new api.Texture2D(firstMesh);
    // 图集每块外扩 16px(边缘像素复制)。关闭 mipmap、只采样 base level：
    // 之前开 mip 时，掠射角(需要 >aniso 倍的各向异性)会被驱动提升 LOD，mip 块跨过 padding
    // 采到相邻 tile（草 tile 右侧是 white_wool、上方是 birch_planks）→ 草叶出现竖向白线。
    // 现在只采样 base level + NEAREST。注意 setMipmapState 定义在 Texture2D(tex) 上，
    // TextureSide(tex.main) 没有这个方法；同时把共享纹理的 anisotropy 保持 1，
    // 否则 setTexture → maybeRegenMipmap() 会给 768x480 非 2 次幂图集生成整条 mip 链
    // （无谓显存，且桌面版 ANGLE 下可能与采样状态不一致）。
    tex.anisotropy = 1;
    if (tex.setMipmapState) tex.setMipmapState(false, api.gl.NEAREST);
    tex.main.setTexture(atlasImg, atlasImg.width, atlasImg.height, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
    sharedTex = tex;
  }

  function destroyMeshSafe(name) {
    if (!name || !api || !api.meshes.has(name)) return;
    const m = api.meshes.get(name);
    // 共享纹理由 destroyChunkMeshes / buildAllAsync 统一释放，单个 mesh 销毁时不能带走它
    try { m.myData.texture = null; m.destroy(); } catch (e) {}
    api.meshes.delete(name);
  }

  // 索引网格：4 顶点/四边形 + 6 索引，Simple3D 原生支持 ELEMENT_ARRAY_BUFFER + drawElements
  // 顶点数 <=65535 时降为 Uint16Array 索引以减半显存；WebGL2 原生支持 32 位索引（无需扩展）
  function makeMesh(name,geo,mode){
    if(!geo || !geo.v)return null;
    const mesh=new api.Mesh(name);
    initSharedTex(mesh);
    api.meshes.set(name,mesh);
    api.uploadBuffer(mesh,"position",geo.P.subarray(0,geo.v*3),3,0);
    api.uploadBuffer(mesh,"colors",geo.C.subarray(0,geo.v*4),4,0);
    api.uploadBuffer(mesh,"texCoords",geo.U.subarray(0,geo.v*2),2,0);
    if(geo.R) api.uploadBuffer(mesh,"hytTileRect",geo.R.subarray(0,geo.v*4),4,0);
    if(geo.I && geo.nI){
      let idx = geo.I.subarray(0,geo.nI);
      if(geo.v<=65535){
        const u16=new Uint16Array(geo.nI);
        for(let i=0;i<geo.nI;i++)u16[i]=idx[i];
        idx=u16;
      }
      api.uploadBuffer(mesh,"indices",idx,1,-1,api.gl.ELEMENT_ARRAY_BUFFER);
    }
    mesh.myData.texture=sharedTex;
    mesh.myData.blending=(mode==="blend")?"default":"overwrite color (fastest for opaque)";
    if(mode==="cutout")mesh.myData.alphaTest=0.5;
    if(PERF.enableSurfaceOnly && mode!=="blend") mesh.myData.culling="back faces";
    mesh.update();
    return mesh;
  }

  // ---- 落水水花：用 Minecraft 1.12.2 particles.png 的 6 张水花 sprite 做 billboard 粒子 ----
  const SPLASH_SPRITE_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAICAYAAAC/K3xHAAAAS0lEQVR42mNgIBG4Z535zzAUgYTHEHX4sAh9dIcP2dgYsjGA7PhBG/r4HOiedeY/sji2mCDkQWJjjzLfZvgVSXigeoRU/RTFIA6zAfT9NwYgsYihAAAAAElFTkSuQmCC";
  const SPLASH_N = 40, SPLASH_CELLS = 6;
  // 持久化缓冲区 + 索引拓扑 + 粒子对象池：渲染循环零 TypedArray/粒子对象分配
  const splashPosBuffer = new Float32Array(SPLASH_N * 12);
  const splashColBuffer = new Uint8Array(SPLASH_N * 16);
  const splashUvBuffer  = new Float32Array(SPLASH_N * 8);
  const splashIdxBuffer = new Uint16Array(SPLASH_N * 6);
  for (let i = 0; i < SPLASH_N; i++) {
    const b = i * 4, j = i * 6;
    splashIdxBuffer[j] = b; splashIdxBuffer[j+1] = b+1; splashIdxBuffer[j+2] = b+2;
    splashIdxBuffer[j+3] = b; splashIdxBuffer[j+4] = b+2; splashIdxBuffer[j+5] = b+3;
  }
  const splashPool = [];
  let splashMesh = null, splashTex = null, splashImg = null, splashParts = [], splashLast = 0, splashActive = false, splashLastQuads = 0;
  // ---- 原版第一人称右手：MC bipedRightArm 模型盒 + 官方 steve.png 右臂 UV ----
  // 材质来源：Mojang 官方客户端 jar 内 steve.png（构建时由 build_rebuild_sb3.js 注入 base64）。
  // 版权归 Mojang Studios；分发 sb3 请遵守 Minecraft EULA（使用者自备正版客户端）。
  const ARM_SKIN_B64 = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAG9klEQVR4nO1aW2gcVRj+ZnYuu5vLJmXJtra1Kb3YasGAlkrVPtmqFISCFBWhQhFEX0QQwaJFQWjpm5QqSKG+xaciVbB9KEWwL6ZYba1pG01iimlC09z20tm5yX9mT3Jmb5lNdpPdsh/Mzpk5/zlzvv//zz9n5z8SFsDj69tcOmdNE5qqgpcJ5oMQDu7aXLb9ifO/S6hjyEGEiHCLrkOV/eJq2GbnlCGhs1WdO9PRKFCCCBF5QsY0oYRCRWVOX530CiPe6cX1bWjRmfOgoT0gy93dceA4DivTVCCl8CnRyJAXEhBJyrIMy7YLpkIjQw4iRNYn4oRIQKvfvZvGQxMDLNtmxLO2zeKAkZbQEfM3pTlfCPfhUEBIlhlxDj3qMq/gaIRgVwrStrVRNnrHBSRJgixJiOgKTM/jIcOG5QCKJMOwLViWzWKBqoTgukAo91ZQQ0DGsOC4LlzXhZx7+8uyV19qHTE8lZLqxgNc12WEiIgsSwhrCh5kvTrLddAS1hDTJNgIYSJpwHZtRBSSsZCxXOYptmWVXEcQRM/h64iVhKKEFGSzNiB7BNycIowsvfZcpogT7x2CrmqIhNuRSc3QnMDk3f9w7OxPSGWyMC0HSkhibZkS6JVpS9C0EPOIIOuIlYJs2WRtGXpI8QZvW4wIWV/TVBw99DocU8LEZBKj4xMYHB2HYzqYmp3BOy/sZjIkS22obSjXl/fKtOp+HSGzX8mG6VjIWg5My8Vbzz+J9/fuQosWQlTXsf/Il+i9tAlhM4sNiS589UMCh0+dQ3v8ESZDstSG2rI+HIv12QjrCIkHQbghZiFN0/Da091Y1daBGfMB4pE2JFavg6J34NzFi0z01Zeew51/b+OfsQmEdRXtahj3Z6fQ2zeEbDbLiHIF8CBYbB1BXnFjZHZFg6C049F2l1xVlRXs3LoRzz7WDdtI4d7UFCaTJtYm4tAkG8MjKV/D1esimEmZSCbT7M9PvKMDIb0Fv9wcwq+3BpkXUHyhGCCuIyg+8HVEPShAeWPnVlYgAkTatQ32qlM0Ha5kYnB0jHlGvDPG5Awzi4geRjJjs7IrgcmqqgrbNvDMxrXYvXkNHMti/RFIkd9fu+1bR+zb1s0U9/FIH1YSUv6Ngy/3+VY1fwy+6avv7+8vb7G+PvfDI4eLVp344jRw8mT5EZ05U77/3l4Xm3PfIAYG8O7XxzA6ncKaWAs7n/3ttlT1lWCloO8CNQMnn19eJGQ0MgYGfNanc6VQajGumv43GBioiuU5pJ5tH7DRpo0xRPUEulY95RMYv39lro4g1iczd3D5lbR/cHv2AKqKz378BhsT7Rgcm2FVR/e/7ckMD/tHsGEDEI3OX+dWjTAM7/zXX8XlSY5k8ut7evzXBw5IC06BtDGGxaA1ss4rjI15B1kmFmMDJMI+8p2d3iHK08HJ8CMfoiyB98EGnlO+WL/YKRDNWbhi5D9YIMGI01JYtHAZ+YL7ZOFEwt+G7vE2pIx8j1r2IDg7658CxYiJZVFeLI+PzxPk5WLgVidM5j7ELgFKECHyDh4HaN770NZWnEhXl2chfi2SEuXF+Z4PXcepoZ/nLqdvXMMm5wlgcF7k7/4/EYtq3sXQTcSdUV8XBxfjAcnMHR/RsjFCJEPKKEWMYkO+DC9PTxf2W0opAO7NzC/Lifx0OvfRoloe0MqDmwAeIwrq2gYLLUrW58Q48XyIiiAZkhXnN113dTFycxYuo4hi9+PtLcEUEF1sACRQkCpWDiK/UCDMA1dEKWKkrHhA4hXHgMDg1g9CUlSG2K5IH+U8odT9IFBiiSveA8b8C6CCh+Tktuzwz80LTOcCGTHYkWvz11kpK4vyRFwMooZRlhxZ+t6U8LicLE0BVldiihT1gFgJgsb162U76PluFmljFlE9yoJl9xrv77UH+giS9laMn87f33reixnUpmtV61zAvfzRfLzY/fktL95sKf5cTpJ7RjkPWbY/Q9ESU4WIECGusHxZqmcyx71Fzb5vWwuCrWjdUm+DJppoookmmmiiiSaaaKKJJppoookgkFBlLHl/QV7+/8DxT3zZ31OXrlZ1zDLqDVXO/zeeAgaE9Brgsz6dH34FlFFGLSAttYNK9xdEIwnfB88Le72PpXPYvn3+UzolQvOzvxXm/+vGA9K5/GKxtJsvvy9mf4vtJ6gyZCwDKsoscdLcC0QESb01fAyYFHL+ojfUCEo1OhHn+ELI319Q6/z/snlAWthDkL+/IAjyU1tB8np14wHR3A4SjqKBLkCdmPMrl/6uJP+/IvsEi6HUFCmV1OTkytVVA3K1OlrSJosFkptL2QJTcw+ILXF/QSypBbYuKUnM/dfVFIgtcn8BQczx8zleTTev+3VArET05+Va5v7/B4H8SBHi4/yLAAAAAElFTkSuQmCC";
  let armImg = null, armMesh = null, armTexObj = null;
  function loadArmSkin() {
    if (armImg) return;
    try {
      armImg = new Image();
      armImg.onload = () => {
        try { if (armTexObj && api) armTexObj.main.setTexture(armImg, armImg.width, armImg.height, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST); } catch (e) {}
      };
      armImg.src = "data:image/png;base64," + ARM_SKIN_B64;
    } catch (e) {}
  }
  function ensureArmMesh() {
    if (!api) return;
    // Simple3D resetEverything() 会清空 api.meshes；此时旧 armMesh 已不在其中，必须重建并重传手臂贴图
    if (armMesh && api.meshes && api.meshes.has && api.meshes.has("hyt_arm")) return;
    armMesh = null; armTexObj = null;
    loadArmSkin();
    const mesh = new api.Mesh("hyt_arm");
    api.meshes.set("hyt_arm", mesh);
    const S = 0.0625; // 模型 1px = 1/16 格
    // bipedRightArm：rotationPoint(-5,2,0) + box(-3,-2,-2,4,12,4)（模型空间 y 向下正）
    const x0 = -8 * S, x1 = -4 * S, y0 = 0, y1 = 12 * S, z0 = -2 * S, z1 = 2 * S;
    const P = [], C = [], U = [], I = [];
    const quad = (pts, uvs, shade) => {
      const b = P.length / 3;
      for (let k = 0; k < 4; k++) {
        P.push(pts[k][0], pts[k][1], pts[k][2]);
        C.push(shade, shade, shade, 255);
        U.push(uvs[k][0] / 64, uvs[k][1] / 64);
      }
      I.push(b, b + 1, b + 2, b, b + 2, b + 3);
    };
    const v00 = [x0, y0, z0], v10 = [x1, y0, z0], v11 = [x1, y0, z1], v01 = [x0, y0, z1];
    const w00 = [x0, y1, z0], w10 = [x1, y1, z0], w11 = [x1, y1, z1], w01 = [x0, y1, z1];
    // FaceBakery 面明暗：上 1.0 / 下 0.5 / 南北 0.8 / 东西 0.6
    quad([v00, v10, v11, v01], [[44,16],[48,16],[48,20],[44,20]], 255); // 肩端(视觉上)
    quad([w00, w10, w11, w01], [[48,16],[52,16],[52,20],[48,20]], 128); // 手端
    quad([v00, v01, w01, w00], [[40,20],[44,20],[44,32],[40,32]], 153); // 外侧
    quad([v10, v11, w11, w10], [[48,20],[52,20],[52,32],[48,32]], 153); // 内侧
    quad([v00, v10, w10, w00], [[52,20],[56,20],[56,32],[52,32]], 204); // back
    quad([v01, v11, w11, w01], [[44,20],[48,20],[48,32],[44,32]], 204); // front
    api.uploadBuffer(mesh, "position", new Float32Array(P), 3, 0);
    api.uploadBuffer(mesh, "colors", new Uint8Array(C), 4, 0);
    api.uploadBuffer(mesh, "texCoords", new Float32Array(U), 2, 0);
    api.uploadBuffer(mesh, "indices", new Uint16Array(I), 1, -1, api.gl.ELEMENT_ARRAY_BUFFER);
    const tex = mesh.myData.texture ?? (mesh.myData.texture = new api.Texture2D(mesh));
    mesh.myData.blending = "overwrite color (fastest for opaque)";
    armTexObj = tex;
    if (armImg && armImg.complete && armImg.width) {
      try { tex.main.setTexture(armImg, armImg.width, armImg.height, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST); } catch (e) {}
    }
    mesh.update();
    armMesh = mesh;
  }
  function loadSplashSprite() {
    if (splashImg) return;
    try {
      splashImg = new Image();
      splashImg.onload = () => {
        if (!splashTex || !api) return;
        try { splashTex.main.setTexture(splashImg, splashImg.width, splashImg.height, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST); } catch (e) {}
      };
      splashImg.src = SPLASH_SPRITE_URL;
    } catch (e) {}
  }
  function ensureSplashMesh() {
    if (!api) return;
    if (splashMesh && api.meshes && api.meshes.has && api.meshes.has("hyt_splash")) return;
    splashMesh = null; splashTex = null;
    loadSplashSprite();
    const mesh = new api.Mesh("hyt_splash");
    api.meshes.set("hyt_splash", mesh);
    mesh.uploadUsage = api.gl.DYNAMIC_DRAW;
    api.uploadBuffer(mesh, "position", splashPosBuffer, 3, 0);
    api.uploadBuffer(mesh, "colors", splashColBuffer, 4, 0);
    api.uploadBuffer(mesh, "texCoords", splashUvBuffer, 2, 0);
    api.uploadBuffer(mesh, "indices", splashIdxBuffer, 1, -1, api.gl.ELEMENT_ARRAY_BUFFER);
    mesh.uploadUsage = api.gl.STATIC_DRAW;
    const tex = mesh.myData.texture ?? (mesh.myData.texture = new api.Texture2D(mesh));
    mesh.myData.blending = "default";
    splashTex = tex;
    if (splashImg && splashImg.complete && splashImg.width) {
      tex.main.setTexture(splashImg, splashImg.width, splashImg.height, api.gl.CLAMP_TO_EDGE, api.gl.NEAREST);
    }
    mesh.update();
    splashMesh = mesh;
  }
  function splashSpawn(x, y, z, spd) {
    ensureSplashMesh();
    if (!splashMesh) return;
    const speed = Math.abs(spd || 0);
    const count = Math.min(SPLASH_N, 18 + Math.round(Math.min(14, Math.max(0, speed - 0.15) * 22)));
    while (splashParts.length + count > SPLASH_N) {
      const dead = splashParts.shift();
      if (splashPool.length < SPLASH_N) splashPool.push(dead);
    }
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2, r = 0.15 + Math.random() * 0.72;
      const p = splashPool.pop() || {};
      p.x = x + Math.cos(a) * r; p.y = y + Math.random() * 0.16; p.z = z + Math.sin(a) * r;
      p.vx = Math.cos(a) * (0.35 + Math.random() * 0.85);
      p.vy = 1.25 + Math.random() * 1.65 + Math.min(1.5, speed * 2.4);
      p.vz = Math.sin(a) * (0.35 + Math.random() * 0.85);
      p.life = 0.32 + Math.random() * 0.34; p.size = 0.10 + Math.random() * 0.12;
      p.spr = Math.floor(Math.random() * SPLASH_CELLS);
      splashParts.push(p);
    }
    if (!splashActive) { splashLast = 0; splashActive = true; }
  }
  // 相机右/上方向：按积木里的 yaw/pitch 约定 f=(sin y cos p, sin p, -cos y cos p)
  function getCamBasis() {
    const o = { x: 0, y: 64, z: 0, yaw: 270.4, pitch: 0 };
    try {
      const m = getVarRefs();
      if (m) {
        if (m.px) o.x = +m.px.value; if (m.py) o.y = +m.py.value;
        if (m.pz) o.z = +m.pz.value; if (m.yaw) o.yaw = +m.yaw.value;
        if (m.pitch) o.pitch = +m.pitch.value;
      }
    } catch (e) {}
    const yr = o.yaw * Math.PI / 180, pr = o.pitch * Math.PI / 180;
    const sy = Math.sin(yr), cy = Math.cos(yr), sp = Math.sin(pr), cp = Math.cos(pr);
    return { rx: cy, rz: sy, ux: -sy * sp, uy: cp, uz: cy * sp, fx: sy * cp, fy: sp, fz: -cy * cp };
  }
  function splashStep() {
    if (!splashActive || !splashMesh || !api) return;
    const now = Date.now();
    const dt = splashLast ? Math.min(0.05, (now - splashLast) / 1000) : 0.033;
    splashLast = now;
    const drag = Math.exp(-1.6 * dt);
    let w = 0;
    for (let i = 0; i < splashParts.length; i++) {
      const p = splashParts[i];
      p.vy -= 9.0 * dt;
      p.vx *= drag; p.vz *= drag;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      p.life -= dt;
      if (p.life > 0) splashParts[w++] = p;
      else if (splashPool.length < SPLASH_N) splashPool.push(p);
    }
    splashParts.length = w;
    if (!w) { splashActive = false; return; }
    const cam = getCamBasis();
    let vi = 0;
    const vtx = (p, cxs, cys, u, v, alpha) => {
      const j = vi * 3;
      splashPosBuffer[j] = p.x + cam.rx * cxs + cam.ux * cys;
      splashPosBuffer[j + 1] = p.y + cam.uy * cys;
      splashPosBuffer[j + 2] = p.z + cam.rz * cxs + cam.uz * cys;
      const c = vi * 4;
      splashColBuffer[c] = 255; splashColBuffer[c + 1] = 255; splashColBuffer[c + 2] = 255; splashColBuffer[c + 3] = alpha;
      splashUvBuffer[vi * 2] = u; splashUvBuffer[vi * 2 + 1] = v;
      vi++;
    };
    const nQuad = Math.min(SPLASH_N, w);
    for (let i = 0; i < nQuad; i++) {
      const p = splashParts[i], s = p.size, cell = p.spr;
      const u0 = (cell * 8 + 0.25) / (SPLASH_CELLS * 8), u1 = ((cell + 1) * 8 - 0.25) / (SPLASH_CELLS * 8);
      const v0 = 0.25 / 8, v1 = 7.75 / 8;
      const alpha = Math.round(255 * Math.min(1, p.life / 0.12));
      vtx(p, -s, -s, u0, v1, alpha); vtx(p,  s, -s, u1, v1, alpha);
      vtx(p,  s,  s, u1, v0, alpha); vtx(p, -s,  s, u0, v0, alpha);
    }
    // 只上传有效粒子范围，使用 bufferSubData（uploadOffset>=0 时 Simple3D 自动走 subData）
    // indices 长度由首次 bufferData 固定，粒子减少时把尾部索引清零成退化三角形，避免旧数据残留
    if (nQuad < splashLastQuads) splashIdxBuffer.fill(0, nQuad * 6);
    splashLastQuads = nQuad;
    splashMesh.uploadOffset = 0;
    api.uploadBuffer(splashMesh, "position", splashPosBuffer.subarray(0, vi * 3), 3, 0);
    api.uploadBuffer(splashMesh, "colors", splashColBuffer.subarray(0, vi * 4), 4, 0);
    api.uploadBuffer(splashMesh, "texCoords", splashUvBuffer.subarray(0, vi * 2), 2, 0);
    api.uploadBuffer(splashMesh, "indices", splashIdxBuffer, 1, -1, api.gl.ELEMENT_ARRAY_BUFFER);
  }

  // 光照查询：打包值 高4位天空光 低4位方块光；图外算露天(天空15)
  function lightPackedAt(x,y,z){
    const d=data;
    if(!d)return 0xF0;
    if(!d.light)return 0xF0;
    if(x<d.minX||y<d.minY||z<d.minZ||x>=d.minX+d.W||y>=d.minY+d.H||z>=d.minZ+d.D)return 0xF0;
    return d.light[(y-d.minY)*d.W*d.D+(z-d.minZ)*d.W+(x-d.minX)];
  }
  // MC 1.12.2 WorldProvider.generateLightBrightnessTable: f=i/15, table[i]=f/(4-3f)
  function lightBright(level){
    const f=level/15;
    return f/(4-3*f);
  }
  // 天空光倍率：原版 1.0；若按原版算法还原后整体仍偏亮，可在此调成 0.90（可配置参数）
  const SKY_MULT = 1.0;
  // MC 1.12.2 EntityRenderer.updateLightmap（白天 f=1, gamma=0, torchFlicker≈1）:
  // sky 与 block 分别查表后相加；block 乘 1.6 并走三条暖色曲线，最后两次 *0.96+0.03
  function lightmapRGB(sky, blk){
    const s=lightBright(sky)*SKY_MULT, b=lightBright(blk)*1.6;
    let r=(s+b)*0.96+0.03;
    let g=(s+b*((b*0.6+0.4)*0.6+0.4))*0.96+0.03;
    let bl=(s+b*(b*b*0.6+0.4))*0.96+0.03;
    r=Math.min(1,Math.max(0,r)); g=Math.min(1,Math.max(0,g)); bl=Math.min(1,Math.max(0,bl));
    r=r*0.96+0.03; g=g*0.96+0.03; bl=bl*0.96+0.03;
    return [Math.min(1,r),Math.min(1,g),Math.min(1,bl)];
  }
  // 预计算 16x16 光照贴图（对齐原版 DynamicTexture(16,16)），避免逐顶点重复运算
  const LIGHTMAP = new Float32Array(256*3);
  for(let ls=0;ls<16;ls++) for(let lb=0;lb<16;lb++){
    const rgb=lightmapRGB(ls,lb), k=(ls*16+lb)*3;
    LIGHTMAP[k]=rgb[0]; LIGHTMAP[k+1]=rgb[1]; LIGHTMAP[k+2]=rgb[2];
  }

  // 把一个四边形写入 GeoBuf：4 个独立顶点 + 6 个索引，保持原 QUAD_SEQ=[0,1,2,0,2,3] 绕序
  function geoQuad(geo, pts, uvs, r0, g0, b0, r1, g1, b1, r2, g2, b2, r3, g3, b3, tr, flip) {
    const vb = geo.v, ni = geo.nI;
    geo.ensure(vb + 4, ni + 6, !!tr);
    let j = vb * 3;
    for (let k = 0; k < 4; k++) {
      geo.P[j] = pts[k][0]; geo.P[j + 1] = pts[k][1]; geo.P[j + 2] = pts[k][2]; j += 3;
    }
    j = vb * 4;
    geo.C[j] = r0; geo.C[j + 1] = g0; geo.C[j + 2] = b0; geo.C[j + 3] = 255;
    geo.C[j + 4] = r1; geo.C[j + 5] = g1; geo.C[j + 6] = b1; geo.C[j + 7] = 255;
    geo.C[j + 8] = r2; geo.C[j + 9] = g2; geo.C[j + 10] = b2; geo.C[j + 11] = 255;
    geo.C[j + 12] = r3; geo.C[j + 13] = g3; geo.C[j + 14] = b3; geo.C[j + 15] = 255;
    j = vb * 2;
    for (let k = 0; k < 4; k++) { geo.U[j] = uvs[k][0]; geo.U[j + 1] = uvs[k][1]; j += 2; }
    if (tr) {
      j = vb * 4;
      for (let k = 0; k < 4; k++) {
        geo.R[j] = tr[0]; geo.R[j + 1] = tr[1]; geo.R[j + 2] = tr[2]; geo.R[j + 3] = tr[3]; j += 4;
      }
    }
    if (flip) {
      geo.I[ni] = vb; geo.I[ni + 1] = vb + 2; geo.I[ni + 2] = vb + 1;
      geo.I[ni + 3] = vb; geo.I[ni + 4] = vb + 3; geo.I[ni + 5] = vb + 2;
    } else {
      geo.I[ni] = vb; geo.I[ni + 1] = vb + 1; geo.I[ni + 2] = vb + 2;
      geo.I[ni + 3] = vb; geo.I[ni + 4] = vb + 2; geo.I[ni + 5] = vb + 3;
    }
    geo.v = vb + 4; geo.nI = ni + 6;
  }

  // 原版 cross 模型：两片绕 Y 转 45° 的对角平面（宽 0.9 格，只画平面本身，无厚度边条）
  // 贴图 = 整张 tile；甘蔗/大蕨按原版 tinted_cross 乘草色(草色由顶点色实现)
  function emitCrossPlant(x, y, z, e, geo) {
    const d = data;
    const t = e.top;
    if (t === undefined || t === null) return;
    const tcol = t % d.atlasTileW, trow = Math.floor(t / d.atlasTileW);
    let r = 255, g = 255, b = 255;
    if (e.name === "sugar_cane" || e.name === "large_fern") { r = 127; g = 178; b = 56; }
    const q = 0.318;   // 0.45/√2：整格宽 0.9 的对角面在 X/Z 轴的半投影
    const planes = [
      [[0.5 - q, 0.5 - q], [0.5 + q, 0.5 + q]],
      [[0.5 + q, 0.5 - q], [0.5 - q, 0.5 + q]],
    ];
    const TS = d.tileSize || 16, TP = d.tilePad || 0;
    const uvOf = (u, v) => [
      (tcol * TS + TP + 0.125 + u * 15.75) / (d.atlasTileW * TS),
      (trow * TS + TP + 0.125 + v * 15.75) / atlasImg.height];
    const lp = lightPackedAt(x, y, z);
    const lk = (data && data.light ? lp : 0xF0) * 3;
    const cr = Math.min(255, Math.round(r * LIGHTMAP[lk])), cg = Math.min(255, Math.round(g * LIGHTMAP[lk+1])), cb = Math.min(255, Math.round(b * LIGHTMAP[lk+2]));
    for (const [[ax, az], [bx, bz]] of planes) {
      // 正面（绕序 0,1,2,0,2,3）
      geoQuad(geo,
        [[x+ax,y,z+az],[x+bx,y,z+bz],[x+bx,y+1,z+bz],[x+ax,y+1,z+az]],
        [uvOf(0,1),uvOf(1,1),uvOf(1,0),uvOf(0,0)],
        cr,cg,cb, cr,cg,cb, cr,cg,cb, cr,cg,cb, null);
      // 背面（同贴图，反向绕序）
      geoQuad(geo,
        [[x+bx,y,z+bz],[x+ax,y,z+az],[x+ax,y+1,z+az],[x+bx,y+1,z+bz]],
        [uvOf(1,1),uvOf(0,1),uvOf(0,0),uvOf(1,0)],
        cr,cg,cb, cr,cg,cb, cr,cg,cb, cr,cg,cb, null);
    }
  }

  // 计算某个完整不透明方块面的 4 角颜色；若 4 角完全一致返回打包整数 key=-1 表示不可合并
  function fullFaceColorKey(x, y, z, f, e, lightPad, occPad, padW, padY, ox0, oy0, oz0) {
    const n = FACE_N[f], nx = x + n[0], ny = y + n[1], nz = z + n[2];
    const t = f === 0 ? e.top : f === 1 ? e.bottom : e.side;
    if (t === undefined || t === null) return -1;
    const t1ax = TAN1[f], t2ax = TAN2[f];
    const baseIdx = ((ny - oy0) * padY + (nz - oz0) * padW + (nx - ox0)) | 0;
    const dt1 = t1ax === 0 ? 1 : (t1ax === 1 ? padY : padW);
    const dt2 = t2ax === 0 ? 1 : (t2ax === 1 ? padY : padW);
    const quad = FACE_QUAD[f], baseM = KIND_MULT[FACE_KIND[f]];
    let first = -1;
    for (let k = 0; k < 4; k++) {
      const c = quad[k];
      const s1 = c[t1ax] ? 1 : -1, s2 = c[t2ax] ? 1 : -1;
      const i1 = baseIdx + s1 * dt1, i2 = baseIdx + s2 * dt2, i3 = i1 + s2 * dt2;
      const o1 = occPad[i1], o2 = occPad[i2], o3 = occPad[i3], oOut = occPad[baseIdx];
      const p00 = lightPad[baseIdx], p10 = lightPad[i1], p01 = lightPad[i2], p11 = lightPad[i3];
      const q10 = p10 || p00, q01 = p01 || p00, q11 = p11 || p00;
      const skyAvg = ((p00 >> 4) + (q10 >> 4) + (q01 >> 4) + (q11 >> 4)) >> 2;
      const blkAvg = ((p00 & 15) + (q10 & 15) + (q01 & 15) + (q11 & 15)) >> 2;
      const lk = (skyAvg * 16 + blkAvg) * 3;
      const occ3 = (o1 && o2) ? 1 : o3;
      const fac = baseM * ((o1 ? 0.2 : 1) + (o2 ? 0.2 : 1) + (occ3 ? 0.2 : 1) + (oOut ? 0.2 : 1)) * 0.25;
      // 与 buildLayer 不透明层完全同式：wR=wG=wB=255
      const r = Math.min(255, (fac * 255 * LIGHTMAP[lk] + 0.5) | 0);
      const g = Math.min(255, (fac * 255 * LIGHTMAP[lk + 1] + 0.5) | 0);
      const b = Math.min(255, (fac * 255 * LIGHTMAP[lk + 2] + 0.5) | 0);
      const col = (r << 16) | (g << 8) | b;
      if (k === 0) first = col; else if (col !== first) return -1;
    }
    // key = (tile*2^24 + RGB + 1) 恒为正数（避免 Int32 移位溢出）；tile 与 RGB 都相同才允许合并
    return t * 16777216 + first + 1;
  }

  // 保守贪心合并：只处理完整不透明方块、只合并 4 角光照/AO 颜色完全一致且贴图相同的共面四边形。
  // 重复 UV 通过 Simple3D 的 HYT_ATLAS_REPEAT 着色器分支在图集单块内 fract 采样，杜绝串色/拉伸。
  function emitGreedyLayer(y, acc, xs, xe, zs, ze) {
    const d = data, geo = acc.o;
    const lightPad = d.lightPad, occPad = d.occPad;
    if (!lightPad || !atlasImg) return;
    const w = xe - xs, h = ze - zs, n = w * h;
    const keys = acc.keyGrid || (acc.keyGrid = new Float64Array(n));
    const mask = acc.mask || (acc.mask = new Uint8Array(n));
    if (keys.length < n) { acc.keyGrid = keys = new Float64Array(n); acc.mask = mask = new Uint8Array(n); }
    keys.fill(0, 0, n); mask.fill(0, 0, n);
    const padW = d.padW, padY = d.padY, ox0 = d.minX - 1, oy0 = d.minY - 1, oz0 = d.minZ - 1;
    const invTW = 1 / (d.atlasTileW * (d.tileSize || 16)), invAH = 1 / atlasImg.height;
    // 逐方向计算候选 key（-1=颜色不均不可合并，0=无此面，-2=非完整不透明方块）
    for (let f = 0; f < 6; f++) {
      const fn = FACE_N[f];
      for (let z = zs; z < ze; z++) for (let x = xs; x < xe; x++) {
        const idx = (z - zs) * w + (x - xs);
        const p = gridAt(x, y, z);
        if (!p) continue;
        const e = d.pal[p - 1];
        if (!e || e.shape !== "full" || isCutout(e) || isTranslucent(e)) { keys[idx] = 0; continue; }
        if (occludes(x + fn[0], y + fn[1], z + fn[2])) { keys[idx] = 0; continue; }
        keys[idx] = fullFaceColorKey(x, y, z, f, e, lightPad, occPad, padW, padY, ox0, oy0, oz0);
      }
      // 水平面做二维贪心，竖直面做沿水平切向的一维贪心（跨 y 合并需跨层状态，保守起见不做）
      if (f <= 1) {
        for (let z = zs; z < ze; z++) for (let x = xs; x < xe; x++) {
          const idx = (z - zs) * w + (x - xs), key = keys[idx];
          if (key <= 0) continue;
          let rw = 1;
          while (x + rw < xe && keys[idx + rw] === key) rw++;
          let rh = 1;
          outer: while (z + rh < ze) {
            for (let dx = 0; dx < rw; dx++) if (keys[idx + (rh * w) + dx] !== key) break outer;
            rh++;
          }
          // 标记已消费，避免后续 z 行重复生成重叠条带
          for (let dz = 0; dz < rh; dz++) for (let dx = 0; dx < rw; dx++) {
            mask[idx + dz * w + dx] |= (1 << f);
            keys[idx + dz * w + dx] = 0;
          }
          const col = (key - 1) | 0, t = Math.floor((key - 1) / 16777216);
          const r = (col >> 16) & 255, g = (col >> 8) & 255, b = col & 255;
          const tcol = t % d.atlasTileW, trow = Math.floor(t / d.atlasTileW);
          const TS = d.tileSize || 16, TP = d.tilePad || 0;
          const tr = [(tcol * TS + TP + 0.125) * invTW, (trow * TS + TP + 0.125) * invAH, 15.75 * invTW, 15.75 * invAH];
          const yy = y + (f === 0 ? 1 : 0);
          const pts = f === 0
            ? [[x, yy, z], [x + rw, yy, z], [x + rw, yy, z + rh], [x, yy, z + rh]]
            : [[x, yy, z], [x + rw, yy, z], [x + rw, yy, z + rh], [x, yy, z + rh]];
          geoQuad(geo, pts, [[0,0],[rw,0],[rw,rh],[0,rh]], r,g,b, r,g,b, r,g,b, r,g,b, tr, WINDING_FLIP[f]);
          x += rw - 1;
        }
      } else {
        const alongZ = (f === 2 || f === 3);
        const A = alongZ ? ze - zs : xe - xs, B = alongZ ? xe - xs : ze - zs;
        for (let b = 0; b < B; b++) for (let a = 0; a < A; ) {
          const idx = alongZ ? (a * w + b) : (b * w + a), step = alongZ ? w : 1, key = keys[idx];
          if (key <= 0) { a++; continue; }
          let len = 1;
          while (a + len < A && keys[idx + len * step] === key) len++;
          for (let k = 0; k < len; k++) { mask[idx + k * step] |= (1 << f); keys[idx + k * step] = 0; }
          const col = (key - 1) | 0, t = Math.floor((key - 1) / 16777216);
          const r = (col >> 16) & 255, gg = (col >> 8) & 255, bl = col & 255;
          const tcol = t % d.atlasTileW, trow = Math.floor(t / d.atlasTileW);
          const TS = d.tileSize || 16, TP = d.tilePad || 0;
          const tr = [(tcol * TS + TP + 0.125) * invTW, (trow * TS + TP + 0.125) * invAH, 15.75 * invTW, 15.75 * invAH];
          let pts, uvs;
          if (alongZ) {
            const xx = xs + b + (f === 2 ? 1 : 0), zz = zs + a;
            pts = [[xx,y,zz],[xx,y+1,zz],[xx,y+1,zz+len],[xx,y,zz+len]];
            uvs = [[0,1],[0,0],[len,0],[len,1]];
          } else {
            const zz = zs + b + (f === 4 ? 1 : 0), xx = xs + a;
            pts = [[xx,y,zz],[xx,y+1,zz],[xx+len,y+1,zz],[xx+len,y,zz]];
            uvs = [[0,1],[0,0],[len,0],[len,1]];
          }
          geoQuad(geo, pts, uvs, r,gg,bl, r,gg,bl, r,gg,bl, r,gg,bl, tr, WINDING_FLIP[f]);
          a += len;
        }
      }
    }
  }

  // 同一格内多个子盒（楼梯/玻璃板/栅栏/床）之间的内部接缝面：被兄弟盒完全覆盖时跳过
  function faceCoveredBySibling(boxes, bi, b, f) {
    if (b[6] || b[7]) return false;
    const axis = (f === 0 || f === 1) ? 1 : (f === 2 || f === 3 ? 0 : 2);
    const pos = f === 0 || f === 2 || f === 4;
    const plane = pos ? b[3 + axis] : b[axis];
    const t1 = axis === 0 ? 1 : 0;
    const t2 = axis === 2 ? 1 : 2;
    const EPS = 1e-4;
    for (let k = 0; k < boxes.length; k++) {
      if (k === bi) continue;
      const o = boxes[k];
      if (o[6] || o[7]) continue;
      const nearPlane = pos
        ? (o[axis] >= plane - EPS && o[axis] <= plane + EPS)
        : (o[3 + axis] >= plane - EPS && o[3 + axis] <= plane + EPS);
      if (!nearPlane) continue;
      if (o[t1] <= b[t1] + EPS && o[3 + t1] >= b[3 + t1] - EPS &&
          o[t2] <= b[t2] + EPS && o[3 + t2] >= b[3 + t2] - EPS) return true;
    }
    return false;
  }

  // 把一层 y 的面写进三个 GeoBuf。拆成每层一份，便于分帧调度。
  function buildLayer(y, acc, bx0, bx1, bz0, bz1) {
    const d = data;
    const lightPad=d.lightPad, occPad=d.occPad, hasLight=!!lightPad;
    const padW=d.padW, padY=d.padY, ox0=d.minX-1, oy0=d.minY-1, oz0=d.minZ-1;
    // 分块构建：只扫本块 x/z 范围（未传范围时整张图）
    const xs=(bx0===undefined||bx0<d.minX)?d.minX:bx0;
    const xe=(bx1===undefined||bx1>d.minX+d.W)?d.minX+d.W:bx1;
    const zs=(bz0===undefined||bz0<d.minZ)?d.minZ:bz0;
    const ze=(bz1===undefined||bz1>d.minZ+d.D)?d.minZ+d.D:bz1;
    if(PERF.enableGreedyMeshing) emitGreedyLayer(y, acc, xs, xe, zs, ze);
    const mask=acc.mask, gw=xe-xs;
    for(let z=zs;z<ze;z++){
      for(let x=xs;x<xe;x++){
        const p=gridAt(x,y,z);if(!p)continue;
        const e=d.pal[p-1];
        if(isCrossPlant(e)){
          // 双格牡丹：存档里上半块(peony)单独悬空时，自动在其下方补画下半块(花茎叶)
          if(e.name==="peony"){
            const below=entryAt(x,y-1,z);
            if(!below){
              const bt=d.tiles?d.tiles.indexOf("peony_bottom"):-1;
              if(bt>=0) emitCrossPlant(x,y-1,z,{name:"peony_bottom",top:bt},acc.c);
            }
          }
          emitCrossPlant(x,y,z,e,acc.c); continue;
        }
        let boxes;
        // 形状依赖邻居的必须逐格计算：不能按调色板缓存（否则整张图共用第一次遇到的形状）
        if (e.shape === "stairs" || e.shape === "pane" || e.shape === "fence" || e.shape === "wall" ||
            (e.shape === "skip" && /button/i.test(e.name || ""))) {
          boxes = boxesFor(e, x, y, z);
        } else {
          boxes = acc.boxCache.get(p);
          if (!boxes) { boxes = boxesFor(e, x, y, z); acc.boxCache.set(p, boxes); }
        }
        const blend=isTranslucent(e)||!!(e&&e.water),cut=isCutout(e);
        // 1.18 的 water_still 是灰度图(均值 ~177)，原版靠生物群系水色染色；
        // 不染色会渲染成图 2 那种灰色石砖样。默认水色 (0.247,0.463,0.894)。
        const wR=e.water?63:255, wG=e.water?118:255, wB=e.water?228:255;
        const geo=blend?acc.w:cut?acc.c:acc.o;
        const greedyMask=(PERF.enableGreedyMeshing && mask && e.shape==="full" && !blend && !cut)
          ? mask[(z-zs)*gw+(x-xs)] : 0;
        for(let bi=0;bi<boxes.length;bi++){
          const b=boxes[bi];
          for(let f=0;f<6;f++){
            if(greedyMask & (1<<f)) continue;   // 已由保守贪心合并写入 geo
            if(boxes.length>1 && PERF.enableSurfaceOnly && faceCoveredBySibling(boxes,bi,b,f)) continue;
            let spec=null;
            if(b[9]===4){ spec=b[10]&&b[10][f]; if(!spec) continue; }
            const n=FACE_N[f],nx=x+n[0],ny=y+n[1],nz=z+n[2];
            // 子盒的面是否落在格边界上；x=0.5 的楼梯立面、半砖底面等都在格内部，
            // 必须直接可见（之前一律拿相邻格判断，会把楼梯立面/台阶面误剔成镂空）
            const onB = f===0 ? b[4]>=0.9995 : f===1 ? b[1]<=0.0005 :
                        f===2 ? b[3]>=0.9995 : f===3 ? b[0]<=0.0005 :
                        f===4 ? b[5]>=0.9995 : b[2]<=0.0005;
            let visible;
            if(!onB) visible=true;
            else if(blend||cut){const ne=entryAt(nx,ny,nz);visible=!sameGroup(e,ne)&&!occludes(nx,ny,nz);}
            else visible=!occludes(nx,ny,nz);
            if(!visible)continue;
            const t=spec?spec[0]:((b[8]!==undefined)?b[8]:(f===0?e.top:f===1?e.bottom:e.side));
            if(t===undefined||t===null)continue;
            const tcol=t%d.atlasTileW,trow=Math.floor(t/d.atlasTileW);
            const noShade = b[11] === 1;   // 原版 shade=false 的元素(火把): 不乘面方向压暗
            const baseM = noShade ? 1.0 : KIND_MULT[FACE_KIND[f]];
            const quad=FACE_QUAD[f];
            const t1ax=TAN1[f],t2ax=TAN2[f],tiltX=b[6]||0,tiltZ=b[7]||0;
            const lx0=onB?nx:x, ly0=onB?ny:y, lz0=onB?nz:z;
            const baseIdx=((ly0-oy0)*padY+(lz0-oz0)*padW+(lx0-ox0))|0;
            const dt1=t1ax===0?1:(t1ax===1?padY:padW);
            const dt2=t2ax===0?1:(t2ax===1?padY:padW);
            const b0=b[0],bw=b[3]-b[0],b1=b[1],bh=b[4]-b[1],b2=b[2],bd=b[5]-b[2];
            const TS=d.tileSize||16, TP=d.tilePad||0;
            const invTW=1/(d.atlasTileW*TS), invAH=1/atlasImg.height;
            const tcOff=tcol*TS+TP+0.125, trOff=trow*TS+TP+0.125;
            const vb=geo.v, ni=geo.nI;
            geo.ensure(vb+4, ni+6, false);
            // 每个角单独做 AO + 平滑光照（原版 4 格采样；padded 数组免边界判断），4 角写入 4 个独立顶点
            for(let k=0;k<4;k++){
              const c=quad[k];
              const lx=b0+c[0]*bw, ly=b1+c[1]*bh, lz=b2+c[2]*bd;
              let j=(vb+k)*3;
              geo.P[j]=x+lx+tiltX*c[1]; geo.P[j+1]=y+ly; geo.P[j+2]=z+lz+tiltZ*c[1];
              let pu,pv;
              if(b[9]===1){ // 整格对齐 UV：按子盒在整格里的实际位置/大小裁贴图（原版楼梯/半砖做法）
                if(f===0||f===1){pu=lx;pv=lz;}
                else if(n[0]!==0){pu=lz;pv=1-ly;}
                else{pu=lx;pv=1-ly;}
              } else if(f===0||f===1){pu=c[0];pv=c[2];}
              else{pu=(n[0]!==0)?c[2]:c[0];pv=1-c[1];}
              if(spec){
                // 逐面贴图+UV矩形(0..16 像素): [tile,u0,v0,u1,v1]
                const ux=spec[1]+pu*(spec[3]-spec[1]);
                const vy=spec[2]+pv*(spec[4]-spec[2]);
                geo.U[(vb+k)*2]=(tcol*TS+TP+ux)*invTW;
                geo.U[(vb+k)*2+1]=(trow*TS+TP+vy)*invAH;
              } else {
                geo.U[(vb+k)*2]=(tcOff+pu*15.75)*invTW;
                geo.U[(vb+k)*2+1]=(trOff+pv*15.75)*invAH;
              }
              let fac=baseM, lr=1, lg=1, lb=1;
              if(hasLight){
                const s1=c[t1ax]?1:-1, s2=c[t2ax]?1:-1;
                const i1=baseIdx+s1*dt1, i2=baseIdx+s2*dt2, i3=i1+s2*dt2;
                const o1=occPad[i1], o2=occPad[i2], o3=occPad[i3], oOut=occPad[baseIdx];
                const p00=lightPad[baseIdx], p10=lightPad[i1], p01=lightPad[i2], p11=lightPad[i3];
                // MC 1.12.2 BlockModelRenderer.getAoBrightness(br1,br2,br3,br4)：
                // 三个邻居采样 packed 为 0 时改用面中心 br4（此处 p00 即沿法线外移一格的中心采样），
                // 防止墙角被“零亮度邻居”过度压黑；再分别平均 sky/block 等级（&0x00FF00FF 防通道进位）
                const q10=p10||p00, q01=p01||p00, q11=p11||p00;
                const skyAvg=((p00>>4)+(q10>>4)+(q01>>4)+(q11>>4))>>2;
                const blkAvg=((p00&15)+(q10&15)+(q01&15)+(q11&15))>>2;
                const lk=(skyAvg*16+blkAvg)*3;
                lr=LIGHTMAP[lk]; lg=LIGHTMAP[lk+1]; lb=LIGHTMAP[lk+2];
                // AO 顶点色与光照贴图独立相乘（Block.getAmbientOcclusionLightValue: 0.2 / 1.0）
                // 原版 ambientocclusion=false 的元素(火把)不套 AO
                if (!noShade) {
                  const occ3 = (o1 && o2) ? 1 : o3;
                  fac = baseM * ((o1 ? 0.2 : 1) + (o2 ? 0.2 : 1) + (occ3 ? 0.2 : 1) + (oOut ? 0.2 : 1)) * 0.25;
                }
              }
              j=(vb+k)*4;
              geo.C[j]=Math.min(255,(fac*wR*lr+0.5)|0);
              geo.C[j+1]=Math.min(255,(fac*wG*lg+0.5)|0);
              geo.C[j+2]=Math.min(255,(fac*wB*lb+0.5)|0);
              geo.C[j+3]=255;
            }
            if(WINDING_FLIP[f]){
              geo.I[ni]=vb; geo.I[ni+1]=vb+2; geo.I[ni+2]=vb+1;
              geo.I[ni+3]=vb; geo.I[ni+4]=vb+3; geo.I[ni+5]=vb+2;
            } else {
              geo.I[ni]=vb; geo.I[ni+1]=vb+1; geo.I[ni+2]=vb+2;
              geo.I[ni+3]=vb; geo.I[ni+4]=vb+2; geo.I[ni+5]=vb+3;
            }
            geo.v=vb+4; geo.nI=ni+6;
          }
        }
      }
    }
  }


  // ===== 分块网格 + 三维 AABB 视锥剔除 =====
  // 实测 5 种三维分块方案（32x158x32 / 32x16x32 / 32x32x32 / 16x32x16 / 16x16x16）：
  // 32x完整高度x32 的 Draw Call 最少（出生点 R128 约 153 vs 405~1727），细分仅减 1~3% 可见顶点，
  // 因此默认 CHUNK_Y=0；需要实验其它方案时改 PERF.CHUNK_Y 即可，AABB/剔除逻辑通用。
  const CHUNK = PERF.CHUNK_XZ > 0 ? PERF.CHUNK_XZ : 32;
  const CHUNK_Y = PERF.CHUNK_Y > 0 ? PERF.CHUNK_Y : 0;
  let chunkAccs = [];        // 每块构建期元数据（CPU 顶点副本在上传后释放，自愈时按需重建）
  let chunkMeshes = [];      // 每块 {ci,x0,x1,y0,y1,z0,z1,cx,cy,cz,empty,o,c,w,verts,tris}
  let visibleChunks = [];    // 复用可见列表，零每帧分配
  let utilCache = null;
  let meshDirty = false, meshGeneration = 0, rebuildInProgress = false, pendingRebuild = false;
  let lastIntegrityCheck = 0, buildTimeMs = 0;

  function chunkDims() {
    const d = data;
    const cy = CHUNK_Y > 0 ? CHUNK_Y : d.H;
    return [Math.ceil(d.W / CHUNK), Math.ceil(d.H / cy), Math.ceil(d.D / CHUNK), cy];
  }
  function buildChunkGeometry(ci) {
    const a = chunkAccs[ci];
    if (!a || !data || !atlasImg) return null;
    a.o = new GeoBuf(2048); a.c = new GeoBuf(512); a.w = new GeoBuf(512);
    a.boxCache = new Map();
    for (let y = a.y1 - 1; y >= a.y0; y--) buildLayer(y, a, a.x0, a.x1, a.z0, a.z1);
    a.boxCache = null;
    return a;
  }
  function commitChunk(ci) {
    const a = chunkAccs[ci];
    if (!a) return null;
    if (!a.o) buildChunkGeometry(ci);
    const cm = chunkMeshes[ci] || (chunkMeshes[ci] = {
      ci, x0:a.x0, x1:a.x1, y0:a.y0, y1:a.y1, z0:a.z0, z1:a.z1,
      bounds:[a.x0,a.y0,a.z0,a.x1,a.y1,a.z1],
      cx:(a.x0+a.x1)*0.5, cy:(a.y0+a.y1)*0.5, cz:(a.z0+a.z1)*0.5,
      o:null, c:null, w:null, verts:0, tris:0, empty:true,
      dirty:false, meshVersion:0, uploadVersion:0, visible:false, lastVisibleFrame:0,
    });
    stats.bufBytes -= cm.verts * 32;
    for (const old of [cm.o, cm.c, cm.w]) destroyMeshSafe(old);
    const oN = a.o.v ? ("hyt_w"+ci+"o") : null;
    const cN = a.c.v ? ("hyt_w"+ci+"c") : null;
    const wN = a.w.v ? ("hyt_w"+ci+"w") : null;
    const tUp = Date.now();
    if (oN) makeMesh(oN, a.o, "opaque");
    if (cN) makeMesh(cN, a.c, "cutout");
    if (wN) makeMesh(wN, a.w, "blend");
    stats.uploadMs += Date.now() - tUp;
    stats.bufBytes += (a.o.v*(3*4+4*1+2*4+4*4+6*2) + a.c.v*(3*4+4+2*4+6*2) + a.w.v*(3*4+4+2*4+6*2));
    cm.o = oN; cm.c = cN; cm.w = wN;
    cm.verts = a.o.v + a.c.v + a.w.v;
    cm.tris = (a.o.nI + a.c.nI + a.w.nI) / 3;
    cm.empty = !cm.verts;
    cm.dirty = false; cm.meshVersion++; cm.uploadVersion = cm.meshVersion;
    // 上传到 GPU 后立即释放 CPU 顶点副本，节省约 100MB 内存；自愈时调用 buildChunkGeometry 重生
    a.o = null; a.c = null; a.w = null;
    return cm;
  }
  function destroyChunkMeshes() {
    for (const cm of chunkMeshes) {
      if (!cm) continue;
      for (const n of [cm.o, cm.c, cm.w]) destroyMeshSafe(n);
      cm.o = cm.c = cm.w = null;
    }
    if (sharedTex) { try { sharedTex.destroy(); } catch (e) {} sharedTex = null; }
    meshDirty = true; meshGeneration++;
  }
  // 自愈：只重建确实丢失的块，且按块返回 false 表示需要异步重建（避免同步冻结主线程）
  function rebuildMeshes() {
    if (!chunkAccs.length || !api || !atlasImg || rebuildInProgress) return;
    let lostTex = false;
    if (sharedTex && api.gl && api.gl.isTexture && !api.gl.isTexture(sharedTex.texture)) {
      sharedTex = null;
      lostTex = true;
    }
    // 网格需要重建的两种情形：①Simple3D 的 meshes Map 里已经找不到该名字；
    // ②网格还挂在 api.meshes 里，但它绑定的纹理不是当前有效图集（例如它是在
    // resetEverything() 把 sharedTex 删掉之后、用失效纹理建出来的）。②是之前
    // 面向某些方向整片花屏（采样退化成手部 Steve 皮肤）的直接原因，必须一起判定。
    const badMesh = (n) => {
      if (!n) return false;
      const m = api.meshes.get(n);
      if (!m) return true;
      if (lostTex) return true;
      if (!sharedTex) return true;
      return (m.myData && m.myData.texture) !== sharedTex;
    };
    let rebuilt = 0;
    for (let ci = 0; ci < chunkAccs.length; ci++) {
      const a = chunkAccs[ci], cm = chunkMeshes[ci];
      if (!a || !a.done || !cm) continue;
      if (badMesh(cm.o) || badMesh(cm.c) || badMesh(cm.w)) {
        commitChunk(ci); rebuilt++;
        if (rebuilt >= 4) { pendingRebuild = true; break; }   // 单帧最多补 4 块
      }
    }
    meshDirty = false;
    lastIntegrityCheck = Date.now();
    if (rebuilt && PERF.STATS) stats.rebuilds += rebuilt;
  }
  // 分块构建：按距出生点由近到远排优先级，每块完成立即上传；自适应时间片 20ms，避免卡编辑器。
  function buildAllAsync(done) {
    if (!data || !api || !atlasImg) { done && done(); return; }
    destroyChunkMeshes();
    built.clear();
    const d = data;
    const [cw, chy, cd, cy] = chunkDims();
    const total = cw * chy * cd;
    const order = new Array(total);
    const sp = d.spawn || [58.5, 70.62, 7.5];
    for (let ci = 0; ci < total; ci++) {
      const cx = ci % cw, cyi = ((ci / cw) | 0) % chy, cz = ((ci / (cw * chy)) | 0);
      const x0 = d.minX + cx * CHUNK, x1 = Math.min(d.minX + d.W, x0 + CHUNK);
      const y0 = d.minY + cyi * cy, y1 = Math.min(d.minY + d.H, y0 + cy);
      const z0 = d.minZ + cz * CHUNK, z1 = Math.min(d.minZ + d.D, z0 + CHUNK);
      const mx = (x0 + x1) * 0.5, my = (y0 + y1) * 0.5, mz = (z0 + z1) * 0.5;
      const dd = (mx - sp[0]) ** 2 + (my - sp[1]) ** 2 + (mz - sp[2]) ** 2;
      order[ci] = { ci, x0, x1, y0, y1, z0, z1, dd };
    }
    // 近处优先：出生点附近先出画面
    order.sort((a, b) => a.dd - b.dd);
    chunkAccs = new Array(total);
    chunkMeshes = new Array(total);
    for (const o of order) {
      chunkAccs[o.ci] = { x0:o.x0, x1:o.x1, y0:o.y0, y1:o.y1, z0:o.z0, z1:o.z1,
        o:null, c:null, w:null, boxCache:null, done:false };
    }
    let idx = 0, y = -1, committed = 0;
    const tStart = Date.now();
    const step = () => {
      const t0 = Date.now();
      while (idx < total && (!PERF.enableAsyncMeshing || Date.now() - t0 < 20)) {
        const o = order[idx], a = chunkAccs[o.ci];
        if (!a.o) { y = a.y1 - 1; a.o = new GeoBuf(2048); a.c = new GeoBuf(512); a.w = new GeoBuf(512); a.boxCache = new Map(); }
        let n = 0;
        while (y >= a.y0 && n < 8) { buildLayer(y, a, a.x0, a.x1, a.z0, a.z1); y--; n++; }
        if (y < a.y0) {
          a.done = true;
          commitChunk(o.ci);
          a.boxCache = null;
          idx++; committed++; y = 0;
        }
      }
      setStatus("建网格中(" + committed + "/" + total + ")");
      if (idx < total) { setTimeout(step, 0); return; }
      buildTimeMs = Date.now() - tStart;
      meshGeneration++; meshDirty = false;
      built.set("chunks", chunkMeshes);
      try {
        setStatus("就绪! " + P_LEN() + "网格");
        (function tryStartFlag(n){
          if (flagStarted || n > 100) return;
          try {
            const v = getVM();
            if (v && v.runtime) { flagStarted = true; v.runtime.startHats("event_whenflagclicked"); return; }
          } catch (e) {}
          setTimeout(() => tryStartFlag(n + 1), 100);
        })(0);
      } catch (e) { setStatus("建网格失败:" + e.message); console.error(e); }
      done && done();
    };
    setTimeout(step, 0);
  }
  function buildAll(done){ buildAllAsync(done); }

  // WebGL Context Lost / Restored：不阻塞、不每帧查询，事件驱动标记 dirty 并重建共享纹理与网格
  let glCtxHooked = false;
  function hookGLContext() {
    if (glCtxHooked || !api || !api.gl || !api.gl.canvas) return;
    glCtxHooked = true;
    try {
      const cv = api.gl.canvas;
      cv.addEventListener("webglcontextlost", (ev) => {
        ev.preventDefault();
        sharedTex = null; meshDirty = true; meshGeneration++;
      }, false);
      cv.addEventListener("webglcontextrestored", () => {
        sharedTex = null; meshDirty = true; pendingRebuild = true;
        if (api) try { api.resetEverything && api.resetEverything(); } catch (e) {}
      }, false);
    } catch (e) {}
  }

  let meshDiagShown=false;
  function tryHook(){
    const v=getVM(),rt=v&&v.runtime,pa=rt&&rt.ext_xeltallivSimple3Dapi;
    if(pa&&pa.i_will_not_ask_for_help_when_these_break){
      api=pa.i_will_not_ask_for_help_when_these_break();
      if(api.setHytStateCache) api.setHytStateCache(PERF.enableStateCache);
      return true;
    }
    return false;
  }
  if(!tryHook()){const iv=setInterval(()=>{if(tryHook())clearInterval(iv);},100);setTimeout(()=>clearInterval(iv),30000);}

  // ---- 高频变量引用缓存：优先舞台(全局)变量；新开工程里积木/变量被放到角色上时，
  // 也能从各角色变量兜底找到 px/py/pz/yaw/pitch/fov/视距，避免“积木一样却加载不出大厅”。
  // 每 1 秒重建一次映射，避免逐帧分配。
  let varRefs = null, varRefsTarget = null, varRefsCheck = 0;
  function getVarRefs() {
    const v = getVM(), rt = v && v.runtime, st = rt && rt.getTargetForStage();
    if (!st || !st.variables) return null;
    const now = Date.now();
    if (varRefs && varRefsTarget === st && (now - varRefsCheck < 1000)) return varRefs;
    const m = {};
    const add = (t) => {
      if (!t || !t.variables) return;
      for (const k in t.variables) {
        const q = t.variables[k];
        if (q && q.name && !(q.name in m)) m[q.name] = q;
      }
    };
    add(st);   // 舞台全局变量优先
    if (rt && rt.targets) {
      for (const t of rt.targets) if (t && t !== st) add(t);
    }
    varRefs = m; varRefsTarget = st; varRefsCheck = now;
    return m;
  }

  function setStatus(s){
    try{
      const m = getVarRefs();
      if (m && m["地图状态"]) { m["地图状态"].value = String(s); return; }
      const v=getVM(),st=v&&v.runtime.getTargetForStage();
      if(!st)return;
      for(const k in st.variables){const q=st.variables[k];if(q.name==="地图状态"){q.value=String(s);return;}}
    }catch(e){}
  }

  // ---- 可关闭的性能统计（默认 PERF.STATS=false；开启后每 2 秒输出一次，绝不做 gl.finish 等同步阻塞） ----
  const stats = {
    frames:0, sumMs:0, lastFrameT:0, samples:[], p95:0, p99:0, low1:0,
    drawCalls:0, visChunks:0, culledChunks:0, totalChunks:0,
    distCulled:0, frustumCulled:0, occludedCulled:0, uploadMs:0, bufBytes:0,
    visVerts:0, visTris:0, submitMs:0, rebuilds:0,
    posBytes:0, colBytes:0, uvBytes:0, idxBytes:0, rectBytes:0,
    inflateMs:0, parseMs:0, lastLog:0,
  };
  const frameTimes = new Float32Array(240);
  let frameIdx = 0, frameN = 0;
  function recordFrame(dt) {
    stats.frames++;
    frameTimes[frameIdx] = dt; frameIdx = (frameIdx + 1) % frameTimes.length;
    if (frameN < frameTimes.length) frameN++;
    const now = Date.now();
    if (PERF.STATS && now - stats.lastLog >= 2000 && frameN >= 30) {
      const arr = Array.prototype.slice.call(frameTimes.subarray(0, frameN)).sort((a,b)=>a-b);
      const p = (q) => arr[Math.min(arr.length-1, Math.floor(arr.length*q))];
      const avg = arr.reduce((s,x)=>s+x,0)/arr.length;
      const low = 1000 / p(0.99);
      const heap = (typeof performance !== "undefined" && performance.memory)
        ? (performance.memory.usedJSHeapSize/1048576).toFixed(1)+"MB" : "N/A";
      console.log("[hytPerf] avgFPS="+(1000/avg).toFixed(1)+" 1%Low="+low.toFixed(1)+
        " avgMs="+avg.toFixed(2)+" P95="+p(0.95).toFixed(2)+" P99="+p(0.99).toFixed(2)+
        " submitMs="+stats.submitMs.toFixed(2)+" DC="+stats.drawCalls+
        " visChunks="+stats.visChunks+"/"+stats.totalChunks+" culled="+stats.culledChunks+
        " verts="+stats.visVerts+" tris="+stats.visTris+
        " vramMB="+((stats.posBytes+stats.colBytes+stats.uvBytes+stats.idxBytes+stats.rectBytes)/1048576).toFixed(1)+
        " heap="+heap+" buildMs="+buildTimeMs);
      stats.lastLog = now;
    }
  }

  // 预分配视锥平面缓冲：6 平面 × (nx,ny,nz,d)，无每帧对象分配
  const frustumPlanes = new Float64Array(24);
  const FRUSTUM_TOL = 0.75;   // 浮点误差/地图边缘容限，防止画面边缘建筑突然消失
  function computeFrustum(px, py, pz, yawDeg, pitchDeg, fovDeg, aspect) {
    const yr = yawDeg * Math.PI / 180, pr = pitchDeg * Math.PI / 180;
    const sy = Math.sin(yr), cy = Math.cos(yr), sp = Math.sin(pr), cp = Math.cos(pr);
    const rx = cy, rz = sy;
    const ux = -sy * sp, uy = cp, uz = cy * sp;
    const fx = sy * cp, fy = sp, fz = -cy * cp;
    const th = Math.tan(Math.max(10, Math.min(140, fovDeg)) * Math.PI / 360);
    const ta = th * (aspect > 0.1 ? aspect : 16 / 9);
    const near = 0.1, far = 400;
    let k = 0;
    // 关键：AABB 使用世界坐标，因此六个平面必须平移到相机世界位置：
    // n·(p - cam) + d0 >= 0  =>  n·p + (d0 - n·cam) >= 0
    // 旧版直接把相机原点平面(d0)用于世界 AABB，导致近平面按 |world| 判断，
    // 玩家每移动一步/轻微转头就成片错误剔除区块（本次渲染异常的根因）。
    const set = (nx,ny,nz,d0) => {
      frustumPlanes[k++]=nx; frustumPlanes[k++]=ny; frustumPlanes[k++]=nz;
      frustumPlanes[k++]=d0 - (nx*px + ny*py + nz*pz);
    };
    set(fx, fy, fz, -near);                    // near
    set(-fx, -fy, -fz, far);                   // far
    set(rx + ta*fx, ta*fy, rz + ta*fz, 0);     // left
    set(-rx + ta*fx, ta*fy, -rz + ta*fz, 0);   // right
    set(ux + th*fx, uy + th*fy, uz + th*fz, 0);// bottom
    set(-ux + th*fx, -uy + th*fy, -uz + th*fz, 0); // top
    return frustumPlanes;
  }
  // AABB 与 6 个视锥平面相交检测：用各平面法线方向的最远角点，正确处理相机位于块内/部分入镜
  function aabbInFrustum(cm) {
    for (let p = 0; p < 24; p += 4) {
      const nx = frustumPlanes[p], ny = frustumPlanes[p+1], nz = frustumPlanes[p+2], d = frustumPlanes[p+3];
      const vx = nx >= 0 ? cm.x1 : cm.x0;
      const vy = ny >= 0 ? cm.y1 : cm.y0;
      const vz = nz >= 0 ? cm.z1 : cm.z0;
      if (nx*vx + ny*vy + nz*vz + d < -FRUSTUM_TOL) return false;
    }
    return true;
  }


  // ===== F3 调试：区块边界可视化（默认关闭，逐块着色定位消失原因）=====
  // 绿=正常绘制  黄=等待网格更新(dirty)  红=视锥/距离剔除  紫=遮挡剔除  蓝=异步构建中
  const DBG_MAX_BOXES = 96;
  const dbgPos = new Float32Array(DBG_MAX_BOXES * 24 * 3);
  const dbgCol = new Uint8Array(DBG_MAX_BOXES * 24 * 4);
  const DBG_CORNERS = [[0,0,0],[1,0,0],[1,0,1],[0,0,1],[0,1,0],[1,1,0],[1,1,1],[0,1,1]];
  const DBG_EDGES = [[0,1],[1,2],[2,3],[3,0],[4,5],[5,6],[6,7],[7,4],[0,4],[1,5],[2,6],[3,7]];
  const DBG_RGB = {
    normal:[40,230,90], dirty:[245,210,40], frustum:[235,60,60],
    occluded:[185,70,235], building:[60,140,255],
  };
  let dbgMesh = null, dbgLastUpdate = 0, dbgOrder = null;
  function ensureDbgOrder(){
    if(dbgOrder || !data) return;
    dbgOrder = chunkMeshes.map((cm,i)=>cm?i:-1).filter(i=>i>=0);
    const sp = data.spawn || [58.5,70.62,7.5];
    dbgOrder.sort((a,b)=>{
      const A=chunkMeshes[a],B=chunkMeshes[b];
      const da=(A.cx-sp[0])**2+(A.cy-sp[1])**2+(A.cz-sp[2])**2;
      const db=(B.cx-sp[0])**2+(B.cy-sp[1])**2+(B.cz-sp[2])**2;
      return da-db;
    });
  }
  function updateDbgOverlay(px,py,pz){
    if(!api || !PERF.OVERLAY) return;
    ensureDbgOrder();
    if(!dbgOrder) return;
    if(!dbgMesh){
      dbgMesh = new api.Mesh("hyt_debug_overlay");
      dbgMesh.myData.primitives = api.gl.LINES;
      dbgMesh.myData.blending = "default";
      api.meshes.set("hyt_debug_overlay", dbgMesh);
      api.uploadBuffer(dbgMesh,"position",dbgPos,3,0);
      api.uploadBuffer(dbgMesh,"colors",dbgCol,4,0);
      dbgMesh.update();
    }
    let n = 0;
    const R2 = (PERF.enableDistanceCulling ? +((getVarRefs()||{})["视距"]?.value || 128) : 220)**2;
    for(let k=0;k<dbgOrder.length && n<DBG_MAX_BOXES;k++){
      const cm = chunkMeshes[dbgOrder[k]];
      if(!cm) continue;
      const dx=px<cm.x0?cm.x0-px:(px>cm.x1?px-cm.x1:0);
      const dy=py<cm.y0?cm.y0-py:(py>cm.y1?py-cm.y1:0);
      const dz=pz<cm.z0?cm.z0-pz:(pz>cm.z1?pz-cm.z1:0);
      if(dx*dx+dy*dy+dz*dz > R2) continue;
      const a = chunkAccs[cm.ci];
      let key = "frustum";
      if(a && !a.done) key = "building";
      else if(cm.dirty || (a && a.o)) key = "dirty";
      else if(cm.visible) key = "normal";
      const rgb = DBG_RGB[key];
      for(let e=0;e<12;e++){
        const c0=DBG_CORNERS[DBG_EDGES[e][0]], c1=DBG_CORNERS[DBG_EDGES[e][1]];
        for(const c of [c0,c1]){
          const j=n*3;
          dbgPos[j]   = cm.x0 + (cm.x1-cm.x0)*c[0];
          dbgPos[j+1] = cm.y0 + (cm.y1-cm.y0)*c[1];
          dbgPos[j+2] = cm.z0 + (cm.z1-cm.z0)*c[2];
          const q=n*4;
          dbgCol[q]=rgb[0]; dbgCol[q+1]=rgb[1]; dbgCol[q+2]=rgb[2]; dbgCol[q+3]=255;
          n++;
        }
      }
    }
    dbgMesh.uploadOffset = 0;
    api.uploadBuffer(dbgMesh,"position",dbgPos.subarray(0,n*3),3,0);
    api.uploadBuffer(dbgMesh,"colors",dbgCol.subarray(0,n*4),4,0);
    dbgMesh.myData.drawRange = [0,n];
    dbgMesh.update();
  }
  function drawDbgOverlay(draw,util,px,py,pz){
    if(!PERF.OVERLAY || !api) return 0;
    const now = Date.now();
    if(!dbgMesh || now - dbgLastUpdate > 400){ updateDbgOverlay(px,py,pz); dbgLastUpdate = now; }
    if(!dbgMesh) return 0;
    const gl = api.gl;
    try { gl.disable(gl.DEPTH_TEST); } catch(e){}
    drawArg.NAME = "hyt_debug_overlay";
    draw(drawArg,util);
    try { gl.enable(gl.DEPTH_TEST); } catch(e){}
    return 1;
  }
  function setDebugFlag(args){
    const name = String((args&&args.NAME)||"");
    if(!(name in PERF)) return;
    const on = /^(on|true|1)$/i.test(String((args&&args.STATE)||""));
    PERF[name] = on;
    if(name==="enableStateCache" && api && api.setHytStateCache) api.setHytStateCache(on);
    if(name==="enableSurfaceOnly" && data && atlasImg){
      if(api && chunkMeshes.length) rebuildAllMeshesAtomic();
    }
    if(name==="enableGreedyMeshing" && data && atlasImg){
      // 切换合并策略需原子重建所有网格：旧网格保持显示直到新网格上传完成
      if(api && chunkMeshes.length) rebuildAllMeshesAtomic();
    }
    try{ console.log("[hytDebug] "+name+" = "+(on?"ON":"OFF")); }catch(e){}
  }
  // 原子重建（用于调试开关切换 / dirty chunk）：先生成新网格再替换，旧网格期间继续显示
  function rebuildAllMeshesAtomic(){
    if(!api || !data || !atlasImg || rebuildInProgress) return;
    for(let ci=0;ci<chunkAccs.length;ci++){
      const a = chunkAccs[ci], cm = chunkMeshes[ci];
      if(!a || !cm) continue;
      buildChunkGeometry(ci);
      if(a.o) makeMesh("hyt_tmp"+ci+"o", a.o, "opaque");
      if(a.c) makeMesh("hyt_tmp"+ci+"c", a.c, "cutout");
      if(a.w) makeMesh("hyt_tmp"+ci+"w", a.w, "blend");
      const old = [cm.o, cm.c, cm.w];
      cm.o = a.o.v ? ("hyt_tmp"+ci+"o") : null;
      cm.c = a.c.v ? ("hyt_tmp"+ci+"c") : null;
      cm.w = a.w.v ? ("hyt_tmp"+ci+"w") : null;
      cm.verts = a.o.v + a.c.v + a.w.v;
      cm.tris = (a.o.nI + a.c.nI + a.w.nI)/3;
      cm.empty = !cm.verts;
      cm.dirty=false; cm.meshVersion++; cm.uploadVersion=cm.meshVersion;
      a.o=null; a.c=null; a.w=null; a.boxCache=null;
      for(const n of old) destroyMeshSafe(n);
    }
    meshDirty=false; meshGeneration++;
  }
  function debugPanel(){
    const arr=Array.prototype.slice.call(frameTimes.subarray(0,frameN)).sort((a,b)=>a-b);
    const p=q=>arr.length?arr[Math.min(arr.length-1,Math.floor(arr.length*q))]:0;
    const avg=arr.length?arr.reduce((s,x)=>s+x,0)/arr.length:0;
    const heap=(typeof performance!=="undefined"&&performance.memory)?(performance.memory.usedJSHeapSize/1048576).toFixed(1)+"MB":"N/A";
    let dirty=0,pending=0;
    for(const a of chunkAccs) if(a&&!a.done) pending++;
    for(const cm of chunkMeshes) if(cm&&cm.dirty) dirty++;
    return "FPS="+(avg?(1000/avg).toFixed(1):"N/A")+
      " Frame="+(avg?avg.toFixed(2):"N/A")+"ms CPU="+stats.submitMs.toFixed(2)+"ms GPU=N/A"+
      " Chunks="+stats.totalChunks+" Visible="+stats.visChunks+
      " FrustumCulled="+stats.frustumCulled+" OcclusionCulled="+stats.occludedCulled+
      " DistanceCulled="+stats.distCulled+" Loaded="+chunkMeshes.length+
      " Dirty="+dirty+" Pending="+pending+" DC="+stats.drawCalls+
      " Tris="+stats.visTris+" Verts="+stats.visVerts+
      " MeshBuild="+buildTimeMs+"ms Upload="+stats.uploadMs.toFixed(2)+"ms"+
      " Rebuilds="+stats.rebuilds+" Heap="+heap+" GPUBuf~"+(stats.bufBytes/1048576).toFixed(1)+"MB"+
      (api&&api.getGLResourceStats?(
        (()=>{const g=api.getGLResourceStats();return " GL(B="+g.activeBuffers+" T="+g.activeTextures+
          " P="+g.activePrograms+" VAO="+g.activeVAOs+" FBO="+g.activeFramebuffers+
          " ~"+(g.estimatedGPUMemory/1048576).toFixed(1)+"MB"+
          "创/秒="+g.buffersCreatedPerSecond+" 删/秒="+g.buffersDeletedPerSecond+
          " 上传B/秒="+g.bufferUploadBytesPerSecond+")";})()
      ):" GL=N/A");
  }


  class HytVoxelRender {
    getInfo(){
      return{
        id:"hytVoxelRender",name:"花雨庭体素渲染",color1:"#8B5A2B",color2:"#5C3A1A",
        blocks:[
          {opcode:"init",blockType:Scratch.BlockType.COMMAND,text:"初始化体素渲染"},
          {opcode:"ready",blockType:Scratch.BlockType.BOOLEAN,text:"体素渲染就绪?"},
          {opcode:"drawAll",blockType:Scratch.BlockType.COMMAND,text:"绘制所有大厅网格"},
          // 渲染链（清屏/相机矩阵）在 sb3 绿旗 forever 里，drawAll 只负责画网格
          {opcode:"splash",blockType:Scratch.BlockType.COMMAND,text:"在 [X] [Y] [Z] 喷水花 速度 [SPEED]",
            arguments:{X:{type:Scratch.ArgumentType.NUMBER,defaultValue:"58"},Y:{type:Scratch.ArgumentType.NUMBER,defaultValue:"62"},Z:{type:Scratch.ArgumentType.NUMBER,defaultValue:"7"},SPEED:{type:Scratch.ArgumentType.NUMBER,defaultValue:"0"}}},
          // 性能统计开关（默认关闭，调试用；不影响游戏逻辑与积木接口）
          {opcode:"setPerfStats",blockType:Scratch.BlockType.COMMAND,text:"性能统计 [STATE]",
            arguments:{STATE:{type:Scratch.ArgumentType.STRING,defaultValue:"off",menu:"debugSwitch"}}},
          {opcode:"perfReport",blockType:Scratch.BlockType.REPORTER,text:"性能报告"},
          // 调试开关 + F3 面板 + 区块边界可视化（默认均不改变画质与游戏逻辑）
          {opcode:"setDebugFlag",blockType:Scratch.BlockType.COMMAND,text:"调试开关 [NAME] [STATE]",
            arguments:{NAME:{type:Scratch.ArgumentType.STRING,defaultValue:"enableFrustumCulling",menu:"debugFlags"},
              STATE:{type:Scratch.ArgumentType.STRING,defaultValue:"on",menu:"debugSwitch"}}},
          {opcode:"setDebugOverlay",blockType:Scratch.BlockType.COMMAND,text:"区块边界可视化 [STATE]",
            arguments:{STATE:{type:Scratch.ArgumentType.STRING,defaultValue:"off",menu:"debugSwitch"}}},
          {opcode:"debugPanel",blockType:Scratch.BlockType.REPORTER,text:"F3 性能面板"},
        ],
        menus:{
          debugSwitch:{
            acceptReporters:true,
            items:[{text:"关",value:"off"},{text:"开",value:"on"}],
          },
          debugFlags:{
            acceptReporters:true,
            items:DEBUG_FLAGS.map(f=>({text:f,value:f})),
          },
        }
      };
    }
    init(){
      if(renderStarted)return;   // 防重入
      renderStarted=true;
      let waiting=false;
      const wait=()=>{
        if(!bindWorld()){
          // 只在进入等待时写一次，避免覆盖数据扩展的解码/解压进度
          if(!waiting){setStatus("等地图数据");waiting=true;}
          setTimeout(wait,50);return;
        }
        if(!api){setStatus("等3D接口");if(tryHook())setTimeout(wait,50);else setTimeout(wait,100);return;}
        hookGLContext();
        setStatus("建网格中");
        // 分帧建网格，不阻塞主线程；进度写进「地图状态」
        buildAllAsync();
      };
      wait();
    }
    ready(){return !!(data&&atlasImg&&api&&built.size);}

    // 只画三层网格，相机矩阵由 sb3 积木设好。顺序必须是 不透明→镂空→半透明。
    // 性能：复用可见列表/绘制参数对象，完整三维视锥(6平面+AABB)+平方距离剔除，事件驱动网格自愈。
    drawAll(){
      const tFrame = Date.now();
      ensureArmMesh();
      const v=getVM();
      if(!v||!built.size)return;
      const draw=v.runtime._primitives["xeltallivSimple3D_drawMesh"];
      if(!draw)return;
      const chunks=built.get("chunks");
      if(!chunks||!chunks.length)return;
      // 事件驱动自愈：网格销毁/绿旗清空/上下文丢失会置 meshDirty；另有低频兜底检查
      if(api && data && atlasImg && (meshDirty || pendingRebuild || tFrame - lastIntegrityCheck > PERF.INTEGRITY_MS)){
        pendingRebuild = false;
        rebuildMeshes();
      }
      const util=utilCache||(utilCache={target:v.runtime.getTargetForStage()});
      const m=getVarRefs();
      const hasCamVars = !!(m && m.px && m.py && m.pz && m.yaw);
      let px=NaN,py=NaN,pz=NaN,yaw=NaN,pitch=0,fov=70,R=128;
      try{
        if(m){
          if(m.px) px=+m.px.value;
          if(m.py) py=+m.py.value;
          if(m.pz) pz=+m.pz.value;
          if(m.yaw) yaw=+m.yaw.value;
          if(m.pitch) pitch=+m.pitch.value;
          if(m.fov) fov=+m.fov.value;
          if(m["视距"]){ const rv=+m["视距"].value; if(rv>=16)R=rv; }
        }
      }catch(e){}
      // 新开工程里积木若没带上变量初始化（变量缺失或还是默认空值 0），相机会落在 (0,0,0)，
      // 画面只剩清屏天空色。这里：优先用最近一次有效相机；从未有效则退回大厅默认出生视角，
      // 保证「同样积木+同样扩展」的新工程也能看到大厅（积木给出有效相机变量后立即覆盖）。
      const camMissing = !(isFinite(px)&&isFinite(py)&&isFinite(pz)&&isFinite(yaw)) ||
                         (!hasCamVars) || (px===0 && py===0 && pz===0);
      if(camMissing){
        if(lastCamValid){
          px=lastCam[0]; py=lastCam[1]; pz=lastCam[2]; yaw=lastCam[3]; pitch=lastCam[4]; fov=lastCam[5];
        } else {
          px=58.5; py=70.62; pz=7.5; yaw=270.4; pitch=0; fov=70;
          lastCam[0]=px; lastCam[1]=py; lastCam[2]=pz; lastCam[3]=yaw; lastCam[4]=pitch; lastCam[5]=fov;
          lastCamValid=true;
          if(!globalThis.__hytCamFallback){ globalThis.__hytCamFallback=true; try{console.warn("[hytVoxelRender] 未找到有效相机变量，已使用大厅默认出生视角");}catch(e){} }
        }
      } else {
        lastCam[0]=px; lastCam[1]=py; lastCam[2]=pz; lastCam[3]=yaw; lastCam[4]=pitch; lastCam[5]=fov;
        lastCamValid=true;
      }
      if(!isFinite(pitch))pitch=0;
      if(!isFinite(fov))fov=70;
      const vis=visibleChunks; vis.length=0;
      const R2=R*R;
      if(PERF.enableFrustumCulling){
        let aspect=16/9;
        try{ if(api && api.gl && api.gl.canvas && api.gl.canvas.height) aspect=api.gl.canvas.width/api.gl.canvas.height; }catch(e){}
        computeFrustum(px,py,pz,yaw,pitch,fov,aspect);
      }
      let culled=0, distCulled=0, frustumCulled=0, occCulled=0;
      for(let i=0;i<chunks.length;i++){
        const cm=chunks[i];
        if(!cm||cm.empty)continue;
        // 摄像机到 AABB 最近点的平方距离，避免 sqrt，且考虑 Y 高度
        const dx=px<cm.x0?cm.x0-px:(px>cm.x1?px-cm.x1:0);
        const dy=py<cm.y0?cm.y0-py:(py>cm.y1?py-cm.y1:0);
        const dz=pz<cm.z0?cm.z0-pz:(pz>cm.z1?pz-cm.z1:0);
        const d2=dx*dx+dy*dy+dz*dz;
        if(PERF.enableDistanceCulling && d2>R2){culled++;distCulled++;cm.visible=false;continue;}
        // 完整 6 平面 + 完整 AABB 保守测试：仅整个 AABB 明确位于某平面外才剔除。
        // 修正后平面已平移到相机世界坐标，与当前帧 Projection×View 同一坐标空间、同一相机参数。
        if(PERF.enableFrustumCulling && !aabbInFrustum(cm)){culled++;frustumCulled++;cm.visible=false;continue;}
        // 遮挡剔除默认关闭；无可靠证明（例如多射线 + 仅完整不透明体阻塞）前一律绘制
        if(PERF.enableOcclusionCulling && false){culled++;occCulled++;cm.visible=false;continue;}
        cm.visible=true; cm.lastVisibleFrame=stats.frames+1;
        vis.push(cm);
      }
      // 可见列表为空时直接跳过地图绘制，不 fallback 全图
      let dc=0, vv=0, vt=0;
      const tSubmit=Date.now();
      if(vis.length){
        for(let i=0;i<vis.length;i++){ const cm=vis[i]; if(cm.o){ drawArg.NAME=cm.o; draw(drawArg,util); dc++; } }
        for(let i=0;i<vis.length;i++){ const cm=vis[i]; if(cm.c){ drawArg.NAME=cm.c; draw(drawArg,util); dc++; } }
        for(let i=0;i<vis.length;i++){ const cm=vis[i]; if(cm.w){ drawArg.NAME=cm.w; draw(drawArg,util); dc++; } }
        for(let i=0;i<vis.length;i++){ vv+=vis[i].verts; vt+=vis[i].tris; }
      }
      splashStep();
      if(splashActive && splashMesh && splashParts.length){ drawArg.NAME="hyt_splash"; draw(drawArg,util); dc++; }
      dc += drawDbgOverlay(draw,util,px,py,pz);
      stats.drawCalls=dc; stats.visChunks=vis.length; stats.culledChunks=culled;
      stats.distCulled=distCulled; stats.frustumCulled=frustumCulled; stats.occludedCulled=occCulled;
      stats.totalChunks=chunks.length; stats.visVerts=vv; stats.visTris=vt;
      stats.submitMs=(Date.now()-tSubmit)*0.6+stats.submitMs*0.4;
      // 首帧 lastFrameT=0 会产生 Date.now() 级伪耗时，钳制到合理区间
      const dtFrame=tFrame-stats.lastFrameT;
      if(PERF.STATS) recordFrame(dtFrame>0 && dtFrame<1000 ? dtFrame : 16.7);
      stats.lastFrameT=tFrame;
    }

    splash(args){
      const x=Scratch.Cast.toNumber(args.X),y=Scratch.Cast.toNumber(args.Y),z=Scratch.Cast.toNumber(args.Z);
      splashSpawn(x,y,z,Scratch.Cast.toNumber(args.SPEED)||0);
    }

    setPerfStats(args){
      const s=String((args&&args.STATE)||"off").toLowerCase();
      PERF.STATS=(s==="on"||s==="true"||s==="1");
      if(PERF.STATS) stats.lastLog=0;
      try{ console.log("[hytVoxelRender] 性能统计已"+(PERF.STATS?"开启":"关闭")); }catch(e){}
    }

    setDebugFlag(args){ setDebugFlag(args); }

    setDebugOverlay(args){
      const s=String((args&&args.STATE)||"off").toLowerCase();
      PERF.OVERLAY=(s==="on"||s==="true"||s==="1");
      try{ console.log("[hytDebug] 区块边界可视化 "+(PERF.OVERLAY?"开启":"关闭")); }catch(e){}
    }

    debugPanel(){ return debugPanel(); }

    perfReport(){
      const arr=Array.prototype.slice.call(frameTimes.subarray(0,frameN)).sort((a,b)=>a-b);
      const p=q=>arr.length?arr[Math.min(arr.length-1,Math.floor(arr.length*q))]:0;
      const avg=arr.length?arr.reduce((s,x)=>s+x,0)/arr.length:0;
      const heap=(typeof performance!=="undefined"&&performance.memory)?(performance.memory.usedJSHeapSize/1048576).toFixed(1)+"MB":"N/A";
      return "FPS="+(avg?(1000/avg).toFixed(1):"N/A")+" 1%Low="+(p(0.99)?(1000/p(0.99)).toFixed(1):"N/A")+
        " P95="+p(0.95).toFixed(2)+"ms P99="+p(0.99).toFixed(2)+"ms DC="+stats.drawCalls+
        " vis="+stats.visChunks+"/"+stats.totalChunks+" verts="+stats.visVerts+" tris="+stats.visTris+
        " submitMs="+stats.submitMs.toFixed(2)+" buildMs="+buildTimeMs+" inflateMs="+(world&&world.decodeStats?world.decodeStats.inflateMs:0)+
        " parseMs="+(world&&world.decodeStats?world.decodeStats.parseMs:0)+" heap="+heap;
    }


  }

  function P_LEN(){let f=0;for(const b of chunkMeshes){if(!b)continue;if(b.o)f++;if(b.c)f++;if(b.w)f++;}return f;}
  const hytVoxelRenderInstance = new HytVoxelRender();
  Scratch.extensions.register(hytVoxelRenderInstance);
  // 打开即自动开始：等 hytWorldData 数据就绪 -> 等 Simple3D 接口 -> 分帧建网格（init 内部幂等轮询）
  hytVoxelRenderInstance.init();
})(Scratch);
