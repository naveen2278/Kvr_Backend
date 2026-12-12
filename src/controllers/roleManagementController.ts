import { Response } from 'express';
import bcrypt from 'bcryptjs';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { DEFAULT_PASSWORD, SeqKind, peekNext, takeNext } from '../utils/sequence';

/**
 * SUPER ADMIN ONLY (enforced in routes/roleManagementRoutes.ts).
 * Creates and manages HR, Supervisor and Employee (Shop / Marketing) accounts and
 * their HR -> Supervisor -> Employee reporting links.
 */

const MANAGED_ROLES = ['HR', 'MANAGER', 'SUPERVISOR', 'EMPLOYEE', 'MARKETING_EXECUTIVE'];
const NAME_RX = /^[A-Za-z][A-Za-z .'-]{0,49}$/;
const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const GMAIL_RX = /^[a-zA-Z0-9._%+-]+@gmail\.com$/i;
const PHONE_RX = /^\+[1-9]\d{7,14}$/;
const PHONE_10_RX = /^\d{10}$/;
const PASSWORD_RX = /^(?=.*[A-Za-z])(?=.*\d).{8,64}$/;

class ApiError extends Error {
  status: number;
  field?: string;
  fields?: Record<string, string>;
  constructor(status: number, message: string, field?: string, fields?: Record<string, string>) {
    super(message);
    this.status = status;
    this.field = field;
    this.fields = fields;
  }
}

function sendError(res: Response, error: any) {
  if (error instanceof ApiError) {
    return res
      .status(error.status)
      .json({ success: false, message: error.message, field: error.field, fields: error.fields });
  }
  console.error('Role management error:', error);
  return res.status(500).json({ success: false, message: error?.message || 'Internal server error' });
}

const str = (v: any) => (v === undefined || v === null ? '' : String(v).trim());
const ci = (v: string) => ({ equals: v, mode: 'insensitive' as const });

// ---------------------------------------------------------------- validation

interface Profile {
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  country: string;
  state: string;
  district: string;
  pinCode: string;
}

function validateProfile(b: any): Profile {
  const errors: Record<string, string> = {};
  const firstName = str(b.firstName);
  const lastName = str(b.lastName);
  const rawPhone = str(b.phone).replace(/\D/g, '');
  const phone = rawPhone.length > 10 && rawPhone.startsWith('91') ? rawPhone.slice(-10) : rawPhone;
  const email = str(b.email).toLowerCase();
  const country = str(b.country);
  const state = str(b.state);
  const district = str(b.district);
  const pinCode = str(b.pinCode);

  if (!firstName) errors.firstName = 'First name is required';
  else if (!NAME_RX.test(firstName)) errors.firstName = 'First name may contain letters only';
  if (!lastName) errors.lastName = 'Last name / initial is required';
  else if (!NAME_RX.test(lastName)) errors.lastName = 'Last name may contain letters only';
  if (!phone) errors.phone = 'Phone number is required';
  else if (!PHONE_10_RX.test(phone)) errors.phone = 'Phone number must be exactly 10 digits';
  if (!email) errors.email = 'Email is required';
  else if (!GMAIL_RX.test(email)) errors.email = 'Email must be a valid @gmail.com address (e.g. name@gmail.com)';
  if (!country) errors.country = 'Country is required';
  if (!state) errors.state = 'State is required';
  if (!district) errors.district = 'District is required';
  if (!pinCode) errors.pinCode = 'PIN code is required';
  else if (country.toLowerCase() === 'india' ? !/^[1-9]\d{5}$/.test(pinCode) : !/^[A-Za-z0-9 -]{3,10}$/.test(pinCode)) {
    errors.pinCode = 'Enter a valid PIN code';
  }

  if (Object.keys(errors).length) throw new ApiError(400, 'Please correct the highlighted fields', undefined, errors);
  return { firstName, lastName, phone, email, country, state, district, pinCode };
}

/** Finds accounts that already use the same name, phone number or email. Only the fields passed are checked. */
async function findDuplicates(
  p: { firstName?: string; lastName?: string; phone?: string; email?: string },
  excludeUserId?: string
): Promise<Record<string, string>> {
  const notSelf = excludeUserId ? { NOT: { id: excludeUserId } } : {};
  const dup: Record<string, string> = {};
  const rawPhone = str(p.phone).replace(/\D/g, '');
  const phone = rawPhone.length > 10 && rawPhone.startsWith('91') ? rawPhone.slice(-10) : rawPhone;
  const email = str(p.email).toLowerCase();

  // Names may repeat (different people can share a name); only phone and email must be unique.
  if (
    phone &&
    (await prisma.user.findFirst({
      where: {
        ...notSelf,
        OR: [{ phone }, { phone: `+91${phone}` }, { phone: { endsWith: phone } }],
      },
      select: { id: true },
    }))
  ) {
    dup.phone = 'Phone number already exists';
  }
  if (email && (await prisma.user.findFirst({ where: { email: ci(email), ...notSelf }, select: { id: true } }))) {
    dup.email = 'Email ID already exists';
  }
  return dup;
}

async function assertUnique(p: Profile, excludeUserId?: string) {
  const errors = await findDuplicates(p, excludeUserId);
  if (Object.keys(errors).length) throw new ApiError(409, Object.values(errors).join(' · '), undefined, errors);
}

/** GET /role-management/users/check?firstName&lastName&phone&email&excludeId  -> { duplicates: { name?, phone?, email? } } */
export async function checkDuplicates(req: any, res: Response) {
  try {
    const q = req.query as Record<string, string>;
    const duplicates = await findDuplicates(
      { firstName: q.firstName, lastName: q.lastName, phone: q.phone, email: q.email },
      q.excludeId ? String(q.excludeId) : undefined
    );
    return res.json({ success: true, duplicates });
  } catch (error) {
    return sendError(res, error);
  }
}

function resolvePassword(role: SeqKind, b: any): string {
  const custom = str(b.password);
  if (!custom) return DEFAULT_PASSWORD[role];
  if (custom !== str(b.confirmPassword)) throw new ApiError(400, 'Password and confirm password do not match', 'confirmPassword');
  if (!PASSWORD_RX.test(custom)) {
    throw new ApiError(400, 'Password must be 8+ characters with letters and numbers', 'password');
  }
  return custom;
}

// ------------------------------------------------------------ assignment rules

async function findActiveHr(id: string) {
  const hr = id ? await prisma.user.findUnique({ where: { id }, include: { role: true } }) : null;
  if (!hr || hr.role.name !== 'HR') throw new ApiError(400, 'Select a valid HR', 'hrUserId');
  if (hr.status !== 'ACTIVE') throw new ApiError(400, 'The selected HR account is not active', 'hrUserId');
  return hr;
}

async function findActiveManager(id: string) {
  const mgr = id ? await prisma.user.findUnique({ where: { id }, include: { role: true } }) : null;
  if (!mgr || mgr.role.name !== 'MANAGER') throw new ApiError(400, 'Select a valid Manager', 'managerUserId');
  if (mgr.status !== 'ACTIVE') throw new ApiError(400, 'The selected Manager account is not active', 'managerUserId');
  return mgr;
}

async function findActiveShop(id: string, field = 'shopId') {
  const shop = id ? await prisma.shop.findUnique({ where: { id } }) : null;
  if (!shop) throw new ApiError(400, 'Select a valid shop', field);
  if (shop.status !== 'ACTIVE') throw new ApiError(400, 'The selected shop is not active', field);
  return shop;
}

/** Supervisors under an HR (or Manager), optionally narrowed to a shop or to a district. */
async function eligibleSupervisors(opts: { hrUserId?: string; managerUserId?: string; shopId?: string; district?: string }) {
  const where: any = { status: 'ACTIVE', user: { status: 'ACTIVE' } };
  if (opts.managerUserId) {
    where.managerUserId = opts.managerUserId;
  } else if (opts.hrUserId) {
    where.hrUserId = opts.hrUserId;
  }
  const sups = await prisma.supervisor.findMany({
    where,
    include: { user: { select: { username: true } }, assignedShops: { include: { shop: true } } },
    orderBy: { fullName: 'asc' },
  });
  return sups.filter((s) => {
    if (opts.shopId) return s.assignedShops.some((a) => a.shopId === opts.shopId);
    if (opts.district) {
      const d = opts.district.toLowerCase();
      return s.assignedShops.some((a) => (a.shop.district || '').toLowerCase() === d);
    }
    return true;
  });
}

interface EmployeeAssignment {
  type: 'SHOP' | 'MARKETING';
  hrUserId: string | null;
  managerUserId: string | null;
  supervisorId: string;
  shopId: string | null;
  district: string;
  pinCode: string;
  marketingLocationId: string | null;
}

async function resolveEmployeeAssignment(b: any): Promise<EmployeeAssignment> {
  const type = str(b.assignmentType).toUpperCase();
  if (type !== 'SHOP' && type !== 'MARKETING') {
    throw new ApiError(400, 'Select Shop or Marketing', 'assignmentType');
  }

  let managerUserId: string | null = null;
  let hrUserId: string | null = null;

  if (str(b.managerUserId)) {
    const mgr = await findActiveManager(str(b.managerUserId));
    managerUserId = mgr.id;
    hrUserId = mgr.hrUserId || (str(b.hrUserId) || null);
  } else if (str(b.hrUserId)) {
    const hr = await findActiveHr(str(b.hrUserId));
    hrUserId = hr.id;
  } else {
    throw new ApiError(400, 'Select a valid Manager', 'managerUserId');
  }

  const supervisorId = str(b.supervisorId);
  if (!supervisorId) throw new ApiError(400, 'Select a supervisor', 'supervisorId');

  if (type === 'SHOP') {
    const shop = await findActiveShop(str(b.shopId));
    const ok = (
      await eligibleSupervisors({
        hrUserId: managerUserId ? undefined : hrUserId || undefined,
        managerUserId: managerUserId || undefined,
        shopId: shop.id,
      })
    ).find((s) => s.id === supervisorId);
    if (!ok) {
      throw new ApiError(
        400,
        managerUserId
          ? 'This supervisor is not assigned to the selected Manager and shop'
          : 'This supervisor is not assigned to the selected HR and shop',
        'supervisorId'
      );
    }
    return {
      type,
      hrUserId: hrUserId || ok.hrUserId || null,
      managerUserId: ok.managerUserId || managerUserId || null,
      supervisorId,
      shopId: shop.id,
      district: shop.district || '',
      pinCode: shop.pinCode || '',
      marketingLocationId: null,
    };
  }

  // MARKETING
  const district = str(b.marketingDistrict || b.assignmentDistrict);
  if (!district) throw new ApiError(400, 'Select a district', 'marketingDistrict');
  const locId = str(b.marketingLocationId);
  const loc = locId ? await prisma.marketingLocation.findUnique({ where: { id: locId } }) : null;
  if (!loc || loc.status !== 'ACTIVE') throw new ApiError(400, 'Select a marketing location', 'marketingLocationId');
  if (loc.district.toLowerCase() !== district.toLowerCase()) {
    throw new ApiError(400, 'The marketing location is not in the selected district', 'marketingLocationId');
  }
  let shopId: string | null = null;
  if (str(b.shopId)) {
    const shop = await findActiveShop(str(b.shopId));
    if ((shop.district || '').toLowerCase() !== district.toLowerCase()) {
      throw new ApiError(400, 'The selected shop is not in the selected district', 'shopId');
    }
    shopId = shop.id;
  }
  const ok = (
    await eligibleSupervisors({
      hrUserId: managerUserId ? undefined : hrUserId || undefined,
      managerUserId: managerUserId || undefined,
      shopId: undefined,
      district,
    })
  ).find((s) => s.id === supervisorId);
  if (!ok) {
    throw new ApiError(
      400,
      managerUserId
        ? 'This supervisor is not assigned to the selected Manager in this district'
        : 'This supervisor is not assigned to the selected HR in this district',
      'supervisorId'
    );
  }
  return {
    type,
    hrUserId: hrUserId || ok.hrUserId || null,
    managerUserId: ok.managerUserId || managerUserId || null,
    supervisorId,
    shopId,
    district: loc.district,
    pinCode: loc.pinCode,
    marketingLocationId: loc.id,
  };
}

// ------------------------------------------------------------------- DTO

const USER_INCLUDE = {
  role: true,
  hrUser: { select: { id: true, name: true, username: true } },
  managerShops: { include: { shop: true } },
  supervisor: {
    include: {
      hrUser: { select: { id: true, name: true, username: true } },
      managerUser: { select: { id: true, name: true, username: true } },
      assignedShops: { include: { shop: true } },
    },
  },
  employee: {
    include: {
      hrUser: { select: { id: true, name: true, username: true } },
      managerUser: { select: { id: true, name: true, username: true } },
      supervisor: { select: { id: true, fullName: true, supervisorCode: true } },
      marketingLocation: true,
      shopAssignments: { include: { shop: true } },
    },
  },
} as const;

function toDto(u: any) {
  const roleName: string = u.role.name;
  const base: any = {
    id: u.id,
    name: u.name,
    firstName: u.firstName,
    lastName: u.lastName,
    username: u.username,
    email: u.email,
    phone: u.phone,
    avatarUrl: u.avatarUrl || u.employee?.profilePhoto || null,
    role: roleName,
    roleLabel: roleName === 'HR' ? 'HR' : roleName === 'MANAGER' ? 'Manager' : roleName === 'SUPERVISOR' ? 'Supervisor' : 'Employee',
    country: u.country,
    state: u.state,
    district: u.district,
    pinCode: u.pinCode,
    status: u.status,
    mustChangePassword: u.mustChangePassword,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt,
    assignedHr: null,
    assignedManager: null,
    shops: [] as any[],
    employeeCode: null,
    assignmentType: null,
    supervisor: null,
    marketingLocation: null,
    assignmentDistrict: null,
    assignmentPinCode: null,
  };
  if (roleName === 'MANAGER') {
    base.assignedHr = u.hrUser || null;
    base.shops = (u.managerShops || []).map((a: any) => a.shop).filter(Boolean);
    if (u.employee) {
      base.employeeId = u.employee.id;
      base.employeeCode = u.employee.employeeCode;
    }
  } else if (roleName === 'SUPERVISOR' && u.supervisor) {
    base.assignedHr = u.supervisor.hrUser;
    base.assignedManager = u.supervisor.managerUser || null;
    base.shops = (u.supervisor.assignedShops || []).map((a: any) => a.shop).filter(Boolean);
    base.supervisorId = u.supervisor.id;
    base.supervisorCode = u.supervisor.supervisorCode;
    if (u.employee) {
      base.employeeId = u.employee.id;
      base.employeeCode = u.employee.employeeCode;
    }
  } else if (roleName === 'HR') {
    if (u.employee) {
      base.employeeId = u.employee.id;
      base.employeeCode = u.employee.employeeCode;
      base.shops = (u.employee.shopAssignments || []).map((a: any) => a.shop).filter(Boolean);
    }
  } else if (u.employee) {
    const e = u.employee;
    base.employeeId = e.id;
    base.employeeCode = e.employeeCode;
    base.assignmentType = e.assignmentType || (e.employeeType === 'MARKETING_EXECUTIVE' ? 'MARKETING' : 'SHOP');
    base.assignedHr = e.hrUser;
    base.assignedManager = e.managerUser || null;
    base.supervisor = e.supervisor;
    base.shops = (e.shopAssignments || []).map((a: any) => a.shop).filter(Boolean);
    base.marketingLocation = e.marketingLocation;
    base.assignmentDistrict = e.district;
    base.assignmentPinCode = e.pinCode;
  }
  return base;
}

async function loadManagedUser(id: string) {
  const user = await prisma.user.findUnique({ where: { id }, include: USER_INCLUDE });
  if (!user || !MANAGED_ROLES.includes(user.role.name)) throw new ApiError(404, 'User not found');
  return user;
}

// -------------------------------------------------------------------- handlers

export async function getSummary(_req: AuthRequest, res: Response) {
  try {
    const count = (roles: string[], status?: string) =>
      prisma.user.count({ where: { role: { name: { in: roles } }, ...(status ? { status } : {}) } });
    const [total, hr, managers, supervisors, employees, active, inactive] = await Promise.all([
      count(MANAGED_ROLES),
      count(['HR']),
      count(['MANAGER']),
      count(['SUPERVISOR']),
      count(['EMPLOYEE', 'MARKETING_EXECUTIVE']),
      count(MANAGED_ROLES, 'ACTIVE'),
      count(MANAGED_ROLES, 'INACTIVE'),
    ]);
    return res.json({ success: true, summary: { total, hr, managers, supervisors, employees, active, inactive } });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function listUsers(req: AuthRequest, res: Response) {
  try {
    const { search, role, district, shopId, status } = req.query as Record<string, string | undefined>;
    const page = Math.max(1, parseInt(String(req.query.page || '1'), 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit || '10'), 10) || 10));

    const roleNames =
      role === 'HR'
        ? ['HR']
        : role === 'MANAGER'
          ? ['MANAGER']
          : role === 'SUPERVISOR'
            ? ['SUPERVISOR']
            : role === 'EMPLOYEE'
              ? ['EMPLOYEE', 'MARKETING_EXECUTIVE']
              : MANAGED_ROLES;
    const and: any[] = [{ role: { name: { in: roleNames } } }];
    if (status === 'ACTIVE' || status === 'INACTIVE') and.push({ status });
    if (district) and.push({ district: ci(district) });
    if (shopId) {
      and.push({
        OR: [
          { managerShops: { some: { shopId } } },
          { supervisor: { assignedShops: { some: { shopId } } } },
          { employee: { shopAssignments: { some: { shopId } } } },
        ],
      });
    }
    if (search) {
      const contains = { contains: search, mode: 'insensitive' as const };
      and.push({
        OR: [
          { name: contains },
          { username: contains },
          { email: contains },
          { phone: contains },
          { employee: { employeeCode: contains } },
        ],
      });
    }
    const where = { AND: and };
    const [total, rows] = await Promise.all([
      prisma.user.count({ where }),
      prisma.user.findMany({
        where,
        include: USER_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return res.json({
      success: true,
      users: rows.map(toDto),
      pagination: { page, limit, total, pages: Math.max(1, Math.ceil(total / limit)) },
    });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function getUser(req: AuthRequest, res: Response) {
  try {
    const user = await loadManagedUser(String(req.params.id));
    const dto: any = toDto(user);
    if (user.role.name === 'HR') {
      const [mgrs, sups] = await Promise.all([
        prisma.user.findMany({
          where: { hrUserId: user.id, role: { name: 'MANAGER' } },
          include: { managerShops: { include: { shop: true } } },
        }),
        prisma.supervisor.findMany({
          where: { hrUserId: user.id },
          include: { assignedShops: { include: { shop: true } } },
        }),
      ]);
      dto.team = [
        ...mgrs.map((m) => ({ id: m.id, name: m.name, code: m.username, status: m.status, shops: m.managerShops.map((a) => a.shop.name) })),
        ...sups.map((s) => ({ id: s.id, name: s.fullName, code: s.supervisorCode, status: s.status, shops: s.assignedShops.map((a) => a.shop.name) })),
      ];
      dto.employeeCount = await prisma.employee.count({ where: { hrUserId: user.id } });
    } else if (user.role.name === 'MANAGER') {
      const sups = await prisma.supervisor.findMany({
        where: { managerUserId: user.id },
        include: { assignedShops: { include: { shop: true } } },
      });
      dto.team = sups.map((s) => ({ id: s.id, name: s.fullName, code: s.supervisorCode, status: s.status, shops: s.assignedShops.map((a) => a.shop.name) }));
      dto.employeeCount = await prisma.employee.count({ where: { managerUserId: user.id } });
    } else if (user.supervisor) {
      const emps = await prisma.employee.findMany({ where: { supervisorId: user.supervisor.id }, select: { id: true, fullName: true, employeeCode: true, employmentStatus: true } });
      dto.team = emps.map((e) => ({ id: e.id, name: e.fullName, code: e.employeeCode, status: e.employmentStatus }));
    }
    return res.json({ success: true, user: dto });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function getOptions(_req: AuthRequest, res: Response) {
  try {
    const [hrs, managers, shops, locations] = await Promise.all([
      prisma.user.findMany({ where: { role: { name: 'HR' }, status: 'ACTIVE' }, orderBy: { name: 'asc' } }),
      prisma.user.findMany({
        where: { role: { name: 'MANAGER' }, status: 'ACTIVE' },
        include: { managerShops: { include: { shop: { select: { id: true, name: true, shopCode: true } } } } },
        orderBy: { name: 'asc' },
      }),
      prisma.shop.findMany({ where: { status: 'ACTIVE' }, orderBy: { shopCode: 'asc' } }),
      prisma.marketingLocation.findMany({ where: { status: 'ACTIVE' }, orderBy: { name: 'asc' } }),
    ]);
    const districts = Array.from(
      new Set([...shops.map((s) => s.district), ...locations.map((l) => l.district)].filter(Boolean) as string[])
    ).sort((a, b) => a.localeCompare(b));
    return res.json({
      success: true,
      hrs: hrs.map((h) => ({ id: h.id, name: h.name, username: h.username, district: h.district })),
      managers: managers.map((m) => ({
        id: m.id,
        name: m.name,
        username: m.username,
        hrUserId: m.hrUserId,
        district: m.district,
        shops: m.managerShops.map((ms) => ms.shop),
      })),
      shops: shops.map((s) => ({
        id: s.id,
        shopCode: s.shopCode,
        name: s.name,
        country: s.country,
        state: s.state,
        district: s.district,
        pinCode: s.pinCode,
        location: s.location || s.address,
      })),
      marketingLocations: locations,
      districts,
    });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function getSupervisorOptions(req: AuthRequest, res: Response) {
  try {
    const hrUserId = str(req.query.hrUserId);
    const managerUserId = str(req.query.managerUserId);
    if (!hrUserId && !managerUserId) return res.json({ success: true, supervisors: [] });
    const sups = await eligibleSupervisors({
      hrUserId: hrUserId || undefined,
      managerUserId: managerUserId || undefined,
      shopId: str(req.query.shopId) || undefined,
      district: str(req.query.district) || undefined,
    });
    return res.json({
      success: true,
      supervisors: sups.map((s) => ({
        id: s.id,
        name: s.fullName,
        code: s.supervisorCode,
        username: s.user.username,
        managerUserId: s.managerUserId || null,
        shops: s.assignedShops.map((a) => ({ id: a.shopId, name: a.shop.name, district: a.shop.district })),
      })),
    });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function previewCredentials(req: AuthRequest, res: Response) {
  try {
    const role = str(req.query.role).toUpperCase() as SeqKind;
    if (!['HR', 'MANAGER', 'SUPERVISOR', 'EMPLOYEE'].includes(role)) throw new ApiError(400, 'Invalid role', 'role');
    const workType = str(req.query.workType || req.query.assignmentType).toUpperCase();
    const next = await peekNext(role, role === 'EMPLOYEE' ? workType : undefined);
    return res.json({
      success: true,
      credentials: {
        username: next.username,
        password: DEFAULT_PASSWORD[role],
        employeeCode:
          role === 'HR'
            ? `HR-${next.username.toUpperCase()}`
            : role === 'MANAGER'
              ? next.managerCode
              : role === 'SUPERVISOR'
                ? next.supervisorCode
                : next.employeeCode,
      },
    });
  } catch (e) {
    return sendError(res, e);
  }
}

const CODE_RX = /^[A-Z0-9][A-Z0-9_-]{2,19}$/;

/** Optional Employee ID typed by the admin. Returns '' when blank; throws when invalid or already used. */
async function resolveCustomCode(raw: any): Promise<string> {
  const code = str(raw).toUpperCase();
  if (!code) return '';
  if (!CODE_RX.test(code)) throw new ApiError(400, 'Employee ID must be 3-20 letters, numbers, - or _', 'employeeCode');
  const [emp, sup] = await Promise.all([
    prisma.employee.findFirst({ where: { employeeCode: code }, select: { id: true } }),
    prisma.supervisor.findFirst({ where: { supervisorCode: code }, select: { id: true } }),
  ]);
  if (emp || sup) throw new ApiError(409, 'Employee ID already exists', 'employeeCode');
  return code;
}

export async function createUser(req: AuthRequest, res: Response) {
  try {
    const b = req.body || {};
    const role = str(b.role).toUpperCase() as SeqKind;
    if (!['HR', 'MANAGER', 'SUPERVISOR', 'EMPLOYEE'].includes(role)) {
      throw new ApiError(400, 'Role must be HR, Manager, Supervisor or Employee', 'role');
    }
    const profile = validateProfile(b);
    await assertUnique(profile);
    const password = resolvePassword(role, b);

    let managerAssign: { hrUserId: string; shopIds: string[] } | null = null;
    let supervisorAssign: { hrUserId: string; managerUserId: string | null; shopIds: string[] } | null = null;
    let employeeAssign: EmployeeAssignment | null = null;
    if (role === 'MANAGER') {
      const hr = await findActiveHr(str(b.hrUserId));
      const rawShopIds: any[] = Array.isArray(b.shopIds) ? b.shopIds : [b.shopId].filter(Boolean);
      const cleanShopIds = Array.from(new Set(rawShopIds.map((x) => str(x)).filter(Boolean)));
      if (cleanShopIds.length > 0) {
        const validShops = await prisma.shop.findMany({
          where: { id: { in: cleanShopIds }, status: 'ACTIVE' },
          select: { id: true },
        });
        if (validShops.length !== cleanShopIds.length) {
          throw new ApiError(400, 'One or more selected shops are invalid or inactive', 'shopIds');
        }
      }
      managerAssign = { hrUserId: hr.id, shopIds: cleanShopIds };
    } else if (role === 'SUPERVISOR') {
      let hrId = str(b.hrUserId);
      const mgrId = str(b.managerUserId);
      let resolvedManagerId: string | null = null;
      if (mgrId) {
        const mgr = await findActiveManager(mgrId);
        resolvedManagerId = mgr.id;
        if (!hrId && mgr.hrUserId) hrId = mgr.hrUserId;
      }
      const hr = await findActiveHr(hrId);
      const rawShopIds: any[] = Array.isArray(b.shopIds) ? b.shopIds : [b.shopId].filter(Boolean);
      const cleanShopIds = Array.from(new Set(rawShopIds.map((x) => str(x)).filter(Boolean)));
      if (cleanShopIds.length === 0) throw new ApiError(400, 'Select at least one shop for the supervisor', 'shopIds');
      const validShops = await prisma.shop.findMany({
        where: { id: { in: cleanShopIds }, status: 'ACTIVE' },
        select: { id: true },
      });
      if (validShops.length !== cleanShopIds.length) {
        throw new ApiError(400, 'One or more selected shops are invalid or inactive', 'shopIds');
      }
      supervisorAssign = { hrUserId: hr.id, managerUserId: resolvedManagerId, shopIds: cleanShopIds };
    } else if (role === 'EMPLOYEE') {
      employeeAssign = await resolveEmployeeAssignment(b);
    }

    const roleName = role === 'EMPLOYEE' && employeeAssign?.type === 'MARKETING' ? 'MARKETING_EXECUTIVE' : role;
    const roleRow = await prisma.role.findUnique({ where: { name: roleName } });
    if (!roleRow) throw new ApiError(500, `Role ${roleName} is not configured`);

    const empWorkType = role === 'EMPLOYEE' ? (employeeAssign?.type || str(b.assignmentType).toUpperCase()) : undefined;
    let ids = await takeNext(role, empWorkType);
    for (let i = 0; i < 5 && (await prisma.user.findFirst({ where: { username: ci(ids.username) }, select: { id: true } })); i++) {
      ids = await takeNext(role, empWorkType);
    }
    const customCode = await resolveCustomCode(b.employeeCode);
    if (customCode) {
      if (role === 'SUPERVISOR') ids = { ...ids, supervisorCode: customCode, employeeCode: customCode };
      else if (role === 'MANAGER') ids = { ...ids, managerCode: customCode, employeeCode: customCode };
      else ids = { ...ids, employeeCode: customCode };
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const fullName = `${profile.firstName} ${profile.lastName}`;

    const created = await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email: profile.email,
          username: ids.username,
          passwordHash,
          name: fullName,
          firstName: profile.firstName,
          lastName: profile.lastName,
          phone: profile.phone,
          country: profile.country,
          state: profile.state,
          district: profile.district,
          pinCode: profile.pinCode,
          roleId: roleRow.id,
          hrUserId: managerAssign ? managerAssign.hrUserId : null,
          status: 'ACTIVE',
          mustChangePassword: true,
          createdById: req.user!.id,
        },
      });

      if (managerAssign) {
        if (managerAssign.shopIds.length > 0) {
          await tx.managerShop.createMany({
            data: managerAssign.shopIds.map((shopId) => ({ managerId: user.id, shopId })),
          });
        }
        const morningShift = await tx.shift.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });
        const emp = await tx.employee.create({
          data: {
            employeeCode: customCode || ids.managerCode!,
            userId: user.id,
            fullName,
            email: profile.email,
            phone: profile.phone,
            address: [profile.district, profile.state, profile.pinCode].filter(Boolean).join(', '),
            department: 'Operations Management',
            designation: 'Operations Manager',
            employeeType: 'PERMANENT',
            employmentStatus: 'ACTIVE',
            currentShopId: managerAssign.shopIds[0] || null,
            hrUserId: managerAssign.hrUserId,
            assignmentType: 'SHOP',
            district: profile.district,
            pinCode: profile.pinCode,
          },
        });
        if (managerAssign.shopIds.length > 0) {
          await tx.employeeShopAssignment.createMany({
            data: managerAssign.shopIds.map((shopId, i) => ({
              employeeId: emp.id,
              shopId,
              isPrimary: i === 0,
              status: 'ACTIVE',
            })),
          });
        }
        if (morningShift) {
          await tx.employeeShift.create({
            data: { employeeId: emp.id, shiftId: morningShift.id },
          });
        }
        const leaveTypes = await tx.leaveType.findMany();
        for (const lt of leaveTypes) {
          await tx.leaveBalance.create({
            data: {
              employeeId: emp.id,
              leaveTypeId: lt.id,
              year: new Date().getFullYear(),
              totalAllowed: lt.daysPerYear,
              usedDays: 0,
              remainingDays: lt.daysPerYear,
            },
          });
        }
      }

      if (supervisorAssign) {
        const sup = await tx.supervisor.create({
          data: {
            supervisorCode: ids.supervisorCode!,
            userId: user.id,
            hrUserId: supervisorAssign.hrUserId,
            managerUserId: supervisorAssign.managerUserId,
            fullName,
            phone: profile.phone,
            department: 'Field Operations',
          },
        });
        await tx.supervisorShop.createMany({
          data: supervisorAssign.shopIds.map((sId) => ({ supervisorId: sup.id, shopId: sId })),
        });

        const primaryShopId = supervisorAssign.shopIds[0];
        const emp = await tx.employee.create({
          data: {
            employeeCode: ids.supervisorCode!,
            userId: user.id,
            fullName,
            email: profile.email,
            phone: profile.phone,
            address: [profile.district, profile.state, profile.pinCode].filter(Boolean).join(', '),
            department: 'Field Operations',
            designation: 'Supervisor',
            employeeType: 'PERMANENT',
            employmentStatus: 'ACTIVE',
            currentShopId: primaryShopId,
            hrUserId: supervisorAssign.hrUserId,
            managerUserId: supervisorAssign.managerUserId,
            assignmentType: 'SHOP',
            district: profile.district,
            pinCode: profile.pinCode,
          },
        });
        await tx.employeeShopAssignment.createMany({
          data: supervisorAssign.shopIds.map((shopId, i) => ({
            employeeId: emp.id,
            shopId,
            isPrimary: i === 0,
            status: 'ACTIVE',
          })),
        });
      }

      if (role === 'HR') {
        const hrShopId = str(b.shopId);
        const shop = hrShopId ? await findActiveShop(hrShopId) : null;
        const morningShift = await prisma.shift.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });

        const emp = await tx.employee.create({
          data: {
            employeeCode: customCode || `HR-${ids.username.toUpperCase()}`,
            userId: user.id,
            fullName,
            email: profile.email,
            phone: profile.phone,
            address: [profile.district, profile.state, profile.pinCode].join(', '),
            department: 'Human Resources & Administration',
            designation: 'HR Operations Manager',
            employeeType: 'PERMANENT',
            employmentStatus: 'ACTIVE',
            currentShopId: shop?.id || null,
            hrUserId: user.id,
            assignmentType: 'SHOP',
            district: profile.district,
            pinCode: profile.pinCode,
          },
        });

        if (shop) {
          await tx.employeeShopAssignment.create({
            data: { employeeId: emp.id, shopId: shop.id, isPrimary: true, status: 'ACTIVE' },
          });
        }
        if (morningShift) {
          await tx.employeeShift.create({
            data: { employeeId: emp.id, shiftId: morningShift.id },
          });
        }
        const leaveTypes = await tx.leaveType.findMany();
        for (const lt of leaveTypes) {
          await tx.leaveBalance.create({
            data: {
              employeeId: emp.id,
              leaveTypeId: lt.id,
              year: new Date().getFullYear(),
              totalAllowed: lt.daysPerYear,
              usedDays: 0,
              remainingDays: lt.daysPerYear,
            },
          });
        }
      }

      if (employeeAssign) {
        const isMarketing = employeeAssign.type === 'MARKETING';
        const emp = await tx.employee.create({
          data: {
            employeeCode: ids.employeeCode!,
            userId: user.id,
            fullName,
            email: profile.email,
            phone: profile.phone,
            address: [profile.district, profile.state, profile.pinCode].join(', '),
            department: isMarketing ? 'Marketing' : 'Operations',
            designation: isMarketing ? 'Marketing Executive' : 'Staff',
            employeeType: isMarketing ? 'MARKETING_EXECUTIVE' : 'PERMANENT',
            employmentStatus: 'ACTIVE',
            currentShopId: employeeAssign.shopId,
            supervisorId: employeeAssign.supervisorId,
            managerUserId: employeeAssign.managerUserId,
            hrUserId: employeeAssign.hrUserId,
            assignmentType: employeeAssign.type,
            district: employeeAssign.district,
            pinCode: employeeAssign.pinCode,
            marketingLocationId: employeeAssign.marketingLocationId,
          },
        });
        if (employeeAssign.shopId) {
          await tx.employeeShopAssignment.create({ data: { employeeId: emp.id, shopId: employeeAssign.shopId, isPrimary: true } });
        }
        const leaveTypes = await tx.leaveType.findMany();
        for (const lt of leaveTypes) {
          await tx.leaveBalance.create({
            data: {
              employeeId: emp.id,
              leaveTypeId: lt.id,
              year: new Date().getFullYear(),
              totalAllowed: lt.daysPerYear,
              usedDays: 0,
              pendingDays: 0,
              remainingDays: lt.daysPerYear,
            },
          });
        }
      }
      return user;
    });

    await createAuditLog(
      req.user?.id,
      `CREATE_${role}_ACCOUNT`,
      'User',
      created.id,
      `Created ${role} account ${ids.username} (${fullName})` +
        (supervisorAssign ? ` under HR ${supervisorAssign.hrUserId}, shops: ${supervisorAssign.shopIds.join(', ')}` : '') +
        (employeeAssign ? ` [${employeeAssign.type}] HR ${employeeAssign.hrUserId}, supervisor ${employeeAssign.supervisorId}` : ''),
      req
    );

    const full = await loadManagedUser(created.id);
    // Temporary credentials are returned exactly once, here.
    return res.status(201).json({
      success: true,
      message: 'Account Created Successfully!',
      user: toDto(full),
      credentials: { username: ids.username, password, employeeCode: customCode || (toDto(full) as any).employeeCode || ids.employeeCode },
    });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function updateUser(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const b = req.body || {};
    const existing = await loadManagedUser(id);
    const currentRole = existing.role.name;

    const currentKind = currentRole === 'MARKETING_EXECUTIVE' ? 'EMPLOYEE' : currentRole;
    if (b.role && str(b.role).toUpperCase() !== currentKind) {
      throw new ApiError(400, 'A role cannot be changed after the account is created', 'role');
    }
    const profile = validateProfile(b);
    await assertUnique(profile, id);
    const fullName = `${profile.firstName} ${profile.lastName}`;

    let mgrAssign: { hrUserId: string; shopIds: string[] } | null = null;
    let supAssign: { hrUserId: string; managerUserId: string | null; shopIds: string[] } | null = null;
    let empAssign: EmployeeAssignment | null = null;
    if (existing.role.name === 'MANAGER') {
      const hr = await findActiveHr(str(b.hrUserId));
      const rawShopIds: any[] = Array.isArray(b.shopIds) ? b.shopIds : [b.shopId].filter(Boolean);
      const cleanShopIds = Array.from(new Set(rawShopIds.map((x) => str(x)).filter(Boolean)));
      if (cleanShopIds.length > 0) {
        const validShops = await prisma.shop.findMany({
          where: { id: { in: cleanShopIds }, status: 'ACTIVE' },
          select: { id: true },
        });
        if (validShops.length !== cleanShopIds.length) {
          throw new ApiError(400, 'One or more selected shops are invalid or inactive', 'shopIds');
        }
      }
      mgrAssign = { hrUserId: hr.id, shopIds: cleanShopIds };
    } else if (existing.supervisor) {
      let hrId = str(b.hrUserId);
      const mgrId = str(b.managerUserId);
      let resolvedManagerId: string | null = null;
      if (mgrId) {
        const mgr = await findActiveManager(mgrId);
        resolvedManagerId = mgr.id;
        if (!hrId && mgr.hrUserId) hrId = mgr.hrUserId;
      }
      const hr = await findActiveHr(hrId);
      const rawShopIds: any[] = Array.isArray(b.shopIds) ? b.shopIds : [b.shopId].filter(Boolean);
      const cleanShopIds = Array.from(new Set(rawShopIds.map((x) => str(x)).filter(Boolean)));
      if (cleanShopIds.length === 0) throw new ApiError(400, 'Select at least one shop for the supervisor', 'shopIds');
      const validShops = await prisma.shop.findMany({
        where: { id: { in: cleanShopIds }, status: 'ACTIVE' },
        select: { id: true },
      });
      if (validShops.length !== cleanShopIds.length) {
        throw new ApiError(400, 'One or more selected shops are invalid or inactive', 'shopIds');
      }
      supAssign = { hrUserId: hr.id, managerUserId: resolvedManagerId, shopIds: cleanShopIds };
    } else if (existing.role.name !== 'HR' && existing.employee) {
      const currentType = existing.employee.assignmentType || (existing.employee.employeeType === 'MARKETING_EXECUTIVE' ? 'MARKETING' : 'SHOP');
      empAssign = await resolveEmployeeAssignment({ ...b, assignmentType: currentType });
    }

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id },
        data: {
          name: fullName,
          firstName: profile.firstName,
          lastName: profile.lastName,
          email: profile.email,
          phone: profile.phone,
          country: profile.country,
          state: profile.state,
          district: profile.district,
          pinCode: profile.pinCode,
          ...(mgrAssign ? { hrUserId: mgrAssign.hrUserId } : {}),
        },
      });
      if (existing.role.name === 'MANAGER' && mgrAssign) {
        await tx.managerShop.deleteMany({ where: { managerId: id } });
        if (mgrAssign.shopIds.length > 0) {
          await tx.managerShop.createMany({
            data: mgrAssign.shopIds.map((shopId) => ({ managerId: id, shopId })),
          });
        }
        // keep HR -> Manager -> Supervisor -> Employee chain consistent
        await tx.supervisor.updateMany({ where: { managerUserId: id }, data: { hrUserId: mgrAssign.hrUserId } });
        await tx.employee.updateMany({ where: { managerUserId: id }, data: { hrUserId: mgrAssign.hrUserId } });
        if (existing.employee) {
          await tx.employee.update({
            where: { id: existing.employee.id },
            data: {
              fullName,
              email: profile.email,
              phone: profile.phone,
              address: [profile.district, profile.state, profile.pinCode].join(', '),
              currentShopId: mgrAssign.shopIds[0] || null,
              hrUserId: mgrAssign.hrUserId,
              district: profile.district,
              pinCode: profile.pinCode,
            },
          });
          await tx.employeeShopAssignment.deleteMany({ where: { employeeId: existing.employee.id } });
          if (mgrAssign.shopIds.length > 0) {
            await tx.employeeShopAssignment.createMany({
              data: mgrAssign.shopIds.map((shopId, i) => ({
                employeeId: existing.employee!.id,
                shopId,
                isPrimary: i === 0,
                status: 'ACTIVE' as const,
              })),
            });
          }
        }
      }
      if (existing.supervisor && supAssign) {
        await tx.supervisor.update({
          where: { id: existing.supervisor.id },
          data: { fullName, phone: profile.phone, hrUserId: supAssign.hrUserId, managerUserId: supAssign.managerUserId },
        });
        await tx.supervisorShop.deleteMany({ where: { supervisorId: existing.supervisor.id } });
        await tx.supervisorShop.createMany({
          data: supAssign.shopIds.map((sId) => ({ supervisorId: existing.supervisor!.id, shopId: sId })),
        });
        // keep the HR -> Manager -> Supervisor -> Employee chain consistent
        await tx.employee.updateMany({
          where: { supervisorId: existing.supervisor.id },
          data: { hrUserId: supAssign.hrUserId, managerUserId: supAssign.managerUserId },
        });
        if (existing.employee) {
          const primaryShopId = supAssign.shopIds[0];
          await tx.employee.update({
            where: { id: existing.employee.id },
            data: {
              fullName,
              email: profile.email,
              phone: profile.phone,
              address: [profile.district, profile.state, profile.pinCode].join(', '),
              currentShopId: primaryShopId,
              hrUserId: supAssign.hrUserId,
              managerUserId: supAssign.managerUserId,
              district: profile.district,
              pinCode: profile.pinCode,
            },
          });
          await tx.employeeShopAssignment.deleteMany({ where: { employeeId: existing.employee.id } });
          await tx.employeeShopAssignment.createMany({
            data: supAssign.shopIds.map((shopId, i) => ({
              employeeId: existing.employee!.id,
              shopId,
              isPrimary: i === 0,
              status: 'ACTIVE' as const,
            })),
          });
        }
      }
      if (existing.employee && empAssign) {
        await tx.employee.update({
          where: { id: existing.employee.id },
          data: {
            fullName,
            email: profile.email,
            phone: profile.phone,
            address: [profile.district, profile.state, profile.pinCode].join(', '),
            currentShopId: empAssign.shopId,
            supervisorId: empAssign.supervisorId,
            managerUserId: empAssign.managerUserId,
            hrUserId: empAssign.hrUserId,
            district: empAssign.district,
            pinCode: empAssign.pinCode,
            marketingLocationId: empAssign.marketingLocationId,
          },
        });
        await tx.employeeShopAssignment.deleteMany({ where: { employeeId: existing.employee.id } });
        if (empAssign.shopId) {
          await tx.employeeShopAssignment.create({ data: { employeeId: existing.employee.id, shopId: empAssign.shopId, isPrimary: true } });
        }
      }
      if (existing.role.name === 'HR') {
        const hrShopId = str(b.shopId);
        const shop = hrShopId ? await findActiveShop(hrShopId) : null;
        if (existing.employee) {
          await tx.employee.update({
            where: { id: existing.employee.id },
            data: {
              fullName,
              phone: profile.phone,
              email: profile.email,
              address: [profile.district, profile.state, profile.pinCode].join(', '),
              currentShopId: shop ? shop.id : null,
              district: profile.district,
              pinCode: profile.pinCode,
            },
          });
          await tx.employeeShopAssignment.deleteMany({ where: { employeeId: existing.employee.id } });
          if (shop) {
            await tx.employeeShopAssignment.create({
              data: { employeeId: existing.employee.id, shopId: shop.id, isPrimary: true, status: 'ACTIVE' },
            });
          }
        } else {
          const morningShift = await tx.shift.findFirst({ where: { status: 'ACTIVE' }, orderBy: { id: 'asc' } });
          const emp = await tx.employee.create({
            data: {
              employeeCode: `HR-${existing.username.toUpperCase()}`,
              userId: existing.id,
              fullName,
              email: profile.email,
              phone: profile.phone,
              address: [profile.district, profile.state, profile.pinCode].join(', '),
              department: 'Human Resources & Administration',
              designation: 'HR Operations Manager',
              employeeType: 'PERMANENT',
              employmentStatus: 'ACTIVE',
              currentShopId: shop ? shop.id : null,
              hrUserId: existing.id,
              assignmentType: 'SHOP',
              district: profile.district,
              pinCode: profile.pinCode,
            },
          });
          if (shop) {
            await tx.employeeShopAssignment.create({
              data: { employeeId: emp.id, shopId: shop.id, isPrimary: true, status: 'ACTIVE' },
            });
          }
          if (morningShift) {
            await tx.employeeShift.create({
              data: { employeeId: emp.id, shiftId: morningShift.id },
            });
          }
        }
      }
    });

    await createAuditLog(req.user?.id, 'UPDATE_USER_ACCOUNT', 'User', id, `Updated ${currentRole} account ${existing.username} (profile and assignments)`, req);
    return res.json({ success: true, message: 'Account updated', user: toDto(await loadManagedUser(id)) });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function setUserStatus(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const status = str(req.body?.status).toUpperCase();
    if (status !== 'ACTIVE' && status !== 'INACTIVE') throw new ApiError(400, 'Status must be ACTIVE or INACTIVE', 'status');
    const user = await loadManagedUser(id);
    if (user.id === req.user!.id) throw new ApiError(400, 'You cannot change your own status');

    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id }, data: { status } });
      if (user.supervisor) await tx.supervisor.update({ where: { id: user.supervisor.id }, data: { status } });
      if (user.employee) {
        await tx.employee.update({ where: { id: user.employee.id }, data: { employmentStatus: status === 'ACTIVE' ? 'ACTIVE' : 'TERMINATED' } });
      }
    });
    let dependents = 0;
    if (status === 'INACTIVE') {
      if (user.role.name === 'HR') {
        const [mgrs, sups] = await Promise.all([
          prisma.user.count({ where: { hrUserId: id, role: { name: 'MANAGER' }, status: 'ACTIVE' } }),
          prisma.supervisor.count({ where: { hrUserId: id, status: 'ACTIVE' } }),
        ]);
        dependents = mgrs + sups;
      } else if (user.role.name === 'MANAGER') {
        dependents = await prisma.supervisor.count({ where: { managerUserId: id, status: 'ACTIVE' } });
      }
      if (user.supervisor) dependents = await prisma.employee.count({ where: { supervisorId: user.supervisor.id, employmentStatus: 'ACTIVE' } });
    }
    await createAuditLog(req.user?.id, status === 'ACTIVE' ? 'ACTIVATE_USER_ACCOUNT' : 'DEACTIVATE_USER_ACCOUNT', 'User', id, `${status} ${user.role.name} account ${user.username}`, req);
    return res.json({
      success: true,
      message: status === 'ACTIVE' ? 'Account activated' : 'Account deactivated',
      dependents,
      user: toDto(await loadManagedUser(id)),
    });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function resetUserPassword(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const user = await loadManagedUser(id);
    const kind: SeqKind =
      user.role.name === 'HR'
        ? 'HR'
        : user.role.name === 'MANAGER'
          ? 'MANAGER'
          : user.role.name === 'SUPERVISOR'
            ? 'SUPERVISOR'
            : 'EMPLOYEE';
    const password = resolvePassword(kind, req.body || {});
    await prisma.user.update({ where: { id }, data: { passwordHash: await bcrypt.hash(password, 10), mustChangePassword: true } });
    await createAuditLog(req.user?.id, 'RESET_USER_PASSWORD', 'User', id, `Password reset for ${user.role.name} account ${user.username}`, req);
    return res.json({ success: true, message: 'Password reset. The user must change it at next login.', credentials: { username: user.username, password } });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function listMarketingLocations(req: AuthRequest, res: Response) {
  try {
    const district = str(req.query.district);
    const locations = await prisma.marketingLocation.findMany({
      where: { status: 'ACTIVE', ...(district ? { district: ci(district) } : {}) },
      orderBy: { name: 'asc' },
    });
    return res.json({ success: true, locations });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function createMarketingLocation(req: AuthRequest, res: Response) {
  try {
    const b = req.body || {};
    const name = str(b.name);
    const district = str(b.district);
    const pinCode = str(b.pinCode);
    const errors: Record<string, string> = {};
    if (!name) errors.name = 'Location name is required';
    if (!district) errors.district = 'District is required';
    if (!/^[1-9]\d{5}$/.test(pinCode)) errors.pinCode = 'Enter a valid 6-digit PIN code';
    if (Object.keys(errors).length) throw new ApiError(400, Object.values(errors)[0], undefined, errors);
    if (await prisma.marketingLocation.findFirst({ where: { name: ci(name), pinCode } })) {
      throw new ApiError(409, 'This marketing location already exists');
    }
    const location = await prisma.marketingLocation.create({
      data: { name, area: str(b.area) || null, district, state: str(b.state) || null, pinCode },
    });
    await createAuditLog(req.user?.id, 'CREATE_MARKETING_LOCATION', 'MarketingLocation', location.id, `Created marketing location ${name} (${pinCode})`, req);
    return res.status(201).json({ success: true, location });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function deleteUser(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const user = await prisma.user.findUnique({
      where: { id },
      include: {
        role: true,
        employee: true,
        supervisor: true,
      },
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    if (user.id === req.user!.id) {
      throw new ApiError(400, 'You cannot delete your own admin account');
    }

    // Clean up employee relations if user is an employee
    if (user.employee) {
      const empId = user.employee.id;
      await prisma.employeeShopAssignment.deleteMany({ where: { employeeId: empId } });
      await prisma.employeeShift.deleteMany({ where: { employeeId: empId } });
      await prisma.leaveBalance.deleteMany({ where: { employeeId: empId } });
      await prisma.leaveRequest.deleteMany({ where: { employeeId: empId } });
      await prisma.attendanceLocation.deleteMany({ where: { employeeId: empId } });
      await prisma.attendance.deleteMany({ where: { employeeId: empId } });
      await prisma.temporaryAssignment.deleteMany({ where: { OR: [{ originalEmployeeId: empId }, { assignedEmployeeId: empId }] } });
      await prisma.weeklySchedule.deleteMany({ where: { employeeId: empId } });
      await prisma.marketingVisit.deleteMany({ where: { employeeId: empId } });
      await prisma.employee.delete({ where: { id: empId } });
    }

    // Clean up supervisor relations if user is a supervisor
    if (user.supervisor) {
      const supId = user.supervisor.id;
      await prisma.supervisorShop.deleteMany({ where: { supervisorId: supId } });
      await prisma.employee.updateMany({ where: { supervisorId: supId }, data: { supervisorId: null } });
      await prisma.supervisor.delete({ where: { id: supId } });
    }

    // If MANAGER is being deleted, clean up managerShops and unlink supervisors & employees
    if (user.role.name === 'MANAGER') {
      await prisma.managerShop.deleteMany({ where: { managerId: user.id } });
      await prisma.supervisor.updateMany({ where: { managerUserId: user.id }, data: { managerUserId: null } });
      await prisma.employee.updateMany({ where: { managerUserId: user.id }, data: { managerUserId: null } });
    }

    // If HR is being deleted, unlink managers, supervisors and employees
    if (user.role.name === 'HR') {
      await prisma.user.updateMany({ where: { hrUserId: user.id }, data: { hrUserId: null } });
      await prisma.supervisor.updateMany({ where: { hrUserId: user.id }, data: { hrUserId: null } });
      await prisma.employee.updateMany({ where: { hrUserId: user.id }, data: { hrUserId: null } });
    }

    // Delete user notifications & user record
    await prisma.notification.deleteMany({ where: { userId: user.id } });
    await prisma.user.delete({ where: { id: user.id } });

    await createAuditLog(req.user?.id, 'DELETE_USER_ACCOUNT', 'User', id, `Permanently deleted user ${user.username} (${user.name})`, req);

    return res.json({ success: true, message: 'User deleted successfully from database' });
  } catch (e) {
    return sendError(res, e);
  }
}

export async function getRoleMap(req: AuthRequest, res: Response) {
  try {
    const [hrUsers, managerUsers, supervisors, employees, allShops] = await Promise.all([
      prisma.user.findMany({
        where: { role: { name: 'HR' } },
        include: {
          employee: {
            include: {
              shopAssignments: { where: { status: 'ACTIVE' }, include: { shop: true } },
            },
          },
        },
        orderBy: { name: 'asc' },
      }),
      prisma.user.findMany({
        where: { role: { name: 'MANAGER' } },
        include: {
          managerShops: { include: { shop: true } },
          employee: { select: { employeeCode: true } },
        },
        orderBy: { name: 'asc' },
      }),
      prisma.supervisor.findMany({
        include: {
          user: { select: { id: true, name: true, username: true, phone: true, email: true, status: true, district: true } },
          assignedShops: { include: { shop: true } },
        },
        orderBy: { fullName: 'asc' },
      }),
      prisma.employee.findMany({
        where: {
          OR: [
            { userId: null },
            { user: { role: { name: { in: ['EMPLOYEE', 'MARKETING_EXECUTIVE'] } } } },
          ],
        },
        include: {
          user: { select: { id: true, username: true, status: true, role: { select: { name: true } } } },
          shopAssignments: { where: { status: 'ACTIVE' }, include: { shop: true } },
          marketingLocation: true,
        },
        orderBy: { fullName: 'asc' },
      }),
      prisma.shop.findMany({
        select: { id: true, shopCode: true, name: true, district: true, state: true, status: true },
      }),
    ]);

    const shopById = new Map(allShops.map((s) => [s.id, s]));
    const fmtShop = (s: any) =>
      s ? { id: s.id, shopCode: s.shopCode, name: s.name, district: s.district || null } : null;

    const fmtEmployee = (e: any) => {
      const assignedShop =
        e.shopAssignments?.[0]?.shop ||
        (e.currentShopId ? shopById.get(e.currentShopId) : null) ||
        null;
      const workType =
        e.assignmentType ||
        (e.user?.role?.name === 'MARKETING_EXECUTIVE' || e.employeeType === 'MARKETING_EXECUTIVE'
          ? 'MARKETING'
          : 'SHOP');
      return {
        id: e.id,
        userId: e.userId,
        fullName: e.fullName,
        employeeCode: e.employeeCode,
        username: e.user?.username || null,
        phone: e.phone || null,
        status: e.user?.status || e.employmentStatus || 'ACTIVE',
        workType,
        employeeType: e.employeeType,
        designation: e.designation,
        department: e.department,
        supervisorId: e.supervisorId || null,
        managerUserId: e.managerUserId || null,
        hrUserId: e.hrUserId || null,
        shop: fmtShop(assignedShop),
        marketingLocation: e.marketingLocation
          ? {
              id: e.marketingLocation.id,
              name: e.marketingLocation.name,
              area: e.marketingLocation.area || null,
              district: e.marketingLocation.district || null,
            }
          : null,
      };
    };

    const empsBySup = new Map<string, any[]>();
    const directEmpsByHr = new Map<string, any[]>();
    const unassignedEmployees: any[] = [];

    for (const rawEmp of employees) {
      const emp = fmtEmployee(rawEmp);
      if (emp.supervisorId) {
        const list = empsBySup.get(emp.supervisorId) || [];
        list.push(emp);
        empsBySup.set(emp.supervisorId, list);
      } else if (emp.hrUserId) {
        const list = directEmpsByHr.get(emp.hrUserId) || [];
        list.push(emp);
        directEmpsByHr.set(emp.hrUserId, list);
      } else {
        unassignedEmployees.push(emp);
      }
    }

    const supsByManager = new Map<string, any[]>();
    const supsByHrDirect = new Map<string, any[]>();
    const unassignedSupervisors: any[] = [];

    for (const sup of supervisors) {
      const supShops = (sup.assignedShops || [])
        .map((ss) => fmtShop(ss.shop))
        .filter(Boolean) as any[];
      const supEmps = empsBySup.get(sup.id) || [];
      const formattedSup = {
        id: sup.id,
        userId: sup.userId,
        name: sup.user?.name || sup.fullName,
        username: sup.user?.username || null,
        supervisorCode: sup.supervisorCode,
        phone: sup.user?.phone || sup.phone || null,
        status: sup.user?.status || sup.status || 'ACTIVE',
        district: sup.user?.district || null,
        managerUserId: sup.managerUserId || null,
        shops: supShops,
        employees: supEmps,
      };

      if (sup.managerUserId) {
        const list = supsByManager.get(sup.managerUserId) || [];
        list.push(formattedSup);
        supsByManager.set(sup.managerUserId, list);
      } else if (sup.hrUserId) {
        const list = supsByHrDirect.get(sup.hrUserId) || [];
        list.push(formattedSup);
        supsByHrDirect.set(sup.hrUserId, list);
      } else {
        unassignedSupervisors.push(formattedSup);
      }
    }

    const managersByHr = new Map<string, any[]>();
    const unassignedManagers: any[] = [];

    for (const mgr of managerUsers) {
      const mgrSups = supsByManager.get(mgr.id) || [];
      const uniqueMgrShops = new Map<string, any>();
      for (const ms of mgr.managerShops || []) {
        const fs = fmtShop(ms.shop);
        if (fs) uniqueMgrShops.set(fs.id, fs);
      }
      for (const s of mgrSups) {
        for (const sh of s.shops) uniqueMgrShops.set(sh.id, sh);
      }
      const totalEmployees = mgrSups.reduce((sum, s) => sum + s.employees.length, 0);
      const formattedMgr = {
        id: mgr.id,
        name: mgr.name,
        username: mgr.username,
        email: mgr.email,
        phone: mgr.phone,
        status: mgr.status,
        district: mgr.district,
        employeeCode: mgr.employee?.employeeCode || null,
        hrUserId: mgr.hrUserId || null,
        shops: Array.from(uniqueMgrShops.values()),
        supervisors: mgrSups,
        totalEmployees,
      };

      if (mgr.hrUserId) {
        const list = managersByHr.get(mgr.hrUserId) || [];
        list.push(formattedMgr);
        managersByHr.set(mgr.hrUserId, list);
      } else {
        unassignedManagers.push(formattedMgr);
      }
    }

    const hrs = hrUsers.map((hr) => {
      const workplaceShop =
        hr.employee?.shopAssignments?.[0]?.shop ||
        (hr.employee?.currentShopId ? shopById.get(hr.employee.currentShopId) : null) ||
        null;

      const hrManagers = managersByHr.get(hr.id) || [];
      const hrSups = supsByHrDirect.get(hr.id) || [];
      const hrDirectEmps = directEmpsByHr.get(hr.id) || [];

      const uniqueShops = new Map<string, any>();
      if (workplaceShop) {
        const fs = fmtShop(workplaceShop);
        if (fs) uniqueShops.set(fs.id, fs);
      }
      for (const m of hrManagers) {
        for (const sh of m.shops) uniqueShops.set(sh.id, sh);
      }
      for (const s of hrSups) {
        for (const sh of s.shops) uniqueShops.set(sh.id, sh);
        for (const em of s.employees) {
          if (em.shop) uniqueShops.set(em.shop.id, em.shop);
        }
      }
      for (const em of hrDirectEmps) {
        if (em.shop) uniqueShops.set(em.shop.id, em.shop);
      }

      const totalEmployees =
        hrDirectEmps.length +
        hrSups.reduce((sum, s) => sum + s.employees.length, 0) +
        hrManagers.reduce((sum, m) => sum + m.totalEmployees, 0);

      return {
        id: hr.id,
        name: hr.name,
        username: hr.username,
        email: hr.email,
        phone: hr.phone,
        status: hr.status,
        district: hr.district,
        employeeCode: hr.employee?.employeeCode || null,
        workplaceShop: fmtShop(workplaceShop),
        shops: Array.from(uniqueShops.values()),
        managers: hrManagers,
        supervisors: hrSups,
        directEmployees: hrDirectEmps,
        totalEmployees,
      };
    });

    return res.json({
      success: true,
      hrs,
      unassignedManagers,
      unassignedSupervisors,
      unassignedEmployees,
    });
  } catch (e) {
    return sendError(res, e);
  }
}
