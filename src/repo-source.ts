import { mkdtemp, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runLocal } from "./local-box.ts";

const NAME = /^[A-Za-z0-9_.-]+$/;

/** "github.com/owner/repo" style input → its parts, or null if it is not a plain GitHub repo URL. */
export function parseGithubUrl(input: string): { owner: string; repo: string } | null {
  const m = input.trim().match(/^(?:https:\/\/)?(?:www\.)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!m || !NAME.test(m[1]) || !NAME.test(m[2]) || [m[1], m[2]].some((x) => x === "." || x === "..")) return null;
  return { owner: m[1], repo: m[2] };
}

export interface ResolvedRepo {
  dir: string;
  /** Removes a temporary clone; undefined for a local folder. */
  cleanup?: () => Promise<void>;
}

async function gitClone(url: string, dest: string): Promise<void> {
  const r = await runLocal("git", ["clone", "--depth", "1", "--quiet", "--", url, dest], { timeoutSeconds: 300 });
  if (r.exitCode !== 0) throw new Error(`could not clone ${url}: ${(r.stderr || r.stdout).trim()}`);
}

/** A local folder is used as is; a GitHub URL is shallow-cloned into a new folder under workDir. */
export async function resolveRepo(
  input: string,
  opts: { workDir: string; clone?: (url: string, dest: string) => Promise<void> },
): Promise<ResolvedRepo> {
  const gh = parseGithubUrl(input);
  if (gh) {
    const parent = await mkdtemp(join(opts.workDir, "hf-clone-"));
    const dir = join(parent, gh.repo);
    const cleanup = () => rm(parent, { recursive: true, force: true });
    try {
      await (opts.clone ?? gitClone)(`https://github.com/${gh.owner}/${gh.repo}.git`, dir);
    } catch (e) {
      await cleanup();
      throw e;
    }
    return { dir, cleanup };
  }
  const dir = resolve(input.trim());
  const st = await stat(dir).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`${dir} is not a folder on this computer (give a local folder or a github.com URL)`);
  return { dir };
}
