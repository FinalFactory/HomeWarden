import { describe, expect, it } from "vitest";
import { capTerminalText, extractBashOutput, parseTerminalCommand } from "../src/server/agent/terminal.js";

describe("parseTerminalCommand", () => {
  const hosts = ["pve1", "docker1", "homeassistant"];

  it("extracts SSH host alias and remote command for single ssh calls", () => {
    expect(parseTerminalCommand("ssh pve1 'pct list'", hosts)).toEqual({
      connection: "pve1",
      remoteCommand: "pct list",
    });
    expect(parseTerminalCommand('ssh -p 2222 -o ConnectTimeout=5 -T docker1 "cd /opt/immich && docker compose ps"', hosts)).toEqual({
      connection: "docker1",
      remoteCommand: "cd /opt/immich && docker compose ps",
    });
    expect(parseTerminalCommand("sudo ssh -i /tmp/k root@pve1 'uptime'", hosts)).toEqual({
      connection: "pve1",
      remoteCommand: "uptime",
    });
  });

  it("preserves user@host when target is not a known alias", () => {
    expect(parseTerminalCommand("ssh admin@10.0.0.9 df -h", hosts)).toEqual({
      connection: "admin@10.0.0.9",
      remoteCommand: "df -h",
    });
  });

  it("routes single-host compound commands and scp/rsync to that host without unwrapping", () => {
    expect(parseTerminalCommand("git -C ha-config commit -am 'Add backup' && ssh homeassistant 'ha core restart'", hosts)).toEqual({
      connection: "homeassistant",
    });
    expect(parseTerminalCommand("scp ./compose.yaml docker1:/opt/app/", hosts)).toEqual({
      connection: "docker1",
    });
    expect(parseTerminalCommand("rsync -av ./config/ root@pve1:/etc/pve/", hosts)).toEqual({
      connection: "pve1",
    });
  });

  it("routes local commands and multi-host commands to local", () => {
    expect(parseTerminalCommand("git status -s", hosts)).toEqual({ connection: "local" });
    expect(parseTerminalCommand("ssh pve1 'uptime' && ssh docker1 'uptime'", hosts)).toEqual({ connection: "local" });
    expect(parseTerminalCommand("curl https://example.com", hosts)).toEqual({ connection: "local" });
  });
});

describe("extractBashOutput", () => {
  it("extracts stdout, stderr, exitCode, and interrupted from SDK Bash response objects", () => {
    expect(extractBashOutput({ stdout: "ok\n", stderr: "warn\n", exitCode: 0 })).toEqual({
      stdout: "ok\n",
      stderr: "warn\n",
      exitCode: 0,
    });
    expect(extractBashOutput({ stdout: "", stderr: "boom", exit_code: 2, interrupted: true })).toEqual({
      stdout: "",
      stderr: "boom",
      exitCode: 2,
      interrupted: true,
    });
  });

  it("handles plain strings and MCP text content blocks", () => {
    expect(extractBashOutput("hello")).toEqual({ stdout: "hello", stderr: "" });
    expect(extractBashOutput({ content: [{ type: "text", text: "line 1" }, { type: "text", text: "line 2" }] })).toEqual({
      stdout: "line 1\nline 2",
      stderr: "",
    });
  });

  it("keeps the tail when output exceeds the cap", () => {
    const out = capTerminalText("abcdefghij", 4);
    expect(out).toBe("[... 6 earlier characters truncated ...]\nghij");
  });
});
