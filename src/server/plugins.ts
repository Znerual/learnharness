import * as fs from "node:fs";
import * as path from "node:path";
import { PATHS, PLUGINS_DIR, GRAPH_FORMAT_FILE, RENDER_SETTINGS_FILE } from "../../config.ts";
import packageJson from "../../package.json";
import { emit, subscribe } from "../core/events.ts";
import { createPluginAgentService } from "../agent/plugin-agents.ts";
import { createPluginWorkerService } from "../agent/plugin-workers.ts";
import { registerJobAbort, unregisterJobAbort } from "../agent/subagents/aborts.ts";
import { createPluginAgentRecordStore } from "../store/plugin-agent-records.ts";
import { createPluginTaskRecordStore, readPluginTaskRecord, recoverPluginTaskRecords } from "../store/plugin-task-records.ts";
import corePluginIds from "../../core-plugins.json";
import { assertGraphFormat } from "../store/graph-format.ts";
import { createPluginLearningData } from "./plugin-learning.ts";
import { sideChats } from "./side-chat.ts";
import { createPluginInference } from "./plugin-inference.ts";
import { createPluginBackgroundTool, recoverPluginBackgroundJob } from "./plugin-background-tools.ts";
import { registerPluginWorkerActivity } from "./plugin-worker-activity.ts";
import { deliverJobResult, setPluginJobRecovery } from "./jobs.ts";
import { createPluginHost } from "./plugin-host.ts";
import { createCommunityPluginCatalog } from "./community-plugin-catalog.ts";
import { createPluginTransport } from "./plugin-transport.ts";
import { createPluginDocumentConverter } from "./plugin-documents.ts";
import type { AgentBuildOptions } from "../agent/teacher-agent.ts";
import { stores } from "./stores.ts";
import { isTurnRunning } from "./turn-liveness.ts";
import { compactionInFlight } from "./compaction.ts";
import { activePluginSync } from "./vault/active.ts";

// Community plugins are device-local (multi-device): executable code never rides the synced data folder.
export const pluginDirectory = PLUGINS_DIR;
// Explicitly staged by build-server, not discovered by Next's filesystem tracer.
const core = {
	directory: path.join(/* turbopackIgnore: true */ PATHS.root, "core-plugins"),
	dataDirectory: path.join(/* turbopackIgnore: true */ PATHS.data, "core-plugin-data"),
	ids: corePluginIds,
};
const coreData = { directory: core.dataDirectory, ids: core.ids };
/** Where core plugin data lives (vault plugin sync, ADR 0007). */
export const pluginCoreData = coreData;
type Host = ReturnType<typeof createPluginHost>;
interface Runtime { host: Host; ready: Promise<void> }
interface PluginGlobal { __lhPlugins?: Runtime }

/** Single composition for every Next entry. Importing this module does not load
 * plugin code or touch plugin storage; instrumentation (or a route) initializes it. */
function runtime(): Runtime {
	const global = globalThis as typeof globalThis & PluginGlobal;
	if (global.__lhPlugins) return global.__lhPlugins;
	const learning = createPluginLearningData({
		directory: PATHS.data, chatStore: stores.chatStore, graphStore: stores.graphStore,
		isBusy: isTurnRunning, isCompacting: compactionInFlight, projectSideThreads: sideChats.projectThreads,
		readMetadata(name) {
			assertGraphFormat();
			try { return JSON.parse(fs.readFileSync(name === "format.json" ? GRAPH_FORMAT_FILE : RENDER_SETTINGS_FILE, "utf8")); }
			catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
		},
	});
	const host = createPluginHost({
		directory: pluginDirectory, core, appVersion: packageJson.version,
		localDataDirectory: path.join(/* turbopackIgnore: true */ PATHS.local, "plugin-local"),
		// The host first restores any interrupted build swap, then sweeps
		// task records (including disabled packages), then discovers code.
		// Records owned by another device are left alone (multi-device).
		recoverTaskRecords: () => Object.fromEntries(Object.entries(recoverPluginTaskRecords(pluginDirectory, coreData, stores.deviceStore.getDevice().id)).map(([id, error]) => [id, `Task recovery failed: ${error}`])),
		readCommunityCatalog: communityPluginCatalog.readFeed,
		downloadCommunityUpdate: communityPluginCatalog.downloadUpdate,
		// The process-global runtime owns one admission slot across all plugins
		// and every separately compiled Next route module.
		convertDocument: createPluginDocumentConverter().convert,
		createServices({ manifest, dataDirectory, signal }) {
			const inference = createPluginInference({ signal, dataDirectory });
			const agents = createPluginAgentService({
				store: createPluginAgentRecordStore(path.join(/* turbopackIgnore: true */ dataDirectory, "agents")),
				engineFor: inference.engineFor, onUsage: inference.onUsage, signal, device: () => stores.deviceStore.getDevice(),
				onChange: () => { if (!signal.aborted) emit("plugin-message", { pluginId: manifest.id, topic: "agents-changed" }); },
			});
			const reportActivity = registerPluginWorkerActivity({
				pluginId: manifest.id, pluginName: manifest.name, signal,
				cancel: taskId => workers.cancel(taskId),
			});
			// A finished worker wrote plugin data: the vault syncs it soon (ADR 0007).
			const workerActivity: typeof reportActivity = metadata => {
				reportActivity(metadata);
				if (metadata.status !== "queued" && metadata.status !== "running") activePluginSync()?.touched(manifest.id);
			};
			const workers = createPluginWorkerService({
				store: createPluginTaskRecordStore(path.join(/* turbopackIgnore: true */ dataDirectory, "tasks")),
				engineFor: inference.engineFor, onUsage: inference.onUsage, signal, device: () => stores.deviceStore.getDevice(),
				onChange: workerActivity,
			});
			return { learning, inference: inference.inference, agents, workers,
				createBackgroundTool(context, definition) {
					return createPluginBackgroundTool({
						pluginId: manifest.id, context, definition, workers, signal, jobStore: stores.jobStore,
						deliver: deliverJobResult, isActive: () => !signal.aborted,
						registerAbort: registerJobAbort, unregisterAbort: unregisterJobAbort,
					});
				},
			};
		},
		subscribeEvents: subscribe,
		onChange: communityEnabled => emit("plugins-changed", { communityEnabled }),
		onNotification: (notification) => emit("plugin-message", notification),
	});
	// Defer recovery/activation until the process-wide holder is published.
	const ready = Promise.resolve().then(async () => {
		setPluginJobRecovery(job => recoverPluginBackgroundJob(job, {
			jobStore: stores.jobStore, deliver: deliverJobResult,
			readTask: (pluginId, taskId, requestId) => readPluginTaskRecord(pluginDirectory, pluginId, taskId, requestId, coreData),
			registerAbort: registerJobAbort, unregisterAbort: unregisterJobAbort,
		}));
		// List and Off stay available during asynchronous saved community activation.
		await host.initialize({ backgroundCommunity: true });
	});
	global.__lhPlugins = { host, ready };
	return global.__lhPlugins;
}

export async function initializePlugins(): Promise<void> { await runtime().ready; }
export async function getPluginHost(): Promise<Host> {
	const { host, ready } = runtime();
	await ready;
	return host;
}
/** Await startup once; actual factories run synchronously during per-turn Agent construction. */
export async function getPluginAgentContributions(): Promise<NonNullable<AgentBuildOptions["pluginContributions"]>> {
	return (await getPluginHost()).agentContributions;
}
/** Await startup before reading canonical truth; the returned resolver itself is synchronous. */
export async function getPluginQuestionTypeResolver(): Promise<Host["resolveQuestionType"]> {
	return (await getPluginHost()).resolveQuestionType;
}
/** The transport's host, with the vault's plugin sync around enable, disable, refresh and operations (ADR 0007). */
async function syncedPluginHost(): Promise<Host> {
	const host = await getPluginHost();
	return {
		...host,
		async setEnabled(id: string, enabled: boolean) {
			const sync = activePluginSync();
			if (enabled && sync) await sync.beforeEnable(id);
			await host.setEnabled(id, enabled);
			if (!enabled) sync?.afterDisable(id);
		},
		async refresh() {
			await host.refresh();
			await activePluginSync()?.afterRefresh();
		},
		// The community switch (upstream 0.9) starts or stops every community plugin at once:
		// the vault's plugin sync follows like after a refresh.
		async setCommunityEnabled(enabled: boolean, options?: { background: boolean }) {
			try { await host.setCommunityEnabled(enabled, options); }
			finally { await activePluginSync()?.afterRefresh(); }
		},
		// Catalog installs and uninstalls change the community package list like a refresh does.
		async installFromCatalog(...args: Parameters<Host["installFromCatalog"]>) {
			try { return await host.installFromCatalog(...args); }
			finally { await activePluginSync()?.afterRefresh(); }
		},
		async uninstallFromCatalog(...args: Parameters<Host["uninstallFromCatalog"]>) {
			try { await host.uninstallFromCatalog(...args); }
			finally { await activePluginSync()?.afterRefresh(); }
		},
		async call(id: string, operation: string, input?: unknown) {
			try { return await host.call(id, operation, input); }
			finally { activePluginSync()?.touched(id); }
		},
	};
}
export const pluginTransport = createPluginTransport({ getHost: syncedPluginHost, directory: pluginDirectory });

export const communityPluginCatalog = createCommunityPluginCatalog({ getHost: syncedPluginHost, appVersion: packageJson.version, coreIds: core.ids });
