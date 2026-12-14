/** Where the repo under test lives inside every box. */
export const REPO_DIR = "/work/repo";

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  /** Absolute path inside the box. Defaults to REPO_DIR. */
  cwd?: string;
  timeoutSeconds?: number;
}

/** One isolated machine (an Archil sandbox, or a local temp dir). Paths are absolute box paths. */
export interface Box {
  readonly id: string;
  exec(cmd: string, opts?: ExecOptions): Promise<ExecResult>;
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  /** Extract a gzipped tarball into destDir (created if missing). */
  uploadTar(tarGz: Uint8Array, destDir: string): Promise<void>;
  /** Copy-on-write fork of this box's current state. */
  fork(name: string): Promise<Box>;
  stop(): Promise<void>;
  delete(): Promise<void>;
}

export interface BoxFactory {
  create(name: string): Promise<Box>;
}
