'use strict';
// A plain Win32 window for the video player to draw into. Unlike an Electron
// window it has no Chromium drawing of its own (no see-through tricks, no
// compositor window on top), so mpv's picture shows on every PC. It's owned by
// the app window: always just above it, hidden with it, never in the taskbar.

let user32 = null;

function api() {
  if (user32) return user32;
  if (process.platform !== 'win32') throw new Error('Windows only');
  const koffi = require('koffi');
  const lib = koffi.load('user32.dll');
  const kernel = koffi.load('kernel32.dll');
  user32 = {
    CreateWindowExW: lib.func('intptr __stdcall CreateWindowExW(uint32 ex, str16 cls, str16 name, uint32 style, int x, int y, int w, int h, intptr parent, intptr menu, intptr inst, intptr param)'),
    SetWindowPos: lib.func('int __stdcall SetWindowPos(intptr hwnd, intptr after, int x, int y, int cx, int cy, uint32 flags)'),
    ShowWindow: lib.func('int __stdcall ShowWindow(intptr hwnd, int cmd)'),
    IsWindowVisible: lib.func('int __stdcall IsWindowVisible(intptr hwnd)'),
    IsWindow: lib.func('int __stdcall IsWindow(intptr hwnd)'),
    DestroyWindow: lib.func('int __stdcall DestroyWindow(intptr hwnd)'),
    GetModuleHandleW: kernel.func('intptr __stdcall GetModuleHandleW(intptr name)'),
  };
  return user32;
}

const WS_POPUP = 0x80000000;
const WS_CLIPCHILDREN = 0x02000000;
const WS_CLIPSIBLINGS = 0x04000000;
const SS_BLACKRECT = 0x4;
const WS_EX_TOOLWINDOW = 0x80; // not in the taskbar or Alt+Tab
const WS_EX_NOACTIVATE = 0x08000000; // clicking it doesn't take focus from the app
const SWP_NOZORDER = 0x4;
const SWP_NOACTIVATE = 0x10;
const SW_HIDE = 0;
const SW_SHOWNOACTIVATE = 4;

/** Does this PC have what's needed (Windows, and the helper library loads)? */
function supported() {
  try { api(); return true; } catch { return false; }
}

class NativeVideoWindow {
  /** owner: the app window's handle (from getNativeWindowHandle()). */
  constructor(ownerHandle) {
    const u = api();
    const owner = Number(ownerHandle.length >= 8 ? ownerHandle.readBigUInt64LE(0) : ownerHandle.readUInt32LE(0));
    this.hwnd = u.CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, 'STATIC', 'RetroConnect video',
      WS_POPUP | WS_CLIPCHILDREN | WS_CLIPSIBLINGS | SS_BLACKRECT, 0, 0, 320, 180, owner, 0, u.GetModuleHandleW(0), 0);
    if (!this.hwnd) throw new Error("Couldn't create the video window");
  }

  /** For mpv's --wid. */
  id() { return String(this.hwnd); }

  alive() { return Boolean(this.hwnd) && Boolean(api().IsWindow(this.hwnd)); }

  /** Physical screen pixels. */
  setBounds({ x, y, width, height }) {
    if (this.alive()) api().SetWindowPos(this.hwnd, 0, Math.round(x), Math.round(y), Math.max(1, Math.round(width)), Math.max(1, Math.round(height)), SWP_NOZORDER | SWP_NOACTIVATE);
  }

  isVisible() { return this.alive() && Boolean(api().IsWindowVisible(this.hwnd)); }

  show() { if (this.alive()) api().ShowWindow(this.hwnd, SW_SHOWNOACTIVATE); }

  hide() { if (this.alive()) api().ShowWindow(this.hwnd, SW_HIDE); }

  destroy() {
    if (this.alive()) api().DestroyWindow(this.hwnd);
    this.hwnd = 0;
  }
}

module.exports = { NativeVideoWindow, supported };
