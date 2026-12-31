import { ChildProcessWithoutNullStreams, execFile, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";

export type HapticPattern = "alignment" | "generic" | "level";

export type HapticStatus = "ready" | "missing-binary" | "unsupported-platform" | "disabled";

const EMBEDDED_SWIFT_SOURCE = `import AppKit
import Foundation

setbuf(stdout, nil)

while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed == "quit" || trimmed == "exit" {
        break
    }
    let pattern: NSHapticFeedbackManager.FeedbackPattern
    switch trimmed {
    case "generic":
        pattern = .generic
    case "level":
        pattern = .levelChange
    default:
        pattern = .alignment
    }
    NSHapticFeedbackManager.defaultPerformer.perform(pattern, performanceTime: .now)
}
`;

/**
 * Lightweight bridge to the ~15-line native Swift NSHapticFeedbackManager daemon on macOS.
 * Silently no-ops on non-macOS platforms or when disabled.
 */
export class HapticBridge {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readonly pluginDir: string;
  private readonly isEnabledFn: () => boolean;
  private lastPulseAt = 0;

  constructor(pluginDir: string, isEnabledFn: () => boolean) {
    this.pluginDir = pluginDir;
    this.isEnabledFn = isEnabledFn;
  }

  getBinaryPath(): string {
    return path.join(this.pluginDir, "haptic-helper");
  }

  getSwiftSourcePath(): string {
    return path.join(this.pluginDir, "src", "native", "haptic-helper.swift");
  }

  getStatus(): HapticStatus {
    if (process.platform !== "darwin") return "unsupported-platform";
    if (!this.isEnabledFn()) return "disabled";
    if (!fs.existsSync(this.getBinaryPath())) return "missing-binary";
    return "ready";
  }

  private ensureProcess(): ChildProcessWithoutNullStreams | null {
    if (this.getStatus() !== "ready") return null;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }
    try {
      const child = spawn(this.getBinaryPath(), [], {
        stdio: ["pipe", "pipe", "pipe"]
      });
      child.on("exit", () => {
        if (this.proc === child) this.proc = null;
      });
      child.on("error", () => {
        if (this.proc === child) this.proc = null;
      });
      this.proc = child;
      return child;
    } catch {
      return null;
    }
  }

  /**
   * Fires a subtle macOS Force Touch trackpad pulse (<1ms latency, throttled to prevent buzz).
   */
  pulse(pattern: HapticPattern = "alignment"): boolean {
    const now = Date.now();
    if (now - this.lastPulseAt < 35) return false;
    const proc = this.ensureProcess();
    if (!proc || !proc.stdin.writable) return false;
    this.lastPulseAt = now;
    try {
      proc.stdin.write(`${pattern}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Compiles the bundled Swift source into `haptic-helper` on macOS using system `swiftc`.
   */
  compileHelper(): Promise<{ ok: boolean; error?: string }> {
    if (process.platform !== "darwin") {
      return Promise.resolve({ ok: false, error: "僅支援 macOS 平台" });
    }
    let srcPath = this.getSwiftSourcePath();
    const outPath = this.getBinaryPath();
    if (!fs.existsSync(srcPath)) {
      try {
        fs.mkdirSync(this.pluginDir, { recursive: true });
        srcPath = path.join(this.pluginDir, "haptic-helper.swift");
        fs.writeFileSync(srcPath, EMBEDDED_SWIFT_SOURCE, "utf8");
      } catch (err) {
        return Promise.resolve({
          ok: false,
          error: `無法建立暫存原始碼：${err instanceof Error ? err.message : String(err)}`
        });
      }
    }
    this.dispose();
    return new Promise((resolve) => {
      execFile(
        "swiftc",
        ["-O", "-framework", "AppKit", srcPath, "-o", outPath],
        { timeout: 30_000 },
        (err, _stdout, stderr) => {
          if (err) {
            resolve({ ok: false, error: stderr?.trim() || err.message });
          } else {
            resolve({ ok: true });
          }
        }
      );
    });
  }

  dispose(): void {
    if (this.proc) {
      try {
        if (this.proc.stdin.writable) this.proc.stdin.write("quit\n");
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
  }
}
