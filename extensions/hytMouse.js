// Name: HYT Mouse
// ID: hytMouse
// Description: 鼠标锁定与按键检测（为花雨庭项目定制）。点击画面锁定鼠标（ESC解锁），提供逐帧移动量、左/中/右键按下状态与滚轮。
// License: MIT

(function (Scratch) {
  "use strict";

  if (!Scratch.extensions.unsandboxed) {
    throw new Error("hytMouse extension must be run unsandboxed");
  }

  const vm = Scratch.vm;
  const canvas = vm.runtime.renderer.canvas;

  let enabled = false;          // 项目已启用鼠标锁定模式（绿旗 init 里调用）
  let clickToLock = true;       // 点击画面是否自动锁定（暂停菜单里应关闭）
  let locked = false;           // 浏览器指针锁定生效中
  let btnL = false, btnR = false, btnM = false;
  let accX = 0, accY = 0, wheelAcc = 0;

  const CLAMP = 150;            // 每帧移动量上限，防异常跳变
  const clamp = (v) => Math.max(-CLAMP, Math.min(CLAMP, v));

  document.addEventListener("pointerlockchange", () => {
    locked = document.pointerLockElement === canvas;
    window.__hytPointerLocked = locked && enabled;   // 供 hytLobby 读 (点击 NPC 判定)
    if (!locked) {
      // 解锁时清空按键状态，避免旧状态触发动作
      btnL = btnR = btnM = false;
      accX = accY = 0;
    }
  });

  document.addEventListener("mousemove", (e) => {
    if (locked && enabled) {
      accX = clamp(accX + e.movementX);
      accY = clamp(accY + e.movementY);
    }
  }, true);

  document.addEventListener("mousedown", (e) => {
    if (!enabled) return;
    if (locked) {
      if (e.button === 0) btnL = true;
      else if (e.button === 1) { btnM = true; e.preventDefault(); } // 阻止中键自动滚动
      else if (e.button === 2) btnR = true;
    } else if (canvas.contains(e.target) && clickToLock) {
      // 点击画面即锁定（需要用户手势）
      canvas.requestPointerLock();
    }
  }, true);

  document.addEventListener("mouseup", (e) => {
    if (e.button === 0) btnL = false;
    else if (e.button === 1) btnM = false;
    else if (e.button === 2) btnR = false;
  }, true);

  document.addEventListener("contextmenu", (e) => {
    // 启用模式下右键 = 放置方块，阻止右键菜单
    if (enabled && canvas.contains(e.target)) e.preventDefault();
  });

  document.addEventListener("wheel", (e) => {
    if (enabled && canvas.contains(e.target)) {
      wheelAcc = clamp(wheelAcc + e.deltaY);
      e.preventDefault();
    }
  }, { passive: false, capture: true });

  // 每帧结束后清零累计量 => 积木报告的是"自上一帧以来的增量"
  const oldStep = vm.runtime._step;
  vm.runtime._step = function (...args) {
    const ret = oldStep.call(this, ...args);
    accX = 0; accY = 0; wheelAcc = 0;
    return ret;
  };

  // 加载其他项目时自动关闭，避免影响别的作品
  vm.runtime.on("PROJECT_LOADED", () => {
    enabled = false;
    clickToLock = true;
    if (locked) document.exitPointerLock();
  });

  class HytMouse {
    getInfo() {
      return {
        id: "hytMouse",
        name: "HYT Mouse",
        color1: "#4C97FF",
        blocks: [
          {
            opcode: "enable",
            blockType: Scratch.BlockType.COMMAND,
            text: "启用鼠标锁定 [enabled]",
            arguments: {
              enabled: { type: Scratch.ArgumentType.STRING, menu: "enabled", defaultValue: "true" },
            },
          },
          {
            opcode: "isLocked",
            blockType: Scratch.BlockType.BOOLEAN,
            text: "鼠标已锁定?",
          },
          {
            opcode: "setClickToLock",
            blockType: Scratch.BlockType.COMMAND,
            text: "点击画面锁定 [enabled]",
            arguments: {
              enabled: { type: Scratch.ArgumentType.STRING, menu: "enabled", defaultValue: "true" },
            },
          },
          {
            opcode: "lockNow",
            blockType: Scratch.BlockType.COMMAND,
            text: "立即锁定鼠标",
          },
          {
            opcode: "buttonDown",
            blockType: Scratch.BlockType.BOOLEAN,
            text: "鼠标 [button] 按下?",
            arguments: {
              button: { type: Scratch.ArgumentType.STRING, menu: "button", defaultValue: "left" },
            },
          },
          {
            opcode: "movementX",
            blockType: Scratch.BlockType.REPORTER,
            text: "鼠标移动 X (本帧)",
          },
          {
            opcode: "movementY",
            blockType: Scratch.BlockType.REPORTER,
            text: "鼠标移动 Y (本帧)",
          },
          {
            opcode: "wheel",
            blockType: Scratch.BlockType.REPORTER,
            text: "滚轮 (本帧)",
          },
        ],
        menus: {
          enabled: {
            acceptReporters: true,
            items: [
              { text: "启用", value: "true" },
              { text: "禁用", value: "false" },
            ],
          },
          button: {
            acceptReporters: true,
            items: [
              { text: "左键", value: "left" },
              { text: "中键", value: "middle" },
              { text: "右键", value: "right" },
            ],
          },
        },
      };
    }

    enable(args) {
      enabled = Scratch.Cast.toBoolean(args.enabled);
      window.__hytPointerLocked = locked && enabled;   // 供 hytLobby 读 (点击 NPC 判定)
      if (!enabled && locked) document.exitPointerLock();
    }

    isLocked() { return locked && enabled; }

    setClickToLock(args) {
      clickToLock = Scratch.Cast.toBoolean(args.enabled);
    }

    lockNow() {
      // 需在用户手势(如点击按钮)的事件栈内调用
      if (enabled && !locked) canvas.requestPointerLock();
    }

    buttonDown(args) {
      const b = String(args.button);
      if (b === "left") return btnL;
      if (b === "middle") return btnM;
      if (b === "right") return btnR;
      return false;
    }

    movementX() { return accX; }
    movementY() { return accY; }
    wheel() { return wheelAcc; }
  }

  Scratch.extensions.register(new HytMouse());
})(Scratch);
