import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'dsh-az8-v2-'));
const file = process.env.DSH_AZ8_STATE = join(dir, 'state.json');
const store = await import('../store.js');

for (const invalid of [
	{ schemaVersion: 1 }, { schemaVersion: 3 }, { schemaVersion: 2 },
	{ ...store.defaultState(), assets: [{}] },
	{ ...store.defaultState(), runs: [{ id: 'r1' }] },
	{ ...store.defaultState(), canvasCache: [] },
	{ ...store.defaultState(), settings: { maxAutoCredits: '100' } },
	null,
]) {
	const raw = JSON.stringify(invalid);
	await writeFile(file, raw);
	assert.throws(() => store.loadState(), store.StoreError);
	await assert.rejects(store.mutate(() => assert.fail('invalid state reached writer')), store.StoreError);
	assert.equal(await readFile(file, 'utf8'), raw);
	assert.deepEqual(await readdir(dir), ['state.json']);
}

await rm(file);
await store.mutate((s) => {
	store.appendAsset(s, { runId: 'manual', source: 'imported' });
	store.appendAsset(s, { runId: 'r1', refs: ['a1'], source: 'generated' });
	store.appendAsset(s, { runId: 'r2', refs: ['a2'], source: 'generated' });
});
assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), store.loadState());
const lin = store.lineageOf(store.loadState(), 'a2');
assert.deepEqual(lin.refs.map(a => a.id), ['a1']);
assert.deepEqual(lin.derived.map(a => a.id), ['a3']);
const broken = store.lineageOf(store.loadState(), 'a9'); // 不存在
assert.equal(broken.asset, null);

// 3) canvasCache TTL（mutate 是异步事务，需 await 保证先落盘再读）
await store.mutate((s) => store.setCanvasCache(s, 'p1', [{ id: 'n1' }]));
assert.ok(store.getCanvasCache(store.loadState(), 'p1', 300000));
assert.equal(store.getCanvasCache(store.loadState(), 'p1', 300000, Date.now() + 400000), null);
assert.equal(store.getCanvasCache(store.loadState(), 'pX', 300000), null);
await rm(dir, { recursive: true });
console.log('schema.test.mjs OK');
