import { Response } from 'express';
import prisma from '../config/db';
import { AuthRequest, createAuditLog } from '../middleware/auth';

export async function getVendors(req: AuthRequest, res: Response) {
  try {
    const vendors = await prisma.vendor.findMany({
      where: { status: 'ACTIVE' },
      include: {
        shops: true,
      },
      orderBy: { createdAt: 'desc' },
    });
    return res.json({ success: true, count: vendors.length, vendors });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function createVendor(req: AuthRequest, res: Response) {
  try {
    const { name, contactPerson, phone, email, address } = req.body;
    if (!name) {
      return res.status(400).json({ success: false, message: 'Vendor name is required' });
    }

    const count = await prisma.vendor.count();
    const vendorCode = `VND${String(count + 1).padStart(3, '0')}`;

    const vendor = await prisma.vendor.create({
      data: {
        vendorCode,
        name,
        contactPerson,
        phone,
        email,
        address,
        status: 'ACTIVE',
      },
    });

    await createAuditLog(req.user?.id, 'CREATE_VENDOR', 'Vendor', String(vendor.id), `Created vendor ${name}`, req);

    return res.status(201).json({ success: true, message: 'Vendor created successfully', vendor });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function updateVendor(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    const { name, contactPerson, phone, email, address, status } = req.body;

    const vendor = await prisma.vendor.update({
      where: { id },
      data: { name, contactPerson, phone, email, address, status },
    });

    await createAuditLog(req.user?.id, 'UPDATE_VENDOR', 'Vendor', String(id), `Updated vendor ${name}`, req);

    return res.json({ success: true, message: 'Vendor updated successfully', vendor });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

export async function deleteVendor(req: AuthRequest, res: Response) {
  try {
    const id = String(req.params.id);
    await prisma.vendor.delete({ where: { id } }).catch(async () => {
      await prisma.vendor.update({
        where: { id },
        data: { status: 'INACTIVE' },
      });
    });

    await createAuditLog(req.user?.id, 'DELETE_VENDOR', 'Vendor', String(id), `Deleted vendor ${id}`, req);

    return res.json({ success: true, message: 'Vendor deleted successfully' });
  } catch (error: any) {
    return res.status(500).json({ success: false, message: error.message });
  }
}
