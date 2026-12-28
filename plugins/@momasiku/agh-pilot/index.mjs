import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Desktop vision and control for AGH.
 *
 * `screen_view` captures the live Windows desktop to a PNG in the session
 * workspace and returns that file's path together with its exact pixel
 * geometry, so the calling model can open the frame with a file reader and
 * measure it. `desktop_control` drives the pointer, keyboard and windows in the
 * same physical pixel space, and `desktop_sequence` batches several actions
 * into one round trip.
 *
 * The Windows half lives in PowerShell helpers under `lib/scripts`: the sensor
 * (`desktop-probe.ps1`) and the effector (`desktop-action.ps1`), plus a warm
 * worker (`desktop-worker.ps1`) that keeps the Win32 bridge compiled. Each child
 * declares per-monitor DPI awareness before doing anything, which is what keeps
 * the reported geometry honest on scaled displays.
 */

/** Stable plugin identity. */
const name = 'pilot';

// The host validates tool parameters as TypeBox schemas, so the shapes below
// carry the TypeBox kind symbol rather than being plain JSON Schema.
const Kind = Symbol.for('TypeBox.Kind');
const Optional = Symbol.for('TypeBox.Optional');
const optional = (schema) => ({ ...schema, [Optional]: 'Optional' });
const string = (extra = {}) => ({ [Kind]: 'String', type: 'string', ...extra });
const integer = (extra = {}) => ({ [Kind]: 'Integer', type: 'integer', ...extra });
const boolean = (extra = {}) => ({ [Kind]: 'Boolean', type: 'boolean', ...extra });
const array = (items, extra = {}) => ({ [Kind]: 'Array', type: 'array', items, ...extra });
const enumeration = (...values) => ({
	[Kind]: 'Union',
	anyOf: values.map((value) => ({ [Kind]: 'Literal', type: 'string', const: value }))
});
const object = (properties, required = []) => ({
	[Kind]: 'Object',
	type: 'object',
	additionalProperties: false,
	properties,
	...(required.length > 0 ? { required } : {})
});

/** Defaults for every setting; a host may override any of them per plugin row. */
const DEFAULTS = Object.freeze({
	captureRetention: 30,
	timeoutMs: 20000,
	settleMs: 750,
	stepSettleMs: 120,
	maxSequenceSteps: 24,
	useWorker: true,
	rulers: true,
	alwaysSaveFile: true,
	takeover: true,
	takeoverLingerMs: 8000
});

/**
 * Merge host config over the defaults and reject impossible values.
 * @param config - the plugin row config, if the host supplied one.
 * @returns a complete configuration object.
 */
function resolveConfig(config) {
	const merged = { ...DEFAULTS };
	if (config !== null && typeof config === 'object') {
		for (const key of Object.keys(DEFAULTS)) {
			if (config[key] !== undefined && config[key] !== null) merged[key] = config[key];
		}
	}
	for (const key of ['captureRetention', 'timeoutMs', 'settleMs', 'stepSettleMs', 'maxSequenceSteps', 'takeoverLingerMs']) {
		const value = merged[key];
		if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
			throw new Error(`pilot: config ${key} must be a non-negative number`);
		}
	}
	for (const key of ['useWorker', 'rulers', 'alwaysSaveFile', 'takeover']) {
		if (typeof merged[key] !== 'boolean') throw new Error(`pilot: config ${key} must be a boolean`);
	}
	return merged;
}

/** Directory name for captured frames inside the session workspace. */
const CAPTURE_DIRNAME = '.agh-pilot';

/** Absolute path of this package, resolved from the module URL. */
function packageRoot() {
	return dirname(fileURLToPath(import.meta.url));
}

/** Path of the sensor script. */
function probeScript() {
	return join(packageRoot(), 'lib', 'scripts', 'desktop-probe.ps1');
}

/** Path of the effector script. */
function actionScript() {
	return join(packageRoot(), 'lib', 'scripts', 'desktop-action.ps1');
}

/** Path of the persistent worker (the warm path for actions and captures). */
function workerScript() {
	return join(packageRoot(), 'lib', 'scripts', 'desktop-worker.ps1');
}

/** Scratch directory for parameter files, cancel tokens and takeover state. */
function scratchDir() {
	const dir = process.env.AGH_PILOT_SCRATCH_DIR ?? join(tmpdir(), 'agh-pilot');
	mkdirSync(dir, { recursive: true });
	return dir;
}

let sequence = 0;

/** Unique-enough file stem for one invocation. */
function nextToken() {
	sequence += 1;
	return `${Date.now().toString(36)}-${process.pid.toString(36)}-${sequence.toString(36)}`;
}

/**
 * The desktop backend this build can actually drive.
 *
 * The helpers under `lib/scripts` reach the screen through Win32 inside a
 * PowerShell child, so a working backend needs three things at once: a Windows
 * session, a PowerShell executable, and the scripts that ship with the package.
 * Each is probed instead of assumed, so a host that cannot drive a desktop says
 * which requirement is missing rather than failing inside a spawn.
 *
 * @returns {{ ok: true, name: 'powershell', executable: string } | { ok: false, gap: string, probes: string[] }}
 */
function detectDesktopBackend() {
	const probes = [];
	probes.push(`platform=${process.platform}`);
	if (process.platform !== 'win32') {
		return {
			ok: false,
			gap: `the sensor and effector scripts drive Win32 through PowerShell, and a ${process.platform} host has no Win32 desktop API`,
			probes
		};
	}
	const executable = ['powershell.exe', 'pwsh.exe', 'pwsh'].find((candidate) => onPath(candidate));
	probes.push(`powershell=${executable ?? 'missing'}`);
	if (executable === undefined) {
		return { ok: false, gap: 'no PowerShell executable (powershell.exe, pwsh.exe, pwsh) is on PATH', probes };
	}
	for (const script of [probeScript(), actionScript()]) {
		probes.push(`${basename(script)}=${existsSync(script) ? 'present' : 'missing'}`);
		if (!existsSync(script)) {
			return { ok: false, gap: `the helper script ${basename(script)} is not installed with this package`, probes };
		}
	}
	return { ok: true, name: 'powershell', executable };
}

/** True when a file of that name is an executable on PATH. */
function onPath(bin) {
	const dirs = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir.length > 0);
	return dirs.some((dir) => {
		try {
			accessSync(join(dir, bin), constants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
}

/** The PowerShell executable used for every child, resolved once per call. */
function powerShellBin() {
	const backend = detectDesktopBackend();
	return backend.ok ? backend.executable : 'powershell.exe';
}

/** Throw the readable, actionable refusal for a host without a desktop backend. */
function assertDesktop() {
	const backend = detectDesktopBackend();
	if (backend.ok) return backend;
	throw new Error(
		`pilot: no usable desktop backend on this host (${backend.gap}; probed ${backend.probes.join(', ')}). ` +
			'The tools stay registered so a call fails with this reason instead of an unexplained spawn error; run them on a Windows desktop session with PowerShell available.'
	);
}

/**
 * Run one PowerShell helper to completion.
 *
 * Parameters travel through a UTF-8 file rather than the command line, so
 * non-ASCII window titles and paths survive regardless of the console code
 * page. When the caller aborts, the cancel token is stamped and the child is
 * killed, which makes an interrupted turn stop a gesture in flight.
 *
 * @param script - absolute path of the helper script.
 * @param params - parameter object serialized as JSON for the child.
 * @param signal - the tool execution signal.
 * @param timeoutMs - hard kill deadline in milliseconds.
 * @returns the parsed JSON result object.
 */
function runHelper(script, params, signal, timeoutMs, cancelPathOverride) {
	if (!existsSync(script)) throw new Error(`pilot: helper script is missing at ${script}`);
	const dir = scratchDir();
	const token = nextToken();
	const paramsPath = join(dir, `params-${token}.json`);
	const cancelPath = cancelPathOverride ?? join(dir, `cancel-${token}.txt`);
	writeFileSync(paramsPath, JSON.stringify({ ...params, cancelFile: cancelPath }), 'utf8');

	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(
			powerShellBin(),
			['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-ParamsPath', paramsPath],
			{ stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
		);
		let stdout = '';
		let stderr = '';
		let settled = false;
		let timer;

		const cleanup = () => {
			clearTimeout(timer);
			for (const file of [paramsPath, cancelPath]) {
				try {
					rmSync(file, { force: true });
				} catch {
					// A leftover scratch file is harmless.
				}
			}
		};

		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			cleanup();
			fn(value);
		};

		const abort = () => {
			try {
				writeFileSync(cancelPath, 'stop', 'utf8');
			} catch {
				// The kill below is the authoritative stop.
			}
			try {
				child.kill();
			} catch {
				// Already gone.
			}
			finish(rejectPromise, new Error('pilot: the action was cancelled before it completed'));
		};

		if (signal !== undefined) {
			if (signal.aborted) {
				finish(rejectPromise, new Error('pilot: the action was cancelled before it started'));
				return;
			}
			signal.addEventListener('abort', abort, { once: true });
		}

		timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				// Already gone.
			}
			finish(rejectPromise, new Error(`pilot: the helper did not finish within ${timeoutMs} ms`));
		}, timeoutMs);

		child.stdout.on('data', (chunk) => {
			stdout += chunk.toString('utf8');
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk.toString('utf8');
		});
		child.on('error', (error) => {
			finish(rejectPromise, new Error(`pilot: could not start PowerShell (${error.message})`));
		});
		child.on('close', (code) => {
			if (settled) return;
			signal?.removeEventListener('abort', abort);
			const payload = parseLastJson(stdout);
			if (payload === undefined) {
				const detail = stderr.trim().length > 0 ? stderr.trim() : `exit code ${code}`;
				finish(rejectPromise, new Error(`pilot: the helper produced no result (${detail})`));
				return;
			}
			if (payload.ok !== true) {
				finish(rejectPromise, new Error(String(payload.error ?? 'pilot: the helper reported a failure')));
				return;
			}
			finish(resolvePromise, payload);
		});
	});
}

/**
 * Read the last JSON object a helper printed. Helpers may emit assembly chatter
 * before their result, so the parse walks backwards line by line.
 * @param text - raw stdout.
 * @returns the parsed object, or undefined.
 */
function parseLastJson(text) {
	const lines = text.split(/\r?\n/u);
	for (let index = lines.length - 1; index >= 0; index -= 1) {
		const line = lines[index].trim();
		if (!line.startsWith('{') || !line.endsWith('}')) continue;
		try {
			return JSON.parse(line);
		} catch {
			// Keep looking further up.
		}
	}
	return undefined;
}

/**
 * One long-lived PowerShell process that keeps the Win32 bridge compiled.
 *
 * Starting a process and compiling that bridge costs ~0.9 s, which a batch of
 * five steps used to pay five times. The worker pays it once and then answers a
 * request in single-digit milliseconds.
 *
 * Requests are serialized (one in flight, ids echoed back) because a single
 * stdout stream cannot be demultiplexed any other way. A request that times out
 * kills the worker: an action whose fate is unknown must not be retried
 * silently, and the next request starts a fresh worker.
 */
class ActionWorker {
	constructor() {
		this.child = undefined;
		this.ready = false;
		this.failed = false;
		this.starting = undefined;
		this.waiters = [];
		this.queue = Promise.resolve();
		this.sequence = 0;
		this.buffer = '';
	}

	/** True while the worker is worth trying (it can still be started). */
	usable() {
		return !this.failed;
	}

	/**
	 * Start the process once and wait for its ready line.
	 * @param timeoutMs - how long the first start may take (the bridge compiles).
	 */
	async start(timeoutMs) {
		if (this.ready) return;
		if (this.failed) throw Object.assign(new Error('pilot: the action worker is unavailable'), { transport: true });
		if (this.starting !== undefined) return this.starting;
		this.starting = new Promise((resolvePromise, rejectPromise) => {
			const settle = (error) => {
				this.failed = true;
				this.starting = undefined;
				try {
					this.child?.kill();
				} catch {
					// Already gone.
				}
				rejectPromise(Object.assign(error, { transport: true }));
			};
			const timer = setTimeout(() => settle(new Error(`pilot: the action worker did not start within ${timeoutMs} ms`)), timeoutMs);
			let child;
			try {
				child = spawn(powerShellBin(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', workerScript()], {
					stdio: ['pipe', 'pipe', 'pipe'],
					windowsHide: true
				});
			} catch (error) {
				clearTimeout(timer);
				settle(new Error(`pilot: could not start the action worker (${error.message})`));
				return;
			}
			this.child = child;
			child.stdout.setEncoding('utf8');
			child.stdout.on('data', (chunk) => this.absorb(chunk));
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', () => {
				// Stray stderr is not fatal: the protocol lives on stdout.
			});
			child.on('error', (error) => {
				clearTimeout(timer);
				settle(new Error(`pilot: the action worker failed (${error.message})`));
			});
			child.on('close', () => {
				this.ready = false;
				this.child = undefined;
				const pending = this.waiters;
				this.waiters = [];
				for (const waiter of pending) {
					// The action may or may not have run: never retry it silently.
					waiter.reject(Object.assign(new Error('pilot: the action worker exited before answering'), { transport: false }));
				}
				this.failed = true;
			});
			this.readyResolve = () => {
				clearTimeout(timer);
				this.ready = true;
				resolvePromise();
			};
		});
		return this.starting;
	}

	/** Feed stdout through the line protocol. */
	absorb(chunk) {
		this.buffer += chunk;
		let index = this.buffer.indexOf('\n');
		while (index >= 0) {
			const line = this.buffer.slice(0, index).trim();
			this.buffer = this.buffer.slice(index + 1);
			if (line.length > 0) this.dispatch(line);
			index = this.buffer.indexOf('\n');
		}
	}

	/** Hand one response line to its waiter. */
	dispatch(line) {
		let payload;
		try {
			payload = JSON.parse(line);
		} catch {
			return; // Assembly chatter is not our business.
		}
		if (payload !== null && typeof payload === 'object' && payload.ready === true) {
			this.readyResolve?.();
			return;
		}
		const waiter = payload?.id === undefined
			? this.waiters.shift()
			: this.waiters.findIndex((entry) => entry.id === payload.id);
		const claim = typeof waiter === 'number' ? (waiter < 0 ? undefined : this.waiters.splice(waiter, 1)[0]) : waiter;
		if (claim === undefined) return;
		claim.settle(payload);
	}

	/**
	 * Run one request in the warm process.
	 * @param payload - the request (cancelFile included by the caller).
	 * @param options - signal and timeout.
	 * @returns the parsed result of a successful request.
	 */
	request(payload, options) {
		const run = async () => {
			const started = Date.now();
			await this.start(Math.max(options.timeoutMs, 30000));
			const id = `r${(this.sequence += 1)}`;
			const budget = Math.max(1000, options.timeoutMs - (Date.now() - started));
			return await this.exchange({ ...payload, id }, id, budget, options);
		};
		const result = this.queue.then(run, run);
		this.queue = result.then(() => undefined, () => undefined);
		return result;
	}

	/** Write one request and await its response. */
	exchange(payload, id, timeoutMs, options) {
		return new Promise((resolvePromise, rejectPromise) => {
			let settled = false;
			const finish = (fn, value) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				options.signal?.removeEventListener('abort', abort);
				const index = this.waiters.indexOf(waiter);
				if (index >= 0) this.waiters.splice(index, 1);
				fn(value);
			};
			const waiter = {
				id,
				settle: (value) => {
					if (value.ok === true) finish(resolvePromise, value);
					else finish(rejectPromise, Object.assign(new Error(String(value.error ?? 'pilot: the action failed')), { cancelled: value.cancelled === true }));
				},
				// The worker can die while this request is in flight; without this
				// the pending promise would never settle.
				reject: (error) => finish(rejectPromise, error)
			};
			const abort = () => {
				// The worker polls the cancel file between steps, so an interrupted
				// turn stops a gesture in flight.
				try {
					if (typeof payload.cancelFile === 'string') writeFileSync(payload.cancelFile, 'stop', 'utf8');
				} catch {
					// The kill below is the authoritative stop.
				}
			};
			const timer = setTimeout(() => {
				// Unknown fate: kill the worker so nothing keeps acting, and let the
				// caller see the failure rather than a silent retry.
				try {
					this.child?.kill();
				} catch {
					// Already gone.
				}
				finish(rejectPromise, Object.assign(new Error(`pilot: the action did not finish within ${timeoutMs} ms`), { transport: false }));
			}, timeoutMs);
			this.waiters.push(waiter);
			if (options.signal !== undefined) {
				if (options.signal.aborted) abort();
				else options.signal.addEventListener('abort', abort, { once: true });
			}
			try {
				this.child.stdin.write(`${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}\n`);
			} catch (error) {
				// Nothing reached the child, so a fallback cannot double-act.
				finish(rejectPromise, Object.assign(new Error(`pilot: could not reach the action worker (${error.message})`), { transport: true }));
			}
		});
	}

	/** Ask the worker to exit; a worker that ignores it is killed. */
	async stop() {
		const child = this.child;
		if (child === undefined) return;
		try {
			child.stdin.write(`${Buffer.from('{"quit":true}', 'utf8').toString('base64')}\n`);
		} catch {
			// Fall through to the kill.
		}
		await new Promise((resolvePromise) => {
			const timer = setTimeout(() => {
				try {
					child.kill();
				} catch {
					// Already gone.
				}
				resolvePromise();
			}, 1500);
			child.once('close', () => {
				clearTimeout(timer);
				resolvePromise();
			});
		});
		this.ready = false;
		this.child = undefined;
	}
}

/** The warm process, shared by every session in this host process. */
const actionWorker = new ActionWorker();

/**
 * Start the warm process in the background on first use; failures stay silent
 * because every action falls back to the one-shot script on its own.
 * @param config - resolved plugin configuration.
 */
function warmWorker(config) {
	if (config.useWorker === false) return;
	void actionWorker.start(30000).catch(() => undefined);
}

/**
 * Run one action: through the warm worker when it is available, otherwise
 * through the one-shot script, which is also the fallback when the worker
 * cannot start. A failure that happened *after* the request was delivered is
 * never retried — the action may already have taken effect.
 *
 * @param params - the action request.
 * @param config - resolved plugin configuration.
 * @param options - signal and timeout.
 * @returns the parsed result.
 */
async function runAction(params, config, options, cancelPathOverride) {
	const ownsRing = cancelPathOverride === undefined;
	const cancelPath = cancelPathOverride ?? join(scratchDir(), `cancel-${nextToken()}.txt`);
	const startedAt = Date.now();
	const takeDir = ownsRing ? beginTakeover(cancelPath, config) : null;
	try {
		if (config.useWorker === false || !actionWorker.usable()) {
			return await runHelper(actionScript(), params, options.signal, options.timeoutMs, cancelPath);
		}
		try {
			return await actionWorker.request({ ...params, cancelFile: cancelPath }, options);
		} catch (error) {
			if (error?.transport === true) {
				return await runHelper(actionScript(), params, options.signal, options.timeoutMs, cancelPath);
			}
			// An abort and an Esc both land here as "cancelled"; only one of them
			// was a person deciding, and the model should be told which.
			if (error?.cancelled === true && tookEsc(takeDir, startedAt)) {
				throw Object.assign(new Error('pilot: the person pressed Esc and cancelled this action'), { cancelled: true });
			}
			throw error;
		}
	} finally {
		endTakeover(takeDir, ownsRing ? cancelPath : undefined, config.takeoverLingerMs);
	}
}

/** The one overlay process, started the first time a takeover is worth showing. */
let overlayProcess = null;

/** Absolute path of the takeover overlay helper. */
function overlayScript() {
	return join(packageRoot(), 'lib', 'scripts', '_pilot-overlay.ps1');
}

/** Directory the overlay polls for its instructions. */
function takeoverDir() {
	const dir = join(scratchDir(), 'takeover');
	mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * Raise the takeover ring for one action and hand it the token to stamp.
 *
 * The ring is decoration plus one hotkey: it never writes the cursor and never
 * installs an input hook, because either would add exactly the input lag that
 * makes a person's own mouse feel broken while an agent drives. Esc writes the
 * same "stop" the host writes on abort, so the loop stops between two steps.
 *
 * @param cancelPath - the cancel token this action polls.
 * @param config - resolved plugin configuration.
 * @returns the directory to clear afterwards, or null when the ring is off.
 */
function beginTakeover(cancelPath, config) {
	if (config.takeover === false) return null;
	let dir;
	try {
		dir = takeoverDir();
		// A round is a run of actions, not one action. Every new action cancels
		// the pending hide, so the overlay stays up across the click-click-type
		// burst a task really is — and only the last action's idle seconds take
		// it down.
		if (lingerTimer !== null) {
			clearTimeout(lingerTimer);
			lingerTimer = null;
		}
		writeFileSync(join(dir, 'show.txt'), cancelPath, 'utf8');
	} catch {
		return null;
	}
	if (overlayProcess !== null && overlayProcess.exitCode === null) return dir;
	try {
		overlayProcess = spawn(
			powerShellBin(),
			['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', overlayScript(), '-StateDir', dir],
			{ stdio: 'ignore', windowsHide: true }
		);
		overlayProcess.on('exit', () => {
			overlayProcess = null;
		});
		overlayProcess.on('error', () => {
			overlayProcess = null;
		});
		overlayProcess.unref();
	} catch {
		overlayProcess = null;
	}
	return dir;
}

/** Default linger; a host may widen it with `takeoverLingerMs`. */
const TAKEOVER_LINGER_MS = 8000;
let lingerTimer = null;
let pendingCancels = [];
let lingeringShowFile = null;

// The linger timer is unref'd so it never holds a host open. A short-lived
// process can therefore exit before it fires, leaving show.txt behind; the
// overlay lives in its own process and keeps polling, so the ring stays up with
// nobody left to take it down. Remove it synchronously on the way out.
process.once('exit', () => {
	if (lingeringShowFile !== null) {
		try {
			rmSync(lingeringShowFile, { force: true });
		} catch {
			// Nothing left to clean.
		}
	}
	for (const stale of pendingCancels) {
		try {
			rmSync(stale, { force: true });
		} catch {
			// Nothing left to clean.
		}
	}
});

/**
 * Schedule the ring to go away. The hide is delayed on purpose: hiding at the
 * end of every action is what made the overlay strobe during a run of small
 * steps, and the cancel file has to outlive the action for the advertised Esc
 * to still mean something while the overlay is up.
 *
 * @param dir - takeover state directory, or null when the ring is off.
 * @param cancelPath - this action's cancel token, if any.
 * @param lingerMs - how long to keep the ring up after this action.
 */
function endTakeover(dir, cancelPath, lingerMs) {
	if (typeof cancelPath === 'string') pendingCancels.push(cancelPath);
	if (dir === null) return;
	if (lingerTimer !== null) clearTimeout(lingerTimer);
	const wait = Number.isFinite(lingerMs) && lingerMs > 0 ? lingerMs : TAKEOVER_LINGER_MS;
	lingeringShowFile = join(dir, 'show.txt');
	lingerTimer = setTimeout(() => {
		lingerTimer = null;
		lingeringShowFile = null;
		try {
			rmSync(join(dir, 'show.txt'), { force: true });
		} catch {
			// The next action rewrites it anyway.
		}
		for (const stale of pendingCancels) {
			try {
				rmSync(stale, { force: true });
			} catch {
				// A leftover cancel file is harmless: the token is unique.
			}
		}
		pendingCancels = [];
	}, wait);
	if (typeof lingerTimer.unref === 'function') lingerTimer.unref();
}

/** True when the person pressed Esc during this action. */
function tookEsc(dir, sinceMs) {
	if (dir === null) return false;
	try {
		return statSync(join(dir, 'esc.txt')).mtimeMs >= sinceMs;
	} catch {
		return false;
	}
}

/**
 * Keep the overlay out of one screenshot.
 *
 * The overlay lives in its own process, so hiding it is a request, not a call:
 * drop `mute.txt` in the state directory and wait for the overlay to answer
 * with `muted.txt`. Without that acknowledgement the frame can be grabbed while
 * the border is still fading out, which shows up as a half-bright edge.
 *
 * @returns an async function that puts the overlay back.
 */
const MUTE_WAIT_MS = 180;
const MUTE_POLL_MS = 8;

async function muteOverlayForCapture(config) {
	if (config.takeover === false) return async () => {};
	const dir = takeoverDir();
	const mute = join(dir, 'mute.txt');
	const muted = join(dir, 'muted.txt');
	try {
		if (!existsSync(join(dir, 'show.txt'))) return async () => {};
		writeFileSync(mute, '1', 'utf8');
		const deadline = Date.now() + MUTE_WAIT_MS;
		while (Date.now() < deadline) {
			if (existsSync(muted)) break;
			await new Promise((resolvePromise) => setTimeout(resolvePromise, MUTE_POLL_MS));
		}
	} catch {
		return async () => {};
	}
	return async () => {
		try {
			rmSync(mute, { force: true });
		} catch {
			// The overlay clears muted.txt itself.
		}
	};
}

/**
 * Run one capture: through the warm worker when it is available, otherwise
 * through the one-shot probe. A capture has no side effects, so any worker
 * failure is safe to retry through the fallback.
 *
 * @param params - the capture request.
 * @param config - resolved plugin configuration.
 * @param options - signal and timeout.
 * @returns the parsed result.
 */
async function runCapture(params, config, options) {
	// Every capture goes through here, so this is the one place the overlay has
	// to step aside.
	const restore = await muteOverlayForCapture(config);
	try {
		if (config.useWorker === false || !actionWorker.usable()) {
			return await runHelper(probeScript(), params, options.signal, options.timeoutMs);
		}
		try {
			return await actionWorker.request({ ...params, kind: 'capture' }, options);
		} catch (error) {
			if (error?.cancelled === true) throw error;
			return await runHelper(probeScript(), params, options.signal, options.timeoutMs);
		}
	} finally {
		await restore();
	}
}

/**
 * Resolve (and create) the capture directory for one session.
 * @param context - tool execution context.
 * @returns the absolute capture directory.
 */
function captureDir(context) {
	const base = typeof context?.session?.workspaceRoot === 'string' && context.session.workspaceRoot.length > 0
		? context.session.workspaceRoot
		: typeof context?.cwd === 'string' && context.cwd.length > 0
			? context.cwd
			: scratchDir();
	const dir = join(base, CAPTURE_DIRNAME);
	mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * Delete the oldest frames beyond the retention limit. A pruned frame is only
 * a file the caller already read or chose to ignore; pruning never touches the
 * geometry a result has already reported.
 * @param dir - capture directory.
 * @param retention - maximum frames to keep.
 */
function pruneCaptures(dir, retention) {
	if (!Number.isFinite(retention) || retention < 1) return;
	try {
		const entries = readdirSync(dir)
			.filter((entry) => entry.toLowerCase().endsWith('.png'))
			.map((entry) => {
				const full = join(dir, entry);
				try {
					return { full, mtime: statSync(full).mtimeMs };
				} catch {
					return undefined;
				}
			})
			.filter((entry) => entry !== undefined)
			.sort((left, right) => right.mtime - left.mtime);
		for (const entry of entries.slice(retention)) {
			try {
				rmSync(entry.full, { force: true });
			} catch {
				// A frame still open in a viewer stays until the next prune.
			}
		}
	} catch {
		// Pruning is housekeeping and never fails a capture.
	}
}

/** Capture parameters shared by every tool. */
function captureParams(args) {
	const params = { includeCursor: true };
	if (typeof args.screen === 'string' && args.screen.trim().length > 0) params.screen = args.screen.trim();
	if (typeof args.region === 'string' && args.region.trim().length > 0) params.region = args.region.trim();
	if (typeof args.window === 'string' && args.window.trim().length > 0) params.window = args.window.trim();
	// A handle survives what a title cannot: the window's own title changes as
	// the work happens, which is exactly when the frame is taken.
	if (typeof args.hwnd === 'string' && args.hwnd.trim().length > 0) params.hwnd = args.hwnd.trim();
	if (args.foreground === true) params.foreground = true;
	if (args.includeCursor === false) params.includeCursor = false;
	return params;
}

/**
 * Perform one capture and keep the frame as a PNG the caller can open, together
 * with the geometry that makes its pixels addressable.
 * @param context - tool execution context.
 * @param config - resolved plugin configuration.
 * @param args - the capture arguments.
 * @returns the structured capture outcome.
 */
async function capture(context, config, args) {
	const dir = captureDir(context);
	const file = join(dir, `screen-${nextToken()}.png`);
	const options = { signal: context?.signal, timeoutMs: config.timeoutMs };
	const probe = await runCapture({ ...captureParams(args), rulers: args.rulers ?? config.rulers, out: file }, config, options);
	pruneCaptures(dir, config.captureRetention);

	const result = {
		path: probe.path,
		kind: probe.kind,
		imageWidth: probe.imageWidth,
		imageHeight: probe.imageHeight,
		originX: probe.originX,
		originY: probe.originY,
		scale: probe.scale,
		screens: (probe.screens ?? []).map(screenEntryOf),
		cursor: probe.cursor,
		foregroundWindow: windowInfoOf(probe.foregroundWindow),
		...(probe.capturedAt === undefined ? {} : { capturedAt: probe.capturedAt })
	};

	// Frame deduplication, decided BEFORE anything is kept on disk: a picture the
	// session already has is not worth a second copy unless the caller insists.
	const hash = frameHashOf(probe.path);
	if (hash !== undefined) {
		result.frameHash = hash;
		const key = sessionKeyOf(context);
		const previous = lastFrameHashes.get(key);
		lastFrameHashes.set(key, hash);
		if (previous === hash && args.forceImage !== true) {
			result.unchanged = true;
			result.imageSkipped = 'identical to the previous frame of this session, so it was not saved again; pass forceImage: true to write a new file anyway';
			result.savedFile = false;
			try {
				rmSync(probe.path, { force: true });
			} catch {
				// The previous frame is still on disk; a leftover copy is harmless.
			}
			return result;
		}
	}

	// AGH tool results carry text, so the frame itself is delivered as the PNG on
	// disk: the envelope names the file, states its exact pixel size, and the
	// caller opens it with a file reader. `alwaysSaveFile: false` together with
	// `withImage: false` keeps the geometry report and removes the file, which is
	// what the source setting meant for a caller that only wants measurements.
	if (config.alwaysSaveFile === false && args.withImage === false) {
		try {
			rmSync(probe.path, { force: true });
		} catch {
			// The measurement is already reported; a file that outlives it is harmless.
		}
		result.savedFile = false;
		result.fileWithheld = true;
		return result;
	}
	try {
		result.bytes = statSync(probe.path).size;
	} catch {
		result.fileError = 'the sensor reported a frame path that could not be read back; the geometry above still describes the captured frame';
	}
	// The file itself is what the caller opens, so its real pixel size is read
	// back from the PNG header instead of being assumed equal to the capture.
	const stored = result.fileError === undefined ? pngSizeOf(probe.path) : undefined;
	if (stored !== undefined) result.image = stored;
	result.savedFile = result.fileError === undefined;
	return result;
}

/**
 * Read the pixel size out of a PNG's IHDR chunk.
 * @param file - path of the frame just written.
 * @returns the stored width and height, or undefined when the file is not a readable PNG.
 */
function pngSizeOf(file) {
	try {
		const head = readFileSync(file);
		if (head.byteLength < 24) return undefined;
		const signature = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
		if (!signature) return undefined;
		const width = head.readUInt32BE(16);
		const height = head.readUInt32BE(20);
		if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
		return { width, height };
	} catch {
		return undefined;
	}
}

/** Stable per-session key for frame deduplication. */
function sessionKeyOf(context) {
	const session = context?.session;
	return session?.id ?? session?.key ?? session?.sessionId ?? session?.workspaceRoot ?? '__global__';
}

/**
 * Copy the screen-inventory entry field by field, so the sensor's own
 * bookkeeping keys never reach the text envelope.
 * @param screen - one entry from the sensor's `screens` array.
 * @returns the projection.
 */
function screenEntryOf(screen) {
	return { device: screen.device, primary: screen.primary, bounds: screen.bounds };
}

/**
 * Copy a window entry field by field. Optional fields are spread in only when
 * they have a value, so no undefined property reaches the envelope.
 * @param window - a sensor window entry, or undefined.
 * @returns the projection, or undefined when there was no window.
 */
function windowInfoOf(window) {
	if (window === null || window === undefined) return undefined;
	return {
		handle: window.handle,
		title: window.title,
		...(window.class === undefined ? {} : { class: window.class }),
		process: window.process,
		pid: window.pid,
		bounds: window.bounds,
		...(window.visible === undefined ? {} : { visible: window.visible }),
		...(window.minimized === undefined ? {} : { minimized: window.minimized }),
		...(window.foreground === undefined ? {} : { foreground: window.foreground })
	};
}

/**
 * Drop absent-valued properties, recursively: `undefined` anywhere, and `null`
 * as an object property. A `null` array item is kept, because JSON itself uses
 * null for a hole and dropping it would renumber the array.
 * @param value - any JSON-shaped value.
 * @returns the same shape, with absent-valued object properties removed.
 */
function pruneAbsent(value) {
	if (Array.isArray(value)) return value.map((entry) => (entry === undefined ? null : pruneAbsent(entry)));
	if (value === null || typeof value !== 'object') return value;
	const pruned = {};
	for (const [key, entry] of Object.entries(value)) {
		if (entry === undefined || entry === null) continue;
		pruned[key] = pruneAbsent(entry);
	}
	return pruned;
}

/** Content hash of one saved frame: identifies a screen that did not change. */
function frameHashOf(file) {
	try {
		return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
	} catch {
		return undefined;
	}
}

/** Last frame hash per session, so an identical frame can be recognised. */
const lastFrameHashes = new Map();

/**
 * The pixel-space contract, restated next to every frame that was kept.
 *
 * The capture size is what the sensor reported; the delivered size is what the
 * PNG on disk really contains, read back from its header by capture(), so the
 * stored/delivered ratio is measured rather than assumed. What can shrink the
 * frame again is whoever reads the file: a viewer or a request pipeline may
 * rescale the PNG, and a reading taken from a shrunken copy passed through
 * unchanged clicks the wrong place.
 *
 * @param capture - a capture outcome, or a tool result carrying one under `capture`.
 * @returns the contract text for that frame.
 */
function coordinateContract(capture) {
	const value = capture?.capture ?? capture;
	const width = Number(value?.imageWidth);
	const height = Number(value?.imageHeight);
	const sizeKnown = Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;
	const frame = sizeKnown ? `${width}x${height}` : 'the captured frame';
	const scale = deliveredScale(value);
	const delivered = value?.image;
	const file = typeof value?.path === 'string' ? ` (${value.path})` : '';
	const stored = delivered === undefined
		? 'saved to disk'
		: scaleIsOne(scale)
			? `saved 1:1 at ${delivered.width}x${delivered.height}${file}`
			: `saved at ${delivered.width}x${delivered.height}${file}`;
	const lines = [
		`The frame was captured at ${frame} physical screen pixels and ${stored}; both halves of this device are per-monitor DPI aware, so PNG pixels are screen pixels only while those two sizes are equal.`
	];
	if (!scaleIsOne(scale)) {
		lines.push(axesAgree(scale)
			? `The PNG on disk holds the frame at ${printed((scale.x + scale.y) / 2)}x the capture size, so multiply readings taken from it by ${printed(1 / ((scale.x + scale.y) / 2))} before using them as screen pixels.`
			: `The PNG on disk holds the frame at ${printed(scale.x)}x horizontally and ${printed(scale.y)}x vertically of the capture, so multiply readings by ${printed(1 / scale.x)} and ${printed(1 / scale.y)} before using them as screen pixels.`);
	}
	lines.push(sizeKnown
		? `If the copy you are shown is not ${frame}, multiply every reading by ${width} / shown_width (and ${height} / shown_height) before passing it to desktop_control; if it is ${frame}, pass x and y unchanged. Ruler labels, when drawn, are already screen coordinates.`
		: 'If the copy you are shown is smaller than the capture, multiply every reading by capture_width / shown_width before passing it to desktop_control.');
	return lines.join(' ');
}

/**
 * How the PNG on disk relates to the captured frame.
 * @param value - the capture outcome.
 * @returns per-axis stored/captured ratios, or undefined when no file size was read back.
 */
function deliveredScale(value) {
	const delivered = value?.image;
	if (delivered === undefined || delivered === null) return undefined;
	const capturedWidth = Number(value.imageWidth);
	const capturedHeight = Number(value.imageHeight);
	const deliveredWidth = Number(delivered.width);
	const deliveredHeight = Number(delivered.height);
	if (!Number.isFinite(capturedWidth) || !Number.isFinite(capturedHeight) || capturedWidth <= 0 || capturedHeight <= 0) return undefined;
	if (!Number.isFinite(deliveredWidth) || !Number.isFinite(deliveredHeight) || deliveredWidth <= 0 || deliveredHeight <= 0) return undefined;
	const closeToOne = (ratio) => Math.abs(ratio - 1) < 0.002;
	const x = deliveredWidth / capturedWidth;
	const y = deliveredHeight / capturedHeight;
	return { x: closeToOne(x) ? 1 : x, y: closeToOne(y) ? 1 : y };
}

/** True when the stored frame is exactly the capture. */
function scaleIsOne(scale) {
	return scale === undefined || (scale.x === 1 && scale.y === 1);
}

const axesAgree = (scale) => Math.abs(scale.x - scale.y) <= 0.005 * Math.max(scale.x, scale.y);
const printed = (value) => Number(value.toFixed(4));

/**
 * Render one capture as the model-facing text envelope. The frame itself is the
 * PNG named by <file>; AGH tool results carry text, so the envelope states the
 * path and the pixel geometry the caller needs to read coordinates off it.
 */
function captureContent(value) {
	const screens = Array.isArray(value.screens) && value.screens.length > 0
		? value.screens.map((screen) => `${screen.primary ? 'primary ' : ''}${screen.device} ${screen.bounds}`).join('; ')
		: 'unknown';
	const cursor = value.cursor === null || value.cursor === undefined
		? 'unavailable'
		: `${value.cursor.x},${value.cursor.y}`;
	const foreground = value.foregroundWindow === null || value.foregroundWindow === undefined
		? 'none'
		: `"${value.foregroundWindow.title}" (${value.foregroundWindow.process}${value.foregroundWindow.class === undefined ? '' : `, class ${value.foregroundWindow.class}`}) at ${value.foregroundWindow.bounds}`;
	const delivered = value.image?.width !== undefined ? `${value.image.width}x${value.image.height}` : undefined;
	const captured = `${value.imageWidth}x${value.imageHeight}`;
	const sizeLine = delivered === undefined
		? `<image_size>${captured}</image_size>`
		: `<image_size delivered="${delivered}" captured="${captured}">${delivered}</image_size>`;
	const lines = [
		'<screen_capture>',
		`<kind>${value.kind}</kind>`,
		sizeLine,
		`<physical_origin>${value.originX},${value.originY}</physical_origin>`,
		`<scale>${value.scale}</scale>`,
		`<screens>${screens}</screens>`,
		`<cursor>${cursor}</cursor>`,
		`<foreground_window>${foreground}</foreground_window>`
	];
	if (value.savedFile === true) lines.push(`<file>${value.path}</file>`);
	if (value.savedFile === true) lines.push(`<file_bytes>${value.bytes ?? 'unknown'}</file_bytes>`);
	if (value.rulers === true) {
		lines.push('<rulers>ticks along the top and left edge, labelled with screen coordinates, so you can read a position without counting pixels</rulers>');
	}
	if (value.fileError !== undefined) lines.push(`<file_error>${value.fileError}</file_error>`);
	if (value.imageSkipped !== undefined) lines.push(`<image_skipped>${value.imageSkipped}</image_skipped>`);
	lines.push('</screen_capture>');
	if (value.savedFile === true) lines.push(coordinateContract(value));
	else if (value.unchanged === true) lines.push('Nothing changed since the last frame of this session, so the frame file you already have still applies — including its coordinates.');
	else if (value.fileWithheld === true) lines.push('The frame file was discarded at the caller request (alwaysSaveFile is off and withImage was false); only the measurements and window inventory above remain.');
	return [{ type: 'text', text: lines.join('\n') }];
}

/** Render one control outcome. */
function controlText(value) {
	const cursor = value.cursor === null || value.cursor === undefined ? 'unknown' : `${value.cursor.x},${value.cursor.y}`;
	const lines = [
		'<desktop_action>',
		`<action>${value.action}</action>`,
		`<cursor>${cursor}</cursor>`,
		`<foreground>${value.foregroundTitle ?? 'unknown'}${value.foregroundProcess === undefined || value.foregroundProcess === null ? '' : ` (${value.foregroundProcess})`}</foreground>`
	];
	if (Array.isArray(value.notes)) for (const note of value.notes) lines.push(`<note>${note}</note>`);
	if (typeof value.controlsWindow === 'string') lines.push(`<controls_window>${value.controlsWindow}</controls_window>`);
	if (typeof value.controlCount === 'number') lines.push(`<control_count>${value.controlCount}</control_count>`);
	// How much the meaningfulOnly filter looked at and threw away. Without these
	// an empty list is indistinguishable from a window that really has no controls.
	if (typeof value.controlTotal === 'number') lines.push(`<control_total>${value.controlTotal}</control_total>`);
	if (typeof value.filteredOut === 'number' && value.filteredOut > 0) lines.push(`<filtered_out>${value.filteredOut}</filtered_out>`);
	if (Array.isArray(value.controls) && value.controls.length > 0) {
		lines.push('<controls>');
		for (const control of value.controls) lines.push(String(control));
		lines.push('</controls>');
	}
	if (value.controlsTruncated === true) lines.push('<controls_truncated>true</controls_truncated>');
	if (Array.isArray(value.windows) && value.windows.length > 0) {
		lines.push('<windows>');
		for (const entry of value.windows) {
			const flags = [entry.foreground === true ? 'foreground' : '', entry.minimized === true ? 'minimized' : ''].filter(Boolean).join(',');
			lines.push(`${entry.handle ?? '?'} '${entry.title ?? ''}' (${entry.process ?? '?'}) @ ${entry.bounds ?? '?'}${flags === '' ? '' : ` [${flags}]`}`);
		}
		lines.push('</windows>');
	}
	if (typeof value.windowCount === 'number' && !Array.isArray(value.windows)) lines.push(`<window_count>${value.windowCount}</window_count>`);
	if (typeof value.capturePath === 'string') lines.push(`<capture_file>${value.capturePath}</capture_file>`);
	if (typeof value.captureError === 'string') lines.push(`<capture_error>${value.captureError}</capture_error>`);
	lines.push('</desktop_action>');
	if (value.capture !== null && value.capture !== undefined && value.capture.savedFile === true) lines.push(coordinateContract(value.capture));
	return lines.join('\n');
}

/** Render one batch outcome: a compact per-step ledger, then the end frame. */
function sequenceText(value) {
	const flags = `${value.risk}${value.confirmed === true ? ', confirmed' : ''}${value.planned === true ? ', dry run' : ''}`;
	const lines = [
		'<desktop_sequence>',
		`<risk>${flags}</risk>`,
		`<steps>${value.executed}/${value.stepCount} executed${value.failed > 0 ? `, ${value.failed} failed` : ''}</steps>`
	];
	for (const step of value.steps ?? []) {
		const risk = step.risk === undefined ? '' : ` risk="${step.risk}"`;
		const why = step.riskNote === undefined ? '' : ` risk_note="${step.riskNote}"`;
		lines.push(`<step n="${step.index}" action="${step.action}"${risk}${why} ok="${step.ok}" ms="${step.ms}">${step.note === undefined ? '' : step.note}</step>`);
	}
	if (value.foregroundTitle !== undefined) {
		lines.push(`<foreground>${value.foregroundTitle}${value.foregroundProcess === undefined || value.foregroundProcess === null ? '' : ` (${value.foregroundProcess})`}</foreground>`);
	}
	if (value.cursor !== undefined && value.cursor !== null) lines.push(`<cursor>${value.cursor.x},${value.cursor.y}</cursor>`);
	if (typeof value.capturePath === 'string') lines.push(`<capture_file>${value.capturePath}</capture_file>`);
	if (typeof value.frameHash === 'string') lines.push(`<frame_hash>${value.frameHash}${value.unchanged === true ? ' (unchanged)' : ''}</frame_hash>`);
	if (typeof value.imageSkipped === 'string') lines.push(`<image_skipped>${value.imageSkipped}</image_skipped>`);
	if (typeof value.captureError === 'string') lines.push(`<capture_error>${value.captureError}</capture_error>`);
	for (const note of value.notes ?? []) lines.push(`<note>${note}</note>`);
	lines.push('</desktop_sequence>');
	if (value.capture !== undefined && value.capture !== null && value.capture.savedFile === true) lines.push(coordinateContract(value.capture));
	return [{ type: 'text', text: lines.join('\n') }];
}

/** Actions a sequence step may name. `wait` is served in this process. */
const SEQUENCE_ACTIONS = ['click', 'doubleClick', 'rightClick', 'middleClick', 'move', 'drag', 'scroll', 'type', 'key', 'focus', 'wait'];
/** Actions whose x/y are mandatory. */
const POINTER_ACTIONS = new Set(['click', 'doubleClick', 'rightClick', 'middleClick', 'move', 'scroll']);
/** The risk ladder the batch gate enforces. */
const RISKS = ['low', 'medium', 'high'];
const RISK_ORDER = { low: 0, medium: 1, high: 2 };
/** Step fields forwarded verbatim to the action helper. */
const STEP_FIELDS = ['x', 'y', 'toX', 'toY', 'amount', 'text', 'key', 'title', 'hwnd', 'button', 'tolerant', 'target', 'includeValues', 'meaningfulOnly'];

/**
 * Validate and normalize one batch of steps. A step is a desktop_control action
 * without its own screenshot, plus optional per-step `settleMs`, `risk` and
 * `riskNote`; the `wait` action takes `ms` instead.
 *
 * This runs before anything touches the desktop, so a malformed batch costs one
 * round trip instead of half a gesture.
 *
 * @param args - the tool arguments.
 * @param config - resolved plugin configuration (for the step cap).
 * @returns the normalized steps.
 */
function normalizeSequence(args, config) {
	const raw = Array.isArray(args?.steps) ? args.steps : [];
	if (raw.length === 0) throw new Error('desktop_sequence needs at least one step');
	if (raw.length > config.maxSequenceSteps) {
		throw new Error(`desktop_sequence accepts at most ${config.maxSequenceSteps} steps (got ${raw.length}); split the batch or raise maxSequenceSteps`);
	}
	return raw.map((step, offset) => {
		const position = offset + 1;
		if (step === null || typeof step !== 'object' || Array.isArray(step)) throw new Error(`step ${position} must be an object`);
		const action = step.action;
		if (typeof action !== 'string' || !SEQUENCE_ACTIONS.includes(action)) {
			throw new Error(`step ${position} has an unknown action ${JSON.stringify(action)}; use ${SEQUENCE_ACTIONS.join('/')}`);
		}
		const normalized = { action };
		for (const field of [...STEP_FIELDS, 'ms', 'risk', 'riskNote']) {
			if (step[field] !== undefined && step[field] !== null) normalized[field] = step[field];
		}
		if (POINTER_ACTIONS.has(action) && (!Number.isInteger(normalized.x) || !Number.isInteger(normalized.y))) {
			throw new Error(`step ${position} (${action}) needs integer x and y`);
		}
		if (action === 'drag' && (!Number.isInteger(normalized.toX) || !Number.isInteger(normalized.toY))) {
			throw new Error(`step ${position} (drag) needs integer toX and toY`);
		}
		if (action === 'type' && typeof normalized.text !== 'string') throw new Error(`step ${position} (type) needs text`);
		if (action === 'key' && typeof normalized.key !== 'string') throw new Error(`step ${position} (key) needs key`);
		if (action === 'focus' && typeof normalized.title !== 'string' && typeof normalized.hwnd !== 'string') {
			throw new Error(`step ${position} (focus) needs a title, or an hwnd`);
		}
		if (action === 'wait' && !Number.isInteger(normalized.ms)) throw new Error(`step ${position} (wait) needs integer ms`);
		if (normalized.risk !== undefined && !RISKS.includes(normalized.risk)) {
			throw new Error(`step ${position} risk must be one of ${RISKS.join('/')}`);
		}
		return normalized;
	});
}

/**
 * Apply the risk gate: the model declares risk, the tool enforces it. Low risk
 * batches freely; medium/high is refused before anything is executed unless the
 * caller passes `confirm: true`.
 *
 * @param steps - normalized steps.
 * @param declared - the batch-level risk the model declared.
 * @param confirm - the caller's explicit approval flag.
 * @returns the effective risk level.
 */
function sequenceRisk(steps, declared, confirm) {
	let effective = RISKS.includes(declared) ? declared : 'low';
	const flagged = [];
	for (const [offset, step] of steps.entries()) {
		const stepRisk = step.risk ?? 'low';
		if (RISK_ORDER[stepRisk] > 0) {
			const why = typeof step.riskNote === 'string' && step.riskNote.length > 0 ? ` (${step.riskNote})` : '';
			flagged.push(`#${offset + 1} ${step.action}${why}`);
		}
		if (RISK_ORDER[stepRisk] > RISK_ORDER[effective]) effective = stepRisk;
	}
	if (RISK_ORDER[effective] > 0 && confirm !== true) {
		const parts = flagged.length > 0 ? flagged.join(', ') : 'the batch as a whole';
		throw new Error(
			`desktop_sequence refused before touching the desktop: this batch is declared ${effective} risk (${parts}). ` +
			'Show the user what it will do, then re-issue the same steps with confirm: true — or run the risky step on its own so it can be reviewed alone.'
		);
	}
	return effective;
}

/** True when the cancel token was stamped. */
function stopRequested(cancelPath) {
	if (typeof cancelPath !== 'string' || cancelPath.length === 0) return false;
	try {
		return readFileSync(cancelPath, 'utf8').trim() === 'stop';
	} catch {
		return false;
	}
}

/**
 * A wait that still honours an interrupted turn AND the person pressing Esc.
 * A plain timer would sit through a 900 ms settle after the takeover was
 * already called off, which is the one moment the ring most obviously lies.
 */
function abortableWait(ms, signal, cancelPath) {
	return new Promise((resolvePromise, rejectPromise) => {
		let timer;
		let settled = false;
		const finish = (fn, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			fn(value);
		};
		const deadline = Date.now() + Math.max(0, ms);
		const tick = () => {
			if (signal?.aborted) {
				finish(rejectPromise, new Error('pilot: the batch was cancelled during a wait'));
				return;
			}
			if (stopRequested(cancelPath)) {
				finish(rejectPromise, Object.assign(new Error('pilot: the person pressed Esc and cancelled this batch'), { cancelled: true }));
				return;
			}
			const left = deadline - Date.now();
			if (left <= 0) {
				finish(resolvePromise);
				return;
			}
			timer = setTimeout(tick, Math.min(100, left));
		};
		// Settle here instead of only clearing the timer, so an abort cannot leave
		// the caller waiting on a wait that was already called off.
		const onAbort = () => {
			finish(rejectPromise, Object.assign(new Error('pilot: the batch was cancelled during a wait'), { cancelled: true }));
		};
		signal?.addEventListener('abort', onAbort, { once: true });
		tick();
	});
}

/** Run one step: `wait` locally, everything else through the action helper. */
async function runSequenceStep(step, config, options, cancelPath) {
	const started = Date.now();
	if (step.action === 'wait') {
		await abortableWait(step.ms, options.signal, cancelPath);
		return { action: 'wait', ok: true, ms: Date.now() - started };
	}
	const params = { action: step.action, settleMs: Number.isSafeInteger(step.settleMs) ? step.settleMs : config.stepSettleMs };
	for (const field of STEP_FIELDS) if (step[field] !== undefined) params[field] = step[field];
	const acted = await runAction(params, config, options, cancelPath);
	const entry = { action: step.action, ok: true, ms: Date.now() - started };
	if (acted.cursor !== undefined) entry.cursor = acted.cursor;
	if (acted.foregroundTitle !== undefined) entry.foregroundTitle = acted.foregroundTitle;
	if (acted.foregroundHwnd !== undefined) entry.foregroundHwnd = acted.foregroundHwnd;
	if (Array.isArray(acted.notes) && acted.notes.length > 0) entry.note = acted.notes.join('; ');
	return entry;
}

/** Coordinates of the pointer, as reported by the helper. */
const CURSOR_SCHEMA = object({
	x: integer(),
	y: integer(),
	screen: optional(string())
}, ['x', 'y']);

const SCREEN_VIEW_PARAMETERS = object({
	screen: optional(string({ description: "Which monitor: 'primary' (default), 'all' for the whole virtual desktop, or a 0-based monitor index." })),
	window: optional(string({ description: 'Case-insensitive substring of a window title or process name; frames that window instead of a monitor.' })),
	hwnd: optional(string({ description: 'Frame this window handle instead of matching a title ("0x1094C" or decimal).' })),
	foreground: optional(boolean({ description: 'Frame whatever window is in front right now, useful just after a window was launched and its handle is still changing.' })),
	region: optional(string({ description: "Crop in physical screen pixels as 'x,y,width,height', relative to the captured area's top-left." })),
	includeCursor: optional(boolean({ description: 'Draw a crosshair at the pointer (default true) so you can see where it is.' })),
	rulers: optional(boolean({ description: 'Draw coordinate rulers on the frame, ticks every 200 px labelled with screen coordinates, so a position can be read without counting pixels.' })),
	forceImage: optional(boolean({ description: 'Write a new frame file even when the screen is pixel-identical to the previous frame of this session.' })),
	withImage: optional(boolean({ description: 'Keep the PNG on disk (default true). When alwaysSaveFile is off, passing false returns the measurements only.' }))
});

const ACTION_VALUES = ['click', 'doubleClick', 'rightClick', 'middleClick', 'move', 'drag', 'scroll', 'type', 'key', 'focus', 'windows', 'controls'];

const DESKTOP_CONTROL_PARAMETERS = object({
	action: enumeration(...ACTION_VALUES),
	x: optional(integer({ description: 'Target x in physical screen pixels; required for the pointer actions and for scroll-at-a-point.' })),
	y: optional(integer({ description: 'Target y in physical screen pixels; required for the pointer actions and for scroll-at-a-point.' })),
	toX: optional(integer({ description: 'drag end x, or a nonzero value to make scroll horizontal.' })),
	toY: optional(integer({ description: 'drag end y, or a nonzero value to make scroll horizontal.' })),
	text: optional(string({ description: 'Text to insert for the type action.' })),
	key: optional(string({ description: "A character, enter/tab/esc/f5, or a chord like ctrl+s, alt+tab, win." })),
	amount: optional(integer({ description: 'Wheel notches for scroll; positive scrolls up, negative down. Default 3.' })),
	button: optional(enumeration('left', 'right', 'middle')),
	title: optional(string({ description: 'Case-insensitive window title or process substring; required by focus, and filters windows.' })),
	hwnd: optional(string({ description: 'Lock every input of this call to one window handle ("0x1094C" or decimal). The helper re-asserts this window as the foreground before each injection and fails loudly if it disappeared.' })),
	tolerant: optional(boolean({ description: 'focus only: when Windows refuses to hand the window the foreground, record a note and continue instead of failing the step.' })),
	target: optional(integer({ description: 'Click a control instead of a coordinate: the index number from a controls listing of the same window. The listing is re-read before the click, so an index that no longer resolves fails rather than hitting whatever moved into that slot.' })),
	includeValues: optional(boolean({ description: 'controls only: also return each control current value. Off by default because a value is content rather than structure; password fields are always masked.' })),
	includeSystem: optional(boolean({ description: 'windows only, default false: also list input-method and zero-size helper windows.' })),
	meaningfulOnly: optional(boolean({ description: 'controls only, default true: return just the controls a person can operate. Pass false when you need the whole tree.' })),
	capture: optional(boolean({ description: 'Capture a fresh frame after the action and show it in this result. Default false.' })),
	settleMs: optional(integer({ description: 'Milliseconds to wait before the automatic capture so the screen can repaint. Default 750.' })),
	forceImage: optional(boolean({ description: 'Write a new frame file even when the screen is pixel-identical to the previous one.' })),
	withImage: optional(boolean({ description: 'Keep the capture PNG on disk (default true). When alwaysSaveFile is off, passing false returns the measurements only.' }))
}, ['action']);

const STEP_PARAMETERS = object({
	action: enumeration(...SEQUENCE_ACTIONS),
	x: optional(integer()),
	y: optional(integer()),
	toX: optional(integer()),
	toY: optional(integer()),
	amount: optional(integer()),
	text: optional(string()),
	key: optional(string()),
	title: optional(string()),
	hwnd: optional(string()),
	button: optional(enumeration('left', 'right', 'middle')),
	tolerant: optional(boolean()),
	target: optional(integer()),
	includeValues: optional(boolean()),
	meaningfulOnly: optional(boolean()),
	settleMs: optional(integer()),
	ms: optional(integer()),
	risk: optional(enumeration(...RISKS)),
	riskNote: optional(string())
}, ['action']);

const DESKTOP_SEQUENCE_PARAMETERS = object({
	steps: array(STEP_PARAMETERS, { description: 'Ordered steps. Each object is one desktop_control action; action "wait" takes ms. Coordinates are physical screen pixels.' }),
	risk: optional(enumeration(...RISKS)),
	confirm: optional(boolean()),
	dryRun: optional(boolean()),
	capture: optional(enumeration('end', 'none')),
	target: optional(enumeration('window', 'screen', 'all')),
	window: optional(string()),
	region: optional(string()),
	forceImage: optional(boolean({ description: 'Write a new end frame even when the screen is pixel-identical to the previous one.' })),
	withImage: optional(boolean({ description: 'Keep the end frame PNG on disk (default true). When alwaysSaveFile is off, passing false returns the measurements only.' })),
	stopOnError: optional(boolean()),
	settleMs: optional(integer())
}, ['steps']);

/** A tool failure as a readable text result. */
function failure(error) {
	const text = error instanceof Error ? error.message : String(error);
	return {
		isError: true,
		content: [{ type: 'text', text: text.slice(0, 4000) }]
	};
}

/**
 * Register the three desktop tools.
 * @param ctx - the plugin context owning the tool registry.
 * @param config - resolved plugin configuration.
 */
function apply(ctx, rawConfig) {
	const config = resolveConfig(rawConfig);

	ctx.tools.register({
		name: 'screen_view',
		description: [
			'See the live desktop: capture the screen to a PNG and report the geometry of that file, so you can open it and read what is really on the screen instead of guessing.',
			'Use this before any desktop_control action, and again after acting, to confirm the result.',
			'The frame is per-monitor DPI aware: one image pixel equals one real screen pixel, so coordinates you read off the image are exactly the x/y that desktop_control consumes.',
			'Defaults to the primary monitor; pass window to frame one app, screen "all" to composite every monitor, or region for a crop.',
			'The PNG is written under the session workspace and its path is returned; open it with the file reader to look at it. A model that cannot read images can still use the geometry and the window list.'
		].join(' '),
		parameters: SCREEN_VIEW_PARAMETERS,
		meta: {
			isReadOnly: true,
			isDestructive: false,
			isConcurrencySafe: true,
			isOpenWorld: true,
			replay: 'safe',
			requiresApproval: 'never'
		},
		async execute(args, context) {
			try {
				assertDesktop();
				warmWorker(config);
				const value = await capture(context, config, { ...args, forceImage: args.forceImage === true });
				if (value.savedFile !== true && value.unchanged !== true && value.fileWithheld !== true) {
					throw new Error('screen_view could not keep the frame: ' + (value.fileError ?? 'the sensor returned no file'));
				}
				return { content: captureContent(value) };
			} catch (error) {
				return failure(error);
			}
		}
	});

	const control = {
		name: 'desktop_control',
		description: [
			'Operate the live desktop: move the pointer, click, drag, scroll, type text, send keys, focus a window, read a window control tree, or list windows.',
			'`controls` is the cheap way to hit a named control: it returns each control role, name and rectangle, so a click becomes the centre of that rectangle (pass its index as target) instead of a guess at pixels.',
			'Coordinates are physical screen pixels and match screen_view images exactly, so read the target off a fresh screenshot and reuse those pixels verbatim.',
			'Each press, keystroke, and window focus goes to whatever is focused on the real desktop, so call screen_view first and re-check after acting when the result matters.',
			'Set capture true to take a fresh frame after the action and report its file path and geometry in the same result, which shows the effect of the action without a second round trip.',
			'Text arrives as a single paste, so applications see one insertion rather than per-character typing.'
		].join(' '),
		parameters: DESKTOP_CONTROL_PARAMETERS,
		meta: {
			isReadOnly: false,
			isDestructive: true,
			isConcurrencySafe: false,
			isOpenWorld: true,
			replay: 'never',
			requiresApproval: 'destructive'
		},
		async execute(args, context) {
			try {
				assertDesktop();
				warmWorker(config);
				// A frame is the most expensive thing a result can carry, and the text
				// beside it usually says what happened. Opt-in, so a batch of small
				// steps stops paying for pictures nobody reads.
				const wantsCapture = args.capture === true;
				// The settle exists so a frame is not taken mid-repaint. With no frame
				// to take there is nothing to wait for, and the wait is dead time.
				const explicitSettle = Number.isSafeInteger(args.settleMs);
				const settle = explicitSettle ? args.settleMs : (wantsCapture ? config.settleMs : 0);
				const params = { action: args.action, settleMs: settle };
				for (const field of ['x', 'y', 'toX', 'toY', 'amount', 'text', 'key', 'title', 'hwnd', 'button', 'tolerant', 'target', 'includeValues', 'meaningfulOnly', 'includeSystem']) {
					if (args[field] !== undefined && args[field] !== null) params[field] = args[field];
				}

				const options = { signal: context?.signal, timeoutMs: config.timeoutMs };
				const acted = await runAction(params, config, options);
				// Copy the declared fields only: the helper's own bookkeeping keys
				// must not reach the model-facing envelope.
				const value = { action: args.action };
				// A one-element list can still arrive unrolled from the helper; the
				// envelope wants an array, and a string here is a result the caller
				// cannot read as a list.
				if (typeof acted.controls === 'string') acted.controls = [acted.controls];
				for (const field of ['cursor', 'foregroundTitle', 'foregroundHwnd', 'foregroundClass', 'foregroundProcess', 'notes', 'windowCount', 'windowTotal', 'actedAt', 'controls', 'controlCount', 'controlsTruncated', 'controlsWindow', 'controlTotal', 'filteredOut']) {
					if (acted[field] !== undefined) value[field] = acted[field];
				}
				// The list is projected, not copied: the sensor's window entries carry
				// fields of their own and this envelope is hand-written.
				if (Array.isArray(acted.windows)) {
					value.windows = acted.windows.map((entry) => windowInfoOf(entry)).filter((entry) => entry !== undefined);
				}

				if (wantsCapture) {
					try {
						const frame = await capture(context, config, {
							includeCursor: true,
							forceImage: args.forceImage === true,
							withImage: args.withImage,
							// Same identity the inputs are locked to: a frame of whatever
							// window happens to be in front would show a different window
							// than the one the action drove.
							...(typeof args.hwnd === 'string' && args.hwnd.trim().length > 0 ? { hwnd: args.hwnd.trim() } : {})
						});
						value.capture = frame;
						if (frame.savedFile === true) value.capturePath = frame.path;
						if (frame.frameHash !== undefined) value.frameHash = frame.frameHash;
						if (frame.unchanged !== undefined) value.unchanged = frame.unchanged;
						if (frame.imageSkipped !== undefined) value.imageSkipped = frame.imageSkipped;
						if (frame.fileWithheld !== undefined) value.fileWithheld = frame.fileWithheld;
						if (frame.fileError !== undefined) value.captureError = frame.fileError;
					} catch (error) {
						value.captureError = error instanceof Error ? error.message : String(error);
					}
				}
				const pruned = pruneAbsent(value);
				return { content: [{ type: 'text', text: controlText(pruned) }] };
			} catch (error) {
				return failure(error);
			}
		}
	};
	ctx.tools.register(control);

	ctx.tools.register({
		name: 'desktop_sequence',
		description: [
			'Run several desktop actions in ONE call: focus, click, type, key, scroll … then look once at the end.',
			'This is the fast path. Calling desktop_control once per action costs one model round trip and one screenshot per action; a batch costs one round trip and, by default, a single frame — that difference, not the click speed, is what makes desktop work feel quick.',
			'Each step is a desktop_control action without its own screenshot, and steps run in order. By default the batch stops at the first failure, so a refused focus can never be followed by typing into the wrong window.',
			'After the last step the result carries one frame — by default of the window that was foreground during the batch, not the whole desktop — plus a frame_hash. When that hash matches the previous frame the file is not written again; pass forceImage: true to get a new one anyway.',
			'Declare risk honestly: "low" (default) batches freely; a batch that is medium/high — at the batch level or on any step — is refused unless you pass confirm: true, which you do only after the user has agreed. dryRun: true validates the batch and lists the plan without touching the desktop.',
			'Batch the low-risk steps of a task and verify once at the end; only stop to screenshot in the middle when the UI state is genuinely uncertain.'
		].join(' '),
		parameters: DESKTOP_SEQUENCE_PARAMETERS,
		meta: {
			isReadOnly: false,
			isDestructive: true,
			isConcurrencySafe: false,
			isOpenWorld: true,
			replay: 'never',
			requiresApproval: 'destructive'
		},
		async execute(args, context) {
			try {
				const steps = normalizeSequence(args, config);
				const risk = sequenceRisk(steps, args.risk, args.confirm);
				const confirmed = args.confirm === true;

				// A dry run only validates the batch: it reads no pixel and presses no
				// key, so it answers on any host and is the one path a machine without
				// a desktop can still use to check a plan before it is issued.
				if (args.dryRun === true) {
					const value = pruneAbsent({
						risk,
						confirmed,
						planned: true,
						stepCount: steps.length,
						executed: 0,
						failed: 0,
						steps: steps.map((step, offset) => ({
							index: offset + 1,
							action: step.action,
							risk: step.risk ?? 'low',
							...(step.riskNote === undefined ? {} : { riskNote: step.riskNote }),
							ok: true,
							ms: 0
						})),
						notes: [
							'dry run: nothing was executed',
							`the batch runs at ${risk} risk; every step above shows the risk it carries and why, so a medium/high step can be reviewed before the batch is re-issued with confirm: true`
						]
					});
					return { content: sequenceText(value) };
				}

				assertDesktop();
				warmWorker(config);
				const wantsFrame = args.capture !== 'none';
				const options = { signal: context?.signal, timeoutMs: config.timeoutMs };
				const stopOnError = args.stopOnError !== false;
				const results = [];
				let failed = 0;
				// One token and one ring cover the whole batch, so Esc stops the batch
				// rather than the single step that happened to be running when the key
				// landed.
				const batchCancel = join(scratchDir(), `cancel-${nextToken()}.txt`);
				const batchStarted = Date.now();
				const batchDir = beginTakeover(batchCancel, config);
				let cancelledByEsc = false;
				try {
					for (const [offset, step] of steps.entries()) {
						if (context?.signal?.aborted) throw new Error('desktop_sequence: the batch was cancelled');
						if (stopRequested(batchCancel)) {
							cancelledByEsc = true;
							break;
						}
						const stepStarted = Date.now();
						try {
							const entry = await runSequenceStep(step, config, options, batchCancel);
							results.push({ index: offset + 1, ...entry, ...(step.risk === undefined ? {} : { risk: step.risk }) });
						} catch (error) {
							failed += 1;
							results.push({
								index: offset + 1,
								action: step.action,
								ok: false,
								ms: Date.now() - stepStarted,
								note: error instanceof Error ? error.message : String(error),
								...(step.risk === undefined ? {} : { risk: step.risk })
							});
							if (error?.cancelled === true) {
								cancelledByEsc = true;
								break;
							}
							if (stopOnError) break;
						}
					}
				} finally {
					cancelledByEsc = cancelledByEsc || tookEsc(batchDir, batchStarted);
					endTakeover(batchDir);
					try {
						rmSync(batchCancel, { force: true });
					} catch {
						// The token is unique, so a leftover file cannot cancel anything else.
					}
				}

				const value = {
					risk,
					confirmed,
					planned: false,
					stepCount: steps.length,
					executed: results.filter((entry) => entry.ok).length,
					failed,
					steps: results,
					actedAt: new Date().toISOString()
				};
				if (cancelledByEsc) value.notes = ['the person pressed Esc; the batch stopped where it was'];
				const lastCursor = [...results].reverse().find((entry) => entry.cursor !== undefined);
				if (lastCursor !== undefined) value.cursor = lastCursor.cursor;
				const lastForeground = [...results].reverse().find((entry) => entry.foregroundTitle !== undefined);
				if (lastForeground !== undefined) {
					value.foregroundTitle = lastForeground.foregroundTitle;
					if (lastForeground.foregroundHwnd !== undefined) value.foregroundHwnd = lastForeground.foregroundHwnd;
				}

				if (wantsFrame) {
					try {
						await abortableWait(Number.isSafeInteger(args.settleMs) ? args.settleMs : config.settleMs, context?.signal);
						// The handle first. A title read at the end of the batch describes
						// the window as it is *then*, and a lookup for that string finds
						// nothing, which is how a batch where every step succeeded came
						// back without its frame.
						const lastHandle = [...results].reverse().find((entry) => entry.foregroundHwnd !== undefined);
						const candidates = [];
						if (typeof args.window === 'string' && args.window.trim().length > 0) candidates.push({ window: args.window.trim() });
						else if (args.target === 'all') candidates.push({ screen: 'all' });
						else if (args.target === 'screen') candidates.push({ screen: 'primary' });
						else {
							if (lastHandle !== undefined) candidates.push({ hwnd: lastHandle.foregroundHwnd });
							if (typeof value.foregroundTitle === 'string' && value.foregroundTitle.length > 0) candidates.push({ window: value.foregroundTitle });
							candidates.push({ foreground: true });
							// Last resort: a frame of the screen beats no frame at all.
							candidates.push({ screen: 'primary' });
						}
						if (typeof args.region === 'string' && args.region.trim().length > 0) {
							for (const candidate of candidates) candidate.region = args.region.trim();
						}
						let frame;
						let frameError;
						for (const [index, candidate] of candidates.entries()) {
							try {
								frame = await capture(context, config, { ...candidate, includeCursor: false, forceImage: args.forceImage === true, withImage: args.withImage });
								if (index > 0) {
									const what = candidate.hwnd !== undefined ? 'hwnd ' + candidate.hwnd : candidate.window !== undefined ? 'the last title' : candidate.foreground === true ? 'the foreground window' : 'the screen';
									value.captureFallback = 'the batch window could not be framed; this frame is ' + what;
								}
								break;
							} catch (error) {
								frameError = error;
							}
						}
						if (frame === undefined) throw frameError ?? new Error('no frame was taken');
						value.capture = frame;
						if (frame.savedFile === true) value.capturePath = frame.path;
						if (frame.frameHash !== undefined) value.frameHash = frame.frameHash;
						if (frame.unchanged !== undefined) value.unchanged = frame.unchanged;
						if (frame.imageSkipped !== undefined) value.imageSkipped = frame.imageSkipped;
						if (frame.fileWithheld !== undefined) value.fileWithheld = frame.fileWithheld;
						if (frame.fileError !== undefined) value.captureError = frame.fileError;
					} catch (error) {
						value.captureError = error instanceof Error ? error.message : String(error);
					}
				}
				const pruned = pruneAbsent(value);
				return { content: sequenceText(pruned) };
			} catch (error) {
				return failure(error);
			}
		}
	});
}

/** The plugin object the host loads. */
const pilot = {
	inject: ['tools'],
	apply
};

export { pilot, apply, resolveConfig, pruneAbsent, windowInfoOf };
export default pilot;
