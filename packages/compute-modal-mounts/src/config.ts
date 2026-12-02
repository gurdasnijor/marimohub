import { posix } from 'node:path';
import type { ModalConfig } from '@marimo-hub/compute-modal';

/** Read-only environment the Hub passes to an adapter factory: every MARIMOHUB_* variable. */
export type Env = Readonly<Record<string, string | undefined>>;

export interface VolumeMount {
	path: string;
	name: string;
	readOnly: boolean;
	/** Modal Volume version: 2 is VolumeFS v2. */
	version: 1 | 2;
}

export interface BucketMount {
	path: string;
	bucket: string;
	endpoint?: string;
	/** Modal secret holding the bucket's AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY. */
	secret?: string;
	readOnly: boolean;
	keyPrefix?: string;
}

/** Which new sandboxes get the mounts, env and secrets below. */
export type MountWhen = { kind: 'gpu' } | { kind: 'always' } | { kind: 'image'; contains: string };

export interface MountsConfig {
	modal: ModalConfig;
	/** Every image the Hub offers; the first is the default. */
	images: string[];
	volumes: VolumeMount[];
	buckets: BucketMount[];
	env: Record<string, string>;
	secrets: string[];
	when: MountWhen;
}

export class MountsConfigError extends Error {
	constructor(
		readonly variable: string,
		message: string,
	) {
		super(`${variable}: ${message}`);
		this.name = 'MountsConfigError';
	}
}

const V = {
	tokenId: 'MARIMOHUB_COMPUTE_MODAL_TOKEN_ID',
	tokenSecret: 'MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET',
	image: 'MARIMOHUB_COMPUTE_IMAGE',
	environment: 'MARIMOHUB_COMPUTE_MODAL_ENVIRONMENT',
	appName: 'MARIMOHUB_COMPUTE_MODAL_APP_NAME',
	secrets: 'MARIMOHUB_COMPUTE_MODAL_SECRETS',
	volumes: 'MARIMOHUB_COMPUTE_MODAL_VOLUMES',
	buckets: 'MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS',
	mountEnv: 'MARIMOHUB_COMPUTE_MODAL_MOUNT_ENV',
	mountSecrets: 'MARIMOHUB_COMPUTE_MODAL_MOUNT_SECRETS',
	when: 'MARIMOHUB_COMPUTE_MODAL_MOUNT_WHEN',
	workdir: 'MARIMOHUB_COMPUTE_WORKDIR',
} as const;

/** The names the built-in Modal backend accepts (packages/config/src/compute.ts). */
const MODAL_OBJECT_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const MODAL_APP_ID = /^ap-[A-Za-z0-9]{22}$/;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Paths the Hub itself writes in every sandbox; a mount must not shadow or sit inside one. */
const HUB_PATHS = ['/opt/marimohub', '/var/run/marimohub'];

function list(value: string | undefined): string[] {
	return (value ?? '')
		.split(',')
		.map((item) => item.trim())
		.filter(Boolean);
}

function required(env: Env, variable: string): string {
	const value = env[variable]?.trim();
	if (!value) throw new MountsConfigError(variable, 'is required');
	return value;
}

function modalName(variable: string, name: string, what: string): string {
	if (!MODAL_OBJECT_NAME.test(name) || MODAL_APP_ID.test(name)) {
		throw new MountsConfigError(
			variable,
			`${JSON.stringify(name)} is not a Modal ${what} name (at most 64 letters, digits, dots, dashes or underscores)`,
		);
	}
	return name;
}

function overlaps(a: string, b: string): boolean {
	return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function mountPath(variable: string, raw: string, reserved: readonly string[]): string {
	if (!raw.startsWith('/') || posix.normalize(raw) !== raw || raw === '/' || raw.endsWith('/')) {
		throw new MountsConfigError(
			variable,
			`mount path ${JSON.stringify(raw)} must be absolute and normalized, not / and without a trailing slash`,
		);
	}
	const clash = reserved.find((path) => overlaps(raw, path));
	if (clash) {
		throw new MountsConfigError(
			variable,
			`mount path ${JSON.stringify(raw)} collides with ${JSON.stringify(clash)}, which the Hub or another mount uses`,
		);
	}
	return raw;
}

/** "path=name;opt;key=value", options in any order, each at most once. */
function entry(
	variable: string,
	raw: string,
): { path: string; name: string; options: Map<string, string | true> } {
	const [head = '', ...rest] = raw.split(';').map((part) => part.trim());
	const eq = head.indexOf('=');
	if (eq <= 0 || eq === head.length - 1) {
		throw new MountsConfigError(variable, `entry ${JSON.stringify(raw)} must start with path=name`);
	}
	const options = new Map<string, string | true>();
	for (const option of rest) {
		const at = option.indexOf('=');
		const key = at === -1 ? option : option.slice(0, at);
		if (!key || options.has(key)) {
			throw new MountsConfigError(
				variable,
				`entry ${JSON.stringify(raw)} has an empty or repeated option ${JSON.stringify(key)}`,
			);
		}
		options.set(key, at === -1 ? true : option.slice(at + 1));
	}
	return { path: head.slice(0, eq), name: head.slice(eq + 1), options };
}

function rejectUnknown(
	variable: string,
	raw: string,
	options: Map<string, string | true>,
	known: readonly string[],
): void {
	const unknown = [...options.keys()].filter((key) => !known.includes(key));
	if (unknown.length > 0) {
		throw new MountsConfigError(
			variable,
			`entry ${JSON.stringify(raw)} has unknown option(s) ${unknown.join(', ')} (known: ${known.join(', ')})`,
		);
	}
}

function flag(variable: string, raw: string, value: string | true | undefined): boolean {
	if (value === undefined) return false;
	if (value !== true) {
		throw new MountsConfigError(variable, `entry ${JSON.stringify(raw)}: a flag takes no value`);
	}
	return true;
}

function parseVolumes(env: Env, reserved: string[]): VolumeMount[] {
	return list(env[V.volumes]).map((raw) => {
		const { path, name, options } = entry(V.volumes, raw);
		rejectUnknown(V.volumes, raw, options, ['ro', 'rw', 'v1', 'v2']);
		const ro = flag(V.volumes, raw, options.get('ro'));
		const rw = flag(V.volumes, raw, options.get('rw'));
		const v1 = flag(V.volumes, raw, options.get('v1'));
		const v2 = flag(V.volumes, raw, options.get('v2'));
		if (ro && rw)
			throw new MountsConfigError(V.volumes, `entry ${JSON.stringify(raw)} is both ro and rw`);
		if (v1 && v2)
			throw new MountsConfigError(V.volumes, `entry ${JSON.stringify(raw)} is both v1 and v2`);
		if (!ro && !rw) {
			throw new MountsConfigError(V.volumes, `entry ${JSON.stringify(raw)} must say ro or rw`);
		}
		const mount: VolumeMount = {
			path: mountPath(V.volumes, path, reserved),
			name: modalName(V.volumes, name, 'Volume'),
			readOnly: ro,
			version: v1 ? 1 : 2,
		};
		reserved.push(mount.path);
		return mount;
	});
}

function parseBuckets(env: Env, reserved: string[]): BucketMount[] {
	return list(env[V.buckets]).map((raw) => {
		const { path, name, options } = entry(V.buckets, raw);
		rejectUnknown(V.buckets, raw, options, ['endpoint', 'secret', 'ro', 'prefix']);
		if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name)) {
			throw new MountsConfigError(V.buckets, `${JSON.stringify(name)} is not a bucket name`);
		}
		const value = (key: string): string | undefined => {
			const option = options.get(key);
			if (option === true || option === '') {
				throw new MountsConfigError(
					V.buckets,
					`entry ${JSON.stringify(raw)}: ${key} needs a value`,
				);
			}
			return option;
		};
		const endpoint = value('endpoint');
		if (endpoint !== undefined) {
			let url: URL;
			try {
				url = new URL(endpoint);
			} catch {
				throw new MountsConfigError(V.buckets, `endpoint ${JSON.stringify(endpoint)} is not a URL`);
			}
			if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
				throw new MountsConfigError(
					V.buckets,
					`endpoint ${JSON.stringify(endpoint)} must be an https origin`,
				);
			}
		}
		const secret = value('secret');
		const keyPrefix = value('prefix');
		if (keyPrefix !== undefined && (!keyPrefix.endsWith('/') || keyPrefix.startsWith('/'))) {
			throw new MountsConfigError(
				V.buckets,
				`prefix ${JSON.stringify(keyPrefix)} must end with / and not start with one`,
			);
		}
		const mount: BucketMount = {
			path: mountPath(V.buckets, path, reserved),
			bucket: name,
			readOnly: flag(V.buckets, raw, options.get('ro')),
			...(endpoint !== undefined ? { endpoint } : {}),
			...(secret !== undefined ? { secret: modalName(V.buckets, secret, 'Secret') } : {}),
			...(keyPrefix !== undefined ? { keyPrefix } : {}),
		};
		reserved.push(mount.path);
		return mount;
	});
}

function parseMountEnv(env: Env): Record<string, string> {
	const vars: Record<string, string> = {};
	for (const raw of list(env[V.mountEnv])) {
		const eq = raw.indexOf('=');
		const key = eq === -1 ? raw : raw.slice(0, eq);
		if (eq === -1 || !ENV_KEY.test(key) || key.startsWith('MARIMOHUB_') || key in vars) {
			throw new MountsConfigError(
				V.mountEnv,
				`entry ${JSON.stringify(raw)} must be KEY=value with a new, valid key outside MARIMOHUB_*`,
			);
		}
		vars[key] = raw.slice(eq + 1);
	}
	return vars;
}

function parseWhen(env: Env): MountWhen {
	const raw = env[V.when]?.trim() || 'gpu';
	if (raw === 'gpu' || raw === 'always') return { kind: raw };
	if (raw.startsWith('image:') && raw.length > 'image:'.length) {
		return { kind: 'image', contains: raw.slice('image:'.length) };
	}
	throw new MountsConfigError(
		V.when,
		`${JSON.stringify(raw)} is not gpu, always or image:<substring>`,
	);
}

function names(env: Env, variable: string): string[] {
	return [...new Set(list(env[variable]).map((name) => modalName(variable, name, 'Secret')))];
}

/** Parse the whole configuration; every malformed value fails here, before any sandbox exists. */
export function parseMountsConfig(env: Env, sessionIdleTimeoutMs?: number): MountsConfig {
	const images = list(env[V.image]);
	const [image] = images;
	if (!image) throw new MountsConfigError(V.image, 'must contain at least one image');
	const workdir = env[V.workdir]?.trim() || '/workspace';
	const reserved = [workdir, ...HUB_PATHS];
	const volumes = parseVolumes(env, reserved);
	const buckets = parseBuckets(env, reserved);
	const environment = env[V.environment]?.trim();
	const appName = env[V.appName]?.trim();
	const secretNames = names(env, V.secrets);
	return {
		modal: {
			tokenId: required(env, V.tokenId),
			tokenSecret: required(env, V.tokenSecret),
			image,
			...(environment ? { environment } : {}),
			...(appName ? { appName: modalName(V.appName, appName, 'App') } : {}),
			...(secretNames.length > 0 ? { secretNames } : {}),
			...(sessionIdleTimeoutMs !== undefined
				? { idleFallbackMs: Math.ceil(sessionIdleTimeoutMs * 1.5) }
				: {}),
		},
		images,
		volumes,
		buckets,
		env: parseMountEnv(env),
		secrets: names(env, V.mountSecrets),
		when: parseWhen(env),
	};
}
