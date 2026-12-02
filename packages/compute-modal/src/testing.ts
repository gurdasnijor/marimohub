/**
 * A Modal SDK double for compute adapters built on ModalCompute: a real ModalClient whose
 * lookups and sandbox creation are stubbed, and a Sandbox that runs commands in a script.
 * Imports vitest; only test files may import it.
 */
import { vi } from 'vitest';
import {
	App,
	ModalClient,
	NotFoundError,
	Sandbox,
	Secret,
	SandboxFilesystemNotADirectoryError,
} from 'modal';
import type {
	AppFromNameParams,
	ContainerProcess,
	FileInfo,
	SandboxCreateParams,
	SandboxExecParams,
	Tunnel,
	Image,
} from 'modal';
import {
	CONTRACT_LAUNCH_SETUP_EXIT_CODE,
	scriptContractLaunch,
} from '@marimo-hub/core/testing/compute-contract';

export type ProcessFixture = {
	stdin: Pick<ContainerProcess<string>['stdin'], 'close'>;
	stdout: ReadableStream<string>;
	stderr: ReadableStream<string>;
	wait: ContainerProcess<string>['wait'];
};

export function makeClient(): ModalClient {
	return new ModalClient({ tokenId: 'token-id', tokenSecret: 'token-secret' });
}

export function textStream(value: string): ReadableStream<string> {
	return new ReadableStream({
		start(controller) {
			if (value) controller.enqueue(value);
			controller.close();
		},
	});
}

export function processResult(exitCode = 0, stdout = '', stderr = ''): ProcessFixture {
	return {
		stdin: { close: async () => {} },
		stdout: textStream(stdout),
		stderr: textStream(stderr),
		wait: async () => exitCode,
	};
}

export function pendingProcessResult(): {
	process: ProcessFixture;
	resolve: (exitCode: number) => void;
} {
	let resolve = (_exitCode: number) => {};
	const wait = new Promise<number>((resolveWait) => {
		resolve = resolveWait;
	});
	return {
		process: {
			stdin: { close: async () => {} },
			stdout: textStream(''),
			stderr: textStream(''),
			wait: () => wait,
		},
		resolve,
	};
}

export class FakeSandbox extends Sandbox {
	readonly files = new Map<string, string | Uint8Array>();
	readonly directories = new Map<string, Pick<FileInfo, 'name' | 'path' | 'type' | 'size'>[]>();
	readonly execCalls: {
		command: string[];
		options?: SandboxExecParams;
	}[] = [];
	readonly tags: Record<string, string>;
	terminated = false;
	execImpl: (command: string[]) => ProcessFixture = () => processResult();

	constructor(tags: Record<string, string> = {}) {
		// Every member the adapter uses is overridden below, so the backend needs only these two.
		super({ client: makeClient(), sandboxId: 'sb-fake' } as ConstructorParameters<
			typeof Sandbox
		>[0]);
		this.tags = tags;
		vi.spyOn(this.filesystem, 'readText').mockImplementation(async (path) => {
			const value = this.files.get(path);
			if (typeof value !== 'string') throw new Error('not found');
			return value;
		});
		vi.spyOn(this.filesystem, 'writeText').mockImplementation(async (content, path) => {
			this.writeFile(path, content);
		});
		vi.spyOn(this.filesystem, 'writeBytes').mockImplementation(async (content, path) => {
			this.writeFile(path, content instanceof ArrayBuffer ? new Uint8Array(content) : content);
		});
		vi.spyOn(this.filesystem, 'listFiles').mockImplementation(async (path) => {
			if (this.files.has(path)) {
				throw new SandboxFilesystemNotADirectoryError(`${path} is not a directory`);
			}
			return (this.directories.get(path) ?? []).map((file) => ({
				...file,
				mode: 0o644,
				permissions: 'rw-r--r--',
				owner: 'root',
				group: 'root',
				modifiedTime: 0,
				symlinkTarget: null,
			}));
		});
	}

	private writeFile(path: string, content: string | Uint8Array): void {
		this.files.set(path, content);
		const separator = path.lastIndexOf('/');
		const directory = separator === 0 ? '/' : path.slice(0, separator);
		const name = path.slice(separator + 1);
		const entries = this.directories.get(directory) ?? [];
		const entry = { name, path, type: 'file' as const, size: content.length };
		const existing = entries.findIndex((candidate) => candidate.path === path);
		if (existing === -1) entries.push(entry);
		else entries[existing] = entry;
		this.directories.set(directory, entries);
	}

	override exec(
		command: string[],
		options?: SandboxExecParams & { mode?: 'text' },
	): Promise<ContainerProcess<string>>;
	override exec(
		command: string[],
		options: SandboxExecParams & { mode: 'binary' },
	): Promise<ContainerProcess<Uint8Array>>;
	override async exec(
		command: string[],
		options?: SandboxExecParams,
	): Promise<ContainerProcess<string> | ContainerProcess<Uint8Array>> {
		if (options?.mode === 'binary') throw new Error('Binary exec is not used by this adapter');
		this.execCalls.push({ command, options });
		// Fixtures provide only the process members exercised by the adapter.
		return this.execImpl(command) as ContainerProcess<string>;
	}

	override async poll(): Promise<number | null> {
		return this.terminated ? 0 : null;
	}

	override async getTags(): Promise<Record<string, string>> {
		return this.tags;
	}

	override terminate(): Promise<void>;
	override terminate(options: { wait: true }): Promise<number>;
	override async terminate(options?: { wait: true }): Promise<void | number> {
		this.terminated = true;
		if (options?.wait) return 0;
	}

	override async tunnels(): Promise<Record<number, Tunnel>> {
		return {
			2718: {
				host: 'sandbox.modal.host',
				port: 443,
				url: 'https://sandbox.modal.host',
				tlsSocket: ['sandbox.modal.host', 443],
				tcpSocket: ['sandbox.modal.host', 443],
			},
		};
	}
}

export function makeWorld(client = makeClient()) {
	const existing = new Map<string, FakeSandbox>();
	const listed: FakeSandbox[] = [];
	const created: {
		app: App;
		image: Image;
		options: SandboxCreateParams;
		sandbox: FakeSandbox;
	}[] = [];
	const appCalls: { name: string; options?: AppFromNameParams }[] = [];
	const imageCalls: string[] = [];

	vi.spyOn(client.apps, 'fromName').mockImplementation(async (name, options) => {
		appCalls.push({ name, options });
		return new App(`ap-${name}`);
	});
	const fromRegistry = client.images.fromRegistry.bind(client.images);
	vi.spyOn(client.images, 'fromRegistry').mockImplementation((image) => {
		imageCalls.push(image);
		return fromRegistry(image);
	});
	vi.spyOn(client.cpClient, 'imageGetByTag').mockResolvedValue({ imageId: 'im-published' });
	vi.spyOn(client.images, 'fromName');
	vi.spyOn(client.secrets, 'fromName').mockImplementation(async (name) => new Secret(`st-${name}`));
	vi.spyOn(client.sandboxes, 'create').mockImplementation(async (app, image, options = {}) => {
		if (!options.name) throw new Error('Sandbox name is required by the test fixture');
		const sandbox = new FakeSandbox(options.tags);
		existing.set(options.name, sandbox);
		created.push({ app, image, options, sandbox });
		return sandbox;
	});
	vi.spyOn(client.sandboxes, 'fromName').mockImplementation(async (_appName, name) => {
		const sandbox = existing.get(name);
		if (!sandbox) throw new NotFoundError('missing');
		return sandbox;
	});
	vi.spyOn(client.sandboxes, 'list').mockImplementation(async function* () {
		yield* listed;
	});

	return { client, existing, listed, created, appCalls, imageCalls };
}

export function contractWorld() {
	const world = makeWorld();
	const create = world.client.sandboxes.create.bind(world.client.sandboxes);
	world.client.sandboxes.create = async (app, image, options) => {
		const sandbox = await create(app, image, options);
		if (!(sandbox instanceof FakeSandbox)) throw new Error('Expected a fake sandbox');
		sandbox.execImpl = (command) => {
			const launch = scriptContractLaunch(command[2]);
			if (launch) {
				if (launch.kind === 'ready') {
					// A live kernel: the ready marker arrives on stderr and the process
					// keeps running (wait never resolves).
					return {
						stdin: { close: async () => {} },
						stdout: textStream(''),
						stderr: textStream(launch.transcript),
						wait: () => new Promise<number>(() => {}),
					};
				}
				return processResult(
					launch.kind === 'setup_exit' ? CONTRACT_LAUNCH_SETUP_EXIT_CODE : 124,
					'',
					launch.transcript,
				);
			}
			return command[2]?.includes('mh-contract-fail')
				? processResult(1, '', 'scripted failure')
				: processResult();
		};
		return sandbox;
	};
	return world;
}
