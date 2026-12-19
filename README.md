# 花雨庭-TurboWarp 积木重构版

单文件、无需联网的花雨庭大厅复刻项目。游戏逻辑（移动、碰撞、跳跃、冰面滑行、相机、渲染循环）全部写在舞台的可见积木里；只使用三个工具型扩展，且都已内嵌进 sb3。

## 快速开始

1. 用 **TurboWarp** 打开 `花雨庭1.0.0.sb3`（网页版或桌面版均可）。不要用 Scratch 3 官方编辑器——本项目依赖无沙箱扩展和自定义舞台尺寸。
2. 点击绿旗，等待地图初始化完成。
3. 点击画面锁定鼠标；`ESC` 解锁。
4. 操作：`W A S D` 移动，鼠标移动转视角，空格跳跃，`Shift` 疾跑，`Ctrl` 潜行。

舞台尺寸为 **640×360（16:9）**，配置以 TurboWarp 的 `_twconfig_` 注释保存在项目里；如果你使用的版本没有自动识别，请在 TurboWarp 的高级设置中手动设为 640×360。

出生点位于海晶灯上方：`px=58.5, py=70.62, pz=7.5, yaw=270.4, pitch=0`。

## 不再使用 URL / CDN

旧版本通过 CDN 加载扩展和地图，本版本已经改为**自包含**：

- 三个扩展以 `data:text/javascript` 形式内嵌在 `project.json` 的 `extensionURLs` 中；
- 地图数据以 zlib + base64 常量内嵌在 `hytMap` 扩展里；
- 运行时不请求任何外部 URL，断网也能打开。

仓库中的 `extensions/` 目录只是三个扩展的**源码副本**，方便审计和复现；它们与 sb3 内嵌的版本逐字符一致，**不需要单独加载**。

## 项目结构

- `花雨庭1.0.0.sb3` — 成品项目（单文件，直接打开）
- `extensions/simple3D.js` — 第三方 Simple 3D 扩展（Vadik1）
- `extensions/hytMouse.js` — 鼠标锁定/输入扩展
- `extensions/hytMap.js` — 地图数据解压、建网格与碰撞查询扩展
- `LICENSE` — 本项目原创部分的 MIT 许可

## 复现说明

在 TurboWarp 中直接打开 sb3 即可。若想核对扩展，可把 `extensions/*.js` 与 sb3 内 `project.json` 的 `extensionURLs` 解码后的内容做逐字符比较；游戏积木都在 Stage 的两条绿旗脚本中，不依赖隐藏代码。

## 许可与致谢

- 本项目原创代码、积木与文档采用 MIT 许可，见 `LICENSE`。
- `extensions/simple3D.js`：Simple 3D，作者 Vadik1，采用 **MPL-2.0 AND BSD-3-Clause**；版权归原作者所有。
- `extensions/hytMouse.js`、`extensions/hytMap.js`：本项目原创，MIT。
- 地图数据由花雨庭存档重构而成；其中纹理素材来自 Minecraft，版权归 Mojang 所有，不包含在本项目的 MIT 授权范围内。本项目与 Mojang 无关联。

---

## English quick start

Open `花雨庭1.0.0.sb3` in **TurboWarp** (not Scratch 3), press the green flag, click the stage to lock the pointer, then use `WASD` + mouse (space to jump, `Shift` to sprint, `Ctrl` to sneak, `ESC` to unlock). The project is fully self-contained: extensions and map data are embedded, so no internet or CDN is required. Stage size is 640×360 (16:9).
<img width="554" height="320" alt="158244-f4e8ba26e751b2d78015de288d1744c2" src="https://github.com/user-attachments/assets/80da5723-8f50-44e6-993d-5ed93da4dda2" />

<img width="563" height="320" alt="158246-bd34a542097db209224dd126bc83ffa9" src="https://github.com/user-attachments/assets/477d8db3-6bfd-40e1-8675-caab543f1eb6" />

<img width="695" height="320" alt="158252-b93e20a83d8fba7a6e3fea648f247517" src="https://github.com/user-attachments/assets/30246390-6f85-4450-aae8-dd9daab92962" />
