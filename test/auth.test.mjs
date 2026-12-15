/**
 * 0.3.0 单飞/断路器单测：node test/auth.test.mjs
 * fake runner 记录调用次序，验证并发只串行、auth-expired 快速失败。
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'dsh-az8-auth-'));
process.env.DSH_AZ8_STATE = join(dir, 'state.json');
const { createOrchestrator } = await import('../orchestrator.js');
const { SERIALIZE_MAX_MS } = await import('../cli.js');

const calls = [];
let inFlight = 0, maxInFlight = 0;
const fakeRunner = async (args) => {
	calls.push(args.join(' '));
	inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
	await new Promise(r => setTimeout(r, 20));
	inFlight--;
	if (args[0] === 'projects') return { exitCode: 0, killed: false, classification: 'ok', stdout: '', stderr: 'The Refresh Token session can no longer be used safely. Run az8 logout, then login again.', json: null };
	if (args[0] === 'whoami') return { exitCode: 0, killed: false, classification: 'ok', stdout: '{}', stderr: '', json: {} };
	return { exitCode: 0, killed: false, classification: 'ok', stdout: '{}', stderr: '', json: {} };
};
const orch = createOrchestrator({ runner: fakeRunner, logger: { info(){} } });

// 1) 并发读全部串行
await Promise.all([orch.credits().catch(()=>{}), orch.credits().catch(()=>{}), orch.credits().catch(()=>{})]);
assert.equal(maxInFlight, 1);

// 2) auth-expired 检测 → 断路 → 后续零 CLI
await assert.rejects(orch.projectsList(), (e) => e.code === 'auth-expired');
const before = calls.length;
await assert.rejects(orch.credits(), (e) => e.code === 'auth-expired');
assert.equal(calls.length, before);            // 断路期无新调用

// 3) resetAuthGate 后恢复（whoami 成功）
orch.resetAuthGate();
const st = await orch.status();
assert.equal(st.authExpired, false);

// 4) 长等待不占队列：timeoutMs > SERIALIZE_MAX_MS 的调用绕过串行链，
//    否则一次最长 15 分钟的 waitWorkflowRun 会饿死面板轮询（v0.2.2 保证，合并后保留）。
const calls2 = [];
let inFlight2 = 0, maxInFlight2 = 0;
const runner2 = async (args) => {
	calls2.push(args.join(' '));
	inFlight2++; maxInFlight2 = Math.max(maxInFlight2, inFlight2);
	await new Promise((r) => setTimeout(r, 20));
	inFlight2--;
	return { exitCode: 0, killed: false, classification: 'ok', stdout: '{}', stderr: '', json: {} };
};
const orch2 = createOrchestrator({ runner: runner2, logger: { info() {} } });
const long = orch2.runCliForTest(['session', 'operation', 'waitWorkflowRun'], { timeoutMs: SERIALIZE_MAX_MS + 1 });
const short = orch2.runCliForTest(['whoami'], { timeoutMs: 30_000 });
await Promise.all([long, short]);
assert.equal(maxInFlight2, 2, '长等待与短命令应可并发（长等待不占队列）');
assert.equal(calls2.filter((c) => c === 'whoami').length, 1);
const longOnly = await orch2.runCliForTest(['session', 'operation', 'waitWorkflowRun'], { timeoutMs: SERIALIZE_MAX_MS + 1 });
assert.equal(longOnly.exitCode, 0);

// 5) 切会话前先等飞行中的 session 长等待落地（否则 waitWorkflowRun 会跑在错误会话上 / 被 close 打断）；
//    不走 session 的长调用（canvas download）不阻塞切会话。
const t0 = Date.now();
const trace = []; // { cmd, start, end }
const runner3 = async (args) => {
	const isWait = args[0] === 'session' && args[1] === 'operation';
	const isDownload = args[0] === 'canvas' && args[1] === 'download';
	const entry = { cmd: args.slice(0, args[1] === 'operation' ? 3 : 2).join(' '), start: Date.now() - t0, end: null };
	trace.push(entry);
	await new Promise((r) => setTimeout(r, isWait || isDownload ? 80 : 5));
	entry.end = Date.now() - t0;
	return { exitCode: 0, killed: false, classification: 'ok', stdout: '{}', stderr: '', json: {} };
};
const orch3 = createOrchestrator({ runner: runner3, logger: { info() {} } });
await orch3.ensureSession('p1');
const waitOp = orch3.runCliForTest(['session', 'operation', 'waitWorkflowRun'], { timeoutMs: SERIALIZE_MAX_MS + 1 });
await new Promise((r) => setTimeout(r, 10)); // 让长等待先起飞
const switchP2 = orch3.ensureSession('p2');
await Promise.all([waitOp, switchP2]);
const waitEntry = trace.find((e) => e.cmd === 'session operation waitWorkflowRun');
const closeEntry = trace.find((e) => e.cmd === 'session close');
assert.ok(waitEntry && closeEntry, '应有 waitWorkflowRun 与随后的 session close');
assert.ok(closeEntry.start >= waitEntry.end, `session close（${closeEntry.start}ms）必须等 waitWorkflowRun 落地（${waitEntry.end}ms）`);
assert.ok(trace.some((e) => e.cmd === 'session open' && e.start >= waitEntry.end), 'session open p2 必须在长等待之后');
// 对照：canvas download 是长调用但不绑定 session，切会话不必等它
const markBeforeDownload = trace.length;
const download = orch3.runCliForTest(['canvas', 'download', 'p1', '--output', '/tmp/x.png'], { timeoutMs: SERIALIZE_MAX_MS + 1 });
await new Promise((r) => setTimeout(r, 10));
await orch3.ensureSession('p3');
const dlEntry = trace.slice(markBeforeDownload).find((e) => e.cmd === 'canvas download');
const close3 = trace.slice(markBeforeDownload).find((e) => e.cmd === 'session close');
await download;
assert.ok(dlEntry && close3 && close3.end < dlEntry.end, `切会话不应被 canvas download 阻塞（close 结束 ${close3?.end}ms，download 结束 ${dlEntry?.end}ms）`);

// 6) 会话级互斥锁：持锁序列（waitRun 持 p1 会话）执行期间，另一个要切会话的序列（definitions p2）
//    必须等它结束；同时面板轮询 status() 不需要会话，不被锁阻塞（长等待也不占 cliQueue）。
const store6 = await import('../store.js');
await store6.mutate((s) => store6.appendRun(s, { id: 'r1', projectId: 'p1', projectName: 'p1', target: 'image', prompt: 'x', definitionId: '', definitionName: '', status: 'running', viewNodeId: 'vn-1', workflowRunId: 'wr-1', assets: [], startedAt: '', endedAt: '', error: null, confirm: null, refs: [] }));
const t6 = Date.now();
const trace6 = [];
const ok6 = (json) => ({ exitCode: 0, killed: false, classification: 'ok', stdout: JSON.stringify(json), stderr: '', json });
const runner6 = async (args) => {
	const cmd = args[0] === 'session' && args[1] === 'operation' ? `session operation ${args[2]}` : args.slice(0, args[1] === 'open' ? 3 : 2).join(' ');
	const entry = { cmd, start: Date.now() - t6, end: null };
	trace6.push(entry);
	const isWait = cmd === 'session operation waitWorkflowRun';
	await new Promise((r) => setTimeout(r, isWait ? 80 : 5));
	entry.end = Date.now() - t6;
	if (args[0] === 'session' && args[1] === 'current') return ok6({ active: true });
	if (args[0] === 'session' && args[2] === 'capabilities.summary') return ok6({ operations: [{ name: 'waitWorkflowRun' }] });
	if (args[0] === 'session' && args[2] === 'capabilities.detail') return ok6({ schema: { type: 'object', properties: { workflowRunId: {}, timeoutMs: {} } } });
	if (args[0] === 'session' && args[2] === 'workflowDefinitions.summary') return ok6({ definitions: [], pagination: { hasMore: false } });
	if (isWait) return ok6({ outcome: 'ok', result: { status: 'running' } });
	return ok6({});
};
const orch6 = createOrchestrator({ runner: runner6, logger: { info() {} } });
const waitSeq = orch6.waitRun('r1', 180_000); // 持会话锁直到观察窗结束；180s → 超时 240s > SERIALIZE_MAX_MS，绕行 cliQueue
// 紧接着（同一 tick）发起要切会话的序列：此时 waitWorkflowRun 还没起飞、awaitLongWaits 是空的——
// 只有会话锁能挡住它（否则 close/open p2 会排在 wait 前面，让 p1 的等待跑在 p2 会话上）。
const defsP2 = orch6.definitions({ projectId: 'p2' });
await new Promise((r) => setTimeout(r, 30)); // 等持锁序列进入 waitWorkflowRun
const pollStart = Date.now();
const waitEntryForPoll = trace6.find((e) => e.cmd === 'session operation waitWorkflowRun');
const st6 = await orch6.status(); // 面板轮询：不需要会话，不该被锁/长等待挡住
const pollMs = Date.now() - pollStart;
assert.ok(pollMs < 75, `status() 应在长等待期间立刻返回（用了 ${pollMs}ms；长等待 ${waitEntryForPoll?.end}ms）`);
assert.equal(st6.session.active, true);
await Promise.all([waitSeq, defsP2]);
const wait6 = trace6.find((e) => e.cmd === 'session operation waitWorkflowRun');
const close6 = trace6.find((e) => e.cmd === 'session close');
const openP2 = trace6.find((e) => e.cmd === 'session open p2');
assert.ok(wait6 && close6 && openP2, JSON.stringify(trace6.map((e) => e.cmd)));
assert.ok(close6.start >= wait6.end, `definitions(p2) 的 session close（${close6.start}ms）必须等持锁序列的 waitWorkflowRun 落地（${wait6.end}ms）`);
assert.ok(trace6.some((e) => (e.cmd === 'whoami' || e.cmd === 'credits') && e.start > wait6.start && e.start < wait6.end), 'status() 的 CLI 应发生在长等待飞行期间（证明未被阻塞）');

// 7) 异步 job 的预飞间隙：锁在 jobs.start 后释放，但 done 要先 caps()/opDetail()（冷缓存时是 CLI 调用）
//    才发 waitWorkflowRun。若不预热，这段间隙里 awaitLongWaits 是空的，definitions(p2) 会切走会话。
//    修法：jobs.start 前在锁内预热能力缓存，done 一启动就登记长等待。
const t7 = Date.now();
const trace7 = [];
const PLAN7 = [{ name: 'editGenerationDraft', input: { viewNodeId: 'vn-1' } }, { name: 'startGeneration', input: { viewNodeId: 'vn-1' } }];
const runner7 = async (args) => {
	const cmd = args[0] === 'session' && args[1] === 'operation' ? `session operation ${args[2]}` : args.slice(0, args[1] === 'open' ? 3 : 2).join(' ');
	const entry = { cmd, start: Date.now() - t7, end: null };
	trace7.push(entry);
	const isWait = cmd === 'session operation waitWorkflowRun';
	const isDetail = args[0] === 'session' && args[2] === 'capabilities.detail';
	await new Promise((r) => setTimeout(r, isWait ? 80 : isDetail ? 80 : 3)); // detail 慢：模拟冷缓存
	entry.end = Date.now() - t7;
	if (args[0] === 'session' && args[2] === 'capabilities.summary') return ok6({ operations: ['createGenerationTarget', 'planGeneration', 'startGeneration', 'waitWorkflowRun', 'getWorkflowRun'].map((name) => ({ name })) });
	if (isDetail) { const name = args.at(-1); return ok6({ name, schema: name === 'waitWorkflowRun' ? { type: 'object', properties: { workflowRunId: {}, timeoutMs: {} } } : { type: 'object', properties: {} } }); }
	if (args[0] === 'session' && args[2] === 'workflowDefinitions.summary') return ok6({ definitions: [], pagination: { hasMore: false } });
	if (args[0] === 'session' && args[1] === 'current') return ok6({ active: true });
	if (cmd === 'session operation createGenerationTarget') return ok6({ outcome: 'succeeded', result: { viewNodeId: 'vn-1' } });
	if (cmd === 'session operation planGeneration') return ok6({ outcome: 'succeeded', result: { alternatives: [], plan: { ready: true, issues: [], estimate: { credits: { total: 5, canAfford: true } }, operations: PLAN7 } } });
	if (cmd === 'session operation startGeneration') return ok6({ outcome: 'succeeded', result: { workflowRunId: 'wr-1' } });
	if (isWait) return ok6({ outcome: 'succeeded', result: { status: 'succeeded', usage: { credits: 5 }, outputs: [] } });
	return ok6({});
};
let jobDone7;
const orch7 = createOrchestrator({ runner: runner7, jobs: { start: (spec) => { const handle = spec.run(); jobDone7 = handle.done; return 'job-7'; } }, logger: { info() {} } });
const gen7 = orch7.generate({ prompt: 'x', target: 'image', projectId: 'p1', maxCredits: 100, mode: 'async', waitMs: 180_000 });
const defs7 = orch7.definitions({ projectId: 'p2' }); // 同一 tick：预飞间隙里就发起切会话
const bg7 = await gen7;
assert.equal(bg7.background?.jobId, 'job-7');
await Promise.all([defs7, jobDone7]);
const wait7 = trace7.find((e) => e.cmd === 'session operation waitWorkflowRun');
const close7 = trace7.find((e) => e.cmd === 'session close');
assert.ok(wait7 && close7, JSON.stringify(trace7.map((e) => e.cmd)));
assert.ok(close7.start >= wait7.end, `异步 job 起飞后 definitions(p2) 的 session close（${close7.start}ms）必须等 waitWorkflowRun 落地（${wait7.end}ms）`);
console.log('auth.test.mjs OK');

await rm(dir, { recursive: true, force: true });
