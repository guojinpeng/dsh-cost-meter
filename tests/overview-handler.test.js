import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOverviewCache } from '../src/server/overview-cache.js';
import { createOverviewHandler } from '../src/server/overview.js';

/** Minimal HTTP stand-ins: only what the handler reads and writes. */
function harness(cache) {
	const logs = {
		locate: () => new Map(),
		stampOf: () => null,
		foldCached: async () => null,
		listCached: () => [],
		titleOf: async () => undefined,
	};
	const connection = { requestRejection: () => undefined };
	const sessionQuery = { listSessions: async () => [] };
	const handler = createOverviewHandler(connection, sessionQuery, undefined, () => undefined, logs, cache);
	const call = async (url) => {
		let head = null;
		let body = '';
		const res = {
			writeHead: (status, headers) => {
				head = { status, headers };
			},
			end: (text) => {
				body = text;
			},
		};
		await handler({ url, method: 'GET', headers: {} }, res);
		return { status: head.status, body: JSON.parse(body) };
	};
	return { call };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('repeat requests reuse the cached payload and refresh recomputes it', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gdcc-handler-'));
	const { call } = harness(createOverviewCache(dir));
	const first = await call('/overview?days=30');
	assert.equal(first.status, 200);
	await wait(5);
	const second = await call('/overview?days=30');
	assert.equal(second.body.generatedAt, first.body.generatedAt);
	// The page shows a cache badge only when the payload came from the cache.
	assert.equal(first.body.cached, undefined);
	assert.equal(second.body.cached, true);
	await wait(5);
	const forced = await call('/overview?days=30&refresh=1');
	assert.equal(forced.status, 200);
	assert.notEqual(forced.body.generatedAt, first.body.generatedAt);
	assert.equal(forced.body.cached, undefined);
	// The refreshed payload replaces the cached one.
	const third = await call('/overview?days=30');
	assert.equal(third.body.generatedAt, forced.body.generatedAt);
	assert.deepEqual(readdirSync(dir), ['30-day-statistics.json']);
});

test('prototype keys and a custom range without dates are rejected', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gdcc-handler-'));
	const { call } = harness(createOverviewCache(dir));
	for (const url of ['/overview?days=toString', '/overview?days=__proto__', '/overview?days=custom']) {
		const result = await call(url);
		assert.equal(result.status, 400, url);
	}
});

test('a custom range is never cached and an inverted range is rejected', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gdcc-handler-'));
	const { call } = harness(createOverviewCache(dir));
	const custom = await call('/overview?start=2026-10-01&end=2026-10-03');
	assert.equal(custom.status, 200);
	assert.equal(custom.body.range, 'custom');
	assert.equal(custom.body.start, '2026-10-01');
	assert.equal(custom.body.end, '2026-10-03');
	assert.equal(custom.body.billedDays, 0);
	assert.deepEqual(readdirSync(dir), []);
	const inverted = await call('/overview?start=2026-10-05&end=2026-10-01');
	assert.equal(inverted.status, 400);
	const bogus = await call('/overview?start=2026-10-05&end=2026-02-31');
	assert.equal(bogus.status, 400);
	const badRange = await call('/overview?days=1');
	assert.equal(badRange.status, 400);
});
test('concurrent forced loads of all five ranges fold the sessions once', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gdcc-handler-'));
	let folds = 0;
	const logs = {
		locate: () => new Map([['s1', { path: 'session.v1.jsonl.zstd', zstd: true }]]),
		stampOf: () => 'stamp',
		foldCached: async () => {
			folds++;
			await wait(10);
			return { states: { cost: { byTime: {}, skippedTurns: 0 } }, title: undefined };
		},
		listCached: () => [],
		titleOf: async () => undefined,
	};
	const connection = { requestRejection: () => undefined };
	const sessionQuery = { listSessions: async () => [{ header: { id: 's1' }, persisted: true }] };
	const handler = createOverviewHandler(connection, sessionQuery, undefined, () => undefined, logs, createOverviewCache(dir));
	const call = async (url) => {
		let head = null;
		let body = '';
		const res = { writeHead: (status) => (head = { status }), end: (text) => (body = text) };
		await handler({ url, method: 'GET', headers: {} }, res);
		return { status: head.status, body: JSON.parse(body) };
	};
	const results = await Promise.all(
		['today', '7', '30', '90', 'all'].map((range) => call('/overview?days=' + range + '&refresh=1')),
	);
	for (const result of results) assert.equal(result.status, 200);
	assert.equal(folds, 1, 'one fold pass serves every range');
});

test('a persisted session is counted from the shared cost state', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gdcc-handler-'));
	const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
	const state = {
		byTime: {
			'deepseek/deepseek-chat': {
				[day]: { uncachedInputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			},
		},
		skippedTurns: 0,
	};
	const logs = {
		locate: () => new Map([['s1', { path: 'session.v1.jsonl.zstd', zstd: true }]]),
		stampOf: () => 'stamp',
		foldCached: async () => ({ states: { cost: state }, title: '每日报表' }),
		listCached: () => [],
		titleOf: async () => undefined,
	};
	const connection = { requestRejection: () => undefined };
	const sessionQuery = { listSessions: async () => [{ header: { id: 's1', createdAt: day }, persisted: true }] };
	const handler = createOverviewHandler(connection, sessionQuery, undefined, () => undefined, logs, createOverviewCache(dir));
	const call = async (url) => {
		let head = null;
		let body = '';
		const res = { writeHead: (status) => (head = { status }), end: (text) => (body = text) };
		await handler({ url, method: 'GET', headers: {} }, res);
		return { status: head.status, body: JSON.parse(body) };
	};
	const result = await call('/overview?days=30&refresh=1');
	assert.equal(result.status, 200);
	assert.equal(result.body.counts.sessions, 1);
	assert.equal(result.body.view.totalTokens, 1000000);
	assert.equal(result.body.sessions[0].id, 's1');
	assert.equal(result.body.sessions[0].title, '每日报表');
});

test('a deleted session keeps counting from its cached state', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'gdcc-handler-'));
	const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
	const state = {
		byTime: {
			'deepseek/deepseek-chat': {
				[day]: { uncachedInputTokens: 1000000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
			},
		},
		skippedTurns: 0,
	};
	const logs = {
		locate: () => new Map(),
		stampOf: () => null,
		foldCached: async () => null,
		listCached: () => [{ id: 'gone', states: { cost: state }, title: '旧会话' }],
		titleOf: async () => undefined,
	};
	const connection = { requestRejection: () => undefined };
	const sessionQuery = { listSessions: async () => [] };
	const handler = createOverviewHandler(connection, sessionQuery, undefined, () => undefined, logs, createOverviewCache(dir));
	const call = async (url) => {
		let head = null;
		let body = '';
		const res = { writeHead: (status) => (head = { status }), end: (text) => (body = text) };
		await handler({ url, method: 'GET', headers: {} }, res);
		return { status: head.status, body: JSON.parse(body) };
	};
	const result = await call('/overview?days=30&refresh=1');
	assert.equal(result.status, 200);
	assert.equal(result.body.counts.sessions, 1, 'the deleted session still counts');
	assert.equal(result.body.view.totalTokens, 1000000);
	assert.equal(result.body.sessions[0].id, 'gone');
	assert.equal(result.body.sessions[0].deleted, true, 'the row is marked deleted');
	assert.equal(result.body.sessions[0].title, '旧会话');
	assert.equal(result.body.sessions[0].createdAt, Date.parse(day + 'T00:00:00+08:00'));
});

