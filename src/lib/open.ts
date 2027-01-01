import { spawn } from "child_process";

/**
 * Only http(s) URLs may be handed to the OS opener. The URL can come from a
 * remote API response, so reject `file:`, `javascript:`, custom protocol
 * handlers, and anything that could be parsed as a command-line flag.
 */
export function assertSafeBrowserUrl(url: string): string {
  if (typeof url !== "string" || url.length === 0 || url.length > 4096) {
    throw new Error("Refusing to open browser: invalid URL");
  }
  if (/^\s*-/.test(url) || /[\u0000-\u001f\u007f]/.test(url)) {
    throw new Error("Refusing to open browser: invalid URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Refusing to open browser: invalid URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Refusing to open browser: unsupported protocol ${parsed.protocol}`);
  }
  return parsed.toString();
}

export function buildOpenCommand(
  safeUrl: string,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[] } {
  if (platform === "darwin") {
    return { command: "open", args: [safeUrl] };
  }
  if (platform === "win32") {
    return { command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", safeUrl] };
  }
  return { command: "xdg-open", args: [safeUrl] };
}

export async function openUrl(url: string): Promise<void> {
  const safeUrl = assertSafeBrowserUrl(url);
  const { command, args } = buildOpenCommand(safeUrl);

  await new Promise<void>((resolve, reject) => {
    // No shell: the URL is passed as a single argv entry.
    const child = spawn(command, args, { stdio: "ignore", shell: false });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Failed to open browser (exit ${code})`));
      }
    });
  });
}
