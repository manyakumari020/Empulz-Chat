import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import * as childProcess from "node:child_process";
import {
  buildSanitizedEnv,
  createPrivateTempDir,
  getDockerCliPath,
} from "./dev-local.mjs";

const tempDirs = new Set();

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

function trackTempDir(dir) {
  tempDirs.add(dir);
  return dir;
}

describe("local development security helpers", () => {
  it("creates a private temporary directory and a private file probe", () => {
    const mkdtempSync = fs.mkdtempSync.bind(fs);
    vi.spyOn(fs, "mkdtempSync").mockImplementation(() =>
      mkdtempSync(path.join(process.cwd(), ".dev-local-test-")),
    );
    const tempDir = trackTempDir(createPrivateTempDir());
    expect(fs.statSync(tempDir).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(tempDir, ".permission-check"))).toBe(false);

    if (process.platform === "win32") {
      const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
      const icaclsPath = path.join(systemRoot, "System32", "icacls.exe");
      const acl = childProcess.spawnSync(icaclsPath, [tempDir], {
        encoding: "utf8",
        windowsHide: true,
      });
      expect(acl.status).toBe(0);
      expect(acl.stdout).not.toMatch(/\(I\)/);
      expect(acl.stdout.match(/\(OI\)\(CI\)\(F\)/g)).toHaveLength(3);
    } else {
      expect(fs.statSync(tempDir).mode & 0o077).toBe(0);
    }
  });

  it("drops inherited PATH values and points temporary variables at the private directory", () => {
    const mkdtempSync = fs.mkdtempSync.bind(fs);
    vi.spyOn(fs, "mkdtempSync").mockImplementation(() =>
      mkdtempSync(path.join(process.cwd(), ".dev-local-test-")),
    );
    const env = buildSanitizedEnv({ PATH: "attacker-bin", path: "also-attacker-bin", APP_SETTING: "kept" });
    const tempDir = trackTempDir(env.TMPDIR);

    expect(env.PATH).not.toContain("attacker-bin");
    expect(env.APP_SETTING).toBe("kept");
    expect(env.EMPULZ_SKIP_DOTENV).toBe("1");
    expect(env.TMP).toBe(tempDir);
    expect(env.TEMP).toBe(tempDir);
    expect(fs.statSync(tempDir).isDirectory()).toBe(true);
  });

  it("returns only an existing absolute Docker CLI path and errors when none exists", () => {
    const existsSync = vi.spyOn(fs, "existsSync").mockReturnValue(true);
    const cliPath = getDockerCliPath();
    expect(path.isAbsolute(cliPath)).toBe(true);
    expect(path.basename(cliPath).toLowerCase()).toMatch(/^docker(\.exe)?$/);

    existsSync.mockReturnValue(false);
    expect(() => getDockerCliPath()).toThrow("Docker CLI was not found in a standard installation directory.");
  });

  it.skipIf(process.platform !== "win32")("fails closed when the Windows user SID cannot be resolved", () => {
    const mkdtempSync = fs.mkdtempSync.bind(fs);
    vi.spyOn(fs, "mkdtempSync").mockImplementation(() => {
      const dir = mkdtempSync(path.join(process.cwd(), ".dev-local-test-"));
      tempDirs.add(dir);
      return dir;
    });
    vi.stubEnv("SystemRoot", path.join(process.cwd(), "missing-system-root"));

    expect(() => createPrivateTempDir()).toThrow("Could not determine the current Windows user SID.");
  });

  it.skipIf(process.platform !== "win32")("rejects an unavailable per-user temp base directory", () => {
    vi.stubEnv("LOCALAPPDATA", "");
    expect(() => createPrivateTempDir()).toThrow("Could not locate a per-user temporary directory.");
  });

});
