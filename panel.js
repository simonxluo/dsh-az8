/**
 * dsh-az8 — 面板 API 与媒体路由（docs/design.md §4.2）。
 *
 * GET  /_dsh/dsh-az8/state    面板全量快照（settings + projects + runs + assets）
 * GET  /_dsh/dsh-az8/credits  活查余额（5 分钟缓存；journal 齐全的 run 详情零 CLI）
 * GET  /_dsh/dsh-az8/detail?run=r9  运行详情：流程时间线 / 工作流 / 参数 / 产物 / 中间产物（design §4.3）
 * GET  /_dsh/dsh-az8/cache?node=&ext=  中间产物与引用的预览缓存
 * GET  /_dsh/dsh-az8/media?id=a9  产物媒体流（assetId 索引寻址，Range/206，视频可拖）
 * POST /_dsh/dsh-az8/state    { action: 'set-settings', patch }（校验走 store.settingsPatch）
 *
 * 访问控制沿用 dsh-myinfo 的面板语义：仅回环、Host 必须是 localhost 名（防 DNS
 * rebinding）、POST 必须 JSON 且 Origin/Sec-Fetch-Site 合法（防跨站写入）。
 * 对话内出图与面板共用 media 路由：markdown 相对 URL（同源，无 CORS）。
 */
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as store from './store.js';

export const STATE_ROUTE = '/_dsh/dsh-az8/state';
export const CREDITS_ROUTE = '/_dsh/dsh-az8/credits';
export const MEDIA_ROUTE = '/_dsh/dsh-az8/media';
export const DETAIL_ROUTE = '/_dsh/dsh-az8/detail';
export const CACHE_ROUTE = '/_dsh/dsh-az8/cache';
export const MEDIA_URL = (assetId) => `${MEDIA_ROUTE}?id=${encodeURIComponent(assetId)}`;

/** 工具结果里的可贴 markdown：图片内嵌、其余给链接（dsh-comfyui 验证过的展示模式）。 */
export function markdownForAsset(asset) {
	const url = MEDIA_URL(asset.id);
	if (asset.kind === 'image') return `![AZ8 ${asset.filename}](${url})`;
	return `[AZ8 ${asset.kind}: ${asset.filename}](${url})`;
}

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MIME_TYPES = {
	'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
	'video/mp4': '.mp4', 'video/webm': '.webm', 'audio/mpeg': '.mp3', 'audio/wav': '.wav',
};

// Headers have already been sent. On read errors or a client disconnect,
// pipeline closes both ends without attempting a second HTTP response.
function streamFile(file, response, options) {
	pipeline(createReadStream(file, options), response, err => {
		if (err && !response.destroyed) response.destroy();
	});
}

function sendJson(response, status, value) {
	const payload = JSON.stringify(value);
	response.writeHead(status, {
		'content-type': 'application/json',
		'cache-control': 'no-store',
		'content-length': Buffer.byteLength(payload),
	});
	response.end(payload);
}

function hostVerdict(host) {
	if (typeof host !== 'string' || host.trim() === '') return undefined;
	const text = host.trim().toLowerCase();
	const name = text.startsWith('[') ? text.slice(0, text.indexOf(']') + 1) : text.split(':')[0];
	return LOCAL_HOSTNAMES.has(name) ? undefined : `host "${host}" is not a localhost name`;
}

function loopVerdict(request) {
	const remote = String(request.socket?.remoteAddress ?? '');
	if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
		return 'az8 panel is localhost-only';
	}
	return hostVerdict(request.headers.host);
}

function postVerdict(headers) {
	if (!String(headers['content-type'] ?? '').toLowerCase().includes('application/json')) {
		return { status: 415, message: 'application/json only' };
	}
	const origin = headers.origin;
	if (typeof origin === 'string' && origin.trim() !== '') {
		let url;
		try { url = new URL(origin); } catch { url = undefined; }
		if (url !== undefined && (url.protocol === 'http:' || url.protocol === 'https:')
			&& !LOCAL_HOSTNAMES.has(url.hostname.toLowerCase())) {
			return { status: 403, message: `origin "${origin}" is not allowed` };
		}
	}
	const site = headers['sec-fetch-site'];
	if (typeof site === 'string' && site !== '' && site !== 'same-origin' && site !== 'none') {
		return { status: 403, message: `a ${site} request may not write az8 data` };
	}
	return undefined;
}

function readJsonBody(request) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		request.on('data', (chunk) => {
			size += chunk.length;
			if (size > 64 * 1024) { reject(new Error('body too large')); request.destroy(); return; }
			chunks.push(chunk);
		});
		request.on('end', () => {
			try { resolve(chunks.length === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
			catch (error) { reject(new Error(`invalid JSON: ${String(error?.message ?? error).split('\n', 1)[0]}`)); }
		});
		request.on('error', reject);
	});
}

function panelSnapshot() {
	const state = store.loadState();
	return {
		ok: true,
		settings: state.settings,
		projects: state.projectsCache,
		runs: state.runs.slice(0, 60),
		assets: state.assets.map((a) => ({ ...a, url: MEDIA_URL(a.id) })),
		limits: { runs: store.RUN_LIMIT, assets: store.ASSET_LIMIT },
	};
}

/** 解析 Range 头；返回 {start,end} 或 undefined。 */
function parseRange(header, size) {
	const match = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
	if (match === null) return undefined;
	const start = match[1] === '' ? undefined : Number(match[1]);
	const end = match[2] === '' ? undefined : Number(match[2]);
	if (start === undefined && end === undefined) return undefined;
	let from = start ?? Math.max(0, size - (end ?? 0));
	let to = end === undefined ? size - 1 : Math.min(end, size - 1);
	if (start === undefined) { from = Math.max(0, size - (end ?? 0)); to = size - 1; }
	if (!Number.isFinite(from) || !Number.isFinite(to) || from > to || from >= size) return null;
	return { start: from, end: to };
}

function serveMedia(request, response, query) {
	const id = query.get('id') ?? '';
	const state = store.loadState();
	const asset = store.getAsset(state, id);
	if (asset === undefined) { sendJson(response, 404, { ok: false, error: `unknown asset id "${id}"` }); return; }
	const file = join(store.getAssetsDir(), asset.filename);
	stat(file).then((info) => {
		const size = info.size;
		const mime = asset.mime !== '' && MIME_TYPES.hasOwnProperty(asset.mime) ? asset.mime : (asset.mime || 'application/octet-stream');
		const base = {
			'content-type': mime,
			'accept-ranges': 'bytes',
			'cache-control': 'private, max-age=86400',
		};
		if (request.method === 'HEAD') {
			response.writeHead(200, { ...base, 'content-length': size });
			response.end();
			return;
		}
		const range = parseRange(request.headers.range, size);
		if (range === null) {
			response.writeHead(416, { 'content-range': `bytes */${size}` });
			response.end();
			return;
		}
		if (range === undefined) {
			response.writeHead(200, { ...base, 'content-length': size });
			streamFile(file, response);
			return;
		}
		response.writeHead(206, {
			...base,
			'content-length': range.end - range.start + 1,
			'content-range': `bytes ${range.start}-${range.end}/${size}`,
		});
		streamFile(file, response, { start: range.start, end: range.end });
	}).catch(() => {
		sendJson(response, 404, { ok: false, error: `asset file missing on disk: ${asset.filename}` });
	});
}

/**
 * 路由处理器兜底：dsh-host-webserver 不捕获 handler 异常，任何 throw 都会变成
 * 宿主进程的 fatal load failure——所以每个 handler 全包 try/catch，绝不允许漏网。
 * store.StoreError 是"请求本身不成立"（run 不存在等），回 4xx 而不是 500。
 */
function guarded(handler) {
	return async (request, response) => {
		try {
			await handler(request, response);
		} catch (error) {
			try {
				if (response.headersSent) { response.end(); return; }
				const message = String(error?.message ?? error).split('\n', 1)[0];
				const status = error instanceof store.StoreError ? (/不存在|需要|没有/.test(message) ? 404 : 400) : 500;
				sendJson(response, status, { ok: false, error: message });
			} catch { /* 响应已不可写 */ }
		}
	};
}

export function installPanelWeb(ctx, orch, creditsProvider) {
	ctx.inject(['webServer'], (webCtx) => {
		let creditsCache = { at: 0, value: null };
		let creditsRequest, projectRequest;
		webCtx.effect(() => webCtx.webServer.register({
			kind: 'exact',
			path: CREDITS_ROUTE,
			handler: guarded(async (request, response) => {
				const verdict = loopVerdict(request);
				if (verdict !== undefined) { sendJson(response, 403, { ok: false, error: verdict }); return; }
				if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return; }
				// 5 分钟缓存：credits 轮询太勤会高频 spawn az8，触发 refresh token 重用检测。
				if (Date.now() - creditsCache.at > 300_000) {
					try {
						creditsRequest ??= Promise.resolve().then(creditsProvider).finally(() => { creditsRequest = null; });
						const status = await creditsRequest;
						creditsCache = { at: Date.now(), value: status };
					} catch (error) {
						if (creditsCache.value === null) {
							sendJson(response, 502, { ok: false, error: String(error?.message ?? error).split('\n', 1)[0] });
							return;
						}
					}
				}
				sendJson(response, 200, { ok: true, credits: creditsCache.value?.credits ?? [], whoami: creditsCache.value?.whoami ?? null });
			}),
		}));

		webCtx.effect(() => webCtx.webServer.register({
			kind: 'exact',
			path: MEDIA_ROUTE,
			handler: guarded(async (request, response) => {
				const verdict = loopVerdict(request);
				if (verdict !== undefined) { sendJson(response, 403, { ok: false, error: verdict }); return; }
				if (request.method !== 'GET' && request.method !== 'HEAD') {
					response.writeHead(405, { allow: 'GET, HEAD' });
					response.end();
					return;
				}
				const url = new URL(request.url ?? '/', 'http://localhost');
				try {
					serveMedia(request, response, url.searchParams);
				} catch (error) {
					if (!response.headersSent) sendJson(response, 500, { ok: false, error: String(error?.message ?? error).split('\n', 1)[0] });
					else response.end();
				}
			}),
		}));

		webCtx.effect(() => webCtx.webServer.register({
			kind: 'exact',
			path: DETAIL_ROUTE,
			handler: guarded(async (request, response) => {
				const verdict = loopVerdict(request);
				if (verdict !== undefined) { sendJson(response, 403, { ok: false, error: verdict }); return; }
				if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return; }
				const url = new URL(request.url ?? '/', 'http://localhost');
				const runId = String(url.searchParams.get('run') ?? '');
				if (runId === '') { sendJson(response, 400, { ok: false, error: 'missing ?run=<runId>' }); return; }
				const detail = await orch.runDetail(runId);
				// 媒体 URL 在这里补（orchestrator 不认识路由）：产物按 asset.id，引用按 assetId。
				// 中间产物 / 画布引用的预览 URL 由 orchestrator 落 cache 时给出（item.url）。
				const withUrl = (item) => ({ ...item, url: item.url ?? (item.assetId ? MEDIA_URL(item.assetId) : item.id ? MEDIA_URL(item.id) : '') });
				sendJson(response, 200, {
					...detail, ok: true,
					assets: (detail.assets ?? []).map(withUrl),
					inputs: (detail.inputs ?? []).map(withUrl),
					intermediates: (detail.intermediates ?? []).map(withUrl),
				});
			}),
		}));

		webCtx.effect(() => webCtx.webServer.register({
			kind: 'exact',
			path: CACHE_ROUTE,
			handler: guarded(async (request, response) => {
				const verdict = loopVerdict(request);
				if (verdict !== undefined) { sendJson(response, 403, { ok: false, error: verdict }); return; }
				if (request.method !== 'GET' && request.method !== 'HEAD') {
					response.writeHead(405, { allow: 'GET, HEAD' });
					response.end();
					return;
				}
				const url = new URL(request.url ?? '/', 'http://localhost');
				// 预览缓存 key：v_<viewNodeId> / c_<coreNodeId>（orchestrator.previewCanvasNode 落盘时生成）
				const node = String(url.searchParams.get('node') ?? '').replace(/[^a-zA-Z0-9_-]/g, '_');
				const ext = String(url.searchParams.get('ext') ?? 'bin').replace(/[^a-zA-Z0-9]/g, '');
				if (node === '') { sendJson(response, 400, { ok: false, error: 'missing ?node=' }); return; }
				// 中间产物缓存按 node 名寻址，仅 cache 目录内，无穿越面。
				const file = join(store.getCacheDir(), `${node}.${ext}`);
				try {
					const info = await stat(file);
					if (info.size === 0) { response.writeHead(404, { 'cache-control': 'no-store' }); response.end(); return; }
					const mime = ext === 'png' ? 'image/png' : ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg'
						: ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : ext === 'mp4' ? 'video/mp4'
						: ext === 'webm' ? 'video/webm' : ext === 'mp3' ? 'audio/mpeg' : ext === 'wav' ? 'audio/wav'
						: 'application/octet-stream';
					const base = { 'content-type': mime, 'accept-ranges': 'bytes', 'cache-control': 'private, max-age=600' };
					const range = parseRange(request.headers.range, info.size);
					if (range === null) { response.writeHead(416, { 'content-range': `bytes */${info.size}` }); response.end(); return; }
					if (range === undefined) {
						response.writeHead(200, { ...base, 'content-length': info.size });
						if (request.method === 'HEAD') { response.end(); return; }
						streamFile(file, response);
						return;
					}
					response.writeHead(206, { ...base, 'content-length': range.end - range.start + 1, 'content-range': `bytes ${range.start}-${range.end}/${info.size}` });
					if (request.method === 'HEAD') { response.end(); return; }
					streamFile(file, response, { start: range.start, end: range.end });
				} catch {
					sendJson(response, 404, { ok: false, error: `no cached preview for node ${node}` });
				}
			}),
		}));

		webCtx.effect(() => webCtx.webServer.register({
			kind: 'exact',
			path: STATE_ROUTE,
			handler: guarded(async (request, response) => {
				try {
					const verdict = loopVerdict(request);
					if (verdict !== undefined) { sendJson(response, 403, { ok: false, error: verdict }); return; }
					if (request.method === 'GET') {
						// GET 时若面板要求刷新项目缓存，带 ?refresh=projects 活查一次（status 只读缓存，活查走 projectsList）。
						const url = new URL(request.url ?? '/', 'http://localhost');
						if (url.searchParams.get('refresh') === 'projects') {
							try {
								projectRequest ??= Promise.resolve().then(() => orch.projectsList()).finally(() => { projectRequest = null; });
								await projectRequest;
							} catch { /* 保留缓存 */ }
						}
						sendJson(response, 200, panelSnapshot());
						return;
					}
					if (request.method !== 'POST') { response.writeHead(405, { allow: 'GET, POST' }); response.end(); return; }
					const post = postVerdict(request.headers);
					if (post !== undefined) { sendJson(response, post.status, { ok: false, error: post.message }); return; }
					const body = await readJsonBody(request);
					if (body?.action !== 'set-settings') {
						sendJson(response, 400, { ok: false, error: `unknown action "${String(body?.action ?? '')}"` });
						return;
					}
					const patch = store.settingsPatch(body.patch ?? {});
					await store.mutate((state) => { Object.assign(state.settings, patch); });
					sendJson(response, 200, { ok: true, value: patch });
				} catch (error) {
					if (!response.headersSent) sendJson(response, error?.name === 'StoreError' ? 400 : 500, { ok: false, error: String(error?.message ?? error).split('\n', 1)[0] });
					else response.end();
				}
			}),
		}));
	});
}
