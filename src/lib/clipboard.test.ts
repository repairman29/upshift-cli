import { describe, expect, it } from "vitest";
import { getClipboardCandidates } from "./clipboard.js";

describe("getClipboardCandidates", () => {
  it("selects pbcopy on macOS and clip.exe on Windows", () => {
    expect(getClipboardCandidates("darwin", {})).toEqual([{ command: "pbcopy", args: [] }]);
    expect(getClipboardCandidates("win32", {})).toEqual([{ command: "clip.exe", args: [] }]);
  });

  it("prefers wl-copy on Linux Wayland with X11 xclip/xsel fallbacks", () => {
    expect(getClipboardCandidates("linux", { WAYLAND_DISPLAY: "wayland-0" })).toEqual([
      { command: "wl-copy", args: [] },
      { command: "xclip", args: ["-selection", "clipboard"] },
      { command: "xsel", args: ["--clipboard", "--input"] },
    ]);
  });

  it("prefers xclip then xsel then wl-copy on Linux X11", () => {
    expect(getClipboardCandidates("linux", {})).toEqual([
      { command: "xclip", args: ["-selection", "clipboard"] },
      { command: "xsel", args: ["--clipboard", "--input"] },
      { command: "wl-copy", args: [] },
    ]);
  });
});
