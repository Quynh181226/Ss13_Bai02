import {after, before, describe, it} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {getCurrentLocalDateTime} from '../src/date.js';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

const getFreePort = () =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const {port} = probe.address();
      probe.close(() => resolve(port));
    });
  });

async function startIsolatedServer(extraEnv = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'release-gate-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ...extraEnv,
      PORT: String(port),
      DB_PATH: join(tempDir, 'gate.db'),
    },
    stdio: 'ignore',
  });

  const rawFetch = (path, options = {}) => fetch(`${baseUrl}${path}`, options);

  const api = async (path, options = {}) => {
    const response = await rawFetch(path, {
      headers: {'content-type': 'application/json', ...(options.headers || {})},
      ...options,
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return {status: response.status, body};
  };

  const deadline = Date.now() + 5000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const health = await api('/api/health');
      if (health.status === 200) {
        ready = true;
        break;
      }
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (!ready) {
    child.kill();
    rmSync(tempDir, {recursive: true, force: true});
    throw new Error('Server failed to start within 5s');
  }

  const stop = async () => {
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        child.once('exit', resolve);
        child.kill();
      });
    }
    rmSync(tempDir, {recursive: true, force: true});
  };

  return {api, rawFetch, stop, child, baseUrl};
}

describe('Release Gate 1: Server stays alive on malformed/hostile input', () => {
  let server;
  before(async () => {
    server = await startIsolatedServer();
  });
  after(async () => {
    await server.stop();
  });

  it('rejects malformed JSON, non-object bodies, and invalid URL encoding without crashing', async () => {
    const brokenCases = [
      ['/api/bookings', {method: 'POST', body: '{broken-json'}],
      ['/api/bookings', {method: 'POST', body: 'null'}],
      ['/api/bookings', {method: 'POST', body: '[]'}],
      ['/api/bookings', {method: 'POST', body: '"just-a-string"'}],
      ['/api/bookings/1/cancel', {method: 'PATCH', body: '{broken'}],
      ['/api/bookings/1/reschedule', {method: 'PATCH', body: '{broken'}],
    ];

    for (const [path, opts] of brokenCases) {
      const res = await server.api(path, opts);
      assert.equal(res.status, 400, `Expected 400 for ${path} body=${opts.body}, got ${res.status}`);
    }

    const badUrl = await server.rawFetch('/%E0%A4%A');
    assert.ok([400, 404].includes(badUrl.status), `Expected 400/404 for malformed URL, got ${badUrl.status}`);

    const health = await server.api('/api/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, {ok: true});
  });

  it('rejects non-primitive roomId (e.g., array [1]) with 400 instead of crashing SQLite', async () => {
    const payload = {
      roomId: [1],
      owner: 'Nam',
      title: 'Test kieu du lieu',
      date: '2030-06-01',
      startTime: '09:00',
      endTime: '10:00',
    };
    const res = await server.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 400, `Expected 400 for array roomId, got ${res.status}`);
    assert.equal(server.child.exitCode, null, 'Server process must remain alive');

    const health = await server.api('/api/health');
    assert.equal(health.status, 200);
  });
});

describe('Release Gate 2: Oversized payloads and fields are rejected', () => {
  let server;
  before(async () => {
    server = await startIsolatedServer();
  });
  after(async () => {
    await server.stop();
  });

  it('rejects POST /api/bookings payload larger than 16 KB with 413', async () => {
    const hugeTitle = 'A'.repeat(64 * 1024);
    const res = await server.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: hugeTitle,
        date: '2030-06-02',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    assert.equal(res.status, 413, `Expected 413 Payload Too Large, got ${res.status}`);
    assert.equal(typeof res.body?.error, 'string');

    const health = await server.api('/api/health');
    assert.equal(health.status, 200);
  });

  it('rejects oversized PATCH reschedule payload (> 16 KB) with 413', async () => {
    const res = await server.api('/api/bookings/1/reschedule', {
      method: 'PATCH',
      body: JSON.stringify({startTime: '09:00', endTime: '10:00', padding: 'X'.repeat(32 * 1024)}),
    });
    assert.equal(res.status, 413, `Expected 413 for oversized PATCH, got ${res.status}`);
  });

  it('rejects excessively long title (> 120 chars) or owner (> 60 chars) with 400', async () => {
    const longTitleRes = await server.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'Nam',
        title: 'T'.repeat(200),
        date: '2030-06-03',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    assert.equal(longTitleRes.status, 400, `Expected 400 for 200-char title, got ${longTitleRes.status}`);

    const longOwnerRes = await server.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 1,
        owner: 'N'.repeat(100),
        title: 'Hop binh thuong',
        date: '2030-06-03',
        startTime: '10:00',
        endTime: '11:00',
      }),
    });
    assert.equal(longOwnerRes.status, 400, `Expected 400 for 100-char owner, got ${longOwnerRes.status}`);
  });
});

describe('Release Gate 3: Results are independent of server timezone', () => {
  it('computes identical Vietnam local date/time across UTC, US, and Japan timezones', () => {
    // 2027-03-15T18:30:00Z is 2027-03-16 01:30 in Vietnam (UTC+7)
    const instant = new Date('2027-03-15T18:30:00Z');
    assert.deepEqual(getCurrentLocalDateTime(instant), {date: '2027-03-16', time: '01:30'});
  });

  it('produces identical weekly booking dates and room slots under TZ=UTC, TZ=America/Los_Angeles, and TZ=Asia/Tokyo', async () => {
    const timezones = ['UTC', 'America/Los_Angeles', 'Asia/Tokyo'];
    const snapshots = [];

    for (const tz of timezones) {
      const srv = await startIsolatedServer({TZ: tz});
      try {
        const createRes = await srv.api('/api/bookings', {
          method: 'POST',
          body: JSON.stringify({
            roomId: 1,
            owner: 'Linh',
            title: 'Hop giao ban',
            date: '2030-07-01',
            startTime: '08:00',
            endTime: '09:00',
            repeatWeekly: true,
            weeks: 3,
          }),
        });
        assert.equal(createRes.status, 201, `TZ=${tz} create failed with ${createRes.status}`);

        const roomsRes = await srv.api('/api/rooms?date=2030-07-08');
        assert.equal(roomsRes.status, 200);
        const room1 = roomsRes.body.find((r) => r.id === 1);

        snapshots.push({
          dates: createRes.body.dates,
          room1Slots: room1.bookedSlots,
        });
      } finally {
        await srv.stop();
      }
    }

    assert.deepEqual(snapshots[0], {
      dates: ['2030-07-01', '2030-07-08', '2030-07-15'],
      room1Slots: [{startTime: '08:00', endTime: '09:00'}],
    });
    assert.deepEqual(snapshots[1], snapshots[0], 'America/Los_Angeles differed from UTC');
    assert.deepEqual(snapshots[2], snapshots[0], 'Asia/Tokyo differed from UTC');
  });
});

describe('Release Gate 4: User data is never lost on cancel or edit', () => {
  let server;
  before(async () => {
    server = await startIsolatedServer();
  });
  after(async () => {
    await server.stop();
  });

  it('preserves booking record with all metadata when cancelled (no row deletion)', async () => {
    const created = await server.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 2,
        owner: 'Nam',
        title: 'Bao cao quy',
        date: '2030-08-10',
        startTime: '09:00',
        endTime: '10:30',
      }),
    });
    assert.equal(created.status, 201);

    const beforeList = (await server.api('/api/bookings?owner=Nam')).body;
    const target = beforeList.find((b) => b.title === 'Bao cao quy' && b.date === '2030-08-10');
    assert.ok(target);

    const cancelRes = await server.api(`/api/bookings/${target.id}/cancel`, {
      method: 'PATCH',
      body: JSON.stringify({scope: 'single'}),
    });
    assert.equal(cancelRes.status, 200);

    const afterList = (await server.api('/api/bookings?owner=Nam')).body;
    const kept = afterList.find((b) => b.id === target.id);
    assert.ok(kept, 'Cancelled booking must NOT be deleted from database');
    assert.equal(kept.status, 'cancelled');
    assert.equal(kept.title, 'Bao cao quy');
    assert.equal(kept.owner, 'Nam');
    assert.equal(kept.roomId, 2);
    assert.equal(kept.date, '2030-08-10');
    assert.equal(kept.startTime, '09:00');
    assert.equal(kept.endTime, '10:30');
  });

  it('preserves original booking on failed reschedule and preserves metadata on valid reschedule', async () => {
    await server.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 2,
        owner: 'Nam',
        title: 'Lich goc',
        date: '2030-08-11',
        startTime: '09:00',
        endTime: '10:00',
      }),
    });
    await server.api('/api/bookings', {
      method: 'POST',
      body: JSON.stringify({
        roomId: 2,
        owner: 'Linh',
        title: 'Lich chan',
        date: '2030-08-11',
        startTime: '10:00',
        endTime: '11:00',
      }),
    });

    const list = (await server.api('/api/bookings')).body;
    const original = list.find((b) => b.title === 'Lich goc' && b.date === '2030-08-11');
    assert.ok(original);

    // Failed reschedule: conflict (409)
    const conflictRes = await server.api(`/api/bookings/${original.id}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify({startTime: '10:00', endTime: '11:00'}),
    });
    assert.equal(conflictRes.status, 409);

    // Failed reschedule: invalid time range (400)
    const invalidRes = await server.api(`/api/bookings/${original.id}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify({startTime: '12:00', endTime: '11:00'}),
    });
    assert.equal(invalidRes.status, 400);

    const afterFailures = (await server.api('/api/bookings')).body.find((b) => b.id === original.id);
    assert.deepEqual(afterFailures, original, 'Failed reschedules must not mutate or delete booking');

    // Valid reschedule: updates only startTime and endTime
    const okRes = await server.api(`/api/bookings/${original.id}/reschedule`, {
      method: 'PATCH',
      body: JSON.stringify({startTime: '14:00', endTime: '15:00'}),
    });
    assert.equal(okRes.status, 200);

    const afterSuccess = (await server.api('/api/bookings')).body.find((b) => b.id === original.id);
    assert.equal(afterSuccess.startTime, '14:00');
    assert.equal(afterSuccess.endTime, '15:00');
    assert.equal(afterSuccess.title, original.title);
    assert.equal(afterSuccess.owner, original.owner);
    assert.equal(afterSuccess.roomId, original.roomId);
    assert.equal(afterSuccess.date, original.date);
    assert.equal(afterSuccess.status, 'booked');
  });
});

describe('Release Gate 5: Production bundle & static path traversal protection', () => {
  let server;
  before(async () => {
    server = await startIsolatedServer();
  });
  after(async () => {
    await server.stop();
  });

  it('serves built frontend index.html and blocks path traversal outside dist/', async () => {
    const home = await server.rawFetch('/');
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.match(html, /<!doctype html>/i);

    for (const attempt of ['/../package.json', '/..%2fpackage.json', '/%2e%2e/server/index.js']) {
      const res = await server.rawFetch(attempt);
      const text = await res.text();
      assert.ok(res.status === 403 || res.status === 404, `Expected 403/404 for ${attempt}, got ${res.status}`);
      assert.doesNotMatch(text, /"meeting-room-booking"/);
      assert.doesNotMatch(text, /createServer/);
    }
  });
});
