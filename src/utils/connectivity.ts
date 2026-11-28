import os from 'os';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';

/**
 * Network helpers for phone <-> backend connectivity (USB via ADB reverse, Wi-Fi LAN, localhost).
 * Nothing here is hardcoded: LAN addresses are read from the machine, adb is searched on the PC.
 */

export interface LanAddress {
  name: string;
  address: string;
  url: string;
  kind: 'wifi' | 'ethernet' | 'virtual';
}

export interface UsbStatus {
  connected: boolean; // a phone is attached AND the reverse port forwarding is active
  adbFound: boolean;
  devices: { serial: string; state: string }[];
  message: string;
}

const VIRTUAL_RX = /vethernet|wsl|hyper-?v|virtualbox|vbox|vmware|docker|podman|tailscale|zerotier|loopback|bluetooth|npcap|tap-|tun\d|vpn|hamachi/i;
const WIFI_RX = /wi-?fi|wlan|wireless|\bwl[a-z0-9]+\b/i;

/** Every non-loopback IPv4 address of this PC, classified as Wi-Fi / Ethernet / virtual adapter. */
export function getLanAddresses(port: number | string): LanAddress[] {
  const out: LanAddress[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family !== 'IPv4' || i.internal || i.address.startsWith('169.254.')) continue;
      const kind: LanAddress['kind'] = VIRTUAL_RX.test(name) ? 'virtual' : WIFI_RX.test(name) ? 'wifi' : 'ethernet';
      out.push({ name, address: i.address, url: `http://${i.address}:${port}/api`, kind });
    }
  }
  // Real adapters first (Wi-Fi before Ethernet), virtual adapters last.
  const rank = { wifi: 0, ethernet: 1, virtual: 2 } as const;
  return out.sort((a, b) => rank[a.kind] - rank[b.kind]);
}

// ------------------------------------------------------------------ ADB

function adbCandidates(): string[] {
  const exe = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const list: string[] = [];
  if (process.env.ADB_PATH) list.push(process.env.ADB_PATH);
  for (const root of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')]) {
    if (root) list.push(path.join(root, 'platform-tools', exe));
  }
  list.push(exe); // on PATH
  return list;
}

let adbPath: string | null | undefined;
function run(file: string, args: string[], timeout = 5000): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

async function findAdb(): Promise<string | null> {
  if (adbPath !== undefined && adbPath !== null) return adbPath;
  for (const c of adbCandidates()) {
    if (path.isAbsolute(c) && !fs.existsSync(c)) continue;
    const r = await run(c, ['version'], 4000);
    if (r.ok && /Android Debug Bridge/i.test(r.out)) {
      adbPath = c;
      return c;
    }
  }
  adbPath = null;
  return null;
}

/**
 * Detects phones attached over USB and (re)applies `adb reverse tcp:PORT tcp:PORT` on each authorised device,
 * then verifies it. Safe to call repeatedly; failures never throw.
 */
export async function ensureUsbReverse(port: number | string): Promise<UsbStatus> {
  const adb = await findAdb();
  if (!adb) {
    return { connected: false, adbFound: false, devices: [], message: 'ADB not found (install Android platform-tools or set ADB_PATH)' };
  }
  const list = await run(adb, ['devices'], 6000);
  const devices = list.out
    .split(/\r?\n/)
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
    .filter((p) => p.length >= 2 && p[0] && !p[0].startsWith('*'))
    .map((p) => ({ serial: p[0], state: p[1] }));

  if (!devices.length) return { connected: false, adbFound: true, devices, message: 'No phone detected (plug in the USB cable and enable USB debugging)' };
  const ready = devices.filter((d) => d.state === 'device');
  if (!ready.length) {
    const st = devices[0].state;
    return {
      connected: false,
      adbFound: true,
      devices,
      message: st === 'unauthorized' ? 'Phone found but not authorised (tap "Allow USB debugging" on the phone)' : `Phone found but state is "${st}"`,
    };
  }

  let okCount = 0;
  for (const d of ready) {
    const spec = `tcp:${port}`;
    await run(adb, ['-s', d.serial, 'reverse', spec, spec], 6000);
    const check = await run(adb, ['-s', d.serial, 'reverse', '--list'], 6000);
    if (check.out.includes(spec)) okCount++;
  }
  return okCount
    ? { connected: true, adbFound: true, devices, message: `ADB reverse active on ${okCount} device(s)` }
    : { connected: false, adbFound: true, devices, message: 'Phone found but adb reverse failed' };
}

// ------------------------------------------------------------------ banner + watcher

const line = '====================================================';

export function printConnectionBanner(port: number | string, usb: UsbStatus) {
  const lan = getLanAddresses(port);
  const wifi = lan.filter((a) => a.kind !== 'virtual');
  const other = lan.filter((a) => a.kind === 'virtual');
  const p: string[] = [];
  p.push(line, `🚀 Geo-Workforce Backend API is running on port ${port}`, '', 'Available Connections:', '');
  p.push('🖥️  Local:', `   http://localhost:${port}/api`, '');
  p.push('🔌 USB (ADB Reverse):', `   http://127.0.0.1:${port}/api`, '');
  p.push('📶 Wi-Fi:');
  if (wifi.length) wifi.forEach((a) => p.push(`   ${a.url}   (${a.name})`));
  else p.push('   (no Wi-Fi / LAN network detected)');
  p.push('');
  if (other.length) {
    p.push('📶 Other Network:');
    other.forEach((a) => p.push(`   ${a.url}   (${a.name})`));
    p.push('');
  }
  p.push('❤️  Health Check:', `   http://localhost:${port}/api/health`, '');
  p.push(`USB Status: ${usb.connected ? 'Connected' : 'Not Connected'} - ${usb.message}`);
  p.push(`Wi-Fi Status: ${wifi.length ? 'Connected' : 'Not Connected'}`, line);
  console.log(p.join('\n'));
}

let lastUsb: UsbStatus = { connected: false, adbFound: false, devices: [], message: 'checking…' };
export const getUsbStatus = () => lastUsb;

/** Prints the banner once, then keeps USB forwarding alive: plugging the phone in later (or re-plugging) is picked up in seconds. */
export async function startConnectivityWatcher(port: number | string) {
  lastUsb = await ensureUsbReverse(port);
  printConnectionBanner(port, lastUsb);
  const timer = setInterval(async () => {
    const now = await ensureUsbReverse(port);
    if (now.connected !== lastUsb.connected || now.message !== lastUsb.message) {
      console.log(`🔌 USB Status: ${now.connected ? 'Connected' : 'Not Connected'} - ${now.message}`);
    }
    lastUsb = now;
  }, 8000);
  timer.unref();
}
