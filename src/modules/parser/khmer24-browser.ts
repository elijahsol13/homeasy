import fs from 'node:fs';
import path from 'node:path';
import { launchCamoufox, type CamoufoxBrowser } from './camoufox-server';

export function launchKhmer24Camoufox(options: { headless: boolean; devicePath: string }): Promise<CamoufoxBrowser> {
  if (!fs.existsSync(options.devicePath)) throw new Error(`Khmer24 pinned device is missing: ${options.devicePath}`);
  const pythonPath = process.env.K24_CAMOUFOX_PYTHON ?? path.join(process.cwd(), 'data', 'k24_runtime', 'python');
  if (!fs.existsSync(pythonPath)) throw new Error(`Khmer24 isolated Camoufox runtime is missing: ${pythonPath}`);
  return launchCamoufox({ ...options, pythonPath });
}

/** Public SSR works anonymously. Only opt in after an attended Khmer24 login. */
export function khmer24StorageState(sessionPath: string, fileExists: (filePath: string) => boolean = fs.existsSync): string | undefined {
  if (process.env.K24_USE_SESSION !== 'true') return undefined;
  if (!fileExists(sessionPath)) throw new Error('Khmer24 authenticated session requested but missing; run npm run k24:login');
  return sessionPath;
}
