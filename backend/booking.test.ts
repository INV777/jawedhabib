import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { PrismaClient } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { generateTimeSteps } from '../src/lib/scheduling.js';

test('booking and rescheduling keep appointment windows exclusive', { timeout: 30000 }, async (t) => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '');
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname) && url.pathname === '/salon_test',
    'Use a migrated, disposable PostgreSQL salon_test database on loopback');
  const secret = randomUUID();
  Object.assign(process.env, {
    DATABASE_URL: url.href, DIRECT_URL: url.href, JWT_SECRET: secret,
    NODE_ENV: 'production', AUTO_BOOTSTRAP_ON_REQUEST: 'false',
  });
  const db = new PrismaClient();
  Object.assign(globalThis, { prisma: db });
  const { default: app } = await import('./server.js');
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await db.$disconnect();
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const student = await db.student.create({ data: {
    name: 'Test', email: randomUUID() + '@example.com', phone_e164: 'test-' + randomUUID(),
    profile_completed: true,
  }});
  const stylist = await db.stylist.create({ data: { name: 'Test', role: 'Test' } });
  const service = await db.service.create({ data: { name: 'Test', price: 1, duration_minutes: 30 } });
  const date = '2099-05-17';
  const slots = generateTimeSteps().map(time => ({ id: randomUUID(), time, date, stylist_id: stylist.id }));
  await db.appointmentSlot.createMany({ data: slots });
  const base = 'http://127.0.0.1:' + address.port + '/api';
  const post = (path: string, data: object, method = 'PUT') => {
    const admin = path.startsWith('/admin/');
    const role = admin ? 'admin' : 'student';
    const token = jwt.sign({ id: student.id, role }, secret, { expiresIn: '1m' });
    return fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: (admin ? 'adminToken=' : 'token=') + token },
      body: JSON.stringify(data),
    });
  };
  const book = (i: number) => post('/book', {
    slot_id: slots[i].id, stylist_id: stylist.id, service_ids: [service.id],
  }, 'POST');

  // Hold the first availability snapshot until the second request has read it.
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  db.$use(async (params, next) => {
    const result = await next(params);
    if (params.model === 'Booking' && params.action === 'findMany') {
      if (++reads === 1) await barrier;
      else release();
    }
    return result;
  });
  const responses = await Promise.all([book(0), book(1)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
  const failed = responses.find(r => r.status === 400)!;
  assert.match((await failed.json()).error, /no longer available/);
  const saved = await db.booking.findMany({ where: { stylist_id: stylist.id } });
  assert.equal(saved.length, 1);
  const next = slots.findIndex(s => s.id === saved[0].slot_id) + 6;
  assert.equal((await book(next)).status, 200, 'an adjacent booking is still valid');

  const original = saved[0];
  const studentPath = '/student/bookings/' + original.id;
  const adminPath = '/admin/bookings/' + original.id;
  const current = () => db.booking.findUniqueOrThrow({ where: { id: original.id } });
  await t.test('a proposal occupies only its destination and can be accepted', async () => {
    const tomorrow = '2099-05-18';
    const day = async (when: string) => (await fetch(base + '/slots?date=' + when + '&stylist_id=' + stylist.id)).json();
    const target = (await day(tomorrow)).slots[24].id;
    assert.equal((await post(adminPath + '/propose-slot', { new_slot_id: target })).status, 200);
    assert.equal((await day(date)).bookings.some((b: {id: string}) => b.id === original.id), false);
    assert.equal((await day(tomorrow)).bookings[0].proposed_slot_id, target);
    assert.equal((await post(studentPath + '/reschedule-response', { accept: true })).status, 200);
    assert.equal((await current()).slot_id, target);
  });
  await t.test('a stale undo cannot take a slot that someone else has booked', async () => {
    assert.equal((await book(0)).status, 200);
    const before = await current();
    const undo = await post('/admin/undo', { booking_updates: [original] }, 'POST');
    assert.equal(undo.status, 409);
    assert.deepEqual(await current(), before, 'failed undo must roll back');
    assert.equal((await post(adminPath + '/status', { status: 'NEEDS_RESCHEDULE' })).status, 200);
    assert.equal((await post(studentPath + '/reschedule', { new_slot_id: slots[0].id })).status, 400);
    assert.equal((await current()).status, 'NEEDS_RESCHEDULE');
    assert.equal((await post(studentPath + '/reschedule', { new_slot_id: slots[40].id })).status, 200);
    assert.equal((await current()).status, 'RESCHEDULE_PENDING');
  });
  await t.test('declining a proposal cannot evict someone who claimed the released time', async () => {
    assert.equal((await post(adminPath + '/status', { status: 'CONFIRMED' })).status, 200);
    assert.equal((await post(adminPath + '/propose-slot', { new_slot_id: slots[62].id })).status, 200);
    assert.equal((await book(40)).status, 200);
    assert.equal((await post(studentPath + '/reschedule-response', { accept: false })).status, 200);
    assert.equal((await current()).status, 'NEEDS_RESCHEDULE');
    assert.equal((await book(62)).status, 200);
  });
  await t.test('undo cannot block the middle of a new appointment', async () => {
    const id = slots[64].id;
    const undo = await post('/admin/undo', { slot_updates: [{ id, status: 'UNAVAILABLE' }] }, 'POST');
    assert.equal(undo.status, 409);
    assert.equal((await db.appointmentSlot.findUniqueOrThrow({ where: { id } })).status, 'AVAILABLE');
    const free = await post('/admin/undo', { slot_updates: [{ id: slots[90].id, status: 'UNAVAILABLE' }] }, 'POST');
    assert.equal(free.status, 200);
  });
});
