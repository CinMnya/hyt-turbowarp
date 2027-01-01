// Name: HYT View Bobbing
// ID: hytBobbing
// Description: Minecraft 1.12.2 原版行走视角摆动（EntityRenderer.applyBobbing）
// License: GPL-3.0
(function (Scratch) {
  "use strict";
  if (!Scratch.extensions.unsandboxed) throw new Error("hytBobbing requires unsandboxed");

  const PI = Math.PI;
  let walk = 0, prevWalk = 0;       // distanceWalkedModified / prevDistanceWalkedModified
  let camYaw = 0, prevCamYaw = 0;   // cameraYaw / prevCameraYaw
  let camPitch = 0, prevCamPitch = 0; // cameraPitch / prevCameraPitch
  let lastTime = 0;
  const b = { x: 0, y: 0, roll: 0, pitchA: 0, pitchB: 0 };
  globalThis.__HYT_BOB__ = b;

  function reset() {
    walk = prevWalk = camYaw = prevCamYaw = camPitch = prevCamPitch = 0;
    lastTime = 0;
    b.x = b.y = b.roll = b.pitchA = b.pitchB = 0;
  }

  class HytBobbing {
    getInfo() {
      return {
        id: "hytBobbing", name: "花雨庭视角摆动", color1: "#C8A165", color2: "#8A6A3B",
        blocks: [
          { opcode: "step", blockType: Scratch.BlockType.COMMAND,
            text: "更新视角摆动 速度 [SPEED] 垂直速度 [VY] 地面 [ONGROUND] 启用 [ENABLE]",
            arguments: {
              SPEED:    { type: Scratch.ArgumentType.NUMBER, defaultValue: "0" },
              VY:       { type: Scratch.ArgumentType.NUMBER, defaultValue: "0" },
              ONGROUND: { type: Scratch.ArgumentType.BOOLEAN, defaultValue: "true" },
              ENABLE:   { type: Scratch.ArgumentType.BOOLEAN, defaultValue: "true" },
            } },
          { opcode: "reset", blockType: Scratch.BlockType.COMMAND, text: "重置视角摆动" },
          { opcode: "bx", blockType: Scratch.BlockType.REPORTER, text: "摆动偏移 X" },
          { opcode: "by", blockType: Scratch.BlockType.REPORTER, text: "摆动偏移 Y" },
          { opcode: "broll", blockType: Scratch.BlockType.REPORTER, text: "摆动滚转 Z" },
          { opcode: "bpitchA", blockType: Scratch.BlockType.REPORTER, text: "摆动俯仰 A" },
          { opcode: "bpitchB", blockType: Scratch.BlockType.REPORTER, text: "摆动俯仰 B" },
        ],
      };
    }

    step(a) {
      const now = performance.now();
      let dt = lastTime ? (now - lastTime) : 50;
      lastTime = now;
      dt = Math.max(1, Math.min(100, dt));
      const ticks = dt / 50; // 归一到原版 20Hz

      if (!Scratch.Cast.toBoolean(a.ENABLE)) { reset(); return; }
      const onGround = Scratch.Cast.toBoolean(a.ONGROUND);
      // 工程速度单位是"每物理帧(1/30s)位移"；换算成原版每 tick(1/20s)位移 = ×1.5
      const speed = onGround ? Scratch.Cast.toNumber(a.SPEED) : 0;
      const vy = Scratch.Cast.toNumber(a.VY) * 1.5;
      const speedTick = speed * 1.5;

      prevWalk = walk; prevCamYaw = camYaw; prevCamPitch = camPitch;

      // Entity.onUpdate: distanceWalkedModified += sqrt(Δx²+Δz²) * 0.6（每 tick）
      walk += speedTick * 0.6 * ticks;
      // EntityPlayer.onLivingUpdate: cameraYaw 目标 = min(sqrt(motionX²+motionZ²), 0.1)，空中 0，0.4/tick 平滑
      let yawTarget = Math.min(speedTick, 0.1);
      if (!onGround) yawTarget = 0;
      // cameraPitch 目标 = atan(-motionY*0.2)*15（空中才有），0.8/tick 平滑
      let pitchTarget = onGround ? 0 : Math.atan(-vy * 0.2) * 15;
      const kYaw = 1 - Math.pow(1 - 0.4, ticks);
      const kPitch = 1 - Math.pow(1 - 0.8, ticks);
      camYaw += (yawTarget - camYaw) * kYaw;
      camPitch += (pitchTarget - camPitch) * kPitch;
      if (walk > 1e5) { walk -= 1e5; prevWalk -= 1e5; }

      // EntityRenderer.applyBobbing(partialTicks = 0)，本帧即最终值
      const f1 = -walk, f2 = camYaw, f3 = camPitch;
      const s = Math.sin(f1 * PI), c = Math.cos(f1 * PI), c2 = Math.cos(f1 * PI - 0.2);
      b.x = s * f2 * 0.5;
      b.y = -Math.abs(c * f2);
      b.roll = s * f2 * 3.0;              // 度，直接给 Simple3D rotate Z
      b.pitchA = Math.abs(c2 * f2) * 5.0; // 度
      b.pitchB = f3;                      // 度
    }
    reset() { reset(); }
    bx() { return b.x; }
    by() { return b.y; }
    broll() { return b.roll; }
    bpitchA() { return b.pitchA; }
    bpitchB() { return b.pitchB; }
  }
  Scratch.extensions.register(new HytBobbing());
})(Scratch);
