import { spawn } from "child_process";

/**
 * Copy text to the system clipboard (macOS `pbcopy`, elsewhere `xclip`). Rejects if the tool is
 * missing or fails.
 *
 * No shell: the text goes to the tool's stdin. It used to be interpolated into `echo "..." | xclip`,
 * where the shell ran every `backticked` string in a PR description as a command.
 */
export async function copyToClipboard(text: string): Promise<void> {
  const [command, args] = process.platform === "darwin" ? ["pbcopy", []] : ["xclip", ["-selection", "clipboard"]];
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"], shell: false });
    child.on("error", reject);
    // The tool may exit before reading everything (EPIPE); its exit code decides the outcome.
    child.stdin.on("error", () => {});
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`))));
    child.stdin.end(text);
  });
}
