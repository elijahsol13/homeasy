import { EventEmitter } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { firefox } from 'playwright';
import { launchCamoufox } from '../src/modules/parser/camoufox-server';

jest.mock('node:child_process', () => ({ spawn: jest.fn(), execFileSync: jest.fn() }));
jest.mock('playwright', () => ({ firefox: { connect: jest.fn() } }));

function child() {
  const proc = Object.assign(new EventEmitter(), {
    pid: 123, stdout: Object.assign(new EventEmitter(), { resume: jest.fn() }), exitCode: null, signalCode: null as string | null,
    kill: jest.fn((signal: string) => {
      proc.signalCode = signal;
      proc.emit('exit', null, signal);
      return true;
    }),
  });
  jest.mocked(spawn).mockReturnValue(proc as never);
  return proc;
}

describe('Camoufox launcher lifecycle', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.mocked(spawn).mockClear();
    jest.spyOn(os, 'platform').mockReturnValue('linux');
    jest.spyOn(fs, 'existsSync').mockReturnValue(true);
    jest.mocked(firefox.connect).mockReset();
  });
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('terminates a child that never announces an endpoint', async () => {
    const proc = child();
    const pending = expect(launchCamoufox()).rejects.toThrow('no ws endpoint');
    await jest.advanceTimersByTimeAsync(150_000);
    await pending;
    expect(proc.kill).toHaveBeenCalled();
  });

  it('cancels a launch during a hung connection and stops its child', async () => {
    const proc = child();
    const controller = new AbortController();
    jest.mocked(firefox.connect).mockImplementation(() => new Promise(() => {}));
    const pending = expect(launchCamoufox({ signal: controller.signal })).rejects.toThrow('launch cancelled');
    proc.stdout.emit('data', 'ws://127.0.0.1:12345/endpoint\n');
    await jest.advanceTimersByTimeAsync(0);
    expect(firefox.connect).toHaveBeenCalled();
    controller.abort();
    await pending;
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('terminates the child after a failed connection', async () => {
    const proc = child();
    jest.mocked(firefox.connect).mockRejectedValue(new Error('connection refused ws://127.0.0.1:12345/endpoint'));
    const pending = expect(launchCamoufox()).rejects.toThrow('connection refused [redacted]');
    proc.stdout.emit('data', 'ws://127.0.0.1:12345/endpoint\n');
    await jest.advanceTimersByTimeAsync(30_000);
    await pending;
    expect(proc.kill).toHaveBeenCalled();
  });

  it('closes a connection that resolves after launch cancellation', async () => {
    const proc = child();
    const controller = new AbortController();
    const close = jest.fn(async () => {});
    let finish!: () => void;
    jest.mocked(firefox.connect).mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ close } as never);
    }));
    const pending = expect(launchCamoufox({ signal: controller.signal })).rejects.toThrow('launch cancelled');
    proc.stdout.emit('data', 'ws://127.0.0.1:12345/endpoint\n');
    await jest.advanceTimersByTimeAsync(0);
    controller.abort();
    await pending;
    finish();
    await jest.advanceTimersByTimeAsync(0);
    expect(close).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('terminates the dedicated Mac process group even after the launcher exits', async () => {
    const proc = child();
    jest.spyOn(os, 'platform').mockReturnValue('darwin');
    const live = new Set([123, 456]);
    const snapshot = () => [
      ...(live.has(123) ? [...(proc.exitCode === null ? ['123 1 123 Fri Dec 4 20:00:00 2026'] : []), `124 ${proc.exitCode === null ? 123 : 1} 123 Fri Dec 4 20:00:01 2026`] : []),
      ...(live.has(456) ? [`456 ${proc.exitCode === null ? 124 : 1} 456 Fri Dec 4 20:00:02 2026`] : []),
      '789 1 789 Fri Dec 4 20:00:03 2026',
    ].join('\n');
    jest.mocked(execFileSync).mockImplementation(snapshot as never);
    const killGroup = jest.spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (!live.has(-_pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      if (signal === 'SIGTERM') live.delete(-_pid);
      return true;
    });
    jest.mocked(firefox.connect).mockResolvedValue({ close: async () => {} } as never);
    const pending = launchCamoufox({ manageProcessTree: true });
    proc.stdout.emit('data', 'ws://127.0.0.1:12345/endpoint\n');
    const handle = await pending;
    proc.exitCode = 0 as never;
    const closing = handle.close();
    await jest.advanceTimersByTimeAsync(30_000);
    await closing;
    expect(spawn).toHaveBeenCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ detached: true }));
    expect(killGroup).toHaveBeenCalledWith(-123, 'SIGTERM');
    expect(killGroup).toHaveBeenCalledWith(-456, 'SIGTERM');
    expect(killGroup.mock.calls.every(([pid]) => pid === -123 || pid === -456)).toBe(true);
  });

  it('does not signal a process group whose leader has been replaced', async () => {
    const proc = child();
    jest.spyOn(os, 'platform').mockReturnValue('darwin');
    jest.mocked(execFileSync).mockImplementation(() => (proc.exitCode === null
      ? '123 1 123 Fri Dec 4 20:00:00 2026\n456 123 456 Fri Dec 4 20:00:01 2026'
      : '456 1 456 Fri Dec 4 20:01:01 2026') as never);
    const killGroup = jest.spyOn(process, 'kill').mockImplementation(() => true);
    jest.mocked(firefox.connect).mockResolvedValue({ close: async () => {} } as never);
    const pending = launchCamoufox({ manageProcessTree: true });
    proc.stdout.emit('data', 'ws://127.0.0.1:12345/endpoint\n');
    const handle = await pending;
    proc.exitCode = 0 as never;
    await handle.close();
    expect(killGroup).not.toHaveBeenCalled();
  });

  it('bounds a hung browser close and makes repeated shutdown idempotent', async () => {
    const proc = child();
    const close = jest.fn(() => new Promise<void>(() => {}));
    jest.mocked(firefox.connect).mockResolvedValue({ close } as never);
    const pending = launchCamoufox();
    proc.stdout.emit('data', 'ws://127.0.0.1:12345/endpoint\n');
    const handle = await pending;
    expect(proc.stdout.resume).toHaveBeenCalled();
    const closing = Promise.all([handle.close(), handle.close()]);
    await jest.advanceTimersByTimeAsync(40_000);
    await closing;
    expect(proc.kill).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
