import { describe, expect, it, vi } from 'vitest';
import { NotFoundError as ModalNotFoundError, Volume } from 'modal';
import type { ModalClient } from 'modal';
import { ModalCompute } from '@marimo-hub/compute-modal';
import { contractWorld, FakeSandbox, makeWorld } from '@marimo-hub/compute-modal/testing';
import type { SandboxId } from '@marimo-hub/core/ids';
import type { SandboxInstance } from '@marimo-hub/core/ports/sandbox';
import {
	computeContract,
	CONTRACT_HIDDEN_FILE,
	CONTRACT_VISIBLE_FILE,
} from '@marimo-hub/core/testing/compute-contract';
import manifest, { ModalMountsCompute, parseMountsConfig } from './index';

const ID = 'sb-mounts' as SandboxId;
const ENDPOINT = 'https://account.r2.cloudflarestorage.com';
const GPU = { cpu: 8, memoryBytes: 32 * 1024 ** 3, gpu: 'B200' };
const CPU = { cpu: 1, memoryBytes: 2 * 1024 ** 3 };

const ENV = {
	MARIMOHUB_COMPUTE_MODAL_TOKEN_ID: 'token-id',
	MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET: 'token-secret',
	MARIMOHUB_COMPUTE_IMAGE: 'modal://marimo-kernel:cpu,modal://marimo-kernel:gpu',
	MARIMOHUB_COMPUTE_MODAL_APP_NAME: 'hub-app',
	MARIMOHUB_COMPUTE_MODAL_VOLUMES: '/weights=model-weights;ro;v2',
	MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS: `/bucket=agent-ui-media;endpoint=${ENDPOINT};secret=zinnia-r2`,
	MARIMOHUB_COMPUTE_MODAL_MOUNT_ENV: `HF_HOME=/weights/huggingface,H3_BUCKET=/bucket,AWS_ENDPOINT_URL_S3=${ENDPOINT}`,
	MARIMOHUB_COMPUTE_MODAL_MOUNT_SECRETS: 'zinnia-r2',
};

/** Stands in for the server's NotFoundError, a class the bundle does not share. */
class ServerNotFoundError extends Error {
	override name = 'ServerNotFoundError';
}
const notFound = (message: string) => new ServerNotFoundError(message);

/** The SDK double with the volume lookup the mounts add. */
function mountsWorld(world = makeWorld()) {
	const volumes = vi
		.spyOn(world.client.volumes, 'fromName')
		.mockImplementation(async (name) => new Volume(`vo-${name}`, name));
	return { ...world, volumes };
}

function compute(world: { client: ModalClient }, env: Record<string, string> = {}) {
	return new ModalMountsCompute(
		parseMountsConfig({ ...ENV, ...env }, 30 * 60_000),
		notFound,
		world.client,
	);
}

describe('ModalMountsCompute', () => {
	it('offers compute and GPU profiles', () => {
		expect(compute(mountsWorld()).capabilities).toEqual({
			multiPort: false,
			computeProfiles: true,
			gpuProfiles: true,
		});
	});

	it('gives a GPU sandbox the read-only volume, the bucket mount, the env, the secret and gVisor', async () => {
		const world = mountsWorld();

		await compute(world).create(ID, { reuse: false, resources: GPU }).ready!();

		expect(world.created).toHaveLength(1);
		const options = world.created[0].options;
		expect(options).toMatchObject({ name: ID, gpu: 'B200', runtime: 'gvisor' });
		expect(world.volumes).toHaveBeenCalledExactlyOnceWith('model-weights', { version: 2 });
		expect(options.volumes?.['/weights']).toMatchObject({
			volumeId: 'vo-model-weights',
			_mountOptions: { readOnly: true },
		});
		expect(options.cloudBucketMounts?.['/bucket']).toMatchObject({
			bucketName: 'agent-ui-media',
			bucketEndpointUrl: ENDPOINT,
			readOnly: false,
			secret: { secretId: 'st-zinnia-r2' },
		});
		expect(options.env).toEqual({
			HF_HOME: '/weights/huggingface',
			H3_BUCKET: '/bucket',
			AWS_ENDPOINT_URL_S3: ENDPOINT,
		});
		expect(options.secrets?.map((secret) => secret.secretId)).toEqual(['st-zinnia-r2']);
		expect(Object.keys(options.volumes ?? {})).toEqual(['/weights']);
	});

	it('creates a CPU sandbox exactly as the built-in backend does', async () => {
		const mounted = mountsWorld();
		const builtIn = makeWorld();
		const config = parseMountsConfig({ ...ENV, MARIMOHUB_COMPUTE_MODAL_SECRETS: 'hub-wide' });

		await new ModalMountsCompute(config, notFound, mounted.client).create(ID, {
			reuse: false,
			resources: CPU,
		}).ready!();
		await new ModalCompute(config.modal, builtIn.client).create(ID, {
			reuse: false,
			resources: CPU,
		}).ready!();

		expect(mounted.created[0].options).toEqual(builtIn.created[0].options);
		expect(mounted.created[0].options).not.toHaveProperty('volumes');
		expect(mounted.created[0].options).not.toHaveProperty('cloudBucketMounts');
		expect(mounted.created[0].options).not.toHaveProperty('env');
		expect(mounted.created[0].options).not.toHaveProperty('runtime');
		expect(mounted.volumes).not.toHaveBeenCalled();
	});

	it('keeps the Hub-wide secrets on a mounted sandbox and adds its own after them', async () => {
		const world = mountsWorld();

		await compute(world, { MARIMOHUB_COMPUTE_MODAL_SECRETS: 'hub-wide' }).create(ID, {
			reuse: false,
			resources: GPU,
		}).ready!();

		expect(world.created[0].options.secrets?.map((secret) => secret.secretId)).toEqual([
			'st-hub-wide',
			'st-zinnia-r2',
		]);
	});

	it.each([
		['always', CPU, undefined, true],
		['image:gpu', CPU, 'modal://marimo-kernel:gpu', true],
		['image:gpu', GPU, undefined, false],
		['gpu', GPU, 'modal://marimo-kernel:cpu', true],
	])('mounts when %s (resources %j, image %s): %s', async (when, resources, image, mounted) => {
		const world = mountsWorld();

		await compute(world, { MARIMOHUB_COMPUTE_MODAL_MOUNT_WHEN: when }).create(ID, {
			reuse: false,
			resources,
			...(image ? { image } : {}),
		}).ready!();

		expect('cloudBucketMounts' in world.created[0].options).toBe(mounted);
	});

	it('runs a CPU sandbox mounted with MOUNT_WHEN=always without gVisor', async () => {
		const world = mountsWorld();

		await compute(world, { MARIMOHUB_COMPUTE_MODAL_MOUNT_WHEN: 'always' }).create(ID, {
			reuse: false,
			resources: CPU,
		}).ready!();

		expect(world.created[0].options).not.toHaveProperty('runtime');
	});

	it('reuses a named sandbox, and its mounts, without creating one', async () => {
		const world = mountsWorld();
		world.existing.set(ID, new FakeSandbox());

		await compute(world).create(ID, { resources: GPU }).ready!();

		expect(world.created).toHaveLength(0);
		expect(world.volumes).not.toHaveBeenCalled();
	});

	it('never creates from connectExisting', async () => {
		const world = mountsWorld();
		const instance = compute(world).connectExisting(ID, { resources: GPU });

		await expect(instance.ready!()).rejects.toThrow();
		await instance.destroy();

		expect(world.created).toHaveLength(0);
	});

	it("throws the server's NotFoundError for a stopped sandbox", async () => {
		const world = mountsWorld();
		const stopped = new FakeSandbox();
		stopped.terminated = true;
		world.existing.set(ID, stopped);

		const failure = await compute(world).connectExisting(ID).ready!().catch(
			(error: unknown) => error,
		);

		expect(failure).toBeInstanceOf(ServerNotFoundError);
		expect(failure).toHaveProperty('message', `Sandbox ${ID} is no longer available`);
	});

	it('leaves mountBucket unsupported', async () => {
		const instance = compute(mountsWorld()).create(ID, { reuse: false, resources: GPU });

		await expect(
			instance.mountBucket({ bucket: 'agent-ui-media', mountPath: '/data' } as never),
		).rejects.toThrow('mountBucket is not supported on the Modal backend');
	});

	describe('healthCheck', () => {
		it('passes when every volume and secret exists', async () => {
			await expect(compute(mountsWorld()).healthCheck()).resolves.toBeUndefined();
		});

		it('names a missing volume', async () => {
			const world = mountsWorld();
			world.volumes.mockRejectedValue(new ModalNotFoundError("Volume 'model-weights' not found"));

			await expect(compute(world).healthCheck()).rejects.toThrow(
				'Modal volume "model-weights" (for /weights) does not exist',
			);
		});

		it('names a missing secret', async () => {
			const world = mountsWorld();
			vi.mocked(world.client.secrets.fromName).mockRejectedValue(
				new ModalNotFoundError("Secret 'zinnia-r2' not found"),
			);

			// The bucket mount and MOUNT_SECRETS both name it; either lookup may fail first.
			await expect(compute(world).healthCheck()).rejects.toThrow(
				/^Modal secret "zinnia-r2" \(.+\) does not exist/,
			);
		});
	});
});

describe('configuration', () => {
	const factory = (env: Record<string, string | undefined>) =>
		manifest.create({ env: { ...ENV, ...env }, errors: { notFound } });

	it('is an apiVersion 1 compute manifest', () => {
		expect(manifest).toMatchObject({ apiVersion: 1, kind: 'compute' });
		expect(factory({})).toBeInstanceOf(ModalMountsCompute);
	});

	it('parses the mounts, env and default image', () => {
		expect(parseMountsConfig(ENV, 60_000)).toMatchObject({
			modal: {
				image: 'modal://marimo-kernel:cpu',
				appName: 'hub-app',
				idleFallbackMs: 90_000,
			},
			volumes: [{ path: '/weights', name: 'model-weights', readOnly: true, version: 2 }],
			buckets: [
				{
					path: '/bucket',
					bucket: 'agent-ui-media',
					endpoint: ENDPOINT,
					secret: 'zinnia-r2',
					readOnly: false,
				},
			],
			secrets: ['zinnia-r2'],
			when: { kind: 'gpu' },
		});
	});

	it('mounts nothing when no mounts are configured', async () => {
		const world = mountsWorld();
		const plain = new ModalMountsCompute(
			parseMountsConfig({
				MARIMOHUB_COMPUTE_MODAL_TOKEN_ID: 'token-id',
				MARIMOHUB_COMPUTE_MODAL_TOKEN_SECRET: 'token-secret',
				MARIMOHUB_COMPUTE_IMAGE: 'modal://marimo-kernel:cpu',
			}),
			notFound,
			world.client,
		);

		await plain.create(ID, { reuse: false, resources: GPU }).ready!();

		expect(world.created[0].options).toMatchObject({ gpu: 'B200', runtime: 'gvisor' });
		expect(world.created[0].options).not.toHaveProperty('volumes');
	});

	it.each([
		['MARIMOHUB_COMPUTE_MODAL_TOKEN_ID', undefined, 'is required'],
		['MARIMOHUB_COMPUTE_IMAGE', '', 'at least one image'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', 'weights=model-weights;ro', 'must be absolute'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/weights/=model-weights;ro', 'must be absolute'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/a/../weights=model-weights;ro', 'normalized'],
		[
			'MARIMOHUB_COMPUTE_MODAL_VOLUMES',
			'/workspace=model-weights;ro',
			'collides with "/workspace"',
		],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/workspace/w=model-weights;ro', 'collides'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/opt=model-weights;ro', 'collides with "/opt/marimohub"'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/var/run/marimohub/x=w;ro', 'collides'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/bucket=model-weights;ro', 'collides with "/bucket"'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/weights=model-weights', 'must say ro or rw'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/weights=model-weights;ro;rw', 'both ro and rw'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/weights=model-weights;ro;v3', 'unknown option(s) v3'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/weights=model-weights;ro;ro', 'repeated option'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/weights=ap-0123456789012345678901;ro', 'not a Modal'],
		['MARIMOHUB_COMPUTE_MODAL_VOLUMES', '/weights=;ro', 'must start with path=name'],
		[
			'MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS',
			'/bucket=agent-ui-media;endpoint=http://x',
			'https origin',
		],
		['MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS', '/bucket=agent-ui-media;endpoint', 'needs a value'],
		['MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS', '/bucket=agent-ui-media;secret=a b', 'not a Modal'],
		['MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS', '/bucket=Agent_UI', 'not a bucket name'],
		[
			'MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS',
			'/bucket=agent-ui-media;prefix=/x/',
			'must end with /',
		],
		[
			'MARIMOHUB_COMPUTE_MODAL_BUCKET_MOUNTS',
			'/weights/b=agent-ui-media',
			'collides with "/weights"',
		],
		['MARIMOHUB_COMPUTE_MODAL_MOUNT_ENV', 'HF_HOME', 'must be KEY=value'],
		['MARIMOHUB_COMPUTE_MODAL_MOUNT_ENV', 'A=1,A=2', 'must be KEY=value'],
		['MARIMOHUB_COMPUTE_MODAL_MOUNT_ENV', 'MARIMOHUB_X=1', 'outside MARIMOHUB_'],
		['MARIMOHUB_COMPUTE_MODAL_MOUNT_SECRETS', 'zinnia r2', 'not a Modal Secret name'],
		['MARIMOHUB_COMPUTE_MODAL_MOUNT_WHEN', 'cpu', 'is not gpu, always or image:'],
		['MARIMOHUB_COMPUTE_MODAL_MOUNT_WHEN', 'image:', 'is not gpu, always or image:'],
	])('rejects %s=%j when the factory runs', (variable, value, message) => {
		expect(() => factory({ [variable]: value })).toThrow(message);
	});

	it('protects a custom workdir instead of /workspace', () => {
		expect(() =>
			factory({
				MARIMOHUB_COMPUTE_WORKDIR: '/home/kernel',
				MARIMOHUB_COMPUTE_MODAL_VOLUMES: '/home=model-weights;ro',
			}),
		).toThrow('collides with "/home/kernel"');
		expect(() =>
			factory({
				MARIMOHUB_COMPUTE_WORKDIR: '/home/kernel',
				MARIMOHUB_COMPUTE_MODAL_VOLUMES: '/workspace=model-weights;ro',
			}),
		).not.toThrow();
	});
});

const contractSemantics = {
	mountFallsBack: true,
	semantics: {
		failingCommand: 'mh-contract-fail',
		launch: {},
		absentFile: { path: '/workspace/contract-absent.txt', code: 'READ_FAILED' as const },
		hiddenFiles: {
			dir: '/workspace',
			seed: (inst: SandboxInstance) =>
				inst.writeFiles([
					{ path: `/workspace/${CONTRACT_VISIBLE_FILE}`, content: 'v' },
					{ path: `/workspace/${CONTRACT_HIDDEN_FILE}`, content: 'h' },
				]),
		},
	},
};

computeContract(
	'ModalMountsCompute (plain)',
	() => compute(mountsWorld(contractWorld())),
	contractSemantics,
);
computeContract(
	'ModalMountsCompute (mounted)',
	() => compute(mountsWorld(contractWorld()), { MARIMOHUB_COMPUTE_MODAL_MOUNT_WHEN: 'always' }),
	contractSemantics,
);
