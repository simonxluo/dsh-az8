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
console.log('auth.test.mjs OK');

await rm(dir, { recursive: true, force: true });
