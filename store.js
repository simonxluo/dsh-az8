/**
 * dsh-az8 — 状态存储（docs/design.md §2.1）。
 *
 * state.json（0600，tmp+rename 原子写）承载 settings / projectsCache / runs journal /
 * assets 索引 / meta 水位线。所有写入经 mutate() 串行事务；文件缺失的资产条目标记
 * missing 而不是删除（面板显示占位）。路径解析：显式 env（测试用）> 插件配置 > 默认
 * $DSH_HOME/integrations/dsh-az8/。
 */
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export class StoreError extends Error {
	constructor(message) {
		super(message);
		this.name = 'StoreError';
	}
}

export const RUN_LIMIT = 200;
export const ASSET_LIMIT = 500;

const SETTINGS_LIMITS = {
	maxAutoCredits: { min: 0, max: 100_000 },
	waitTimeoutMs: { min: 5_000, max: 900_000 },
	panelPollMs: { min: 1_000, max: 60_000 },
	creditsTtlMs: { min: 5_000, max: 600_000 },
	canvasCacheTtlMs: { min: 30_000, max: 3_600_000 },
};

// --- 路径 -------------------------------------------------------------------

let stateFile = '';
let assetsDir = '';
let skillsDir = '';

export function setPaths(config = {}) {
	const home = process.env.DSH_HOME ?? join(homedir(), '.dsh');
	const base = join(home, 'integrations', 'dsh-az8');
	stateFile = process.env.DSH_AZ8_STATE
		?? (typeof config.stateFile === 'string' && config.stateFile.trim() !== '' ? config.stateFile.trim() : join(base, 'state.json'));
	assetsDir = process.env.DSH_AZ8_ASSETS
		?? (typeof config.assetsDir === 'string' && config.assetsDir.trim() !== '' ? config.assetsDir.trim() : join(base, 'assets'));
	skillsDir = process.env.DSH_AZ8_SKILLS
		?? (typeof config.skillsDir === 'string' && config.skillsDir.trim() !== '' ? config.skillsDir.trim() : join(base, 'skills'));
}

export function getStateFile() { return stateFile || (setPaths({}), stateFile); }
export function getAssetsDir() { return assetsDir || (setPaths({}), assetsDir); }
export function getSkillsDir() { return skillsDir || (setPaths({}), skillsDir); }
/** 画布产物预览缓存目录（中间产物按 coreNodeId 落一份，不进 assets 索引）。 */
export function getCacheDir() { return join(getAssetsDir(), '.cache'); }

// --- 默认状态 ----------------------------------------------------------------

export function defaultState() {
	return {
		schemaVersion: 2,
		settings: {
			defaultProjectId: '',
			maxAutoCredits: 30,
			waitTimeoutMs: 180_000,
			panelPollMs: 5_000,
			creditsTtlMs: 60_000,
			canvasCacheTtlMs: 300_000,
		},
		projectsCache: [],
		runs: [],
		assets: [],
		canvasCache: {},
		meta: { idSeq: { r: 0, a: 0 }, updatedAt: '' },
	};
}

const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const ids = (list) => Array.isArray(list) && list.every((id) => typeof id === 'string');

function checkState(state) {
	if (state?.schemaVersion !== 2) throw new StoreError('state.json 需要 schemaVersion 2，请先检查文件版本');
	const { settings, meta, runs, assets, canvasCache, projectsCache } = state;
	if (!record(settings) || typeof settings.defaultProjectId !== 'string'
		|| !Object.entries(SETTINGS_LIMITS).every(([key, { min, max }]) =>
			Number.isInteger(settings[key]) && settings[key] >= min && settings[key] <= max)
		|| !record(canvasCache) || !Array.isArray(projectsCache) || !projectsCache.every(record)
		|| !record(meta?.idSeq) || !Array.isArray(runs) || !Array.isArray(assets)) {
		throw new StoreError('state.json 结构不完整，请检查设置、缓存和索引');
	}
	for (const [prefix, entries] of [['a', assets], ['r', runs]]) {
		const seq = meta.idSeq[prefix];
		const seen = new Set();
		if (!Number.isSafeInteger(seq) || seq < 0) throw new StoreError('state.json 编号无效');
		for (const entry of entries) {
			const id = entry?.id;
			if (typeof id !== 'string' || id[0] !== prefix || !/^[1-9]\d*$/.test(id.slice(1))
				|| Number(id.slice(1)) > seq || seen.has(id) || !ids(entry.refs)) {
				throw new StoreError('state.json 编号或引用无效');
			}
			seen.add(id);
		}
	}
	if (!runs.every((r) => ids(r.assets) && record(r.timeline) && Array.isArray(r.references) && r.references.every(record))
		|| !assets.every((a) => ['imported', 'generated'].includes(a.source)
			&& typeof a.contentId === 'string' && typeof a.groupId === 'string' && typeof a.groupName === 'string')) {
		throw new StoreError('state.json 运行日志或资产不完整');
	}
	return state;
}

export function loadState() {
	try {
		return checkState(JSON.parse(readFileSync(getStateFile(), 'utf8')));
	} catch (error) {
		if (error.code === 'ENOENT') return defaultState();
		if (error instanceof StoreError) throw error;
		throw new StoreError('state.json 读取或解析失败，请检查原文件');
	}
}

async function saveState(state) {
	const file = getStateFile();
	state.meta.updatedAt = new Date().toISOString();
	await mkdir(dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	await writeFile(tmp, JSON.stringify(state, null, '\t') + '\n', { mode: 0o600 });
	await rename(tmp, file);
}

// 串行事务：同一进程内 mutate 排队执行，避免并发写覆盖。
let queue = Promise.resolve();

export function mutate(fn) {
	const next = queue.then(async () => {
		const state = loadState();
		const result = await fn(state);
		await saveState(state);
		return result;
	});
	queue = next.then(() => undefined, () => undefined);
	return next;
}

// --- 水位线 id（prefix r/a，不复用已删 id）--------------------------------------

function nextId(state, prefix) {
	const next = state.meta.idSeq[prefix] + 1;
	if (!Number.isSafeInteger(next)) throw new StoreError('状态编号超出范围');
	state.meta.idSeq[prefix] = next;
	return prefix + next;
}

// --- settings ----------------------------------------------------------------

export function settingsPatch(patch = {}) {
	const out = {};
	if (patch.defaultProjectId !== undefined) {
		if (typeof patch.defaultProjectId !== 'string') throw new StoreError('defaultProjectId 需是字符串');
		out.defaultProjectId = patch.defaultProjectId.trim();
	}
	for (const key of Object.keys(SETTINGS_LIMITS)) {
		if (patch[key] === undefined) continue;
		const value = Number(patch[key]);
		if (!Number.isFinite(value) || value < SETTINGS_LIMITS[key].min || value > SETTINGS_LIMITS[key].max) {
			const { min, max } = SETTINGS_LIMITS[key];
			throw new StoreError(`${key} 需是 ${min}~${max} 之间的数字`);
		}
		out[key] = Math.round(value);
	}
	if (Object.keys(out).length === 0) throw new StoreError('settings patch 里没有可识别的字段');
	return out;
}

// --- runs journal / assets ------------------------------------------------------

export function appendRun(state, fields) {
	const run = {
		assets: [], refs: [], timeline: {}, references: [], detail: null, facts: null,
		...fields, id: nextId(state, 'r'),
	};
	state.runs.unshift(run);
	if (state.runs.length > RUN_LIMIT) state.runs.length = RUN_LIMIT;
	return run;
}

export function patchRun(state, runId, patch) {
	const run = state.runs.find((x) => x.id === runId);
	if (run === undefined) throw new StoreError(`run ${runId} 不存在`);
	const { timeline, ...fields } = patch;
	if (timeline) Object.assign(run.timeline, timeline);
	Object.assign(run, fields);
	return run;
}

export function getRun(state, runId) {
	return state.runs.find((x) => x.id === runId);
}

export function appendAsset(state, fields) {
	const asset = {
		refs: [], contentId: '', groupId: '', groupName: '',
		...fields, id: nextId(state, 'a'),
	};
	state.assets.unshift(asset);
	if (state.assets.length > ASSET_LIMIT) state.assets.length = ASSET_LIMIT;
	return asset;
}

export function getAsset(state, assetId) {
	return state.assets.find((x) => x.id === assetId);
}

export function setProjectsCache(state, projects) {
	state.projectsCache = projects.map((p) => ({
		id: String(p.id ?? ''),
		name: String(p.name ?? ''),
		role: String(p.role ?? ''),
		updatedAt: String(p.updatedAt ?? ''),
	})).filter((p) => p.id !== '');
}

// 资产血缘：直接引用（refs）与被引用（derived）。
export function lineageOf(state, assetId) {
	const asset = state.assets.find((a) => a.id === assetId) ?? null;
	if (asset === null) return { asset: null, refs: [], derived: [] };
	const refs = asset.refs.map((id) => state.assets.find((a) => a.id === id))
		.filter((a) => a !== undefined);
	const derived = state.assets.filter((a) => a.refs.includes(assetId));
	return { asset, refs, derived };
}

export function setCanvasCache(state, projectId, nodes) {
	state.canvasCache[String(projectId)] = { nodes, fetchedAt: new Date().toISOString() };
}

export function getCanvasCache(state, projectId, ttlMs, now = Date.now()) {
	const entry = state.canvasCache[String(projectId)];
	if (entry === undefined) return null;
	if (now - Date.parse(entry.fetchedAt) > ttlMs) return null;
	return entry;
}
