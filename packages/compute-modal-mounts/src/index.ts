/**
 * MarimoHub compute adapter (external library, apiVersion 1): the built-in Modal backend, with
 * Modal Volumes, cloud bucket mounts, env and secrets added to the sandboxes that need them
 * (by default, those whose compute profile has a GPU). Every other sandbox is created exactly as
 * the built-in backend creates it.
 */
import { ModalCompute } from '@marimo-hub/compute-modal';
import { NotFoundError } from '@marimo-hub/core/errors';
import type { SandboxId } from '@marimo-hub/core/ids';
import type {
	ConnectSandboxOptions,
	CreateSandboxOptions,
	SandboxInstance,
	SandboxProvider,
} from '@marimo-hub/core/ports/sandbox';
import { ModalClient, NotFoundError as ModalNotFoundError } from 'modal';
import type { CloudBucketMount, Sandbox, SandboxCreateParams, Secret, Volume } from 'modal';
import { parseMountsConfig } from './config';
import type { Env, MountsConfig } from './config';

export { MountsConfigError, parseMountsConfig } from './config';
export type { MountsConfig } from './config';

/** What the Hub passes a compute factory (development_docs/ports.md, External adapter libraries). */
export interface ComputeFactoryContext {
	env: Env;
	errors: { notFound(message: string): Error };
	compute?: { sessionMaxLifetimeSeconds?: number; sessionIdleTimeoutMs?: number };
}

type SandboxCreate = (
	app: Parameters<ModalClient['sandboxes']['create']>[0],
	image: Parameters<ModalClient['sandboxes']['create']>[1],
	params?: SandboxCreateParams,
) => Promise<Sandbox>;

function isModalNotFound(error: unknown): boolean {
	return (
		error instanceof ModalNotFoundError ||
		(error instanceof Error && error.name === 'NotFoundError')
	);
}

/** Whether a new sandbox with these options gets the mounts. */
export function wantsMounts(config: MountsConfig, options?: CreateSandboxOptions): boolean {
	switch (config.when.kind) {
		case 'always':
			return true;
		case 'gpu':
			return Boolean(options?.resources?.gpu);
		case 'image':
			return (options?.image ?? config.modal.image).includes(config.when.contains);
	}
}

async function resolveSecret(client: ModalClient, name: string, use: string): Promise<Secret> {
	try {
		return await client.secrets.fromName(name);
	} catch (error) {
		if (isModalNotFound(error)) {
			throw new Error(
				`Modal secret ${JSON.stringify(name)} (${use}) does not exist in ${environmentLabel(client)}`,
				{ cause: error },
			);
		}
		throw error;
	}
}

async function resolveVolume(
	client: ModalClient,
	mount: MountsConfig['volumes'][number],
): Promise<Volume> {
	let volume: Volume;
	try {
		volume = await client.volumes.fromName(mount.name, { version: mount.version });
	} catch (error) {
		if (isModalNotFound(error)) {
			throw new Error(
				`Modal volume ${JSON.stringify(mount.name)} (for ${mount.path}) does not exist in ${environmentLabel(client)}`,
				{ cause: error },
			);
		}
		throw error;
	}
	return mount.readOnly ? volume.withMountOptions({ readOnly: true }) : volume;
}

function environmentLabel(client: ModalClient): string {
	const name = client.environmentName();
	return name ? `environment ${JSON.stringify(name)}` : 'the default environment';
}

/** Everything a mounted sandbox adds to the built-in backend's create parameters. */
export async function mountParams(
	client: ModalClient,
	config: MountsConfig,
	params: SandboxCreateParams = {},
): Promise<SandboxCreateParams> {
	const [volumes, buckets, secrets] = await Promise.all([
		Promise.all(
			config.volumes.map(
				async (mount) => [mount.path, await resolveVolume(client, mount)] as const,
			),
		),
		Promise.all(
			config.buckets.map(async (mount): Promise<readonly [string, CloudBucketMount]> => {
				const secret = mount.secret
					? await resolveSecret(client, mount.secret, `bucket mount ${mount.path}`)
					: undefined;
				return [
					mount.path,
					client.cloudBucketMounts.create(mount.bucket, {
						readOnly: mount.readOnly,
						...(secret ? { secret } : {}),
						...(mount.endpoint ? { bucketEndpointUrl: mount.endpoint } : {}),
						...(mount.keyPrefix ? { keyPrefix: mount.keyPrefix } : {}),
					}),
				] as const;
			}),
		),
		Promise.all(
			config.secrets.map((name) =>
				resolveSecret(client, name, 'MARIMOHUB_COMPUTE_MODAL_MOUNT_SECRETS'),
			),
		),
	]);
	return {
		...params,
		...(volumes.length > 0
			? { volumes: { ...params.volumes, ...Object.fromEntries(volumes) } }
			: {}),
		...(buckets.length > 0
			? { cloudBucketMounts: { ...params.cloudBucketMounts, ...Object.fromEntries(buckets) } }
			: {}),
		...(Object.keys(config.env).length > 0 ? { env: { ...params.env, ...config.env } } : {}),
		...(secrets.length > 0 ? { secrets: [...(params.secrets ?? []), ...secrets] } : {}),
		// A GPU sandbox runs on Modal's V1 API either way; gVisor is the runtime the spec names for it.
		...(params.gpu ? { runtime: 'gvisor' as const } : {}),
	};
}

/**
 * The client a mounted ModalCompute uses: the same client, except that sandboxes.create adds the
 * mounts. Methods are bound to their real objects, whose private fields a Proxy receiver lacks.
 */
function mountingClient(client: ModalClient, config: MountsConfig): ModalClient {
	const create: SandboxCreate = async (app, image, params) =>
		client.sandboxes.create(app, image, await mountParams(client, config, params));
	const sandboxes = new Proxy(client.sandboxes, {
		get(target, key) {
			if (key === 'create') return create;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	return new Proxy(client, {
		get(target, key) {
			if (key === 'sandboxes') return sandboxes;
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
}

/**
 * The bundled built-in backend throws the bundled core's NotFoundError, which is not the class
 * the server checks with instanceof. Rethrow it as the server's own.
 */
function serverErrors<T extends object>(value: T, notFound: (message: string) => Error): T {
	const map = (error: unknown): unknown =>
		error instanceof NotFoundError ? notFound(error.message) : error;
	return new Proxy(value, {
		get(target, key) {
			const member: unknown = Reflect.get(target, key, target);
			if (typeof member !== 'function') return member;
			return (...args: unknown[]) => {
				let result: unknown;
				try {
					result = Reflect.apply(member, target, args);
				} catch (error) {
					throw map(error);
				}
				return result instanceof Promise
					? result.catch((error: unknown) => {
							throw map(error);
						})
					: result;
			};
		},
	});
}

export class ModalMountsCompute implements SandboxProvider {
	readonly capabilities = { multiPort: false, computeProfiles: true, gpuProfiles: true } as const;
	private readonly plain: ModalCompute;
	private readonly mounted: ModalCompute;

	constructor(
		private readonly config: MountsConfig,
		private readonly notFound: (message: string) => Error,
		private readonly client: ModalClient = new ModalClient({
			tokenId: config.modal.tokenId,
			tokenSecret: config.modal.tokenSecret,
			...(config.modal.environment ? { environment: config.modal.environment } : {}),
		}),
	) {
		this.plain = new ModalCompute(config.modal, client);
		this.mounted = new ModalCompute(config.modal, mountingClient(client, config));
	}

	create(id: SandboxId, options?: CreateSandboxOptions): SandboxInstance {
		const provider = wantsMounts(this.config, options) ? this.mounted : this.plain;
		return serverErrors(provider.create(id, options), this.notFound);
	}

	/** Never creates, so the mounts don't matter: an existing sandbox keeps the ones it was made with. */
	connectExisting(id: SandboxId, options?: ConnectSandboxOptions): SandboxInstance {
		let instance: SandboxInstance;
		try {
			instance = this.plain.connectExisting(id, options);
		} catch (error) {
			throw error instanceof NotFoundError ? this.notFound(error.message) : error;
		}
		return serverErrors(instance, this.notFound);
	}

	async proxy(request: Request): Promise<Response | null> {
		return this.plain.proxy(request);
	}

	async listActive() {
		return this.plain.listActive();
	}

	/** The built-in checks (app, MARIMOHUB_COMPUTE_MODAL_SECRETS), then every volume and secret the mounts name. */
	async healthCheck(): Promise<void> {
		await this.plain.healthCheck();
		await mountParams(this.client, this.config);
	}
}

export default {
	apiVersion: 1,
	kind: 'compute',
	create(context: ComputeFactoryContext): SandboxProvider {
		const config = parseMountsConfig(context.env, context.compute?.sessionIdleTimeoutMs);
		return new ModalMountsCompute(config, (message) => context.errors.notFound(message));
	},
} as const;
