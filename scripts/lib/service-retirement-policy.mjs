import path from 'node:path';

const FORMAT = 'bezbrowser.service-retirement.v1';
const fail = (code, message) => Object.assign(new Error(message), { code });
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const proof = { stopped: true, disabled: true, definitionAbsent: true };
const escapedLabel = label => label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

export function createRetirementPolicy({ managedMarker }) {
  return {
    parseOwnedJson(text) {
      try { return JSON.parse(text); }
      catch { throw fail('INVALID_MANAGED_JSON', 'An owned receipt or protected config is not valid JSON.'); }
    },
    directoryCreateError(error) { if (error.code !== 'EEXIST') throw error; },
    directory(stat, uid) {
      if (!stat.isDirectory || stat.isSymbolicLink || stat.uid !== uid || (stat.mode & 0o022))
        throw fail('OWNERSHIP_MISMATCH', 'Retirement paths must be real directories owned by this user and not writable by others.');
    },
    file(stat, uid) {
      if (!stat.isFile || stat.uid !== uid || (stat.mode & 0o077))
        throw fail('OWNERSHIP_MISMATCH', 'Retirement requires private regular files owned by this user.');
    },
    commandResult(result, program, args) {
      if (result.error || result.status !== 0)
        throw fail('SERVICE_COMMAND_FAILED', `${program} ${args[0] === '--user' ? args[1] : args[0]} did not complete successfully.`);
      return result.stdout || '';
    },
    processObservation(uid, commandLine) { return { uid, argv: commandLine.split('\0').filter(Boolean) }; },
    inspection(service) {
      return service.type === 'systemd' ? { kind: 'systemd', program: 'systemctl', args: ['--user', 'show', service.label,
        '--property=LoadState,ActiveState,MainPID,FragmentPath,DropInPaths,UnitFileState'] } :
        { kind: 'launchd', program: 'launchctl', args: ['print', service.target] };
    },
    systemdState(service, result) {
      const fields = Object.fromEntries(String(result.stdout || '').trim().split('\n').map(line => {
        const equals = line.indexOf('='); return [line.slice(0, equals), line.slice(equals + 1)];
      }));
      if (result.error || (result.status !== 0 && fields.LoadState !== 'not-found')
        || !['loaded', 'not-found'].includes(fields.LoadState)
        || !['active', 'inactive', 'failed'].includes(fields.ActiveState) || !/^\d+$/u.test(fields.MainPID || '')
        || fields.DropInPaths !== '' || typeof fields.UnitFileState !== 'string')
        throw fail('SERVICE_STATE_UNCONFIRMED', 'The exact systemd unit state could not be established.');
      const loaded = fields.LoadState === 'loaded';
      if ((loaded && fields.FragmentPath !== service.file) || (!loaded && fields.FragmentPath))
        throw fail('SERVICE_IDENTITY_MISMATCH', 'The loaded systemd fragment differs from the owned service definition.');
      const pid = Number(fields.MainPID);
      if ((fields.ActiveState === 'active') !== (pid > 0) || (!loaded && pid !== 0))
        throw fail('SERVICE_STATE_UNCONFIRMED', 'The daemon process and service state disagree.');
      return { processIds: pid ? [pid] : [], state: { loaded, active: pid > 0,
        disabled: !loaded || fields.UnitFileState === 'disabled', unitFileState: fields.UnitFileState } };
    },
    process(observed, uid, argv) {
      if (observed.uid !== uid || !same(observed.argv, argv))
        throw fail('SERVICE_IDENTITY_MISMATCH', 'The running unit is not the exact owned daemon command.');
    },
    launchdState(service, result) {
      const label = escapedLabel(service.label);
      const absent = !result.error && result.status !== 0
        && new RegExp(`could not find service ["']?${label}["']?(?:\\s|$)`, 'iu').test(String(result.stderr || ''));
      if (result.error || (result.status !== 0 && !absent))
        throw fail('SERVICE_STATE_UNCONFIRMED', 'The exact launchd label state could not be established.');
      if (!absent) {
        const text = String(result.stdout || '');
        const file = /^\s*path = (.+)$/mu.exec(text)?.[1];
        const program = /^\s*program = (.+)$/mu.exec(text)?.[1];
        const block = /^\s*arguments = \{\n([\s\S]*?)^\s*\}/mu.exec(text)?.[1];
        const argv = block?.split('\n').map(line => line.trim()).filter(Boolean);
        if (file !== service.file || program !== service.argv[0] || !same(argv, service.argv))
          throw fail('SERVICE_IDENTITY_MISMATCH', 'The loaded launchd label is not the exact owned daemon command.');
      }
      return { loaded: !absent, active: !absent && /^\s*state = running\s*$/mu.test(String(result.stdout || '')) };
    },
    launchdDisabled(service, state, text) {
      if (!/disabled services\s*=\s*\{/u.test(text))
        throw fail('SERVICE_STATE_UNCONFIRMED', 'launchd did not return its persistent disabled-service state.');
      return { ...state, disabled: new RegExp(`["']?${escapedLabel(service.label)}["']?\\s*=>\\s*true(?:\\s|$)`, 'u').test(text) };
    },
    compact(journal, receiptPath, replay = false) {
      return { retired: true, format: FORMAT, status: journal.status, phase: journal.phase,
        requestId: journal.requestId, prefix: journal.prefix, expectedCurrent: journal.expectedCurrent,
        service: journal.service, beforeImage: journal.beforeImage, receiptPath, proof: journal.proof,
        ...(replay ? { idempotentReplay: true } : {}) };
    },
    expectedCurrent(expectedCurrent) {
      if (typeof expectedCurrent !== 'string' || expectedCurrent === 'none' || !path.isAbsolute(expectedCurrent))
        throw fail('EXPECTED_CURRENT_REQUIRED', 'Retire requires the exact absolute old release path in --expected-current.');
    },
    arguments({ prefix, release, requestId }) {
      if (path.dirname(release) !== path.join(prefix, 'releases')
        || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u.test(requestId || ''))
        throw fail('INVALID_RETIREMENT', 'Use a direct managed release path and a stable --request-id.');
    },
    lockCreationError(error) {
      if (error.code === 'EEXIST') throw fail('INSTALLATION_BUSY', 'An activation or retirement owns the installation lock.');
      throw error;
    },
    ownerRecord({ requestId, lockToken, pid, hostname, now }) {
      return { action: 'retire', requestId, lockToken, pid, hostname, createdAt: now };
    },
    lockOwner(owner, lockToken) {
      if (owner.lockToken !== lockToken) throw fail('INSTALLATION_LOCK_CHANGED', 'The installation lock owner changed.');
    },
    currentRelease(actualRelease, expectedRelease) {
      if (actualRelease !== expectedRelease)
        throw fail('CURRENT_RELEASE_CHANGED', 'Current release differs from --expected-current; no newer release may be retired.');
    },
    current(actualRelease, currentLinkUid, expectedRelease, uid) {
      if (actualRelease !== expectedRelease || currentLinkUid !== uid)
        throw fail('CURRENT_RELEASE_CHANGED', 'Current release differs from --expected-current; no newer release may be retired.');
    },
    installation(receipt, prefix, release) {
      if (receipt.managedBy !== managedMarker || receipt.format !== 1 || receipt.prefix !== prefix || receipt.release !== release
        || path.join(prefix, 'releases', receipt.releaseId || '') !== release
        || !path.isAbsolute(receipt.configPath || '') || !path.isAbsolute(receipt.nodePath || ''))
        throw fail('RECEIPT_IDENTITY_MISMATCH', 'The owned install receipt does not match this exact managed release.');
    },
    config(config, receipt) {
      if (config.version !== 1 || config.stateDir !== receipt.stateDir || !path.isAbsolute(config.stateDir || '')
        || !/^[0-9a-f]{64}$/iu.test(config.deviceKey || '') || !/^[0-9a-f]{64}$/iu.test(config.bearerToken || ''))
        throw fail('CONFIG_IDENTITY_MISMATCH', 'The protected config does not match the owned installation.');
    },
    serviceRequests(receipt, requested) {
      return { requested: requested || receipt.service || 'auto', recorded: receipt.service || 'auto' };
    },
    service(service, recorded) {
      if (!['systemd', 'launchd'].includes(service.type) || service.type !== recorded.type || !path.isAbsolute(service.file || ''))
        throw fail('SERVICE_IDENTITY_MISMATCH', 'Retire requires the service type recorded by the old managed installation.');
    },
    attemptPlan(directoryExists) { return { kind: directoryExists ? 'replay' : 'prepare' }; },
    priorReceipt({ text, error }) {
      if (error) return undefined;
      try { return JSON.parse(text); } catch { return undefined; }
    },
    replayIdentity(prior, { directory, prefix, release, requestId, service }) {
      if (prior?.format !== FORMAT || prior.managedBy !== managedMarker || prior.status !== 'completed' || prior.phase !== 'retired'
        || !same(prior.proof, proof) || prior.beforeImage !== directory || prior.prefix !== prefix
        || prior.expectedCurrent !== release || prior.requestId !== requestId || prior.service?.label !== service.label
        || prior.service?.type !== service.type || prior.service?.file !== service.file)
        throw fail('RETIREMENT_RECONCILIATION_REQUIRED', 'An earlier retirement needs receipt/state reconciliation; it was not repeated.');
    },
    definitionAbsent(exists, replay) {
      if (exists) throw replay ?
        fail('RETIREMENT_RECONCILIATION_REQUIRED', 'An earlier retirement needs receipt/state reconciliation; it was not repeated.') :
        fail('RETIREMENT_UNCONFIRMED', 'The final retired state is unconfirmed; inspect the durable receipt.');
    },
    beforeImage(actual, expected) {
      if (actual !== expected)
        throw fail('RETIREMENT_RECONCILIATION_REQUIRED', 'The retired installation inputs changed; no action was repeated.');
    },
    replayState(state) {
      if (state.loaded || state.active || !state.disabled)
        throw fail('RETIREMENT_RECONCILIATION_REQUIRED', 'The retired service state has changed; no action was repeated.');
    },
    definition(actual, expected) {
      if (actual !== expected)
        throw fail('SERVICE_IDENTITY_MISMATCH', 'A foreign or changed service definition uses this label; it was preserved.');
    },
    prepared({ requestId, prefix, release, directory, service, before, uid, modes, currentLink, now }) {
      return { format: FORMAT, managedBy: managedMarker, requestId, prefix, expectedCurrent: release,
        status: 'running', phase: 'prepared', createdAt: now, beforeImage: directory, currentLink,
        service: { type: service.type, label: service.label, file: service.file, ...(service.target ? { target: service.target } : {}) },
        before: { ...before, uid, fileModes: { service: modes.service & 0o777, install: modes.install & 0o777, config: modes.config & 0o777 } } };
    },
    snapshots(installed, config, definition, withDefinition) { return [installed, config, ...(withDefinition ? [definition] : [])]; },
    unchanged(actual, expected) {
      if (!same(actual, expected))
        throw fail('RETIREMENT_INPUT_CHANGED', 'An owned retirement input changed; further actions were stopped.');
    },
    phase(journal, phase) { return { ...journal, phase }; },
    stopPlan(service, before) {
      if (!before.loaded) return { kind: 'none' };
      return service.type === 'launchd' ? { kind: 'launchd', target: service.target } :
        { kind: 'command', program: 'systemctl', args: ['--user', 'stop', service.label] };
    },
    stopFailure(error) {
      return fail(error.code || 'SERVICE_COMMAND_FAILED', 'The owned launchd teardown did not complete successfully.');
    },
    stopped(service, state) {
      if (state.active || (service.type === 'launchd' && state.loaded))
        throw fail('SERVICE_STOP_UNCONFIRMED', 'The old daemon is not confirmed stopped; its definition was preserved.');
    },
    disableCommand(service) {
      return service.type === 'launchd' ? { program: 'launchctl', args: ['disable', service.target] } :
        { program: 'systemctl', args: ['--user', 'disable', service.label] };
    },
    disabled(state) {
      if (state.active || !state.disabled)
        throw fail('SERVICE_DISABLE_UNCONFIRMED', 'Persistent disablement was not confirmed; the definition was preserved.');
    },
    reloadCommands(service) {
      return service.type === 'systemd' ? [{ program: 'systemctl', args: ['--user', 'daemon-reload'] }] : [];
    },
    finalState(state) {
      if (state.loaded || state.active || !state.disabled)
        throw fail('RETIREMENT_UNCONFIRMED', 'The final retired state is unconfirmed; inspect the durable receipt.');
    },
    completed(journal, now) { return { ...journal, status: 'completed', phase: 'retired', finishedAt: now, proof: { ...proof } }; },
    failure(journal, { effectStarted, errorCode, receiptPath }) {
      return { journal: journal ? { ...journal, status: effectStarted ? 'unknown' : 'failed',
        error: { code: errorCode || 'RETIREMENT_FAILED', actionMayHaveOccurred: effectStarted } } : undefined,
      errorMetadata: { ...(receiptPath ? { receiptPath } : {}), ...(effectStarted ? { outcomeUnknown: true } : {}) } };
    },
    receiptWriteError(error) { return { receiptWriteErrorCode: error.code || 'RECEIPT_WRITE_FAILED' }; },
    ownsLock(owner, token) { return owner?.lockToken === token; },
  };
}
