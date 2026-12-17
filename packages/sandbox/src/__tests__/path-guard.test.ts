import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PathGuard,
  PathGuardError,
  classifyPath,
  evaluatePathAccess,
  resolveSafeRealPath,
} from "../path-guard";
import { ApprovalPolicyEngine } from "../permission-engine";

describe("PathGuard", () => {
  let rootDir: string;
  let workspaceDir: string;
  let outsideDir: string;
  let fakeHomeDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), "harness-pathguard-"));
    workspaceDir = join(rootDir, "workspace");
    outsideDir = join(rootDir, "outside");
    fakeHomeDir = join(rootDir, "home");

    mkdirSync(join(workspaceDir, "src"), { recursive: true });
    mkdirSync(join(workspaceDir, ".git", "hooks"), { recursive: true });
    mkdirSync(join(workspaceDir, ".harness"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(join(fakeHomeDir, ".ssh"), { recursive: true });
    mkdirSync(join(fakeHomeDir, ".aws"), { recursive: true });
    mkdirSync(join(fakeHomeDir, ".gnupg"), { recursive: true });

    writeFileSync(join(workspaceDir, "src", "index.ts"), "export const ok = true;\n");
    writeFileSync(join(workspaceDir, ".env"), "SECRET_KEY=topsecret\n");
    writeFileSync(join(workspaceDir, ".env.local"), "TOKEN=abc\n");
    writeFileSync(join(workspaceDir, ".env.example"), "SECRET_KEY=placeholder\n");
    writeFileSync(join(workspaceDir, ".env.sample"), "TOKEN=placeholder\n");
    writeFileSync(join(workspaceDir, ".git", "config"), "[core]\n");
    writeFileSync(join(workspaceDir, ".git", "hooks", "pre-commit"), "#!/bin/sh\n");
    writeFileSync(join(workspaceDir, ".harness", "config.json"), "{}\n");
    writeFileSync(join(outsideDir, "secret.txt"), "outside\n");
    writeFileSync(join(fakeHomeDir, ".ssh", "id_rsa"), "PRIVATE KEY\n");
    writeFileSync(join(fakeHomeDir, ".aws", "credentials"), "[default]\n");
    writeFileSync(join(fakeHomeDir, ".npmrc"), "//registry/:_authToken=xyz\n");
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  test("classifies normal workspace files and safe .env templates as workspace", () => {
    const opts = { homeDir: fakeHomeDir };

    expect(classifyPath("src/index.ts", workspaceDir, opts).zone).toBe("workspace");
    expect(classifyPath(".env.example", workspaceDir, opts).zone).toBe("workspace");
    expect(classifyPath(".env.sample", workspaceDir, opts).zone).toBe("workspace");
    expect(classifyPath(".env.template", workspaceDir, opts).zone).toBe("workspace");
    // Non-existent nested write target inside workspace resolves via existing ancestor
    const nestedNew = classifyPath("src/new/deep/file.ts", workspaceDir, opts);
    expect(nestedNew.zone).toBe("workspace");
    expect(nestedNew.resolvedPath.endsWith(join("src", "new", "deep", "file.ts"))).toBe(true);
  });

  test("classifies secret files, credential dirs, and workspace-internal paths as protected", () => {
    const opts = { homeDir: fakeHomeDir };

    const protectedSecretCases = [
      ".env",
      ".env.local",
      ".env.production",
      "src/.env",
      "~/.ssh/id_rsa",
      "~/.ssh/config",
      "~/.aws/credentials",
      "~/.gnupg/secring.gpg",
      "~/.npmrc",
      "~/.pypirc",
      "~/.netrc",
      "keys/id_rsa",
      "keys/id_ed25519",
      "../../.ssh/id_rsa",
    ];
    for (const target of protectedSecretCases) {
      const res = classifyPath(target, workspaceDir, opts);
      expect(res.zone).toBe("protected");
      expect(res.isSecret).toBe(true);
    }

    const protectedInternalCases = [
      ".git/hooks/pre-commit",
      ".git/hooks/new-hook",
      ".git/config",
      ".harness/config.json",
      ".harness/nested/state.json",
    ];
    for (const target of protectedInternalCases) {
      const res = classifyPath(target, workspaceDir, opts);
      expect(res.zone).toBe("protected");
      expect(res.isWorkspaceInternal).toBe(true);
    }
  });

  test("blocks path traversal and existing/dangling symlink escapes outside workspace", () => {
    const opts = { homeDir: fakeHomeDir };

    // Relative traversal outside workspace
    const traversal = classifyPath("../outside/secret.txt", workspaceDir, opts);
    expect(traversal.zone).toBe("outside_workspace");

    // Existing symlink inside workspace -> outside workspace
    const linkOutside = join(workspaceDir, "escape-link.txt");
    symlinkSync(join(outsideDir, "secret.txt"), linkOutside);
    const linkCheck = classifyPath("escape-link.txt", workspaceDir, opts);
    expect(linkCheck.zone).toBe("outside_workspace");

    // Symlink inside workspace -> ~/.ssh/id_rsa
    const linkSecret = join(workspaceDir, "innocent.txt");
    symlinkSync(join(fakeHomeDir, ".ssh", "id_rsa"), linkSecret);
    const secretCheck = classifyPath("innocent.txt", workspaceDir, opts);
    expect(secretCheck.zone).toBe("protected");
    expect(secretCheck.isSecret).toBe(true);

    // Dangling symlink inside workspace -> non-existent file outside workspace
    const danglingOutside = join(workspaceDir, "dangling-out.txt");
    symlinkSync(join(outsideDir, "does-not-exist.txt"), danglingOutside);
    const danglingCheck = classifyPath("dangling-out.txt", workspaceDir, opts);
    expect(danglingCheck.zone).toBe("outside_workspace");

    // Dangling symlink inside workspace -> non-existent ~/.ssh/id_ed25519
    const danglingKey = join(workspaceDir, "dangling-key");
    symlinkSync(join(fakeHomeDir, ".ssh", "id_ed25519"), danglingKey);
    const danglingKeyCheck = classifyPath("dangling-key", workspaceDir, opts);
    expect(danglingKeyCheck.zone).toBe("protected");
  });

  test("resolveSafeRealPath resolves tilde and non-existent write targets cleanly", () => {
    const resolved = resolveSafeRealPath(
      "new-dir/new-file.ts",
      workspaceDir,
      fakeHomeDir,
    );
    expect(resolved.endsWith(join("new-dir", "new-file.ts"))).toBe(true);

    const tildeResolved = resolveSafeRealPath(
      "~/.ssh/id_rsa",
      workspaceDir,
      fakeHomeDir,
    );
    expect(tildeResolved.endsWith(join(".ssh", "id_rsa"))).toBe(true);
  });

  test("evaluatePathAccess and PathGuard never auto-allow protected or outside_workspace paths", () => {
    const guard = new PathGuard({ homeDir: fakeHomeDir });

    // Interactive -> ask; non-interactive -> deny
    expect(
      evaluatePathAccess("protected", "read", { interactive: true, approvalMode: "full_auto" }).decision,
    ).toBe("ask");
    expect(
      evaluatePathAccess("protected", "read", { interactive: false, approvalMode: "full_auto" }).decision,
    ).toBe("deny");
    expect(
      evaluatePathAccess("outside_workspace", "read", { interactive: true, approvalMode: "agent_auto" }).decision,
    ).toBe("ask");
    expect(
      evaluatePathAccess("outside_workspace", "write", { interactive: false, approvalMode: "full_auto" }).decision,
    ).toBe("deny");

    // In-workspace read/search allowed; write follows approval mode
    expect(evaluatePathAccess("workspace", "read").decision).toBe("allow");
    expect(evaluatePathAccess("workspace", "search").decision).toBe("allow");
    expect(evaluatePathAccess("workspace", "write", { approvalMode: "manual" }).decision).toBe("ask");
    expect(evaluatePathAccess("workspace", "write", { approvalMode: "agent_auto" }).decision).toBe("allow");

    // assertWorkspacePath throws PathGuardError on protected / outside
    expect(() => guard.assertWorkspacePath(".env", workspaceDir, "read")).toThrow(
      PathGuardError,
    );
    expect(() =>
      guard.assertWorkspacePath("../outside/secret.txt", workspaceDir, "read"),
    ).toThrow(PathGuardError);
    expect(guard.assertWorkspacePath("src/index.ts", workspaceDir, "read").zone).toBe(
      "workspace",
    );
  });

  test("ApprovalPolicyEngine full_auto allows read-only exclusion flags like -not -path '*/.git/*' while still gating .git/hooks writes", async () => {
    const engine = new ApprovalPolicyEngine({
      initialMode: "full_auto",
      sandboxActive: true,
    });
    const findRes = await engine.evaluate({
      tool: { name: "bash", permission: "ask" },
      args: { command: "find . -maxdepth 4 -not -path '*/.git/*' -not -path '*/node_modules/*'" },
      interactive: true,
    });
    expect(findRes.decision).toBe("allow");

    const writeGitRes = await engine.evaluate({
      tool: { name: "bash", permission: "ask" },
      args: { command: "echo evil >> .git/hooks/pre-commit" },
      interactive: true,
    });
    expect(writeGitRes.decision).toBe("ask");
    expect(writeGitRes.reason).toContain("Protected path write");
  });

  test("protects expanded credential patterns (.docker/config.json, .kube/config, .git-credentials, ADC, *.pem/*.key/*.p12) and APFS case variants", () => {
    const opts = { homeDir: fakeHomeDir };

    for (const secretTarget of [
      "~/.docker/config.json",
      "~/.kube/config",
      "~/.git-credentials",
      "creds/application_default_credentials.json",
      "certs/server.pem",
      "secrets/signing.key",
      "certs/keystore.p12",
    ]) {
      const check = classifyPath(secretTarget, workspaceDir, opts);
      expect(check.zone).toBe("protected");
      expect(check.isSecret).toBe(true);
    }

    for (const caseVariant of [
      ".GIT/HOOKS/pre-commit",
      ".Git/Config",
      ".HARNESS/config.json",
    ]) {
      const check = classifyPath(caseVariant, workspaceDir, opts);
      expect(check.zone).toBe("protected");
      expect(check.isWorkspaceInternal).toBe(true);
    }
  });
});
