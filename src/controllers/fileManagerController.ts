import crypto from 'crypto';
import { Request, Response } from 'express';
import prisma from '../config/db';
import { AuthRequest } from '../middleware/auth';
import { decryptToken, encryptToken, signOAuthState, verifyOAuthState } from '../utils/tokenCrypto';
import { uploadBufferToS3, getBufferFromS3, deleteFromS3 } from '../utils/s3';
import {
  buildGmailAuthUrl,
  buildOutlookAuthUrl,
  exchangeGmailCode,
  exchangeOutlookCode,
  getBackendBaseUrl,
  refreshGmailToken,
  refreshOutlookToken,
  sendViaGmail,
  sendViaOutlook,
} from '../utils/emailProviders';

const ALLOWED_EXTENSIONS = new Set([
  'PDF',
  'DOC',
  'DOCX',
  'XLS',
  'XLSX',
  'PPT',
  'PPTX',
  'TXT',
  'CSV',
  'JPG',
  'JPEG',
  'PNG',
  'ZIP',
]);

const MAX_FILE_BYTES = 8 * 1024 * 1024; // 8 MB per file
const ALLOWED_EMAIL_DOMAIN = '@kvrbestifms.com';

function isKvrBestEmail(email: string): boolean {
  const clean = String(email || '').trim().toLowerCase();
  return /^[^@\s]+@kvrbestifms\.com$/.test(clean);
}

function getExtension(fileName: string): string {
  const parts = String(fileName || '').split('.');
  return parts.length > 1 ? parts.pop()!.toUpperCase().trim() : '';
}

function genCode(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

async function logFileActivity(params: {
  fileId?: string | null;
  fileName?: string | null;
  userId: string;
  userName: string;
  userRole: string;
  activityType: string;
  activityDetails?: string;
}) {
  try {
    await prisma.fileActivityLog.create({
      data: {
        fileId: params.fileId || null,
        fileName: params.fileName || null,
        userId: params.userId,
        userName: params.userName,
        userRole: params.userRole,
        activityType: params.activityType,
        activityDetails: params.activityDetails || null,
      },
    });
  } catch (err) {
    console.error('FileActivityLog error:', err);
  }
}

async function syncExpiredAllocations() {
  // Files and folders in Drive have no expiry date.
  return;
}

async function resolveAuthorizedRecipientsForSender(actor: NonNullable<AuthRequest['user']>) {
  const role = actor.role.toUpperCase();
  let users: Array<{
    id: string;
    name: string;
    email: string;
    username: string;
    role: { name: string; displayName: string };
    employee?: { department: string | null } | null;
    supervisor?: { department: string | null } | null;
  }> = [];

  if (role === 'HR' || role === 'SUPER_ADMIN' || role === 'ADMIN') {
    users = await prisma.user.findMany({
      where: {
        status: { not: 'INACTIVE' },
        id: { not: actor.id },
      },
      select: {
        id: true,
        name: true,
        email: true,
        username: true,
        role: { select: { name: true, displayName: true } },
        employee: { select: { department: true } },
        supervisor: { select: { department: true } },
      },
      orderBy: { name: 'asc' },
    });
  } else if (role === 'MANAGER') {
    const [sups, emps, hrs] = await Promise.all([
      prisma.supervisor.findMany({
        where: { managerUserId: actor.id, status: { not: 'INACTIVE' } },
        select: { userId: true },
      }),
      prisma.employee.findMany({
        where: {
          employmentStatus: { not: 'TERMINATED' },
          OR: [{ managerUserId: actor.id }, { supervisor: { managerUserId: actor.id } }],
        },
        select: { userId: true },
      }),
      prisma.user.findMany({
        where: { status: { not: 'INACTIVE' }, role: { name: 'HR' } },
        select: { id: true },
      }),
    ]);
    const allowedIds = Array.from(
      new Set([
        ...sups.map((s) => s.userId),
        ...emps.map((e) => e.userId).filter(Boolean) as string[],
        ...hrs.map((h) => h.id),
      ])
    ).filter((id) => id !== actor.id);

    if (allowedIds.length > 0) {
      users = await prisma.user.findMany({
        where: { id: { in: allowedIds }, status: { not: 'INACTIVE' } },
        select: {
          id: true,
          name: true,
          email: true,
          username: true,
          role: { select: { name: true, displayName: true } },
          employee: { select: { department: true } },
          supervisor: { select: { department: true } },
        },
        orderBy: { name: 'asc' },
      });
    }
  } else if (role === 'SUPERVISOR') {
    const sup = await prisma.supervisor.findUnique({
      where: { userId: actor.id },
      select: { id: true, managerUserId: true },
    });
    const emps = sup
      ? await prisma.employee.findMany({
          where: { supervisorId: sup.id, employmentStatus: { not: 'TERMINATED' } },
          select: { userId: true },
        })
      : [];
    const allowedIds = Array.from(
      new Set([
        ...(emps.map((e) => e.userId).filter(Boolean) as string[]),
        ...(sup?.managerUserId ? [sup.managerUserId] : []),
      ])
    ).filter((id) => id !== actor.id);

    if (allowedIds.length > 0) {
      users = await prisma.user.findMany({
        where: { id: { in: allowedIds }, status: { not: 'INACTIVE' } },
        select: {
          id: true,
          name: true,
          email: true,
          username: true,
          role: { select: { name: true, displayName: true } },
          employee: { select: { department: true } },
          supervisor: { select: { department: true } },
        },
        orderBy: { name: 'asc' },
      });
    }
  }

  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    username: u.username,
    role: u.role?.name || 'EMPLOYEE',
    roleDisplay: u.role?.displayName || u.role?.name || 'Staff',
    department: u.employee?.department || u.supervisor?.department || 'Operations',
  }));
}

// ==================== ADMIN FILE MANAGER ====================

export async function getFileManagerDashboard(req: AuthRequest, res: Response) {
  try {
    await syncExpiredAllocations();

    const [
      totalUploadedFiles,
      allocatedFileGroups,
      activeAllocations,
      expiredFiles,
      revokedFiles,
      totalFilesSent,
      recentActivities,
    ] = await Promise.all([
      prisma.managedFile.count({ where: { fileStatus: { not: 'DELETED' } } }),
      prisma.fileAllocation.groupBy({ by: ['fileId'] }),
      prisma.fileAllocation.count({ where: { allocationStatus: 'ACTIVE' } }),
      prisma.fileAllocation.count({ where: { allocationStatus: 'EXPIRED' } }),
      prisma.fileAllocation.count({ where: { allocationStatus: 'REVOKED' } }),
      prisma.emailSendingHistory.count({ where: { sendingStatus: 'SENT' } }),
      prisma.fileActivityLog.findMany({
        orderBy: { activityTimestamp: 'desc' },
        take: 15,
      }),
    ]);

    return res.json({
      success: true,
      summary: {
        totalUploadedFiles,
        totalAllocatedFiles: allocatedFileGroups.length,
        activeAllocations,
        expiredFiles,
        revokedFiles,
        totalFilesSent,
      },
      recentActivities,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createFolder(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const folderName = String(req.body?.folderName || '').trim();
    const department = req.body?.department ? String(req.body.department).trim() : null;
    const description = req.body?.description ? String(req.body.description).trim() : null;

    if (!folderName) {
      return res.status(400).json({ success: false, message: 'Folder name is required' });
    }

    const existing = await prisma.managedFile.findFirst({
      where: {
        isFolder: true,
        folderName: { equals: folderName, mode: 'insensitive' },
        fileStatus: { not: 'DELETED' },
      },
    });
    if (existing) {
      return res.status(400).json({ success: false, message: `Folder "${folderName}" already exists` });
    }

    const folderCode = genCode('DIR');
    const storageKey = `dir_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const saved = await prisma.managedFile.create({
      data: {
        fileCode: folderCode,
        fileName: folderName,
        originalFileName: folderName,
        folderName,
        isFolder: true,
        fileCategory: 'Folder',
        fileType: 'FOLDER',
        mimeType: 'application/vnd.kvr.folder',
        fileSize: 0,
        storageKey,
        description,
        department,
        uploadedById: actor.id,
        uploadedByName: actor.name,
        fileStatus: 'ACTIVE',
      },
    });

    await logFileActivity({
      fileId: saved.id,
      fileName: saved.fileName,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'FOLDER_CREATED',
      activityDetails: `Created folder "${folderName}"`,
    });

    return res.status(201).json({ success: true, message: `Folder "${folderName}" created`, folder: saved });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function uploadFiles(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const rawFiles = Array.isArray(req.body?.files) ? req.body.files : [req.body];
    if (!rawFiles.length || !rawFiles[0]?.fileData) {
      return res.status(400).json({ success: false, message: 'At least one file is required' });
    }

    const allowDuplicate = Boolean(req.body?.allowDuplicate);
    const created: any[] = [];
    const errors: string[] = [];

    for (const item of rawFiles) {
      const originalFileName = String(item.originalFileName || item.fileName || '').trim();
      const fileName = String(item.fileName || originalFileName).trim();
      const folderName = String(item.folderName || req.body?.folderName || 'Root').trim() || 'Root';
      const fileCategory = String(item.fileCategory || 'General').trim();
      const description = item.description ? String(item.description).trim() : null;
      const department = item.department ? String(item.department).trim() : null;
      const rawData = String(item.fileData || '');

      if (!originalFileName || !rawData) {
        errors.push('Missing file name or content.');
        continue;
      }

      const ext = getExtension(originalFileName);
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        errors.push(`Unsupported format ".${ext || 'unknown'}" for ${originalFileName}.`);
        continue;
      }

      const cleanBase64 = rawData.replace(/^data:[^;]+;base64,/, '');
      const buf = Buffer.from(cleanBase64, 'base64');
      if (buf.length === 0 || buf.length > MAX_FILE_BYTES) {
        errors.push(`${originalFileName} exceeds the 8 MB size limit or is empty.`);
        continue;
      }

      const sha256Hash = crypto.createHash('sha256').update(buf).digest('hex');
      if (!allowDuplicate) {
        const dup = await prisma.managedFile.findFirst({
          where: { sha256Hash, fileStatus: { not: 'DELETED' } },
          select: { fileName: true, fileCode: true },
        });
        if (dup) {
          errors.push(`Duplicate file detected: "${originalFileName}" matches existing ${dup.fileName} (${dup.fileCode}).`);
          continue;
        }
      }

      const mimeType = String(item.mimeType || 'application/octet-stream');
      const fileCode = genCode('FILE');
      const storageKey = `fm_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${ext.toLowerCase()}`;

      await uploadBufferToS3(storageKey, buf, mimeType);

      const saved = await prisma.managedFile.create({
        data: {
          fileCode,
          fileName,
          originalFileName,
          folderName,
          isFolder: false,
          fileCategory,
          fileType: ext,
          mimeType,
          fileSize: buf.length,
          storageKey,
          sha256Hash,
          description,
          department,
          uploadedById: actor.id,
          uploadedByName: actor.name,
          fileStatus: 'ACTIVE',
        },
        select: {
          id: true,
          fileCode: true,
          fileName: true,
          originalFileName: true,
          fileCategory: true,
          fileType: true,
          mimeType: true,
          fileSize: true,
          description: true,
          department: true,
          uploadedByName: true,
          uploadedAt: true,
          fileStatus: true,
        },
      });

      await logFileActivity({
        fileId: saved.id,
        fileName: saved.fileName,
        userId: actor.id,
        userName: actor.name,
        userRole: actor.role,
        activityType: 'UPLOADED',
        activityDetails: `Uploaded ${saved.fileName} (${saved.fileType}, ${(saved.fileSize / 1024).toFixed(1)} KB)`,
      });

      created.push(saved);
    }

    if (created.length === 0) {
      return res.status(400).json({
        success: false,
        message: errors[0] || 'No files were uploaded.',
        errors,
      });
    }

    return res.status(201).json({
      success: true,
      message: `${created.length} file(s) uploaded successfully.`,
      files: created,
      errors,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getAllFiles(req: AuthRequest, res: Response) {
  try {
    await syncExpiredAllocations();
    const { search, category, fileType, allocationStatus, sortOrder } = req.query;

    const where: any = { fileStatus: { not: 'DELETED' } };
    if (category && category !== 'ALL') where.fileCategory = String(category);
    if (fileType && fileType !== 'ALL') where.fileType = String(fileType).toUpperCase();
    if (search) {
      const q = String(search).trim();
      where.OR = [
        { fileName: { contains: q, mode: 'insensitive' } },
        { fileCode: { contains: q, mode: 'insensitive' } },
        { description: { contains: q, mode: 'insensitive' } },
      ];
    }

    const files = await prisma.managedFile.findMany({
      where,
      select: {
        id: true,
        fileCode: true,
        fileName: true,
        originalFileName: true,
        folderName: true,
        isFolder: true,
        fileCategory: true,
        fileType: true,
        mimeType: true,
        fileSize: true,
        description: true,
        department: true,
        uploadedById: true,
        uploadedByName: true,
        uploadedAt: true,
        fileStatus: true,
        allocations: {
          select: {
            id: true,
            allocationStatus: true,
            allocatedToName: true,
            allocatedRole: true,
          },
        },
      },
      orderBy: { uploadedAt: sortOrder === 'asc' ? 'asc' : 'desc' },
    });

    const mapped = files
      .map((f) => {
        const activeCount = f.allocations.filter((a) => a.allocationStatus === 'ACTIVE').length;
        const totalAlloc = f.allocations.length;
        const computedAllocStatus =
          activeCount > 0 ? 'ALLOCATED' : totalAlloc > 0 ? 'INACTIVE_ALLOCATIONS' : 'UNALLOCATED';
        return {
          ...f,
          activeAllocationsCount: activeCount,
          totalAllocationsCount: totalAlloc,
          allocationSummaryStatus: computedAllocStatus,
        };
      })
      .filter((f) => {
        if (!allocationStatus || allocationStatus === 'ALL') return true;
        if (allocationStatus === 'ALLOCATED') return f.activeAllocationsCount > 0;
        if (allocationStatus === 'UNALLOCATED') return f.totalAllocationsCount === 0;
        return true;
      });

    return res.json({ success: true, count: mapped.length, files: mapped });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getFileDetails(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const file = await prisma.managedFile.findUnique({
      where: { id },
      select: {
        id: true,
        fileCode: true,
        fileName: true,
        originalFileName: true,
        folderName: true,
        isFolder: true,
        fileCategory: true,
        fileType: true,
        mimeType: true,
        fileSize: true,
        description: true,
        department: true,
        uploadedByName: true,
        uploadedAt: true,
        fileStatus: true,
        allocations: { orderBy: { createdAt: 'desc' } },
        activityLogs: { orderBy: { activityTimestamp: 'desc' }, take: 30 },
      },
    });
    if (!file || file.fileStatus === 'DELETED') {
      return res.status(404).json({ success: false, message: 'File not found' });
    }
    return res.json({ success: true, file });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateFile(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const id = String(req.params.id);
    const { fileName, fileCategory, description, department, fileStatus, folderName } = req.body;

    const existing = await prisma.managedFile.findUnique({ where: { id } });
    if (!existing || existing.fileStatus === 'DELETED') {
      return res.status(404).json({ success: false, message: 'File not found' });
    }

    // If renaming a folder, also update folderName on the folder itself and all files inside it
    if (existing.isFolder && fileName !== undefined) {
      const nextFolderName = String(fileName).trim();
      if (!nextFolderName) {
        return res.status(400).json({ success: false, message: 'Folder name is required' });
      }
      if (nextFolderName.toLowerCase() !== (existing.folderName || existing.fileName).toLowerCase()) {
        const dup = await prisma.managedFile.findFirst({
          where: {
            id: { not: id },
            isFolder: true,
            folderName: { equals: nextFolderName, mode: 'insensitive' },
            fileStatus: { not: 'DELETED' },
          },
          select: { id: true },
        });
        if (dup) {
          return res.status(400).json({ success: false, message: `Folder "${nextFolderName}" already exists` });
        }
      }
      const oldFolderName = existing.folderName || existing.fileName;
      const updatedFolder = await prisma.managedFile.update({
        where: { id },
        data: {
          fileName: nextFolderName,
          originalFileName: nextFolderName,
          folderName: nextFolderName,
          ...(description !== undefined ? { description: description ? String(description).trim() : null } : {}),
          ...(department !== undefined ? { department: department ? String(department).trim() : null } : {}),
        },
        select: {
          id: true,
          fileCode: true,
          fileName: true,
          folderName: true,
          fileCategory: true,
          fileType: true,
          fileSize: true,
          description: true,
          department: true,
          fileStatus: true,
        },
      });
      if (oldFolderName && oldFolderName !== nextFolderName) {
        await prisma.managedFile.updateMany({
          where: {
            isFolder: false,
            folderName: oldFolderName,
            fileStatus: { not: 'DELETED' },
          },
          data: { folderName: nextFolderName },
        });
      }
      await logFileActivity({
        fileId: updatedFolder.id,
        fileName: updatedFolder.fileName,
        userId: actor.id,
        userName: actor.name,
        userRole: actor.role,
        activityType: 'EDITED',
        activityDetails: `Renamed folder "${oldFolderName}" to "${nextFolderName}"`,
      });
      return res.json({ success: true, message: `Folder renamed to "${nextFolderName}"`, file: updatedFolder });
    }

    const cleanFolder = folderName !== undefined ? (String(folderName).trim() || 'Root') : undefined;

    const updated = await prisma.managedFile.update({
      where: { id },
      data: {
        ...(fileName !== undefined ? { fileName: String(fileName).trim() } : {}),
        ...(fileCategory !== undefined ? { fileCategory: String(fileCategory).trim() } : {}),
        ...(description !== undefined ? { description: description ? String(description).trim() : null } : {}),
        ...(department !== undefined ? { department: department ? String(department).trim() : null } : {}),
        ...(fileStatus !== undefined ? { fileStatus: String(fileStatus) } : {}),
        ...(cleanFolder !== undefined ? { folderName: cleanFolder } : {}),
      },
      select: {
        id: true,
        fileCode: true,
        fileName: true,
        folderName: true,
        fileCategory: true,
        fileType: true,
        fileSize: true,
        description: true,
        department: true,
        fileStatus: true,
      },
    });

    const movedFolder = cleanFolder !== undefined && cleanFolder !== existing.folderName;
    await logFileActivity({
      fileId: updated.id,
      fileName: updated.fileName,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'EDITED',
      activityDetails: movedFolder
        ? `Moved ${updated.fileName} to ${cleanFolder === 'Root' ? 'My Drive' : cleanFolder}`
        : `Updated metadata for ${updated.fileName}`,
    });

    return res.json({ success: true, message: 'File updated successfully', file: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteFile(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const id = String(req.params.id);
    await syncExpiredAllocations();

    const file = await prisma.managedFile.findUnique({
      where: { id },
      include: { allocations: { where: { allocationStatus: 'ACTIVE' } } },
    });
    if (!file || file.fileStatus === 'DELETED') {
      return res.status(404).json({ success: false, message: 'File not found' });
    }

    if (file.allocations.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete "${file.fileName}" because it has ${file.allocations.length} active allocation(s). Revoke access first.`,
      });
    }

    if (!file.isFolder && file.storageKey) {
      await deleteFromS3(file.storageKey).catch((err) =>
        console.error('S3 delete warning:', err?.message || err)
      );
    }

    await prisma.managedFile.update({
      where: { id },
      data: { fileStatus: 'DELETED' },
    });

    await logFileActivity({
      fileId: id,
      fileName: file.fileName,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'DELETED',
      activityDetails: `Deleted file ${file.fileName} (${file.fileCode})`,
    });

    return res.json({ success: true, message: 'File deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function downloadManagedFile(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const id = String(req.params.id);
    await syncExpiredAllocations();

    const file = await prisma.managedFile.findUnique({ where: { id } });
    if (!file || file.fileStatus === 'DELETED' || file.isFolder || !file.storageKey) {
      return res.status(404).json({ success: false, message: 'File not found' });
    }

    const isAdmin = actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN';
    if (!isAdmin) {
      const alloc = await prisma.fileAllocation.findFirst({
        where: {
          fileId: id,
          allocatedToUserId: actor.id,
          allocationStatus: 'ACTIVE',
        },
      });
      if (!alloc) {
        return res.status(403).json({
          success: false,
          message: 'You are not authorized to access or download this file.',
        });
      }
    }

    const buf = await getBufferFromS3(file.storageKey);

    await logFileActivity({
      fileId: file.id,
      fileName: file.fileName,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'DOWNLOADED',
      activityDetails: `${actor.name} (${actor.role}) downloaded ${file.fileName}`,
    });

    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(file.originalFileName)}"`);
    return res.send(buf);
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// ==================== ADMIN FILE ALLOCATION ====================

export async function getAllocationEligibleUsers(req: AuthRequest, res: Response) {
  try {
    const { role, department } = req.query;
    const targetRoles = ['HR', 'MANAGER', 'SUPERVISOR'];
    const requestedRole = role && role !== 'ALL' ? String(role).toUpperCase() : null;
    const roleFilter = requestedRole && targetRoles.includes(requestedRole) ? requestedRole : { in: targetRoles };
    const users = await prisma.user.findMany({
      where: {
        status: { not: 'INACTIVE' },
        role: {
          name: roleFilter,
        },
      },
      select: {
        id: true,
        name: true,
        email: true,
        username: true,
        role: { select: { name: true, displayName: true } },
        employee: { select: { department: true } },
        supervisor: { select: { department: true } },
      },
      orderBy: { name: 'asc' },
    });

    const mapped = users
      .map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        username: u.username,
        role: u.role?.name || '',
        roleDisplay: u.role?.displayName || u.role?.name || '',
        department: u.employee?.department || u.supervisor?.department || 'Operations',
      }))
      .filter((u) => !department || department === 'ALL' || u.department.toLowerCase() === String(department).toLowerCase());

    return res.json({ success: true, users: mapped });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function allocateFile(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const { fileId, userIds, allocationDate, expiryDate, remarks, allowMultipleRecipients } = req.body;

    if (!fileId || !Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please select a file and at least one recipient user.',
      });
    }

    const file = await prisma.managedFile.findUnique({
      where: { id: String(fileId) },
      select: { id: true, fileName: true, fileStatus: true },
    });
    if (!file || file.fileStatus === 'DELETED') {
      return res.status(404).json({ success: false, message: 'Selected file not found' });
    }

    const cleanUserIds = Array.from(new Set(userIds.map((u: any) => String(u)).filter(Boolean)));
    const targetUsers = await prisma.user.findMany({
      where: {
        id: { in: cleanUserIds },
        status: { not: 'INACTIVE' },
        role: { name: { in: ['HR', 'MANAGER', 'SUPERVISOR'] } },
      },
      select: {
        id: true,
        name: true,
        role: { select: { name: true } },
        employee: { select: { department: true } },
        supervisor: { select: { department: true } },
      },
    });

    if (targetUsers.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No valid users found for allocation.',
      });
    }

    const allocDate = allocationDate ? new Date(allocationDate) : new Date();
    const expDate: Date | null = null; // Files & folders have no expiry date

    const createdAllocations: any[] = [];
    for (const u of targetUsers) {
      const dept = u.employee?.department || u.supervisor?.department || 'Operations';
      const alloc = await prisma.fileAllocation.create({
        data: {
          allocationCode: genCode('ALC'),
          fileId: file.id,
          allocatedToUserId: u.id,
          allocatedToName: u.name,
          allocatedRole: u.role.name,
          department: dept,
          allocatedByAdminId: actor.id,
          allocatedByName: actor.name,
          allocationDate: allocDate,
          expiryDate: expDate,
          allocationStatus: 'ACTIVE',
          allowMultipleRecipients: allowMultipleRecipients !== false,
          remarks: remarks ? String(remarks).trim() : null,
        },
      });
      createdAllocations.push(alloc);

      await logFileActivity({
        fileId: file.id,
        fileName: file.fileName,
        userId: actor.id,
        userName: actor.name,
        userRole: actor.role,
        activityType: 'ALLOCATED',
        activityDetails: `Allocated ${file.fileName} to ${u.name} (${u.role.name})`,
      });

      await prisma.notification.create({
        data: {
          userId: u.id,
          title: `New Drive Item Allocated · ${file.fileName}`,
          message: `Admin allocated "${file.fileName}" to your Drive.`,
          type: 'FILE_ALLOCATED',
          isRead: false,
        },
      });
    }

    return res.status(201).json({
      success: true,
      message: `Allocated "${file.fileName}" to ${createdAllocations.length} user(s).`,
      allocations: createdAllocations,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getAllocations(req: AuthRequest, res: Response) {
  try {
    await syncExpiredAllocations();
    const { search, role, department, status } = req.query;

    const where: any = {};
    if (role && role !== 'ALL') where.allocatedRole = String(role).toUpperCase();
    if (department && department !== 'ALL') where.department = String(department);
    if (status && status !== 'ALL') where.allocationStatus = String(status).toUpperCase();
    if (search) {
      const q = String(search).trim();
      where.OR = [
        { allocatedToName: { contains: q, mode: 'insensitive' } },
        { allocationCode: { contains: q, mode: 'insensitive' } },
        { file: { fileName: { contains: q, mode: 'insensitive' } } },
      ];
    }

    const allocations = await prisma.fileAllocation.findMany({
      where,
      include: {
        file: {
          select: {
            id: true,
            fileCode: true,
            fileName: true,
            fileCategory: true,
            fileType: true,
            fileSize: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return res.json({ success: true, count: allocations.length, allocations });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateAllocation(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const id = String(req.params.id);
    const { expiryDate, remarks, allowMultipleRecipients } = req.body;

    const existing = await prisma.fileAllocation.findUnique({
      where: { id },
      include: { file: { select: { fileName: true } } },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Allocation not found' });
    }

    const updated = await prisma.fileAllocation.update({
      where: { id },
      data: {
        expiryDate: null,
        ...(existing.allocationStatus === 'EXPIRED' ? { allocationStatus: 'ACTIVE' } : {}),
        ...(remarks !== undefined ? { remarks: remarks ? String(remarks).trim() : null } : {}),
        ...(allowMultipleRecipients !== undefined ? { allowMultipleRecipients: Boolean(allowMultipleRecipients) } : {}),
      },
    });

    await logFileActivity({
      fileId: existing.fileId,
      fileName: existing.file?.fileName,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'EDITED',
      activityDetails: `Updated allocation ${existing.allocationCode} for ${existing.allocatedToName}`,
    });

    return res.json({ success: true, message: 'Allocation updated', allocation: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function reassignAllocation(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const id = String(req.params.id);
    const { newUserId, expiryDate, remarks } = req.body;

    const existing = await prisma.fileAllocation.findUnique({
      where: { id },
      include: { file: { select: { id: true, fileName: true } } },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Allocation not found' });
    }

    const target = await prisma.user.findUnique({
      where: { id: String(newUserId) },
      select: {
        id: true,
        name: true,
        role: { select: { name: true } },
        employee: { select: { department: true } },
        supervisor: { select: { department: true } },
      },
    });
    if (!target || !['HR', 'MANAGER', 'SUPERVISOR'].includes(target.role.name)) {
      return res.status(400).json({ success: false, message: 'Invalid target user for reassignment' });
    }

    await prisma.fileAllocation.update({
      where: { id },
      data: { allocationStatus: 'REVOKED', remarks: `Reassigned to ${target.name}` },
    });

    const newAlloc = await prisma.fileAllocation.create({
      data: {
        allocationCode: genCode('ALC'),
        fileId: existing.fileId,
        allocatedToUserId: target.id,
        allocatedToName: target.name,
        allocatedRole: target.role.name,
        department: target.employee?.department || target.supervisor?.department || 'Operations',
        allocatedByAdminId: actor.id,
        allocatedByName: actor.name,
        allocationDate: new Date(),
        expiryDate: null,
        allocationStatus: 'ACTIVE',
        remarks: remarks ? String(remarks).trim() : existing.remarks,
      },
    });

    await logFileActivity({
      fileId: existing.fileId,
      fileName: existing.file?.fileName,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'REASSIGNED',
      activityDetails: `Reassigned ${existing.file?.fileName} from ${existing.allocatedToName} to ${target.name}`,
    });

    return res.json({ success: true, message: `Reassigned to ${target.name}`, allocation: newAlloc });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function revokeAllocation(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const id = String(req.params.id);

    const existing = await prisma.fileAllocation.findUnique({
      where: { id },
      include: { file: { select: { fileName: true } } },
    });
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Allocation not found' });
    }

    const updated = await prisma.fileAllocation.update({
      where: { id },
      data: { allocationStatus: 'REVOKED' },
    });

    await logFileActivity({
      fileId: existing.fileId,
      fileName: existing.file?.fileName,
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'REVOKED',
      activityDetails: `Revoked access for ${existing.allocatedToName} (${existing.allocationCode})`,
    });

    return res.json({ success: true, message: 'Allocation access revoked', allocation: updated });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// ==================== ADMIN SENT HISTORY & ACTIVITY LOGS ====================

export async function getAdminSentHistory(req: AuthRequest, res: Response) {
  try {
    const { role, provider, status, search } = req.query;
    const where: any = {};
    if (role && role !== 'ALL') where.senderRole = String(role).toUpperCase();
    if (provider && provider !== 'ALL') where.emailProvider = String(provider).toUpperCase();
    if (status && status !== 'ALL') where.sendingStatus = String(status).toUpperCase();
    if (search) {
      const q = String(search).trim();
      where.OR = [
        { senderName: { contains: q, mode: 'insensitive' } },
        { recipientEmail: { contains: q, mode: 'insensitive' } },
        { subject: { contains: q, mode: 'insensitive' } },
        { sendingCode: { contains: q, mode: 'insensitive' } },
      ];
    }

    const history = await prisma.emailSendingHistory.findMany({
      where,
      include: { attachments: true },
      orderBy: { sentAt: 'desc' },
      take: 200,
    });

    return res.json({ success: true, count: history.length, history });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getFileActivityLogs(req: AuthRequest, res: Response) {
  try {
    const { activityType, search } = req.query;
    const where: any = {};
    if (activityType && activityType !== 'ALL') where.activityType = String(activityType).toUpperCase();
    if (search) {
      const q = String(search).trim();
      where.OR = [
        { userName: { contains: q, mode: 'insensitive' } },
        { fileName: { contains: q, mode: 'insensitive' } },
        { activityDetails: { contains: q, mode: 'insensitive' } },
      ];
    }

    const logs = await prisma.fileActivityLog.findMany({
      where,
      orderBy: { activityTimestamp: 'desc' },
      take: 300,
    });

    return res.json({ success: true, count: logs.length, logs });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

// ==================== USER FILE SENDER (HR / MANAGER / SUPERVISOR) ====================

export async function getAuthorizedFiles(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    await syncExpiredAllocations();

    const { search, category, status } = req.query;
    const where: any = {
      allocatedToUserId: actor.id,
      file: { fileStatus: 'ACTIVE' },
    };
    if (status && status !== 'ALL') {
      where.allocationStatus = String(status).toUpperCase();
    }

    const allocations = await prisma.fileAllocation.findMany({
      where,
      include: {
        file: {
          select: {
            id: true,
            fileCode: true,
            fileName: true,
            originalFileName: true,
            folderName: true,
            isFolder: true,
            fileCategory: true,
            fileType: true,
            mimeType: true,
            fileSize: true,
            description: true,
            department: true,
            uploadedAt: true,
          },
        },
      },
      orderBy: { allocationDate: 'desc' },
    });

    // Expand allocated folders so files inside an allocated folder are also accessible
    const allocatedFolders = allocations
      .filter((a) => a.allocationStatus === 'ACTIVE' && a.file.isFolder)
      .map((a) => a.file.folderName);

    const directFileIds = new Set(allocations.map((a) => a.fileId));
    const expanded: any[] = [...allocations];

    if (allocatedFolders.length > 0) {
      const folderFiles = await prisma.managedFile.findMany({
        where: {
          isFolder: false,
          fileStatus: 'ACTIVE',
          folderName: { in: Array.from(new Set(allocatedFolders)) },
        },
        select: {
          id: true,
          fileCode: true,
          fileName: true,
          originalFileName: true,
          folderName: true,
          isFolder: true,
          fileCategory: true,
          fileType: true,
          mimeType: true,
          fileSize: true,
          description: true,
          department: true,
          uploadedAt: true,
        },
      });

      for (const ff of folderFiles) {
        if (directFileIds.has(ff.id)) continue;
        const parentAlloc = allocations.find((a) => a.file.isFolder && a.file.folderName === ff.folderName);
        expanded.push({
          id: `folder-${parentAlloc?.id || 'dir'}-${ff.id}`,
          allocationCode: parentAlloc?.allocationCode || 'FOLDER',
          fileId: ff.id,
          allocatedToUserId: actor.id,
          allocatedToName: actor.name,
          allocatedRole: actor.role,
          department: parentAlloc?.department || ff.department || null,
          allocatedByAdminId: parentAlloc?.allocatedByAdminId || actor.id,
          allocatedByName: parentAlloc?.allocatedByName || 'Drive',
          allocationDate: parentAlloc?.allocationDate || ff.uploadedAt,
          expiryDate: null,
          allocationStatus: 'ACTIVE',
          allowMultipleRecipients: parentAlloc?.allowMultipleRecipients ?? true,
          remarks: `Inside folder "${ff.folderName}"`,
          viaFolder: ff.folderName,
          file: ff,
        });
      }
    }

    const filtered = expanded.filter((a) => {
      if (category && category !== 'ALL' && a.file.fileCategory !== String(category)) return false;
      if (search) {
        const q = String(search).toLowerCase();
        return (
          a.file.fileName.toLowerCase().includes(q) ||
          a.file.fileCode.toLowerCase().includes(q) ||
          a.file.folderName.toLowerCase().includes(q) ||
          a.file.fileCategory.toLowerCase().includes(q)
        );
      }
      return true;
    });

    return res.json({ success: true, count: filtered.length, allocations: filtered });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getSubAllocationEligibleUsers(req: AuthRequest, res: Response) {
  try {
    const actorRole = req.user!.role.toUpperCase();
    let targetRole: string | null = null;
    if (actorRole === 'HR') targetRole = 'MANAGER';
    else if (actorRole === 'MANAGER') targetRole = 'SUPERVISOR';

    if (!targetRole) {
      return res.json({ success: true, targetRole: null, users: [] });
    }

    const users = await prisma.user.findMany({
      where: {
        status: { not: 'INACTIVE' },
        role: { name: targetRole },
      },
      select: {
        id: true,
        name: true,
        email: true,
        username: true,
        role: { select: { name: true, displayName: true } },
        employee: { select: { department: true } },
        supervisor: { select: { department: true } },
      },
      orderBy: { name: 'asc' },
    });

    const mapped = users.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      username: u.username,
      role: u.role?.name || targetRole,
      roleDisplay: u.role?.displayName || targetRole,
      department: u.employee?.department || u.supervisor?.department || 'Operations',
    }));

    return res.json({ success: true, targetRole, users: mapped });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function allocateDownstream(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const actorRole = actor.role.toUpperCase();
    const allowedTargetRole =
      actorRole === 'HR' ? 'MANAGER' : actorRole === 'MANAGER' ? 'SUPERVISOR' : null;

    if (!allowedTargetRole) {
      return res.status(403).json({
        success: false,
        message: 'Only HR (to Manager) and Manager (to Supervisor) can forward Drive items.',
      });
    }

    const { fileId, userIds, remarks } = req.body;
    if (!fileId || !Array.isArray(userIds) || userIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Select a file/folder and at least one target user.',
      });
    }

    const file = await prisma.managedFile.findUnique({
      where: { id: String(fileId) },
      select: { id: true, fileName: true, folderName: true, isFolder: true, fileStatus: true },
    });
    if (!file || file.fileStatus !== 'ACTIVE') {
      return res.status(404).json({ success: false, message: 'Selected file or folder not found' });
    }

    // Verify actor has active access to this file (directly or via allocated folder)
    const directAccess = await prisma.fileAllocation.findFirst({
      where: {
        fileId: file.id,
        allocatedToUserId: actor.id,
        allocationStatus: 'ACTIVE',
      },
    });
    const folderAccess = !directAccess
      ? await prisma.fileAllocation.findFirst({
          where: {
            allocatedToUserId: actor.id,
            allocationStatus: 'ACTIVE',
            file: { isFolder: true, folderName: file.folderName, fileStatus: 'ACTIVE' },
          },
        })
      : null;

    if (!directAccess && !folderAccess) {
      return res.status(403).json({
        success: false,
        message: 'You can only share files or folders that are allocated to you.',
      });
    }

    const cleanUserIds = Array.from(new Set(userIds.map((u: any) => String(u)).filter(Boolean)));
    const targetUsers = await prisma.user.findMany({
      where: {
        id: { in: cleanUserIds },
        status: { not: 'INACTIVE' },
        role: { name: allowedTargetRole },
      },
      select: {
        id: true,
        name: true,
        role: { select: { name: true } },
        employee: { select: { department: true } },
        supervisor: { select: { department: true } },
      },
    });

    if (targetUsers.length === 0) {
      return res.status(400).json({
        success: false,
        message: `No valid ${allowedTargetRole} users found for allocation.`,
      });
    }

    const createdAllocations: any[] = [];
    for (const u of targetUsers) {
      const existing = await prisma.fileAllocation.findFirst({
        where: {
          fileId: file.id,
          allocatedToUserId: u.id,
          allocationStatus: 'ACTIVE',
        },
      });
      if (existing) {
        createdAllocations.push(existing);
        continue;
      }

      const dept = u.employee?.department || u.supervisor?.department || 'Operations';
      const alloc = await prisma.fileAllocation.create({
        data: {
          allocationCode: genCode('ALC'),
          fileId: file.id,
          allocatedToUserId: u.id,
          allocatedToName: u.name,
          allocatedRole: u.role.name,
          department: dept,
          allocatedByAdminId: actor.id,
          allocatedByName: actor.name,
          allocationDate: new Date(),
          expiryDate: null,
          allocationStatus: 'ACTIVE',
          allowMultipleRecipients: true,
          remarks: remarks ? String(remarks).trim() : `Shared by ${actor.name} (${actorRole})`,
        },
      });
      createdAllocations.push(alloc);

      await logFileActivity({
        fileId: file.id,
        fileName: file.fileName,
        userId: actor.id,
        userName: actor.name,
        userRole: actor.role,
        activityType: 'ALLOCATED',
        activityDetails: `${actor.name} (${actorRole}) allocated ${file.fileName} to ${u.name} (${u.role.name})`,
      });

      await prisma.notification.create({
        data: {
          userId: u.id,
          title: `Drive Item Shared · ${file.fileName}`,
          message: `${actor.name} (${actorRole}) shared "${file.fileName}" with you in Drive.`,
          type: 'FILE_ALLOCATED',
          isRead: false,
        },
      });
    }

    return res.status(201).json({
      success: true,
      message: `Shared "${file.fileName}" with ${createdAllocations.length} ${allowedTargetRole.toLowerCase()}(s).`,
      allocations: createdAllocations,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getAuthorizedRecipients(req: AuthRequest, res: Response) {
  try {
    const recipients = await resolveAuthorizedRecipientsForSender(req.user!);
    return res.json({ success: true, recipients });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getFileAttachment(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const fileId = String(req.params.fileId);
    await syncExpiredAllocations();

    const alloc = await prisma.fileAllocation.findFirst({
      where: {
        fileId,
        allocatedToUserId: actor.id,
        allocationStatus: 'ACTIVE',
      },
      include: {
        file: {
          select: {
            id: true,
            fileCode: true,
            fileName: true,
            originalFileName: true,
            fileType: true,
            mimeType: true,
            fileSize: true,
            fileStatus: true,
          },
        },
      },
    });

    if (!alloc || alloc.file.fileStatus !== 'ACTIVE') {
      return res.status(403).json({
        success: false,
        message: 'File is not actively allocated to you or has expired/been revoked.',
      });
    }

    return res.json({ success: true, allocation: alloc, file: alloc.file });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getEmailConnections(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const connections = await prisma.emailAccountConnection.findMany({
      where: { userId: actor.id },
      select: {
        id: true,
        emailProvider: true,
        providerEmail: true,
        connectionStatus: true,
        tokenExpiry: true,
        updatedAt: true,
      },
    });

    const backendBase = getBackendBaseUrl(`${req.protocol}://${req.get('host')}`);
    return res.json({
      success: true,
      connections,
      providersConfigured: {
        GMAIL: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
        OUTLOOK: Boolean(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET),
      },
      redirectUris: {
        GMAIL: `${backendBase}/api/file-sender/email/callback/gmail`,
        OUTLOOK: `${backendBase}/api/file-sender/email/callback/outlook`,
      },
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function connectGmailStart(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const backendBase = getBackendBaseUrl(`${req.protocol}://${req.get('host')}`);
    const returnUrl = req.query.returnUrl ? String(req.query.returnUrl) : undefined;
    const state = signOAuthState({ userId: actor.id, provider: 'GMAIL', returnUrl });
    const authUrl = buildGmailAuthUrl(backendBase, state);
    return res.json({ success: true, authUrl });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

export async function connectOutlookStart(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const backendBase = getBackendBaseUrl(`${req.protocol}://${req.get('host')}`);
    const returnUrl = req.query.returnUrl ? String(req.query.returnUrl) : undefined;
    const state = signOAuthState({ userId: actor.id, provider: 'OUTLOOK', returnUrl });
    const authUrl = buildOutlookAuthUrl(backendBase, state);
    return res.json({ success: true, authUrl });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

export async function gmailOAuthCallback(req: Request, res: Response) {
  try {
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    if (!code || !state) {
      return res.status(400).send('Missing OAuth code or state.');
    }

    const decoded = verifyOAuthState(state);
    const backendBase = getBackendBaseUrl(`${req.protocol}://${req.get('host')}`);
    const tokenRes = await exchangeGmailCode(backendBase, code);
    const expiry = new Date(Date.now() + tokenRes.expiresIn * 1000);

    await prisma.emailAccountConnection.upsert({
      where: { userId_emailProvider: { userId: decoded.userId, emailProvider: 'GMAIL' } },
      update: {
        providerEmail: tokenRes.email,
        encryptedAccessToken: encryptToken(tokenRes.accessToken),
        ...(tokenRes.refreshToken ? { encryptedRefreshToken: encryptToken(tokenRes.refreshToken) } : {}),
        connectionStatus: 'CONNECTED',
        tokenExpiry: expiry,
      },
      create: {
        userId: decoded.userId,
        emailProvider: 'GMAIL',
        providerEmail: tokenRes.email,
        encryptedAccessToken: encryptToken(tokenRes.accessToken),
        encryptedRefreshToken: tokenRes.refreshToken ? encryptToken(tokenRes.refreshToken) : null,
        connectionStatus: 'CONNECTED',
        tokenExpiry: expiry,
      },
    });

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { name: true, role: { select: { name: true } } },
    });
    await logFileActivity({
      userId: decoded.userId,
      userName: user?.name || 'User',
      userRole: user?.role?.name || 'USER',
      activityType: 'OAUTH_CONNECTED',
      activityDetails: `Connected Gmail account (${tokenRes.email})`,
    });

    if (decoded.returnUrl) {
      return res.redirect(`${decoded.returnUrl}?oauth=gmail_connected`);
    }
    return res.send(
      '<html><body style="font-family:sans-serif;text-align:center;padding:48px;"><h2>Gmail Connected Successfully</h2><p>You may close this window and return to KVR Best.</p></body></html>'
    );
  } catch (error: any) {
    return res.status(400).send(`Gmail OAuth Error: ${error.message}`);
  }
}

export async function outlookOAuthCallback(req: Request, res: Response) {
  try {
    const code = String(req.query.code || '');
    const state = String(req.query.state || '');
    if (!code || !state) {
      return res.status(400).send('Missing OAuth code or state.');
    }

    const decoded = verifyOAuthState(state);
    const backendBase = getBackendBaseUrl(`${req.protocol}://${req.get('host')}`);
    const tokenRes = await exchangeOutlookCode(backendBase, code);
    const expiry = new Date(Date.now() + tokenRes.expiresIn * 1000);

    await prisma.emailAccountConnection.upsert({
      where: { userId_emailProvider: { userId: decoded.userId, emailProvider: 'OUTLOOK' } },
      update: {
        providerEmail: tokenRes.email,
        encryptedAccessToken: encryptToken(tokenRes.accessToken),
        ...(tokenRes.refreshToken ? { encryptedRefreshToken: encryptToken(tokenRes.refreshToken) } : {}),
        connectionStatus: 'CONNECTED',
        tokenExpiry: expiry,
      },
      create: {
        userId: decoded.userId,
        emailProvider: 'OUTLOOK',
        providerEmail: tokenRes.email,
        encryptedAccessToken: encryptToken(tokenRes.accessToken),
        encryptedRefreshToken: tokenRes.refreshToken ? encryptToken(tokenRes.refreshToken) : null,
        connectionStatus: 'CONNECTED',
        tokenExpiry: expiry,
      },
    });

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: { name: true, role: { select: { name: true } } },
    });
    await logFileActivity({
      userId: decoded.userId,
      userName: user?.name || 'User',
      userRole: user?.role?.name || 'USER',
      activityType: 'OAUTH_CONNECTED',
      activityDetails: `Connected Outlook account (${tokenRes.email})`,
    });

    if (decoded.returnUrl) {
      return res.redirect(`${decoded.returnUrl}?oauth=outlook_connected`);
    }
    return res.send(
      '<html><body style="font-family:sans-serif;text-align:center;padding:48px;"><h2>Microsoft Outlook Connected Successfully</h2><p>You may close this window and return to KVR Best.</p></body></html>'
    );
  } catch (error: any) {
    return res.status(400).send(`Outlook OAuth Error: ${error.message}`);
  }
}

export async function disconnectEmailAccount(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const provider = String(req.params.provider || '').toUpperCase();
    if (provider !== 'GMAIL' && provider !== 'OUTLOOK') {
      return res.status(400).json({ success: false, message: 'Provider must be GMAIL or OUTLOOK' });
    }

    await prisma.emailAccountConnection.deleteMany({
      where: { userId: actor.id, emailProvider: provider },
    });

    await logFileActivity({
      userId: actor.id,
      userName: actor.name,
      userRole: actor.role,
      activityType: 'OAUTH_DISCONNECTED',
      activityDetails: `Disconnected ${provider} account`,
    });

    return res.json({ success: true, message: `${provider} account disconnected` });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function refreshEmailAccessToken(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const provider = String(req.body?.provider || '').toUpperCase();
    const conn = await prisma.emailAccountConnection.findUnique({
      where: { userId_emailProvider: { userId: actor.id, emailProvider: provider } },
    });
    if (!conn || !conn.encryptedRefreshToken) {
      return res.status(400).json({
        success: false,
        message: `No refresh token found for ${provider}. Please reconnect your account.`,
      });
    }

    const backendBase = getBackendBaseUrl(`${req.protocol}://${req.get('host')}`);
    const refreshTok = decryptToken(conn.encryptedRefreshToken);
    if (provider === 'GMAIL') {
      const r = await refreshGmailToken(backendBase, refreshTok);
      await prisma.emailAccountConnection.update({
        where: { id: conn.id },
        data: {
          encryptedAccessToken: encryptToken(r.accessToken),
          tokenExpiry: new Date(Date.now() + r.expiresIn * 1000),
          connectionStatus: 'CONNECTED',
        },
      });
    } else {
      const r = await refreshOutlookToken(backendBase, refreshTok);
      await prisma.emailAccountConnection.update({
        where: { id: conn.id },
        data: {
          encryptedAccessToken: encryptToken(r.accessToken),
          encryptedRefreshToken: encryptToken(r.refreshToken),
          tokenExpiry: new Date(Date.now() + r.expiresIn * 1000),
          connectionStatus: 'CONNECTED',
        },
      });
    }

    return res.json({ success: true, message: `${provider} token refreshed.` });
  } catch (error: any) {
    return res.status(400).json({ success: false, message: error.message });
  }
}

export async function sendEmailWithFiles(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    await syncExpiredAllocations();

    const { provider, recipientUserIds, recipientEmails, ccEmails, bccEmails, subject, message, fileIds } = req.body;
    const emailProvider = String(provider || '').toUpperCase();
    if (emailProvider !== 'GMAIL' && emailProvider !== 'OUTLOOK') {
      return res.status(400).json({ success: false, message: 'Select Gmail or Outlook as email provider.' });
    }
    if (!subject || !String(subject).trim() || !message || !String(message).trim()) {
      return res.status(400).json({ success: false, message: 'Subject and message are required.' });
    }
    if (!Array.isArray(fileIds) || fileIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Select at least one authorized file to attach.' });
    }

    const cleanRecipientIds = Array.isArray(recipientUserIds)
      ? recipientUserIds.map((id: any) => String(id).trim()).filter(Boolean)
      : [];
    const customRecipientEmails = Array.isArray(recipientEmails)
      ? recipientEmails.map((s: any) => String(s).trim()).filter(Boolean)
      : typeof recipientEmails === 'string'
      ? recipientEmails.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    if (cleanRecipientIds.length === 0 && customRecipientEmails.length === 0) {
      return res.status(400).json({
        success: false,
        message: `Select or enter at least one ${ALLOWED_EMAIL_DOMAIN} recipient.`,
      });
    }

    // 1. Validate authorized recipients on the backend
    const authorizedRecipients = await resolveAuthorizedRecipientsForSender(actor);
    const authRecMap = new Map(authorizedRecipients.map((r) => [r.id, r]));
    const selectedRecipients = cleanRecipientIds.map((id: string) => authRecMap.get(id)).filter(Boolean) as typeof authorizedRecipients;
    if (selectedRecipients.length !== cleanRecipientIds.length) {
      return res.status(403).json({
        success: false,
        message: 'One or more selected recipients are outside your permitted role hierarchy.',
      });
    }

    const ccList = Array.isArray(ccEmails)
      ? ccEmails.map((s: any) => String(s).trim()).filter(Boolean)
      : typeof ccEmails === 'string'
      ? ccEmails.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const bccList = Array.isArray(bccEmails)
      ? bccEmails.map((s: any) => String(s).trim()).filter(Boolean)
      : typeof bccEmails === 'string'
      ? bccEmails.split(',').map((s) => s.trim()).filter(Boolean)
      : [];

    const toEmails = Array.from(
      new Set([
        ...selectedRecipients.map((r) => r.email).filter(Boolean),
        ...customRecipientEmails,
      ])
    );

    const invalidEmails = [...toEmails, ...ccList, ...bccList].filter((e) => !isKvrBestEmail(e));
    if (invalidEmails.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Mail can only be sent to ${ALLOWED_EMAIL_DOMAIN} addresses. Invalid: ${invalidEmails.join(', ')}`,
      });
    }

    // 2. Validate active file allocations (direct or via an allocated folder)
    const cleanFileIds = Array.from(new Set(fileIds.map((f: any) => String(f)).filter(Boolean)));
    const directAllocs = await prisma.fileAllocation.findMany({
      where: {
        allocatedToUserId: actor.id,
        fileId: { in: cleanFileIds },
        allocationStatus: 'ACTIVE',
        file: { fileStatus: 'ACTIVE', isFolder: false },
      },
      include: { file: true },
    });

    const folderAllocs = await prisma.fileAllocation.findMany({
      where: {
        allocatedToUserId: actor.id,
        allocationStatus: 'ACTIVE',
        file: { isFolder: true, fileStatus: 'ACTIVE' },
      },
      include: { file: { select: { folderName: true } } },
    });
    const allowedFolders = folderAllocs.map((fa) => fa.file.folderName);
    const directIdsSet = new Set(directAllocs.map((a) => a.fileId));
    const remainingIds = cleanFileIds.filter((id) => !directIdsSet.has(id));

    const folderInheritedFiles =
      remainingIds.length > 0 && allowedFolders.length > 0
        ? await prisma.managedFile.findMany({
            where: {
              id: { in: remainingIds },
              isFolder: false,
              fileStatus: 'ACTIVE',
              folderName: { in: allowedFolders },
            },
          })
        : [];

    const activeAllocs: Array<{ allowMultipleRecipients: boolean; file: any }> = [
      ...directAllocs,
      ...folderInheritedFiles.map((f) => ({ allowMultipleRecipients: true, file: f })),
    ];

    if (activeAllocs.length !== cleanFileIds.length) {
      return res.status(403).json({
        success: false,
        message: 'One or more selected files are revoked or not allocated to you.',
      });
    }

    if (toEmails.length > 1 && activeAllocs.some((a) => !a.allowMultipleRecipients)) {
      return res.status(403).json({
        success: false,
        message: 'One or more selected files only allow sending to a single recipient.',
      });
    }

    // 3. Validate connected email account & refresh token if needed
    const conn = await prisma.emailAccountConnection.findUnique({
      where: { userId_emailProvider: { userId: actor.id, emailProvider } },
    });
    if (!conn || conn.connectionStatus === 'DISCONNECTED') {
      return res.status(400).json({
        success: false,
        code: 'EMAIL_NOT_CONNECTED',
        message: `Please connect your ${emailProvider === 'GMAIL' ? 'Gmail' : 'Microsoft Outlook'} account first.`,
      });
    }

    let accessToken = decryptToken(conn.encryptedAccessToken);
    if (conn.tokenExpiry && conn.tokenExpiry.getTime() < Date.now() + 60_000 && conn.encryptedRefreshToken) {
      const backendBase = getBackendBaseUrl(`${req.protocol}://${req.get('host')}`);
      const refreshTok = decryptToken(conn.encryptedRefreshToken);
      if (emailProvider === 'GMAIL') {
        const refreshed = await refreshGmailToken(backendBase, refreshTok);
        accessToken = refreshed.accessToken;
        await prisma.emailAccountConnection.update({
          where: { id: conn.id },
          data: {
            encryptedAccessToken: encryptToken(accessToken),
            tokenExpiry: new Date(Date.now() + refreshed.expiresIn * 1000),
          },
        });
      } else {
        const refreshed = await refreshOutlookToken(backendBase, refreshTok);
        accessToken = refreshed.accessToken;
        await prisma.emailAccountConnection.update({
          where: { id: conn.id },
          data: {
            encryptedAccessToken: encryptToken(accessToken),
            encryptedRefreshToken: encryptToken(refreshed.refreshToken),
            tokenExpiry: new Date(Date.now() + refreshed.expiresIn * 1000),
          },
        });
      }
    }

    const attachments = await Promise.all(
      activeAllocs.map(async (a) => {
        let base64Data = '';
        if (!a.file.isFolder && a.file.storageKey) {
          const buf = await getBufferFromS3(a.file.storageKey);
          base64Data = buf.toString('base64');
        }
        return {
          fileName: a.file.originalFileName,
          mimeType: a.file.mimeType,
          base64Data,
        };
      })
    );

    const sendingCode = genCode('SND');
    let sendingStatus: 'SENT' | 'FAILED' = 'SENT';
    let providerMessageId: string | null = null;
    let errorDetails: string | null = null;

    try {
      const result =
        emailProvider === 'GMAIL'
          ? await sendViaGmail({
              accessToken,
              fromEmail: conn.providerEmail,
              to: toEmails,
              cc: ccList,
              bcc: bccList,
              subject: String(subject).trim(),
              message: String(message).trim(),
              attachments,
            })
          : await sendViaOutlook({
              accessToken,
              fromEmail: conn.providerEmail,
              to: toEmails,
              cc: ccList,
              bcc: bccList,
              subject: String(subject).trim(),
              message: String(message).trim(),
              attachments,
            });
      providerMessageId = result.messageId;
    } catch (sendErr: any) {
      sendingStatus = 'FAILED';
      errorDetails = sendErr?.message || 'Provider send error';
    }

    const historyRecord = await prisma.emailSendingHistory.create({
      data: {
        sendingCode,
        senderUserId: actor.id,
        senderName: actor.name,
        senderRole: actor.role,
        recipientUserId: selectedRecipients.length === 1 ? selectedRecipients[0].id : null,
        recipientName: selectedRecipients.map((r) => r.name).join(', '),
        recipientEmail: toEmails.join(', '),
        ccEmails: ccList.length ? ccList.join(', ') : null,
        bccEmails: bccList.length ? bccList.join(', ') : null,
        emailProvider,
        subject: String(subject).trim(),
        message: String(message).trim(),
        sendingStatus,
        providerMessageId,
        errorDetails,
        attachments: {
          create: activeAllocs.map((a) => ({
            fileId: a.file.id,
            fileName: a.file.fileName,
            fileSize: a.file.fileSize,
          })),
        },
      },
      include: { attachments: true },
    });

    for (const a of activeAllocs) {
      await logFileActivity({
        fileId: a.file.id,
        fileName: a.file.fileName,
        userId: actor.id,
        userName: actor.name,
        userRole: actor.role,
        activityType: sendingStatus === 'SENT' ? 'SENT' : 'SEND_FAILED',
        activityDetails:
          sendingStatus === 'SENT'
            ? `Sent ${a.file.fileName} via ${emailProvider} to ${toEmails.join(', ')}`
            : `Failed to send ${a.file.fileName} via ${emailProvider}: ${errorDetails}`,
      });
    }

    if (sendingStatus === 'FAILED') {
      return res.status(502).json({
        success: false,
        message: `Email sending failed: ${errorDetails}`,
        history: historyRecord,
      });
    }

    return res.json({
      success: true,
      message: `Email sent successfully via ${emailProvider === 'GMAIL' ? 'Gmail' : 'Outlook'}!`,
      history: historyRecord,
    });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function getUserSentHistory(req: AuthRequest, res: Response) {
  try {
    const actor = req.user!;
    const { provider, status, search } = req.query;

    const where: any = { senderUserId: actor.id };
    if (provider && provider !== 'ALL') where.emailProvider = String(provider).toUpperCase();
    if (status && status !== 'ALL') where.sendingStatus = String(status).toUpperCase();
    if (search) {
      const q = String(search).trim();
      where.OR = [
        { recipientEmail: { contains: q, mode: 'insensitive' } },
        { subject: { contains: q, mode: 'insensitive' } },
        { sendingCode: { contains: q, mode: 'insensitive' } },
      ];
    }

    const history = await prisma.emailSendingHistory.findMany({
      where,
      include: { attachments: true },
      orderBy: { sentAt: 'desc' },
      take: 150,
    });

    return res.json({ success: true, count: history.length, history });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
