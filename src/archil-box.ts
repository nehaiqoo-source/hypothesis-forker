import { Archil, type Sandbox } from "disk";
import { dirname } from "node:path/posix";
import { REPO_DIR, type Box, type BoxFactory, type ExecOptions, type ExecResult } from "./box.ts";

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** A Box backed by an Archil sandbox (Firecracker microVM with its own root disk). */
class ArchilBox implements Box {
  readonly id: string;
  private readonly sb: Sandbox;

  constructor(sb: Sandbox) {
    this.sb = sb;
    this.id = sb.id;
  }

  async exec(cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const cwd = opts.cwd ?? REPO_DIR;
    const r = await this.sb.exec(`mkdir -p ${q(cwd)} && cd ${q(cwd)} && ${cmd}`, {
      timeoutSeconds: opts.timeoutSeconds,
    });
    const timedOut = r.status === "timed_out" ? "\n[timed out]" : "";
    return { exitCode: r.exitCode ?? (r.status === "completed" ? 0 : 124), stdout: r.stdout, stderr: r.stderr + timedOut };
  }

  async readFile(path: string): Promise<string> {
    const chunks: Uint8Array[] = [];
    await this.sb.files.downloadFile(path, (c) => {
      chunks.push(c);
    });
    return Buffer.concat(chunks).toString("utf8");
  }

  async writeFile(path: string, content: string): Promise<void> {
    await this.mustExec(`mkdir -p ${q(dirname(path))}`);
    await this.sb.files.uploadFile(new TextEncoder().encode(content), path);
  }

  async uploadTar(tarGz: Uint8Array, destDir: string): Promise<void> {
    const tmp = "/tmp/hf-upload.tgz";
    await this.sb.files.uploadFile(tarGz, tmp);
    await this.mustExec(`mkdir -p ${q(destDir)} && tar xzf ${tmp} --no-same-owner -C ${q(destDir)} && rm -f ${tmp}`);
  }

  async fork(name: string): Promise<Box> {
    return new ArchilBox(await this.sb.fork({ name }));
  }

  async stop(): Promise<void> {
    await this.sb.stop();
  }

  async delete(): Promise<void> {
    await this.sb.refresh().catch(() => {});
    if (this.sb.status === "running" || this.sb.status === "paused") await this.sb.stop().catch(() => {});
    await this.sb.delete();
  }

  private async mustExec(cmd: string): Promise<void> {
    const r = await this.sb.exec(cmd);
    if (r.exitCode !== 0) throw new Error(`"${cmd}" failed (${r.exitCode}): ${r.stderr}`);
  }
}

export interface ArchilFactoryOptions {
  apiKey: string;
  region: string;
  image: string;
}

export function archilFactory(opts: ArchilFactoryOptions): BoxFactory {
  const client = new Archil({ apiKey: opts.apiKey, region: opts.region });
  return {
    async create(name: string) {
      const sb = await client.sandboxes.create({
        name,
        baseImage: opts.image,
        // Small on purpose: Archil reserves vCPU x TTL from the monthly quota up front.
        vcpuCount: 1,
        memSizeMiB: 2048,
        maxTtlSeconds: 1200,
        onTimeout: "delete",
        labels: { app: "hypothesis-forker" },
      });
      return new ArchilBox(sb);
    },
  };
}
