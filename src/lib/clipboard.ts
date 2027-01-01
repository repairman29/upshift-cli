import { spawn } from "child_process";

export type ClipboardCandidate = {
  command: string;
  args: string[];
};

/**
 * Ordered clipboard tool candidates for the current platform:
 * - macOS: `pbcopy`
 * - Windows: `clip.exe`
 * - Linux/Unix: Wayland `wl-copy` first when `WAYLAND_DISPLAY` is set, with fallback to X11
 *   `xclip -selection clipboard` and `xsel --clipboard --input`.
 */
export function getClipboardCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): ClipboardCandidate[] {
  if (platform === "darwin") {
    return [{ command: "pbcopy", args: [] }];
  }
  if (platform === "win32") {
    return [{ command: "clip.exe", args: [] }];
  }
  const wayland: ClipboardCandidate = { command: "wl-copy", args: [] };
  const xclip: ClipboardCandidate = { command: "xclip", args: ["-selection", "clipboard"] };
  const xsel: ClipboardCandidate = { command: "xsel", args: ["--clipboard", "--input"] };
  return env.WAYLAND_DISPLAY ? [wayland, xclip, xsel] : [xclip, xsel, wayland];
}

function tryClipboardTool(candidate: ClipboardCandidate, text: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(candidate.command, candidate.args, {
      stdio: ["pipe", "ignore", "ignore"],
      shell: false,
    });
    child.on("error", reject);
    // The tool may exit before reading everything (EPIPE); its exit code decides the outcome.
    child.stdin.on("error", () => {});
    child.on("close", (code) =>
      code === 0 ? resolve() : reject(new Error(`${candidate.command} exited with ${code}`))
    );
    child.stdin.end(text);
  });
}

/**
 * Copy text to the system clipboard via stdin (`shell: false`).
 * Tries each platform candidate in order and rejects only if all fail.
 */
export async function copyToClipboard(
  text: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const candidates = getClipboardCandidates(platform, env);
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      await tryClipboardTool(candidate, text);
      return;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(`Could not copy to clipboard (${errors.join("; ")})`);
}
