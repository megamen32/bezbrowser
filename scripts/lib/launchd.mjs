import { spawnSync } from 'node:child_process';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function failure(action, result) {
  if (result.error) return new Error(`launchctl ${action} failed: ${result.error.message}`);
  const details = String(result.stderr || result.stdout || '').trim().slice(0, 1000);
  return new Error(`launchctl ${action} exited ${result.status}${details ? `: ${details}` : ''}`);
}

function unconfirmed(target, error) {
  error.code ||= 'LAUNCHD_TEARDOWN_UNCONFIRMED';
  error.message += ` Teardown of ${target} is unconfirmed; the service may already be stopped. Confirm removal before bootstrapping it again.`;
  return error;
}

/** bootout accepts teardown before launchd necessarily removes the service label. */
export async function stopLaunchdService(target, {
  invoke = spawnSync, now = Date.now, sleep = pause,
  timeoutMs = 10_000, pollIntervalMs = 100,
} = {}) {
  const deadline = now() + timeoutMs;
  const bootout = invoke('launchctl', ['bootout', target], { encoding: 'utf8', timeout: timeoutMs });
  if (bootout.error) throw failure('bootout', bootout);
  const bootoutText = `${bootout.stderr || ''}\n${bootout.stdout || ''}`;
  if (bootout.status !== 0 && !/could not find service|no such process|not found|not loaded/iu.test(bootoutText)) {
    throw failure('bootout', bootout);
  }
  const label = target.slice(target.lastIndexOf('/') + 1);
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      const error = new Error(`launchctl did not confirm removal of ${target} within ${timeoutMs}ms after bootout.`);
      error.code = 'LAUNCHD_TEARDOWN_TIMEOUT';
      throw unconfirmed(target, error);
    }
    const result = invoke('launchctl', ['print', target], { encoding: 'utf8', timeout: Math.min(1000, remaining) });
    if (result.error) throw unconfirmed(target, failure('print', result));
    if (result.status !== 0) {
      const output = `${result.stderr || ''}\n${result.stdout || ''}`;
      // Permission errors and missing GUI domains are not proof of removal.
      if (/could not find service/iu.test(output) && output.includes(label)) return;
      throw unconfirmed(target, failure('print', result));
    }
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
  }
}
