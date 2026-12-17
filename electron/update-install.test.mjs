import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const {
  WINDOWS_INSTALLER_ARGS,
  installWindowsUpdate,
} = require("./update-install.cjs");

function createSpawn({ fail = "" } = {}) {
  return vi.fn((target, args, options) => {
    const child = new EventEmitter();
    child.unref = vi.fn();
    process.nextTick(() => {
      if (fail) {
        child.emit("error", new Error(fail));
      } else {
        child.emit("spawn");
      }
    });
    return child;
  });
}

describe("Windows update installation", () => {
  it("flushes, starts the silent installer, then quits the app", async () => {
    vi.useFakeTimers();
    const events = [];
    const spawnImpl = vi.fn((target, args, options) => {
      events.push({ target, args, options });
      const child = new EventEmitter();
      child.unref = vi.fn(() => events.push("unref"));
      process.nextTick(() => child.emit("spawn"));
      return child;
    });
    const quit = vi.fn(() => events.push("quit"));

    const result = await installWindowsUpdate({
      target: "C:\\Users\\levil\\updates\\Levil Notes Setup 0.2.0.exe",
      flush: async () => events.push("flush"),
      spawnImpl,
      quit,
      schedule: (callback, delay) => setTimeout(callback, delay),
    });

    expect(result).toEqual({ opened: true });
    expect(events[0]).toBe("flush");
    expect(events[1]).toMatchObject({
      target: "C:\\Users\\levil\\updates\\Levil Notes Setup 0.2.0.exe",
      args: [...WINDOWS_INSTALLER_ARGS],
      options: {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    });
    expect(events).toContain("unref");
    expect(quit).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(quit).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("rejects when the installer cannot start", async () => {
    const quit = vi.fn();
    await expect(
      installWindowsUpdate({
        target: "C:\\updates\\Levil Notes Setup 0.2.0.exe",
        spawnImpl: createSpawn({ fail: "ENOENT" }),
        quit,
      }),
    ).rejects.toThrow("ENOENT");
    expect(quit).not.toHaveBeenCalled();
  });

  it("rejects non-exe targets before flushing", async () => {
    const flush = vi.fn();
    await expect(
      installWindowsUpdate({ target: "update.zip", flush }),
    ).rejects.toThrow("安装包无效");
    expect(flush).not.toHaveBeenCalled();
  });
});
