import { spawn } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { REPO_DIR, type Box, type BoxFactory, type ExecOptions, type ExecResult } from "./box.ts";

let counter = 0;

/** Runs a command, collecting output; never throws on non-zero exit. */
export function runLocal(
  cmd: string,
  args: string[],
  opts: { cwd?: string; input?: Uint8Array; timeoutSeconds?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    // A box should look like a fresh machine: drop the node test runner's channel marker,
    // which makes a nested `node --test` report to the parent instead of exiting non-zero.
    const { NODE_TEST_CONTEXT: _drop, ...rest } = process.env;
    // Model-chosen commands never see the keys this tool runs with.
    const env = Object.fromEntries(Object.entries(rest).filter(([k]) => !/^(ARCHIL_|ANTHROPIC_)/.test(k)));
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env,
      timeout: opts.timeoutSeconds ? opts.timeoutSeconds * 1000 : undefined,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal && code === null) stderr += `\n[killed by ${signal}]`;
      resolve({ exitCode: code ?? 124, stdout, stderr });
    });
    child.stdin.end(opts.input);
  });
}

class LocalBox implements Box {
  readonly id: string;
  private readonly root: string;

  constructor(id: string, root: string) {
    this.id = id;
    this.root = root;
  }

  /** Map an absolute box path onto this box's host directory. */
  private host(p: string): string {
    return join(this.root, p);
  }

  async exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const cwd = this.host(opts.cwd ?? REPO_DIR);
    await mkdir(cwd, { recursive: true });
    return runLocal("bash", ["-c", cmd], { cwd, timeoutSeconds: opts.timeoutSeconds });
  }

  readFile(path: string): Promise<string> {
    return readFile(this.host(path), "utf8");
  }

  async writeFile(path: string, content: string): Promise<void> {
    const p = this.host(path);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, content);
  }

  async uploadTar(tarGz: Uint8Array, destDir: string): Promise<void> {
    const dest = this.host(destDir);
    await mkdir(dest, { recursive: true });
    const r = await runLocal("tar", ["xzf", "-", "-C", dest], { input: tarGz });
    if (r.exitCode !== 0) throw new Error(`tar extract failed: ${r.stderr}`);
  }

  async fork(name: string): Promise<Box> {
    const id = `${name}-${++counter}`;
    const root = join(dirname(this.root), id);
    await cp(this.root, root, { recursive: true, verbatimSymlinks: true });
    return new LocalBox(id, root);
  }

  async stop(): Promise<void> {}

  async delete(): Promise<void> {
    await rm(this.root, { recursive: true, force: true });
  }
}

/** Boxes are directories under rootDir; box path "/work/repo" maps to "<rootDir>/<id>/work/repo". */
export function localFactory(rootDir: string): BoxFactory {
  return {
    async create(name: string) {
      const id = `${name}-${++counter}`;
      const root = join(rootDir, id);
      await mkdir(root, { recursive: true });
      return new LocalBox(id, root);
    },
  };
}
