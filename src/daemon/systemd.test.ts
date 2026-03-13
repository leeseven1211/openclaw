import fs from "node:fs/promises";
import os from "node:os";
import { beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  execFile: execFileMock,
}));

import { splitArgsPreservingQuotes } from "./arg-split.js";
import { parseSystemdExecStart } from "./systemd-unit.js";
import {
  isNonFatalSystemdInstallProbeError,
  isSystemdUserServiceAvailable,
  parseSystemdShow,
  readSystemdServiceExecStart,
  restartSystemdService,
  resolveSystemdUserUnitPath,
  stopSystemdService,
} from "./systemd.js";

type ExecFileError = Error & {
  stderr?: string;
  code?: string | number;
};

const createExecFileError = (
  message: string,
  options: { stderr?: string; code?: string | number } = {},
): ExecFileError => {
  const err = new Error(message) as ExecFileError;
  err.code = options.code ?? 1;
  if (options.stderr) {
    err.stderr = options.stderr;
  }
  return err;
};

const createWritableStreamMock = () => {
  const write = vi.fn();
  return {
    write,
    stdout: { write } as unknown as NodeJS.WritableStream,
  };
};

function pathLikeToString(pathname: unknown): string {
  if (typeof pathname === "string") {
    return pathname;
  }
  if (pathname instanceof URL) {
    return pathname.pathname;
  }
  if (pathname instanceof Uint8Array) {
    return Buffer.from(pathname).toString("utf8");
  }
  return "";
}

const assertRestartSuccess = async (env: NodeJS.ProcessEnv) => {
  const { write, stdout } = createWritableStreamMock();
  await restartSystemdService({ stdout, env });
  expect(write).toHaveBeenCalledTimes(1);
  expect(String(write.mock.calls[0]?.[0])).toContain("Restarted systemd service");
};

describe("systemd availability", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("returns true when systemctl --user succeeds", async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      cb(null, "", "");
    });
    await expect(isSystemdUserServiceAvailable()).resolves.toBe(true);
  });

  it("returns false when systemd user bus is unavailable", async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      const err = new Error("Failed to connect to bus") as Error & {
        stderr?: string;
        code?: number;
      };
      err.stderr = "Failed to connect to bus";
      err.code = 1;
      cb(err, "", "");
    });
    await expect(isSystemdUserServiceAvailable()).resolves.toBe(false);
  });

  it("returns true when systemd is degraded but still reachable", async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      cb(createExecFileError("degraded", { stderr: "degraded\nsome-unit.service failed" }), "", "");
    });

    await expect(isSystemdUserServiceAvailable()).resolves.toBe(true);
  });

  it("falls back to machine user scope when --user bus is unavailable", async () => {
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        const err = createExecFileError("Failed to connect to user scope bus via local transport", {
          stderr:
            "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined",
        });
        cb(err, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--machine", "debian@", "--user", "status"]);
        cb(null, "", "");
      });

    await expect(isSystemdUserServiceAvailable({ USER: "debian" })).resolves.toBe(true);
  });
});

describe("isSystemdServiceEnabled", () => {
  const mockManagedUnitPresent = () => {
    vi.spyOn(fs, "access").mockResolvedValue(undefined);
  };

  const mockScopeProbe = (options?: {
    userEnabled?: { ok?: boolean; stdout?: string; stderr?: string; code?: number | string };
    systemEnabled?: { ok?: boolean; stdout?: string; stderr?: string; code?: number | string };
    userActive?: { ok?: boolean; stdout?: string; stderr?: string; code?: number | string };
    systemActive?: { ok?: boolean; stdout?: string; stderr?: string; code?: number | string };
  }) => {
    const makeResponder = (
      expectedArgs: string[],
      result: { ok?: boolean; stdout?: string; stderr?: string; code?: number | string } = {},
    ) => {
      return (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        expect(args).toEqual(expectedArgs);
        if (result.ok) {
          cb(null, result.stdout ?? "enabled", result.stderr ?? "");
          return;
        }
        const message = result.stderr || result.stdout || "failed";
        cb(
          createExecFileError(message, { stderr: result.stderr, code: result.code }),
          result.stdout ?? "",
          result.stderr ?? "",
        );
      };
    };

    execFileMock
      .mockImplementationOnce(
        makeResponder(["--user", "is-enabled", "openclaw-gateway.service"], options?.userEnabled),
      )
      .mockImplementationOnce(
        makeResponder(["is-enabled", "openclaw-gateway.service"], options?.systemEnabled),
      )
      .mockImplementationOnce(
        makeResponder(["--user", "is-active", "openclaw-gateway.service"], options?.userActive),
      )
      .mockImplementationOnce(
        makeResponder(["is-active", "openclaw-gateway.service"], options?.systemActive),
      );
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    execFileMock.mockReset();
  });

  it("returns false when systemctl is not present", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      const err = new Error("spawn systemctl EACCES") as Error & { code?: string };
      err.code = "EACCES";
      cb(err, "", "");
    });
    const result = await isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } });
    expect(result).toBe(false);
  });

  it("checks both scopes when the managed unit file is missing", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    const err = new Error("missing unit") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    vi.spyOn(fs, "access").mockRejectedValueOnce(err);
    mockScopeProbe({
      userEnabled: { stderr: "disabled" },
      systemEnabled: { stderr: "not-found", stdout: "not-found\n", code: 4 },
      userActive: { stderr: "inactive" },
      systemActive: { stderr: "inactive" },
    });

    const result = await isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } });

    expect(result).toBe(false);
    expect(execFileMock).toHaveBeenCalledTimes(4);
  });

  it("calls systemctl is-enabled when systemctl is present", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    mockScopeProbe({
      userEnabled: { ok: true },
      systemEnabled: { stderr: "disabled" },
      userActive: { stderr: "inactive" },
      systemActive: { stderr: "inactive" },
    });
    const result = await isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } });
    expect(result).toBe(true);
  });

  it("returns false when systemctl reports disabled", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    mockScopeProbe({
      userEnabled: { stderr: "disabled" },
      systemEnabled: { stderr: "disabled" },
      userActive: { stderr: "inactive" },
      systemActive: { stderr: "inactive" },
    });
    const result = await isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } });
    expect(result).toBe(false);
  });

  it("returns false for the WSL2 Ubuntu 24.04 wrapper-only is-enabled failure", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    mockScopeProbe({
      userEnabled: {
        stderr: "Command failed: systemctl --user is-enabled openclaw-gateway.service",
      },
      systemEnabled: { stderr: "disabled" },
      userActive: { stderr: "inactive" },
      systemActive: { stderr: "inactive" },
    });

    await expect(
      isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } }),
    ).rejects.toThrow(
      "systemctl is-enabled unavailable: Command failed: systemctl --user is-enabled openclaw-gateway.service",
    );
  });

  it("returns false when both user and system scope checks report bus unavailability", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    vi.spyOn(os, "userInfo").mockImplementationOnce(() => {
      throw new Error("no user info");
    });
    mockScopeProbe({
      userEnabled: { stderr: "Failed to connect to bus" },
      systemEnabled: { stderr: "Failed to connect to bus" },
      userActive: { stderr: "inactive" },
      systemActive: { stderr: "inactive" },
    });

    await expect(
      isSystemdServiceEnabled({
        env: { HOME: "/tmp/openclaw-test-home", USER: "", LOGNAME: "" },
      }),
    ).resolves.toBe(false);
  });

  it("returns false when both direct and machine-scope is-enabled checks report bus unavailability", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    execFileMock.mockImplementation((_cmd, args, _opts, cb) => {
      const joined = JSON.stringify(args);
      if (joined === JSON.stringify(["--user", "is-enabled", "openclaw-gateway.service"])) {
        cb(
          createExecFileError("Failed to connect to bus", { stderr: "Failed to connect to bus" }),
          "",
          "",
        );
        return;
      }
      if (
        joined ===
        JSON.stringify(["--machine", "debian@", "--user", "is-enabled", "openclaw-gateway.service"])
      ) {
        cb(
          createExecFileError("Failed to connect to user scope bus via local transport", {
            stderr:
              "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined",
          }),
          "",
          "",
        );
        return;
      }
      if (joined === JSON.stringify(["is-enabled", "openclaw-gateway.service"])) {
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
        return;
      }
      if (joined === JSON.stringify(["--user", "is-active", "openclaw-gateway.service"])) {
        cb(
          createExecFileError("Failed to connect to bus", { stderr: "Failed to connect to bus" }),
          "",
          "",
        );
        return;
      }
      if (
        joined ===
        JSON.stringify(["--machine", "debian@", "--user", "is-active", "openclaw-gateway.service"])
      ) {
        cb(
          createExecFileError("Failed to connect to user scope bus via local transport", {
            stderr:
              "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined",
          }),
          "",
          "",
        );
        return;
      }
      if (joined === JSON.stringify(["is-active", "openclaw-gateway.service"])) {
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
        return;
      }
      throw new Error(`unexpected args: ${joined}`);
    });

    await expect(
      isSystemdServiceEnabled({
        env: { HOME: "/tmp/openclaw-test-home", USER: "debian" },
      }),
    ).resolves.toBe(false);
  });

  it("throws when generic wrapper errors report infrastructure failures", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    mockScopeProbe({
      userEnabled: { stderr: "read-only file system" },
      systemEnabled: { stderr: "disabled" },
      userActive: { stderr: "inactive" },
      systemActive: { stderr: "inactive" },
    });

    await expect(
      isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } }),
    ).rejects.toThrow("systemctl is-enabled unavailable: read-only file system");
  });

  it("throws when systemctl is-enabled fails for non-state errors", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    execFileMock.mockImplementation((_cmd, args, _opts, cb) => {
      if (args[0] === "--machine" && args[2] === "--user" && args[3] === "is-enabled") {
        cb(createExecFileError("permission denied", { stderr: "permission denied" }), "", "");
        return;
      }
      const joined = JSON.stringify(args);
      if (joined === JSON.stringify(["--user", "is-enabled", "openclaw-gateway.service"])) {
        cb(
          createExecFileError("Failed to connect to bus", { stderr: "Failed to connect to bus" }),
          "",
          "",
        );
        return;
      }
      if (joined === JSON.stringify(["is-enabled", "openclaw-gateway.service"])) {
        cb(createExecFileError("permission denied", { stderr: "permission denied" }), "", "");
        return;
      }
      if (joined === JSON.stringify(["--user", "is-active", "openclaw-gateway.service"])) {
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
        return;
      }
      if (args[0] === "--machine" && args[2] === "--user" && args[3] === "is-active") {
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
        return;
      }
      if (joined === JSON.stringify(["is-active", "openclaw-gateway.service"])) {
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
        return;
      }
      throw new Error(`unexpected args: ${joined}`);
    });
    await expect(
      isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } }),
    ).rejects.toThrow("systemctl is-enabled unavailable: permission denied");
  });

  it("returns false when systemctl is-enabled exits with code 4 (not-found)", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    mockManagedUnitPresent();
    mockScopeProbe({
      userEnabled: { stdout: "not-found\n", code: 4 },
      systemEnabled: { stdout: "not-found\n", code: 4 },
      userActive: { stderr: "inactive" },
      systemActive: { stderr: "inactive" },
    });
    const result = await isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } });
    expect(result).toBe(false);
  });
});

describe("isNonFatalSystemdInstallProbeError", () => {
  it("matches wrapper-only WSL install probe failures", () => {
    expect(
      isNonFatalSystemdInstallProbeError(
        new Error("Command failed: systemctl --user is-enabled openclaw-gateway.service"),
      ),
    ).toBe(true);
  });

  it("matches bus-unavailable install probe failures", () => {
    expect(
      isNonFatalSystemdInstallProbeError(
        new Error("systemctl is-enabled unavailable: Failed to connect to bus"),
      ),
    ).toBe(true);
  });

  it("does not match real infrastructure failures", () => {
    expect(
      isNonFatalSystemdInstallProbeError(
        new Error("systemctl is-enabled unavailable: read-only file system"),
      ),
    ).toBe(false);
  });
});

describe("systemd runtime parsing", () => {
  it("parses active state details", () => {
    const output = [
      "ActiveState=inactive",
      "SubState=dead",
      "MainPID=0",
      "ExecMainStatus=2",
      "ExecMainCode=exited",
    ].join("\n");
    expect(parseSystemdShow(output)).toEqual({
      activeState: "inactive",
      subState: "dead",
      execMainStatus: 2,
      execMainCode: "exited",
    });
  });

  it("rejects pid and exit status values with junk suffixes", () => {
    const output = [
      "ActiveState=inactive",
      "SubState=dead",
      "MainPID=42abc",
      "ExecMainStatus=2ms",
      "ExecMainCode=exited",
    ].join("\n");
    expect(parseSystemdShow(output)).toEqual({
      activeState: "inactive",
      subState: "dead",
      execMainCode: "exited",
    });
  });
});

describe("resolveSystemdUserUnitPath", () => {
  it.each([
    {
      name: "uses default service name when OPENCLAW_PROFILE is unset",
      env: { HOME: "/home/test" },
      expected: "/home/test/.config/systemd/user/openclaw-gateway.service",
    },
    {
      name: "uses profile-specific service name when OPENCLAW_PROFILE is set to a custom value",
      env: { HOME: "/home/test", OPENCLAW_PROFILE: "jbphoenix" },
      expected: "/home/test/.config/systemd/user/openclaw-gateway-jbphoenix.service",
    },
    {
      name: "prefers OPENCLAW_SYSTEMD_UNIT over OPENCLAW_PROFILE",
      env: {
        HOME: "/home/test",
        OPENCLAW_PROFILE: "jbphoenix",
        OPENCLAW_SYSTEMD_UNIT: "custom-unit",
      },
      expected: "/home/test/.config/systemd/user/custom-unit.service",
    },
    {
      name: "handles OPENCLAW_SYSTEMD_UNIT with .service suffix",
      env: {
        HOME: "/home/test",
        OPENCLAW_SYSTEMD_UNIT: "custom-unit.service",
      },
      expected: "/home/test/.config/systemd/user/custom-unit.service",
    },
    {
      name: "trims whitespace from OPENCLAW_SYSTEMD_UNIT",
      env: {
        HOME: "/home/test",
        OPENCLAW_SYSTEMD_UNIT: "  custom-unit  ",
      },
      expected: "/home/test/.config/systemd/user/custom-unit.service",
    },
  ])("$name", ({ env, expected }) => {
    expect(resolveSystemdUserUnitPath(env)).toBe(expected);
  });
});

describe("splitArgsPreservingQuotes", () => {
  it("splits on whitespace outside quotes", () => {
    expect(splitArgsPreservingQuotes('/usr/bin/openclaw gateway start --name "My Bot"')).toEqual([
      "/usr/bin/openclaw",
      "gateway",
      "start",
      "--name",
      "My Bot",
    ]);
  });

  it("supports systemd-style backslash escaping", () => {
    expect(
      splitArgsPreservingQuotes('openclaw --name "My \\"Bot\\"" --foo bar', {
        escapeMode: "backslash",
      }),
    ).toEqual(["openclaw", "--name", 'My "Bot"', "--foo", "bar"]);
  });

  it("supports schtasks-style escaped quotes while preserving other backslashes", () => {
    expect(
      splitArgsPreservingQuotes('openclaw --path "C:\\\\Program Files\\\\OpenClaw"', {
        escapeMode: "backslash-quote-only",
      }),
    ).toEqual(["openclaw", "--path", "C:\\\\Program Files\\\\OpenClaw"]);

    expect(
      splitArgsPreservingQuotes('openclaw --label "My \\"Quoted\\" Name"', {
        escapeMode: "backslash-quote-only",
      }),
    ).toEqual(["openclaw", "--label", 'My "Quoted" Name']);
  });
});

describe("parseSystemdExecStart", () => {
  it("preserves quoted arguments", () => {
    const execStart = '/usr/bin/openclaw gateway start --name "My Bot"';
    expect(parseSystemdExecStart(execStart)).toEqual([
      "/usr/bin/openclaw",
      "gateway",
      "start",
      "--name",
      "My Bot",
    ]);
  });
});

describe("readSystemdServiceExecStart", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("loads OPENCLAW_GATEWAY_TOKEN from EnvironmentFile", async () => {
    const readFileSpy = vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      const pathValue = pathLikeToString(pathname);
      if (pathValue.endsWith("/openclaw-gateway.service")) {
        return [
          "[Service]",
          "ExecStart=/usr/bin/openclaw gateway run",
          "EnvironmentFile=%h/.openclaw/.env",
        ].join("\n");
      }
      if (pathValue === "/home/test/.openclaw/.env") {
        return "OPENCLAW_GATEWAY_TOKEN=env-file-token\n";
      }
      throw new Error(`unexpected readFile path: ${pathValue}`);
    });

    const command = await readSystemdServiceExecStart({ HOME: "/home/test" });
    expect(command?.environment?.OPENCLAW_GATEWAY_TOKEN).toBe("env-file-token");
    expect(readFileSpy).toHaveBeenCalledTimes(2);
  });

  it("lets EnvironmentFile override inline Environment values", async () => {
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      const pathValue = pathLikeToString(pathname);
      if (pathValue.endsWith("/openclaw-gateway.service")) {
        return [
          "[Service]",
          "ExecStart=/usr/bin/openclaw gateway run",
          "EnvironmentFile=%h/.openclaw/.env",
          'Environment="OPENCLAW_GATEWAY_TOKEN=inline-token"',
        ].join("\n");
      }
      if (pathValue === "/home/test/.openclaw/.env") {
        return "OPENCLAW_GATEWAY_TOKEN=env-file-token\n";
      }
      throw new Error(`unexpected readFile path: ${pathValue}`);
    });

    const command = await readSystemdServiceExecStart({ HOME: "/home/test" });
    expect(command?.environment?.OPENCLAW_GATEWAY_TOKEN).toBe("env-file-token");
    expect(command?.environmentValueSources?.OPENCLAW_GATEWAY_TOKEN).toBe("file");
  });

  it("ignores missing optional EnvironmentFile entries", async () => {
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      const pathValue = pathLikeToString(pathname);
      if (pathValue.endsWith("/openclaw-gateway.service")) {
        return [
          "[Service]",
          "ExecStart=/usr/bin/openclaw gateway run",
          "EnvironmentFile=-%h/.openclaw/missing.env",
        ].join("\n");
      }
      throw new Error(`missing: ${pathValue}`);
    });

    const command = await readSystemdServiceExecStart({ HOME: "/home/test" });
    expect(command?.programArguments).toEqual(["/usr/bin/openclaw", "gateway", "run"]);
    expect(command?.environment).toBeUndefined();
  });

  it("keeps parsing when non-optional EnvironmentFile entries are missing", async () => {
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      const pathValue = pathLikeToString(pathname);
      if (pathValue.endsWith("/openclaw-gateway.service")) {
        return [
          "[Service]",
          "ExecStart=/usr/bin/openclaw gateway run",
          "EnvironmentFile=%h/.openclaw/missing.env",
        ].join("\n");
      }
      throw new Error(`missing: ${pathValue}`);
    });

    const command = await readSystemdServiceExecStart({ HOME: "/home/test" });
    expect(command?.programArguments).toEqual(["/usr/bin/openclaw", "gateway", "run"]);
    expect(command?.environment).toBeUndefined();
  });

  it("supports multiple EnvironmentFile entries and quoted paths", async () => {
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      const pathValue = pathLikeToString(pathname);
      if (pathValue.endsWith("/openclaw-gateway.service")) {
        return [
          "[Service]",
          "ExecStart=/usr/bin/openclaw gateway run",
          'EnvironmentFile=%h/.openclaw/first.env "%h/.openclaw/second env.env"',
        ].join("\n");
      }
      if (pathValue === "/home/test/.openclaw/first.env") {
        return "OPENCLAW_GATEWAY_TOKEN=first-token\n"; // pragma: allowlist secret
      }
      if (pathValue === "/home/test/.openclaw/second env.env") {
        return 'OPENCLAW_GATEWAY_PASSWORD="second password"\n'; // pragma: allowlist secret
      }
      throw new Error(`unexpected readFile path: ${pathValue}`);
    });

    const command = await readSystemdServiceExecStart({ HOME: "/home/test" });
    expect(command?.environment).toEqual({
      OPENCLAW_GATEWAY_TOKEN: "first-token",
      OPENCLAW_GATEWAY_PASSWORD: "second password", // pragma: allowlist secret
    });
  });

  it("resolves relative EnvironmentFile paths from the unit directory", async () => {
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      const pathValue = pathLikeToString(pathname);
      if (pathValue.endsWith("/openclaw-gateway.service")) {
        return [
          "[Service]",
          "ExecStart=/usr/bin/openclaw gateway run",
          "EnvironmentFile=./gateway.env ./override.env",
        ].join("\n");
      }
      if (pathValue.endsWith("/.config/systemd/user/gateway.env")) {
        return [
          "OPENCLAW_GATEWAY_TOKEN=relative-token", // pragma: allowlist secret
          "OPENCLAW_GATEWAY_PASSWORD=relative-password", // pragma: allowlist secret
        ].join("\n");
      }
      if (pathValue.endsWith("/.config/systemd/user/override.env")) {
        return "OPENCLAW_GATEWAY_TOKEN=override-token\n"; // pragma: allowlist secret
      }
      throw new Error(`unexpected readFile path: ${pathValue}`);
    });

    const command = await readSystemdServiceExecStart({ HOME: "/home/test" });
    expect(command?.environment).toEqual({
      OPENCLAW_GATEWAY_TOKEN: "override-token",
      OPENCLAW_GATEWAY_PASSWORD: "relative-password", // pragma: allowlist secret
    });
  });

  it("parses EnvironmentFile content with comments and quoted values", async () => {
    vi.spyOn(fs, "readFile").mockImplementation(async (pathname) => {
      const pathValue = pathLikeToString(pathname);
      if (pathValue.endsWith("/openclaw-gateway.service")) {
        return [
          "[Service]",
          "ExecStart=/usr/bin/openclaw gateway run",
          "EnvironmentFile=%h/.openclaw/gateway.env",
        ].join("\n");
      }
      if (pathValue === "/home/test/.openclaw/gateway.env") {
        return [
          "# comment",
          "; another comment",
          'OPENCLAW_GATEWAY_TOKEN="quoted token"', // pragma: allowlist secret
          "OPENCLAW_GATEWAY_PASSWORD=quoted-password", // pragma: allowlist secret
        ].join("\n");
      }
      throw new Error(`unexpected readFile path: ${pathValue}`);
    });

    const command = await readSystemdServiceExecStart({ HOME: "/home/test" });
    expect(command?.environment).toEqual({
      OPENCLAW_GATEWAY_TOKEN: "quoted token",
      OPENCLAW_GATEWAY_PASSWORD: "quoted-password", // pragma: allowlist secret
    });
    expect(command?.environmentValueSources).toEqual({
      OPENCLAW_GATEWAY_TOKEN: "file",
      OPENCLAW_GATEWAY_PASSWORD: "file", // pragma: allowlist secret
    });
  });
});

describe("systemd system-scope detection", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    execFileMock.mockReset();
  });

  it("treats an active system unit as enabled even when the user unit file is missing", async () => {
    const { isSystemdServiceEnabled } = await import("./systemd.js");
    const err = new Error("missing unit") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    vi.spyOn(fs, "access").mockRejectedValueOnce(err);

    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-enabled", "openclaw-gateway.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway.service"]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-active", "openclaw-gateway.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway.service"]);
        cb(null, "active", "");
      });

    await expect(
      isSystemdServiceEnabled({ env: { HOME: "/tmp/openclaw-test-home" } }),
    ).resolves.toBe(true);
  });

  it("reads runtime from the detected system scope when the user scope is not active", async () => {
    const { readSystemdServiceRuntime } = await import("./systemd.js");
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-enabled", "openclaw-gateway.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway.service"]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-active", "openclaw-gateway.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway.service"]);
        cb(null, "active", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual([
          "show",
          "--no-page",
          "--property",
          "ActiveState,SubState,MainPID,ExecMainStatus,ExecMainCode",
          "openclaw-gateway.service",
        ]);
        cb(null, ["ActiveState=active", "SubState=running", "MainPID=123"].join("\n"), "");
      });

    await expect(
      readSystemdServiceRuntime({ HOME: "/tmp/openclaw-test-home" }),
    ).resolves.toMatchObject({
      status: "running",
      pid: 123,
      detail: "system (enabled+active)",
    });
  });
});

describe("systemd service control", () => {
  const assertMachineRestartArgs = (args: string[]) => {
    expect(args).toEqual(["--machine", "debian@", "--user", "restart", "openclaw-gateway.service"]);
  };

  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("stops the resolved user unit", async () => {
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-enabled", "openclaw-gateway.service"]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-active", "openclaw-gateway.service"]);
        cb(null, "active", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "stop", "openclaw-gateway.service"]);
        cb(null, "", "");
      });
    const write = vi.fn();
    const stdout = { write } as unknown as NodeJS.WritableStream;

    await stopSystemdService({ stdout, env: {} });

    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]?.[0])).toContain("Stopped systemd service");
  });

  it("allows stop when systemd status is degraded but available", async () => {
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        cb(
          createExecFileError("degraded", { stderr: "degraded\nsome-unit.service failed" }),
          "",
          "",
        );
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-enabled", "openclaw-gateway.service"]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-active", "openclaw-gateway.service"]);
        cb(null, "active", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "stop", "openclaw-gateway.service"]);
        cb(null, "", "");
      });

    await stopSystemdService({
      stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
      env: {},
    });
  });

  it("restarts a profile-specific user unit", async () => {
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-enabled", "openclaw-gateway-work.service"]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway-work.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-active", "openclaw-gateway-work.service"]);
        cb(null, "active", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway-work.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "restart", "openclaw-gateway-work.service"]);
        cb(null, "", "");
      });
    await assertRestartSuccess({ OPENCLAW_PROFILE: "work" });
  });

  it("surfaces stop failures with systemctl detail", async () => {
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-enabled", "openclaw-gateway.service"]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-active", "openclaw-gateway.service"]);
        cb(null, "active", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "stop", "openclaw-gateway.service"]);
        const err = new Error("stop failed") as Error & { code?: number };
        err.code = 1;
        cb(err, "", "permission denied");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["stop", "openclaw-gateway.service"]);
        const err = new Error("stop failed") as Error & { code?: number };
        err.code = 1;
        cb(err, "", "permission denied");
      });

    await expect(
      stopSystemdService({
        stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
        env: {},
      }),
    ).rejects.toThrow("systemctl stop failed: user: permission denied; system: permission denied");
  });

  it("throws the user-bus error before stop when systemd is unavailable", async () => {
    vi.spyOn(os, "userInfo").mockImplementationOnce(() => {
      throw new Error("no user info");
    });
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        cb(
          createExecFileError("Failed to connect to bus", { stderr: "Failed to connect to bus" }),
          "",
          "",
        );
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        const err = new Error("spawn systemctl EACCES") as Error & { code?: string };
        err.code = "EACCES";
        cb(err, "", "");
      });

    await expect(
      stopSystemdService({
        stdout: { write: vi.fn() } as unknown as NodeJS.WritableStream,
        env: { USER: "", LOGNAME: "" },
      }),
    ).rejects.toThrow("systemctl --user unavailable: Failed to connect to bus");
  });

  it("targets the sudo caller's user scope when SUDO_USER is set", async () => {
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--machine", "debian@", "--user", "status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual([
          "--machine",
          "debian@",
          "--user",
          "is-enabled",
          "openclaw-gateway.service",
        ]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual([
          "--machine",
          "debian@",
          "--user",
          "is-active",
          "openclaw-gateway.service",
        ]);
        cb(null, "active", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        assertMachineRestartArgs(args);
        cb(null, "", "");
      });
    await assertRestartSuccess({ SUDO_USER: "debian" });
  });

  it("keeps direct --user scope when SUDO_USER is root", async () => {
    execFileMock
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "status"]);
        cb(null, "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["status"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-enabled", "openclaw-gateway.service"]);
        cb(null, "enabled", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-enabled", "openclaw-gateway.service"]);
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "is-active", "openclaw-gateway.service"]);
        cb(null, "active", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["is-active", "openclaw-gateway.service"]);
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
      })
      .mockImplementationOnce((_cmd, args, _opts, cb) => {
        expect(args).toEqual(["--user", "restart", "openclaw-gateway.service"]);
        cb(null, "", "");
      });
    await assertRestartSuccess({ SUDO_USER: "root", USER: "root" });
  });

  it("falls back to machine user scope for restart when user bus env is missing", async () => {
    execFileMock.mockImplementation((_cmd, args, _opts, cb) => {
      const joined = JSON.stringify(args);
      if (joined === JSON.stringify(["--user", "status"])) {
        const err = createExecFileError("Failed to connect to user scope bus", {
          stderr:
            "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined",
        });
        cb(err, "", "");
        return;
      }
      if (joined === JSON.stringify(["--machine", "debian@", "--user", "status"])) {
        cb(null, "", "");
        return;
      }
      if (joined === JSON.stringify(["status"])) {
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
        return;
      }
      if (joined === JSON.stringify(["--user", "is-enabled", "openclaw-gateway.service"])) {
        const err = createExecFileError("Failed to connect to user scope bus", {
          stderr: "Failed to connect to user scope bus",
        });
        cb(err, "", "");
        return;
      }
      if (
        joined ===
        JSON.stringify(["--machine", "debian@", "--user", "is-enabled", "openclaw-gateway.service"])
      ) {
        cb(null, "enabled", "");
        return;
      }
      if (joined === JSON.stringify(["is-enabled", "openclaw-gateway.service"])) {
        cb(createExecFileError("disabled", { stderr: "disabled" }), "", "");
        return;
      }
      if (joined === JSON.stringify(["--user", "is-active", "openclaw-gateway.service"])) {
        const err = createExecFileError("Failed to connect to user scope bus", {
          stderr: "Failed to connect to user scope bus",
        });
        cb(err, "", "");
        return;
      }
      if (
        joined ===
        JSON.stringify(["--machine", "debian@", "--user", "is-active", "openclaw-gateway.service"])
      ) {
        cb(null, "active", "");
        return;
      }
      if (joined === JSON.stringify(["is-active", "openclaw-gateway.service"])) {
        cb(createExecFileError("inactive", { stderr: "inactive" }), "", "");
        return;
      }
      if (joined === JSON.stringify(["--user", "restart", "openclaw-gateway.service"])) {
        const err = createExecFileError("Failed to connect to user scope bus", {
          stderr: "Failed to connect to user scope bus",
        });
        cb(err, "", "");
        return;
      }
      if (
        joined ===
        JSON.stringify(["--machine", "debian@", "--user", "restart", "openclaw-gateway.service"])
      ) {
        cb(null, "", "");
        return;
      }
      throw new Error(`unexpected args: ${joined}`);
    });
    await assertRestartSuccess({ USER: "debian" });
  });
});
