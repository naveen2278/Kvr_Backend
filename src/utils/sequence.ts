import prisma from '../config/db';

/**
 * Collision-safe, human-readable sequences (kvrbhr001, kvrbsp001, EMP001 ...).
 * A Counter document is bumped atomically; its floor is re-derived from existing
 * records so seeded / legacy rows are never reused.
 */
export type SeqKind = 'HR' | 'MANAGER' | 'SUPERVISOR' | 'EMPLOYEE';

export const USERNAME_PREFIX: Record<SeqKind, string> = {
  HR: 'kvrbhr',
  MANAGER: 'kvrbm',
  SUPERVISOR: 'kvrbsp',
  EMPLOYEE: 'kvrb',
};

export const DEFAULT_PASSWORD: Record<SeqKind, string> = {
  HR: 'kvrbhr123',
  MANAGER: 'kvrbm123',
  SUPERVISOR: 'kvrbsp123',
  EMPLOYEE: 'kvrbe123',
};

const pad = (n: number) => String(n).padStart(3, '0');

/**
 * Dynamic Employee ID prefix based on Work Type:
 * - SHOP -> EMPS
 * - MARKETING -> EMPM
 * - Any newly added work type -> EMP + first alphabetic letter of work type (e.g. DELIVERY -> EMPD)
 */
export function employeePrefixFor(workType?: string | null): string {
  const clean = (workType || '').trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (!clean) return 'EMP';
  return `EMP${clean[0]}`;
}

function counterKeyFor(kind: SeqKind, workType?: string | null): string {
  if (kind === 'EMPLOYEE') {
    const prefix = employeePrefixFor(workType);
    return prefix === 'EMP' ? 'EMPLOYEE' : `EMPLOYEE_${prefix}`;
  }
  return kind;
}

function maxOf(values: (string | null | undefined)[], rx: RegExp): number {
  let max = 0;
  for (const v of values) {
    const m = v ? rx.exec(v) : null;
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return max;
}

async function floorFor(kind: SeqKind, workType?: string | null): Promise<number> {
  if (kind === 'EMPLOYEE') {
    const prefix = employeePrefixFor(workType);
    const rows = await prisma.employee.findMany({
      where: { employeeCode: { startsWith: prefix } },
      select: { employeeCode: true },
    });
    return maxOf(rows.map((r) => r.employeeCode), new RegExp(`^${prefix}(\\d+)$`));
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
  if (kind === 'MANAGER') {
    const mgrEmps = await prisma.employee.findMany({
      where: { employeeCode: { startsWith: 'MGR' } },
      select: { employeeCode: true },
    });
    max = Math.max(max, maxOf(mgrEmps.map((e) => e.employeeCode), /^MGR(\d+)$/));
  }
  return max;
}

export interface Allocated {
  seq: number;
  username: string;
  employeeCode?: string;
  supervisorCode?: string;
  managerCode?: string;
}

function build(kind: SeqKind, seq: number, workType?: string | null): Allocated {
  if (kind === 'EMPLOYEE') {
    const prefix = employeePrefixFor(workType);
    const employeeCode = `${prefix}${pad(seq)}`;
    return { seq, employeeCode, username: `${USERNAME_PREFIX.EMPLOYEE}${employeeCode}` };
  }
  if (kind === 'SUPERVISOR') {
    return { seq, supervisorCode: `SUP${pad(seq)}`, username: `${USERNAME_PREFIX.SUPERVISOR}${pad(seq)}` };
  }
  if (kind === 'MANAGER') {
    return { seq, managerCode: `MGR${pad(seq)}`, employeeCode: `MGR${pad(seq)}`, username: `${USERNAME_PREFIX.MANAGER}${pad(seq)}` };
  }
  return { seq, username: `${USERNAME_PREFIX.HR}${pad(seq)}` };
}

/** Read-only look at what the next allocation will be (for the form preview). */
export async function peekNext(kind: SeqKind, workType?: string | null): Promise<Allocated> {
  const key = counterKeyFor(kind, workType);
  const counter = await prisma.counter.findUnique({ where: { key } });
  const floor = await floorFor(kind, workType);
  return build(kind, Math.max(counter?.value ?? 0, floor) + 1, workType);
}

/** Reserve the next value. */
export async function takeNext(kind: SeqKind, workType?: string | null): Promise<Allocated> {
  const key = counterKeyFor(kind, workType);
  const floor = await floorFor(kind, workType);
  try {
    await prisma.counter.upsert({ where: { key }, update: {}, create: { key, value: floor } });
  } catch {
    /* concurrent first-use: the other request created it */
  }
  await prisma.counter.updateMany({ where: { key, value: { lt: floor } }, data: { value: floor } });
  const updated = await prisma.counter.update({ where: { key }, data: { value: { increment: 1 } } });
  return build(kind, updated.value, workType);
}
