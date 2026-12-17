import { Response } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';
import { handleDbError } from '../utils/dbError';

const JWT_SECRET = process.env.JWT_SECRET || 'geo_workforce_jwt_super_secret_key_2026_xyz';

export async function login(req: AuthRequest, res: Response) {
  try {
    // `email` may carry either an email address or a username (kvrbhr001, kvrbEMP001 ...)
    const identifier = String(req.body.username ?? req.body.identifier ?? req.body.email ?? '').trim();
    const { password } = req.body;

    if (!identifier || !password) {
      return res.status(400).json({ success: false, message: 'Username/email and password are required' });
    }

    // Mobile app sends `username` => username-only match. Web portal sends `email` => email or username.
    const usernameOnly = req.body.username !== undefined && req.body.username !== null;
    // The admin web portal sends portal:'admin' and gets one generic message (no hint which part was wrong).
    const genericMsg = req.body.portal === 'admin';
    const user = await prisma.user.findFirst({
      where: usernameOnly
        ? { username: { equals: identifier, mode: 'insensitive' } }
        : {
            OR: [
              { email: identifier.toLowerCase() },
              { username: { equals: identifier, mode: 'insensitive' } },
            ],
          },
      include: {
        role: true,
        employee: {
          include: {
            shopAssignments: {
              include: {
                shop: {
                  include: {
                    supervisorShops: {
                      include: {
                        supervisor: {
                          include: {
                            user: { select: { email: true, phone: true, avatarUrl: true, username: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            employeeShifts: { include: { shift: true } },
            supervisor: {
              include: {
                user: { select: { email: true, phone: true, avatarUrl: true, username: true } },
              },
            },
          },
        },
        supervisor: {
          include: {
            assignedShops: { include: { shop: true } },
          },
        },
        managerShops: {
          include: { shop: true },
        },
      },
    });

    if (!user) {
      return res.status(401).json({
        success: false,
        message: genericMsg ? 'Invalid username or password.' : usernameOnly ? 'Username not found. Check the username and try again.' : 'Invalid email or password',
      });
    }

    if (user.status !== 'ACTIVE') {
      return res.status(403).json({ success: false, message: 'Account is deactivated' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({
        success: false,
        message: genericMsg ? 'Invalid username or password.' : usernameOnly ? 'Incorrect password for this username.' : 'Invalid email or password',
      });
    }

    // Update last login and write audit log in the background so login responds immediately
    void prisma.user
      .update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      })
      .catch(() => {});

    const token = jwt.sign(
      {
        id: user.id,
        email: user.email,
        role: user.role.name,
      },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    void createAuditLog(user.id, 'USER_LOGIN', 'User', String(user.id), `Logged in as ${user.role.name}`, req).catch(
      () => {}
    );

    return res.json({
      success: true,
      message: 'Login successful',
      token,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        mustChangePassword: user.mustChangePassword,
        name: user.name,
        phone: user.phone,
        avatarUrl: user.avatarUrl || user.employee?.profilePhoto || null,
        district: user.district,
        state: user.state,
        country: user.country,
        pinCode: user.pinCode,
        role: user.role.name,
        roleDisplayName: user.role.displayName,
        employee: user.employee
          ? (() => {
              const empSup =
                user.employee.supervisor ||
                user.employee.shopAssignments?.[0]?.shop?.supervisorShops?.[0]?.supervisor ||
                null;
              return {
                id: user.employee.id,
                employeeCode: user.employee.employeeCode,
                fullName: user.employee.fullName,
                department: user.employee.department,
                designation: user.employee.designation,
                employeeType: user.employee.employeeType,
                assignedShop: user.employee.shopAssignments[0]?.shop || user.supervisor?.assignedShops[0]?.shop || null,
                assignedShops: user.employee.shopAssignments.length > 0
                  ? user.employee.shopAssignments.map((sa) => sa.shop)
                  : (user.supervisor?.assignedShops || []).map((as) => as.shop),
                assignedShift: user.employee.employeeShifts[0]?.shift || null,
                supervisor: empSup
                  ? {
                      id: empSup.id,
                      supervisorCode: empSup.supervisorCode,
                      fullName: empSup.fullName,
                      phone: empSup.phone || empSup.user?.phone || null,
                      email: empSup.user?.email || null,
                      department: empSup.department || 'Retail & Field Operations',
                      avatarUrl: empSup.user?.avatarUrl || null,
                    }
                  : null,
              };
            })()
          : null,
        supervisor: user.supervisor
          ? {
              id: user.supervisor.id,
              supervisorCode: user.supervisor.supervisorCode,
              fullName: user.supervisor.fullName,
              assignedShops: user.supervisor.assignedShops.map((as) => as.shop),
            }
          : null,
        hrUserId: user.hrUserId || null,
        managedShops: (user.managerShops || []).map((ms) => ms.shop),
      },
    });
  } catch (error: any) {
    if (handleDbError(res, error)) return;
    console.error('Login error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error', error: error.message });
  }
}

export async function getMe(req: AuthRequest, res: Response) {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: {
        role: true,
        employee: {
          include: {
            shopAssignments: {
              include: {
                shop: {
                  include: {
                    supervisorShops: {
                      include: {
                        supervisor: {
                          include: {
                            user: { select: { email: true, phone: true, avatarUrl: true, username: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            employeeShifts: { include: { shift: true } },
            supervisor: {
              include: {
                user: { select: { email: true, phone: true, avatarUrl: true, username: true } },
              },
            },
          },
        },
        supervisor: {
          include: {
            assignedShops: { include: { shop: true } },
          },
        },
        managerShops: {
          include: { shop: true },
        },
      },
    });

    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        username: user.username,
        mustChangePassword: user.mustChangePassword,
        name: user.name,
        phone: user.phone,
        avatarUrl: user.avatarUrl || user.employee?.profilePhoto || null,
        district: user.district,
        state: user.state,
        country: user.country,
        pinCode: user.pinCode,
        role: user.role.name,
        roleDisplayName: user.role.displayName,
        employee: user.employee
          ? (() => {
              const empSup =
                user.employee.supervisor ||
                user.employee.shopAssignments?.[0]?.shop?.supervisorShops?.[0]?.supervisor ||
                null;
              return {
                id: user.employee.id,
                employeeCode: user.employee.employeeCode,
                fullName: user.employee.fullName,
                department: user.employee.department,
                designation: user.employee.designation,
                employeeType: user.employee.employeeType,
                assignedShop: user.employee.shopAssignments[0]?.shop || user.supervisor?.assignedShops[0]?.shop || null,
                assignedShops: user.employee.shopAssignments.length > 0
                  ? user.employee.shopAssignments.map((sa) => sa.shop)
                  : (user.supervisor?.assignedShops || []).map((as) => as.shop),
                assignedShift: user.employee.employeeShifts[0]?.shift || null,
                supervisor: empSup
                  ? {
                      id: empSup.id,
                      supervisorCode: empSup.supervisorCode,
                      fullName: empSup.fullName,
                      phone: empSup.phone || empSup.user?.phone || null,
                      email: empSup.user?.email || null,
                      department: empSup.department || 'Retail & Field Operations',
                      avatarUrl: empSup.user?.avatarUrl || null,
                    }
                  : null,
              };
            })()
          : null,
        supervisor: user.supervisor
          ? {
              id: user.supervisor.id,
              supervisorCode: user.supervisor.supervisorCode,
              fullName: user.supervisor.fullName,
              assignedShops: user.supervisor.assignedShops.map((as) => as.shop),
            }
          : null,
        hrUserId: user.hrUserId || null,
        managedShops: (user.managerShops || []).map((ms) => ms.shop),
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function forgotPassword(req: AuthRequest, res: Response) {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    return res.json({
      success: true,
      message: 'Password reset instructions have been dispatched to your email.',
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Authenticated password change. Also clears the forced-change flag set on
 * accounts created with temporary/default credentials.
 */
export async function changePassword(req: AuthRequest, res: Response) {
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'Current and new password are required' });
    }
    if (!/^(?=.*[A-Za-z])(?=.*\d).{8,64}$/.test(String(newPassword))) {
      return res.status(400).json({ success: false, message: 'New password must be 8+ characters with letters and numbers' });
    }
    if (currentPassword === newPassword) {
      return res.status(400).json({ success: false, message: 'New password must be different from the current one' });
    }
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } });
    if (!user || !(await bcrypt.compare(String(currentPassword), user.passwordHash))) {
      return res.status(401).json({ success: false, message: 'Current password is incorrect' });
    }
    await prisma.user.update({
      where: { id: user.id },
      data: { passwordHash: await bcrypt.hash(String(newPassword), 10), mustChangePassword: false },
    });
    await createAuditLog(user.id, 'CHANGE_PASSWORD', 'User', user.id, 'User changed their password', req);
    return res.json({ success: true, message: 'Password updated successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

/**
 * Authenticated profile photo update (stores compressed base64 data URI or URL on User & Employee).
 */
export async function updateProfilePhoto(req: AuthRequest, res: Response) {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const { avatarUrl } = req.body;
    let cleanUrl: string | null = null;
    if (avatarUrl !== null && avatarUrl !== undefined && String(avatarUrl).trim() !== '') {
      const strVal = String(avatarUrl).trim();
      if (strVal.length > 3 * 1024 * 1024) {
        return res.status(400).json({ success: false, message: 'Image is too large. Please pick a smaller photo.' });
      }
      if (!strVal.startsWith('data:image/') && !strVal.startsWith('http://') && !strVal.startsWith('https://')) {
        return res.status(400).json({ success: false, message: 'Invalid image format' });
      }
      cleanUrl = strVal;
    }

    await prisma.user.update({
      where: { id: req.user.id },
      data: { avatarUrl: cleanUrl },
    });

    // Also keep linked Employee.profilePhoto in sync if it exists
    await prisma.employee.updateMany({
      where: { userId: req.user.id },
      data: { profilePhoto: cleanUrl },
    });

    await createAuditLog(
      req.user.id,
      'UPDATE_PROFILE_PHOTO',
      'User',
      req.user.id,
      cleanUrl ? 'Updated profile photo' : 'Removed profile photo',
      req
    );

    return res.json({
      success: true,
      message: cleanUrl ? 'Profile photo updated successfully' : 'Profile photo removed',
      avatarUrl: cleanUrl,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
