import prisma from '../config/db';

/**
 * Collision-safe, human-readable sequences (kvrbhr001, kvrbsp001, EMP001 ...).
 * A Counter document is bumped atomically; its floor is re-derived from existing
 * records so seeded / legacy rows are never reused.
 */
export type SeqKind = 'HR' | 'SUPERVISOR' | 'EMPLOYEE';

export const USERNAME_PREFIX: Record<SeqKind, string> = {
  HR: 'kvrbhr',
  SUPERVISOR: 'kvrbsp',
  EMPLOYEE: 'kvrb',
};

export const DEFAULT_PASSWORD: Record<SeqKind, string> = {
  HR: 'kvrbhr123',
  SUPERVISOR: 'kvrbsp123',
  EMPLOYEE: 'kvrbe123',
};

const pad = (n: number) => String(n).padStart(3, '0');

function maxOf(values: (string | null | undefined)[], rx: RegExp): number {
  let max = 0;
  for (const v of values) {
    const m = v ? rx.exec(v) : null;
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return max;
}

async function floorFor(kind: SeqKind): Promise<number> {
  if (kind === 'EMPLOYEE') {
    const rows = await prisma.employee.findMany({
      where: { employeeCode: { startsWith: 'EMP' } },
      select: { employeeCode: true },
    });
    return maxOf(rows.map((r) => r.employeeCode), /^EMP(\d+)$/);
  }
  const prefix = USERNAME_PREFIX[kind];
  const users = await prisma.user.findMany({
    where: { username: { startsWith: prefix, mode: 'insensitive' } },
    select: { username: true },
  });
  let max = maxOf(users.map((u) => u.username), new RegExp(`^${prefix}(\\d+)$`, 'i'));
  if (kind === 'SUPERVISOR') {
    const sups = await prisma.supervisor.findMany({ select: { supervisorCode: true } });
    max = Math.max(max, maxOf(sups.map((s) => s.supervisorCode), /^SUP(\d+)$/));
  }
  return max;
}

export interface Allocated {
  seq: number;
  username: string;
  employeeCode?: string;
  supervisorCode?: string;
}

function build(kind: SeqKind, seq: number): Allocated {
  if (kind === 'EMPLOYEE') {
    const employeeCode = `EMP${pad(seq)}`;
    return { seq, employeeCode, username: `${USERNAME_PREFIX.EMPLOYEE}${employeeCode}` };
  }
  if (kind === 'SUPERVISOR') {
    return { seq, supervisorCode: `SUP${pad(seq)}`, username: `${USERNAME_PREFIX.SUPERVISOR}${pad(seq)}` };
  }
  return { seq, username: `${USERNAME_PREFIX.HR}${pad(seq)}` };
}

/** Read-only look at what the next allocation will be (for the form preview). */
export async function peekNext(kind: SeqKind): Promise<Allocated> {
  const counter = await prisma.counter.findUnique({ where: { key: kind } });
  const floor = await floorFor(kind);
  return build(kind, Math.max(counter?.value ?? 0, floor) + 1);
}

/** Reserve the next value. */
export async function takeNext(kind: SeqKind): Promise<Allocated> {
  const floor = await floorFor(kind);
  try {
    await prisma.counter.upsert({ where: { key: kind }, update: {}, create: { key: kind, value: floor } });
  } catch {
    /* concurrent first-use: the other request created it */
  }
  await prisma.counter.updateMany({ where: { key: kind, value: { lt: floor } }, data: { value: floor } });
  const updated = await prisma.counter.update({ where: { key: kind }, data: { value: { increment: 1 } } });
  return build(kind, updated.value);
}
