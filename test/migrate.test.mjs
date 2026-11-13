/**
 * 0.3.0 迁移/血缘/缓存单测：node test/migrate.test.mjs
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DSH_AZ8_STATE = join(await mkdtemp(join(tmpdir(), 'dsh-az8-v2-')), 'state.json');
const store = await import('../store.js');

// v1 状态：无 refs/source/canvasCache，schemaVersion 1
const v1 = {
	schemaVersion: 1,
	settings: { defaultProjectId: '', maxAutoCredits: 30, waitTimeoutMs: 180000, panelPollMs: 5000 },
	projectsCache: [],
	runs: [{ id: 'r1', projectId: 'p1', status: 'succeeded', assets: ['a1'] }],
	assets: [{ id: 'a1', runId: 'r1', kind: 'image', filename: 'r1-a1.png', bytes: 1, mime: 'image/png' },
	         { id: 'a2', runId: null, kind: 'image', filename: 'up.png', bytes: 1, mime: 'image/png' }],
	meta: { idSeq: { r: 1, a: 2 }, updatedAt: '' },
};
await writeFile(process.env.DSH_AZ8_STATE, JSON.stringify(v1));

// 1) 迁移：备份生成、字段补全、幂等
const r1 = await store.migrateToV2();
assert.equal(r1.migrated, true);
assert.ok(r1.backup.endsWith('state.json.v1.bak'));
const after = store.loadState();
assert.equal(after.schemaVersion, 2);
assert.deepEqual(after.assets[0].refs, []);
assert.equal(after.assets[0].source, 'generated');   // 有 runId → generated
assert.equal(after.assets[1].source, 'imported');    // 无 runId → imported
assert.deepEqual(after.runs[0].refs, []);
assert.deepEqual(after.canvasCache, {});
assert.equal(after.settings.creditsTtlMs, 60000);
const r2 = await store.migrateToV2();                 // 幂等
assert.equal(r2.migrated, false);

// 2) 血缘：a2 引用 a1；a3 派生自 a2
await store.mutate((s) => {
	store.appendAsset(s, { ...store.getAsset(s, 'a2'), refs: ['a1'] });
	store.appendAsset(s, { id: store.nextAssetId(s), runId: 'r1', refs: ['a2'], source: 'generated', kind: 'image' });
});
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
console.log('migrate.test.mjs OK');
