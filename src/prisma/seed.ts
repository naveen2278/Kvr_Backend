import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { ensureInitialAdmin } from '../utils/initialAdmin';

const prisma = new PrismaClient();

async function main() {
  console.log('--- Starting Seed Data ---');

  // 1. Clean existing records safely
  await prisma.auditLog.deleteMany();
  await prisma.notification.deleteMany();
  await prisma.travelRecord.deleteMany();
  await prisma.visitRemark.deleteMany();
  await prisma.marketingVisit.deleteMany();
  await prisma.temporaryAssignment.deleteMany();
  await prisma.leaveBalance.deleteMany();
  await prisma.leaveRequest.deleteMany();
  await prisma.leaveType.deleteMany();
  await prisma.attendanceLocation.deleteMany();
  await prisma.attendance.deleteMany();
  await prisma.weeklySchedule.deleteMany();
  await prisma.employeeShift.deleteMany();
  await prisma.employeeShopAssignment.deleteMany();
  await prisma.supervisorShop.deleteMany();
  await prisma.shift.deleteMany();
  await prisma.employee.deleteMany();
  await prisma.supervisor.deleteMany();
  await prisma.shop.deleteMany();
  await prisma.vendor.deleteMany();
  await prisma.rolePermission.deleteMany();
  await prisma.permission.deleteMany();
  await prisma.user.deleteMany();
  await prisma.role.deleteMany();
  await prisma.systemSetting.deleteMany();
  await prisma.marketingLocation.deleteMany();
  await prisma.counter.deleteMany();

  // 2. Roles
  const rolesData = [
    { name: 'SUPER_ADMIN', displayName: 'Super Administrator', description: 'Full access to all system modules and configuration' },
    { name: 'HR', displayName: 'HR Manager', description: 'Employee, vendor, shop, shift, and leave administration' },
    { name: 'SUPERVISOR', displayName: 'Field Supervisor', description: 'Assigned shop management, shifts, bulk scheduling, and leave approvals' },
    { name: 'EMPLOYEE', displayName: 'Regular Employee', description: 'GPS check-in/out, shift schedule, leave applications' },
    { name: 'MARKETING_EXECUTIVE', displayName: 'Marketing Executive', description: 'Multi-shop visit schedule, GPS check-in/out, field remarks' }
  ];

  const rolesMap: Record<string, any> = {};
  for (const r of rolesData) {
    const role = await prisma.role.create({ data: r });
    rolesMap[r.name] = role;
  }

  // 3. Permissions
  const permissionsData = [
    { code: 'DASHBOARD_VIEW', name: 'View Dashboard', module: 'Dashboard' },
    { code: 'EMPLOYEE_MANAGE', name: 'Manage Employees', module: 'Employee' },
    { code: 'SHOP_MANAGE', name: 'Manage Shops & Geofences', module: 'Shop' },
    { code: 'VENDOR_MANAGE', name: 'Manage Vendors', module: 'Vendor' },
    { code: 'SHIFT_MANAGE', name: 'Manage Shifts & Schedules', module: 'Shift' },
    { code: 'ATTENDANCE_VIEW', name: 'View Attendance', module: 'Attendance' },
    { code: 'ATTENDANCE_PUNCH', name: 'Punch GPS Attendance', module: 'Attendance' },
    { code: 'LEAVE_MANAGE', name: 'Manage & Approve Leaves', module: 'Leave' },
    { code: 'LEAVE_APPLY', name: 'Apply For Leave', module: 'Leave' },
    { code: 'MARKETING_MANAGE', name: 'Manage Field Visits', module: 'Marketing' },
    { code: 'REPORTS_VIEW', name: 'View & Export Reports', module: 'Reports' },
    { code: 'SETTINGS_MANAGE', name: 'Configure System Settings', module: 'Settings' }
  ];

  for (const p of permissionsData) {
    const perm = await prisma.permission.create({ data: p });
    // Assign all to SUPER_ADMIN
    await prisma.rolePermission.create({
      data: { roleId: rolesMap['SUPER_ADMIN'].id, permissionId: perm.id }
    });
  }

  // 4. Default Password Hashes
  const adminPass = await bcrypt.hash('admin123', 10);
  const hrPass = await bcrypt.hash('hr123', 10);
  const superPass = await bcrypt.hash('super123', 10);
  const empPass = await bcrypt.hash('emp123', 10);
  const tempPass = await bcrypt.hash('temp123', 10);
  const mktPass = await bcrypt.hash('market123', 10);

  // 5. Users
  const adminUser = await prisma.user.create({
    data: {
      email: 'admin@geoattendance.com',
      username: 'admin',
      passwordHash: adminPass,
      name: 'Super Admin',
      phone: '+919876543210',
      roleId: rolesMap['SUPER_ADMIN'].id,
      status: 'ACTIVE'
    }
  });

  const hrUser = await prisma.user.create({
    data: {
      email: 'hr@geoattendance.com',
      username: 'hr',
      passwordHash: hrPass,
      name: 'Priya Sundaram',
      phone: '+919876543211',
      roleId: rolesMap['HR'].id,
      status: 'ACTIVE'
    }
  });

  const supervisorUser1 = await prisma.user.create({
    data: {
      email: 'supervisor@geoattendance.com',
      username: 'supervisor',
      passwordHash: superPass,
      name: 'Ramesh Kumar',
      phone: '+919876543212',
      roleId: rolesMap['SUPERVISOR'].id,
      status: 'ACTIVE'
    }
  });

  const supervisorUser2 = await prisma.user.create({
    data: {
      email: 'supervisor2@geoattendance.com',
      username: 'supervisor2',
      passwordHash: superPass,
      name: 'Saravanan Muthu',
      phone: '+919876543213',
      roleId: rolesMap['SUPERVISOR'].id,
      status: 'ACTIVE'
    }
  });

  const empUser1 = await prisma.user.create({
    data: {
      email: 'employee@geoattendance.com',
      username: 'employee',
      passwordHash: empPass,
      name: 'Sudha Ramachandran',
      phone: '+919876543220',
      roleId: rolesMap['EMPLOYEE'].id,
      status: 'ACTIVE'
    }
  });

  const empUser2 = await prisma.user.create({
    data: {
      email: 'radha@geoattendance.com',
      username: 'radha',
      passwordHash: empPass,
      name: 'Radha Krishnan',
      phone: '+919876543221',
      roleId: rolesMap['EMPLOYEE'].id,
      status: 'ACTIVE'
    }
  });

  const empUser3 = await prisma.user.create({
    data: {
      email: 'guna@geoattendance.com',
      username: 'guna',
      passwordHash: empPass,
      name: 'Guna Sekaran',
      phone: '+919876543222',
      roleId: rolesMap['EMPLOYEE'].id,
      status: 'ACTIVE'
    }
  });

  const tempUser1 = await prisma.user.create({
    data: {
      email: 'temp@geoattendance.com',
      username: 'temp',
      passwordHash: tempPass,
      name: 'Karthik Velu',
      phone: '+919876543230',
      roleId: rolesMap['EMPLOYEE'].id,
      status: 'ACTIVE'
    }
  });

  const tempUser2 = await prisma.user.create({
    data: {
      email: 'temp2@geoattendance.com',
      username: 'temp2',
      passwordHash: tempPass,
      name: 'Deepak Natarajan',
      phone: '+919876543231',
      roleId: rolesMap['EMPLOYEE'].id,
      status: 'ACTIVE'
    }
  });

  const mktUser1 = await prisma.user.create({
    data: {
      email: 'marketing@geoattendance.com',
      username: 'marketing',
      passwordHash: mktPass,
      name: 'Vikram Rajan',
      phone: '+919876543240',
      roleId: rolesMap['MARKETING_EXECUTIVE'].id,
      status: 'ACTIVE'
    }
  });

  const mktUser2 = await prisma.user.create({
    data: {
      email: 'anitha@geoattendance.com',
      username: 'anitha',
      passwordHash: mktPass,
      name: 'Anitha Mohan',
      phone: '+919876543241',
      roleId: rolesMap['MARKETING_EXECUTIVE'].id,
      status: 'ACTIVE'
    }
  });

  // 6. Supervisors
  const supervisor1 = await prisma.supervisor.create({
    data: {
      supervisorCode: 'SUP001',
      hrUserId: hrUser.id,
      userId: supervisorUser1.id,
      fullName: 'Ramesh Kumar',
      phone: '+919876543212',
      department: 'Retail Operations'
    }
  });

  const supervisor2 = await prisma.supervisor.create({
    data: {
      supervisorCode: 'SUP002',
      hrUserId: hrUser.id,
      userId: supervisorUser2.id,
      fullName: 'Saravanan Muthu',
      phone: '+919876543213',
      department: 'Logistics & Supply'
    }
  });

  // 7. Vendors
  const vendor1 = await prisma.vendor.create({
    data: {
      vendorCode: 'VND001',
      name: 'Metro Retail Outlets Pvt Ltd',
      contactPerson: 'Suresh Varma',
      phone: '+919840112233',
      email: 'contact@metroretails.com',
      address: '100 Feet Road, Velachery, Chennai'
    }
  });

  const vendor2 = await prisma.vendor.create({
    data: {
      vendorCode: 'VND002',
      name: 'Greenleaf Supermarkets Ltd',
      contactPerson: 'Murali Dharan',
      phone: '+919840556677',
      email: 'supply@greenleaf.in',
      address: 'GST Road, Guindy, Chennai'
    }
  });

  // 8. Shops (with exact Geofences)
  const shop1 = await prisma.shop.create({
    data: {
      shopCode: 'SHP001',
      name: 'Madithope Shop · Grocery Section',
      vendorId: vendor1.id,
      address: 'No. 14, Madithope Main Road, Madithope, Chennai - 600042',
      country: 'India',
      state: 'Tamil Nadu',
      district: 'Chennai',
      pinCode: '600042',
      location: 'Velachery, Chennai',
      phone: '+91 44 2244 5566',
      latitude: 12.9716,
      longitude: 80.2435,
      geofenceRadius: 100.0,
      openingTime: '06:00',
      closingTime: '22:00',
      status: 'ACTIVE'
    }
  });

  const shop2 = await prisma.shop.create({
    data: {
      shopCode: 'SHP002',
      name: 'New Bus Stand Shop · Electronics Hub',
      vendorId: vendor1.id,
      address: 'Shop 5-8, Central Commercial Complex, New Bus Stand, Chennai',
      country: 'India',
      state: 'Tamil Nadu',
      district: 'Chennai',
      pinCode: '600003',
      location: 'Park Town, Chennai',
      phone: '+91 44 2244 7788',
      latitude: 12.9820,
      longitude: 80.2510,
      geofenceRadius: 120.0,
      openingTime: '06:00',
      closingTime: '22:00',
      status: 'ACTIVE'
    }
  });

  const shop3 = await prisma.shop.create({
    data: {
      shopCode: 'SHP003',
      name: 'Puduppettai Shop · Department Store',
      vendorId: vendor2.id,
      address: '42, Bazaar Street, Puduppettai, Chennai',
      country: 'India',
      state: 'Tamil Nadu',
      district: 'Chennai',
      pinCode: '600001',
      location: 'George Town, Chennai',
      phone: '+91 44 2244 9900',
      latitude: 12.9645,
      longitude: 80.2312,
      geofenceRadius: 100.0,
      openingTime: '06:00',
      closingTime: '22:00',
      status: 'ACTIVE'
    }
  });

  const shop4 = await prisma.shop.create({
    data: {
      shopCode: 'SHP004',
      name: 'T. Nagar Mega Store',
      vendorId: vendor2.id,
      address: '77, Usman Road, T. Nagar, Chennai',
      country: 'India',
      state: 'Tamil Nadu',
      district: 'Chennai',
      pinCode: '600017',
      location: 'T. Nagar, Chennai',
      phone: '+91 44 2433 1122',
      latitude: 13.0418,
      longitude: 80.2341,
      geofenceRadius: 150.0,
      openingTime: '06:00',
      closingTime: '22:00',
      status: 'ACTIVE'
    }
  });

  // 8b. Marketing locations (used by Role Management -> Marketing employees)
  const marketingLocations = [
    { name: 'Velachery Market Cluster', area: 'Velachery', district: 'Chennai', state: 'Tamil Nadu', pinCode: '600042' },
    { name: 'Park Town Wholesale Belt', area: 'Park Town', district: 'Chennai', state: 'Tamil Nadu', pinCode: '600003' },
    { name: 'T. Nagar Retail Strip', area: 'T. Nagar', district: 'Chennai', state: 'Tamil Nadu', pinCode: '600017' },
    { name: 'Anna Nagar Zone', area: 'Anna Nagar', district: 'Chennai', state: 'Tamil Nadu', pinCode: '600040' },
  ];
  for (const l of marketingLocations) {
    await prisma.marketingLocation.create({ data: l });
  }

  // Assign Shops to Supervisor 1 & 2
  await prisma.supervisorShop.create({
    data: { supervisorId: supervisor1.id, shopId: shop1.id }
  });
  await prisma.supervisorShop.create({
    data: { supervisorId: supervisor1.id, shopId: shop2.id }
  });
  await prisma.supervisorShop.create({
    data: { supervisorId: supervisor1.id, shopId: shop3.id }
  });
  await prisma.supervisorShop.create({
    data: { supervisorId: supervisor2.id, shopId: shop4.id }
  });

  // 9. Shifts
  const shiftMorning = await prisma.shift.create({
    data: {
      shiftCode: 'SFT_MORNING',
      name: 'Morning Shift',
      startTime: '06:00',
      endTime: '14:00',
      isOvernight: false,
      gracePeriodMinutes: 15,
      description: 'Morning opening shift from 6:00 AM to 2:00 PM'
    }
  });

  const shiftSecond = await prisma.shift.create({
    data: {
      shiftCode: 'SFT_SECOND',
      name: 'Second Shift',
      startTime: '14:00',
      endTime: '22:00',
      isOvernight: false,
      gracePeriodMinutes: 15,
      description: 'Afternoon & evening rush shift from 2:00 PM to 10:00 PM'
    }
  });

  const shiftNight = await prisma.shift.create({
    data: {
      shiftCode: 'SFT_NIGHT',
      name: 'Night Shift',
      startTime: '22:00',
      endTime: '06:00',
      isOvernight: true,
      gracePeriodMinutes: 15,
      description: 'Night stocking and maintenance shift from 10:00 PM to 6:00 AM'
    }
  });

  // 10. Employees
  const emp1 = await prisma.employee.create({
    data: {
      employeeCode: 'EMP001',
      userId: empUser1.id,
      fullName: 'Sudha Ramachandran',
      email: 'employee@geoattendance.com',
      phone: '+919876543220',
      address: '22, Thiru Vi Ka Street, Velachery, Chennai',
      department: 'Grocery Operations',
      designation: 'Senior Store Associate',
      employeeType: 'PERMANENT',
      currentShopId: shop1.id,
      supervisorId: supervisor1.id,
      hrUserId: hrUser.id,
      assignmentType: 'SHOP',
      district: 'Chennai',
      employmentStatus: 'ACTIVE'
    }
  });

  const emp2 = await prisma.employee.create({
    data: {
      employeeCode: 'EMP002',
      userId: empUser2.id,
      fullName: 'Radha Krishnan',
      email: 'radha@geoattendance.com',
      phone: '+919876543221',
      address: '15, Gandhi Road, Tambaram, Chennai',
      department: 'Electronics',
      designation: 'Floor Specialist',
      employeeType: 'PERMANENT',
      currentShopId: shop2.id,
      supervisorId: supervisor1.id,
      hrUserId: hrUser.id,
      assignmentType: 'SHOP',
      district: 'Chennai',
      employmentStatus: 'ACTIVE'
    }
  });

  const emp3 = await prisma.employee.create({
    data: {
      employeeCode: 'EMP003',
      userId: empUser3.id,
      fullName: 'Guna Sekaran',
      email: 'guna@geoattendance.com',
      phone: '+919876543222',
      address: '88, Anna Salai, Guindy, Chennai',
      department: 'Rice & Staples',
      designation: 'Inventory Associate',
      employeeType: 'PERMANENT',
      currentShopId: shop1.id,
      supervisorId: supervisor1.id,
      hrUserId: hrUser.id,
      assignmentType: 'SHOP',
      district: 'Chennai',
      employmentStatus: 'ACTIVE'
    }
  });

  const tempEmp1 = await prisma.employee.create({
    data: {
      employeeCode: 'TMP001',
      userId: tempUser1.id,
      fullName: 'Karthik Velu',
      email: 'temp@geoattendance.com',
      phone: '+919876543230',
      address: '9, Lake View Road, Adyar, Chennai',
      department: 'Retail Support',
      designation: 'Temporary Replacement Associate',
      employeeType: 'TEMPORARY',
      currentShopId: shop1.id,
      supervisorId: supervisor1.id,
      hrUserId: hrUser.id,
      assignmentType: 'SHOP',
      district: 'Chennai',
      employmentStatus: 'ACTIVE'
    }
  });

  const tempEmp2 = await prisma.employee.create({
    data: {
      employeeCode: 'TMP002',
      userId: tempUser2.id,
      fullName: 'Deepak Natarajan',
      email: 'temp2@geoattendance.com',
      phone: '+919876543231',
      address: '54, Station Road, Chromepet, Chennai',
      department: 'Housekeeping & Support',
      designation: 'Temporary Assistant',
      employeeType: 'TEMPORARY',
      currentShopId: shop2.id,
      supervisorId: supervisor1.id,
      hrUserId: hrUser.id,
      assignmentType: 'SHOP',
      district: 'Chennai',
      employmentStatus: 'ACTIVE'
    }
  });

  const mktEmp1 = await prisma.employee.create({
    data: {
      employeeCode: 'MKT001',
      userId: mktUser1.id,
      fullName: 'Vikram Rajan',
      email: 'marketing@geoattendance.com',
      phone: '+919876543240',
      address: '33, First Avenue, Besant Nagar, Chennai',
      department: 'Marketing & Sales',
      designation: 'Area Field Marketing Executive',
      employeeType: 'MARKETING_EXECUTIVE',
      supervisorId: supervisor1.id,
      hrUserId: hrUser.id,
      assignmentType: 'MARKETING',
      district: 'Chennai',
      employmentStatus: 'ACTIVE'
    }
  });

  const mktEmp2 = await prisma.employee.create({
    data: {
      employeeCode: 'MKT002',
      userId: mktUser2.id,
      fullName: 'Anitha Mohan',
      email: 'anitha@geoattendance.com',
      phone: '+919876543241',
      address: '12, South Usman Road, T. Nagar, Chennai',
      department: 'Field Outreach',
      designation: 'Brand Promotion Executive',
      employeeType: 'MARKETING_EXECUTIVE',
      supervisorId: supervisor2.id,
      hrUserId: hrUser.id,
      assignmentType: 'MARKETING',
      district: 'Chennai',
      employmentStatus: 'ACTIVE'
    }
  });

  // Shop Assignments
  await prisma.employeeShopAssignment.create({
    data: { employeeId: emp1.id, shopId: shop1.id, isPrimary: true, status: 'ACTIVE' }
  });
  await prisma.employeeShopAssignment.create({
    data: { employeeId: emp2.id, shopId: shop2.id, isPrimary: true, status: 'ACTIVE' }
  });
  await prisma.employeeShopAssignment.create({
    data: { employeeId: emp3.id, shopId: shop1.id, isPrimary: true, status: 'ACTIVE' }
  });
  await prisma.employeeShopAssignment.create({
    data: { employeeId: tempEmp1.id, shopId: shop1.id, isPrimary: false, status: 'ACTIVE' }
  });

  // Shift Assignments
  await prisma.employeeShift.create({
    data: { employeeId: emp1.id, shiftId: shiftMorning.id, status: 'ACTIVE' }
  });
  await prisma.employeeShift.create({
    data: { employeeId: emp2.id, shiftId: shiftSecond.id, status: 'ACTIVE' }
  });
  await prisma.employeeShift.create({
    data: { employeeId: emp3.id, shiftId: shiftMorning.id, status: 'ACTIVE' }
  });
  await prisma.employeeShift.create({
    data: { employeeId: tempEmp1.id, shiftId: shiftMorning.id, status: 'ACTIVE' }
  });

  // 11. Leave Types
  const ltCasual = await prisma.leaveType.create({
    data: { code: 'CL', name: 'Casual Leave', daysPerYear: 12, paid: true, description: 'General personal matters' }
  });
  const ltSick = await prisma.leaveType.create({
    data: { code: 'SL', name: 'Sick Leave', daysPerYear: 12, paid: true, description: 'Medical recovery' }
  });
  const ltAnnual = await prisma.leaveType.create({
    data: { code: 'AL', name: 'Annual Leave', daysPerYear: 16, paid: true, description: 'Paid planned vacation' }
  });

  // Leave Balances for Employees (12 + 12 + 16 = 40 total days/year)
  for (const emp of [emp1, emp2, emp3, tempEmp1]) {
    await prisma.leaveBalance.create({
      data: { employeeId: emp.id, leaveTypeId: ltCasual.id, year: 2026, totalAllowed: 12, usedDays: 2, pendingDays: 0, remainingDays: 10 }
    });
    await prisma.leaveBalance.create({
      data: { employeeId: emp.id, leaveTypeId: ltSick.id, year: 2026, totalAllowed: 12, usedDays: 1, pendingDays: 0, remainingDays: 11 }
    });
    await prisma.leaveBalance.create({
      data: { employeeId: emp.id, leaveTypeId: ltAnnual.id, year: 2026, totalAllowed: 16, usedDays: 3, pendingDays: 1, remainingDays: 12 }
    });
  }

  // Sample Leave Requests
  const pendingLeave = await prisma.leaveRequest.create({
    data: {
      employeeId: emp2.id,
      leaveTypeId: ltCasual.id,
      startDate: new Date('2026-11-28'),
      endDate: new Date('2026-11-29'),
      totalDays: 2,
      reason: 'Attending family wedding function in Trichy',
      status: 'PENDING'
    }
  });

  const approvedLeave = await prisma.leaveRequest.create({
    data: {
      employeeId: emp3.id,
      leaveTypeId: ltSick.id,
      startDate: new Date('2026-11-25'),
      endDate: new Date('2026-11-26'),
      totalDays: 2,
      reason: 'Fever and viral infection, doctor advised bed rest',
      status: 'APPROVED',
      approvedById: supervisor1.id,
      reviewRemarks: 'Approved with medical certificate. Temp replacement assigned.',
      reviewedAt: new Date()
    }
  });

  // Temporary Replacement Linked to Approved Leave
  await prisma.temporaryAssignment.create({
    data: {
      leaveRequestId: approvedLeave.id,
      originalEmployeeId: emp3.id,
      assignedEmployeeId: tempEmp1.id,
      shopId: shop1.id,
      shiftId: shiftMorning.id,
      startDate: new Date('2026-11-25'),
      endDate: new Date('2026-11-26'),
      status: 'ACTIVE',
      reason: 'Replacement for Guna Sekaran during medical leave'
    }
  });

  // 12. Weekly Schedules (for current week)
  const today = new Date();
  const startOfWeek = new Date(today);
  startOfWeek.setDate(today.getDate() - today.getDay()); // Sunday

  for (let d = 0; d < 7; d++) {
    const curDate = new Date(startOfWeek);
    curDate.setDate(startOfWeek.getDate() + d);

    // Sudha at Madithope Morning
    await prisma.weeklySchedule.create({
      data: {
        employeeId: emp1.id,
        shopId: shop1.id,
        shiftId: shiftMorning.id,
        supervisorId: supervisor1.id,
        date: curDate,
        dayOfWeek: d,
        position: 'Grocery Section Lead',
        status: 'SCHEDULED'
      }
    });

    // Radha at New Bus Stand Second Shift
    await prisma.weeklySchedule.create({
      data: {
        employeeId: emp2.id,
        shopId: shop2.id,
        shiftId: shiftSecond.id,
        supervisorId: supervisor1.id,
        date: curDate,
        dayOfWeek: d,
        position: 'Electronics Section',
        status: 'SCHEDULED'
      }
    });

    // Guna at Madithope Morning
    await prisma.weeklySchedule.create({
      data: {
        employeeId: emp3.id,
        shopId: shop1.id,
        shiftId: shiftMorning.id,
        supervisorId: supervisor1.id,
        date: curDate,
        dayOfWeek: d,
        position: 'Rice & Staples',
        status: curDate.getDate() === 25 ? 'REPLACED' : 'SCHEDULED'
      }
    });
  }

  // 13. Attendance Records (Today & Past)
  const todayDateOnly = new Date(Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()));

  // Sudha Check-in (Valid GPS within 18m of Madithope Shop)
  const sudhaCheckInTime = new Date(todayDateOnly);
  sudhaCheckInTime.setHours(6, 2, 0); // 06:02 AM
  const sudhaAtt = await prisma.attendance.create({
    data: {
      employeeId: emp1.id,
      shopId: shop1.id,
      shiftId: shiftMorning.id,
      date: todayDateOnly,
      checkInTime: sudhaCheckInTime,
      checkInLat: 12.97165,
      checkInLng: 80.24355,
      checkInAccuracy: 7.0,
      checkInDistance: 18.0,
      status: 'PRESENT',
      isLateArrival: false,
      remarks: 'Punched via Mobile App inside geofence'
    }
  });

  await prisma.attendanceLocation.create({
    data: {
      attendanceId: sudhaAtt.id,
      employeeId: emp1.id,
      shopId: shop1.id,
      latitude: 12.97165,
      longitude: 80.24355,
      accuracy: 7.0,
      distanceMeters: 18.0,
      isWithinGeofence: true,
      eventType: 'CHECK_IN_ATTEMPT',
      status: 'ACCEPTED'
    }
  });

  // Invalid GPS Attempt Example (Logged as Violation)
  await prisma.attendanceLocation.create({
    data: {
      employeeId: emp2.id,
      shopId: shop2.id,
      latitude: 13.0100, // 4.5km away!
      longitude: 80.2100,
      accuracy: 12.0,
      distanceMeters: 4520.0,
      isWithinGeofence: false,
      eventType: 'CHECK_IN_ATTEMPT',
      status: 'REJECTED',
      errorMessage: 'INVALID LOCATION: You are not at your assigned workplace (4520m away). Allowed radius: 120m.'
    }
  });

  // Yesterday completed attendance for Radha
  const yesterday = new Date(todayDateOnly);
  yesterday.setDate(yesterday.getDate() - 1);
  const inYest = new Date(yesterday);
  inYest.setHours(14, 5, 0);
  const outYest = new Date(yesterday);
  outYest.setHours(22, 10, 0);

  await prisma.attendance.create({
    data: {
      employeeId: emp2.id,
      shopId: shop2.id,
      shiftId: shiftSecond.id,
      date: yesterday,
      checkInTime: inYest,
      checkOutTime: outYest,
      checkInLat: 12.98205,
      checkInLng: 80.25102,
      checkInAccuracy: 8.0,
      checkInDistance: 12.0,
      checkOutLat: 12.98202,
      checkOutLng: 80.25105,
      checkOutAccuracy: 9.0,
      checkOutDistance: 10.0,
      status: 'PRESENT',
      workDurationMinutes: 485,
      isLateArrival: false,
      remarks: 'Completed full second shift'
    }
  });

  // 14. Marketing Field Visits (Vikram Rajan daily plan)
  const visit1 = await prisma.marketingVisit.create({
    data: {
      employeeId: mktEmp1.id,
      shopId: shop1.id,
      scheduledDate: todayDateOnly,
      scheduledStartTime: '10:00',
      scheduledEndTime: '11:00',
      status: 'COMPLETED',
      checkInTime: new Date(new Date().setHours(10, 5, 0)),
      checkOutTime: new Date(new Date().setHours(11, 0, 0)),
      checkInLat: 12.97162,
      checkInLng: 80.24352,
      visitOrder: 1
    }
  });

  await prisma.visitRemark.create({
    data: {
      visitId: visit1.id,
      remarks: 'Product display verified. Biscuit aisle promotional banners installed correctly.',
      stockIssues: 'Bourbon 150g out of stock, ordered 10 boxes.',
      competitorNotes: 'Britannia conducting buy-1-get-1 promo in front bay.'
    }
  });

  const visit2 = await prisma.marketingVisit.create({
    data: {
      employeeId: mktEmp1.id,
      shopId: shop2.id,
      scheduledDate: todayDateOnly,
      scheduledStartTime: '11:30',
      scheduledEndTime: '12:30',
      status: 'IN_PROGRESS',
      checkInTime: new Date(new Date().setHours(11, 45, 0)),
      checkInLat: 12.98201,
      checkInLng: 80.25108,
      visitOrder: 2,
      isDelayed: true,
      delayMinutes: 15
    }
  });

  await prisma.travelRecord.create({
    data: {
      visitId: visit2.id,
      fromShopName: 'Madithope Shop · Grocery Section',
      toShopName: 'New Bus Stand Shop · Electronics Hub',
      departureTime: new Date(new Date().setHours(11, 5, 0)),
      arrivalTime: new Date(new Date().setHours(11, 45, 0)),
      estimatedMinutes: 25,
      actualMinutes: 40,
      bufferMinutes: 15,
      isLateArrival: true
    }
  });

  const visit3 = await prisma.marketingVisit.create({
    data: {
      employeeId: mktEmp1.id,
      shopId: shop3.id,
      scheduledDate: todayDateOnly,
      scheduledStartTime: '13:00',
      scheduledEndTime: '14:00',
      status: 'SCHEDULED',
      visitOrder: 3
    }
  });

  // 15. Notifications
  await prisma.notification.create({
    data: {
      userId: supervisorUser1.id,
      title: 'GPS Violation Alert',
      message: 'Employee Radha Krishnan attempted punch outside assigned shop geofence (4.5 km away).',
      type: 'GEOFENCE_VIOLATION'
    }
  });

  await prisma.notification.create({
    data: {
      userId: supervisorUser1.id,
      title: 'Marketing Visit Delay',
      message: 'Vikram Rajan delayed by 15 mins arriving at New Bus Stand Shop due to heavy traffic.',
      type: 'VISIT_DELAY'
    }
  });

  await prisma.notification.create({
    data: {
      userId: empUser1.id,
      title: 'Check-In Accepted',
      message: 'Your GPS attendance for Morning Shift at Madithope Shop was verified successfully.',
      type: 'CHECKIN'
    }
  });

  // 16. Audit Logs
  await prisma.auditLog.create({
    data: {
      userId: adminUser.id,
      action: 'SYSTEM_INITIALIZED',
      entity: 'System',
      entityId: 'SYS',
      details: 'Workforce management system database seeded and configured with 23 modules.',
      ipAddress: '127.0.0.1'
    }
  });

  // 17. System Settings
  const settings = [
    { key: 'GEOFENCE_DEFAULT_RADIUS', value: '100', category: 'GPS', description: 'Default radius in meters for shop geofencing' },
    { key: 'ALLOW_MOCK_LOCATION', value: 'false', category: 'GPS', description: 'Prevent fake GPS/mock location apps' },
    { key: 'MAX_GPS_ACCURACY_THRESHOLD', value: '30', category: 'GPS', description: 'Maximum acceptable accuracy in meters (e.g. 30m)' },
    { key: 'TRAVEL_BUFFER_MINUTES', value: '15', category: 'MARKETING', description: 'Allowed grace travel buffer before flagging delay' },
    { key: 'AUTO_REPLACE_LEAVE_APPROVAL', value: 'true', category: 'SHIFTS', description: 'Prompt supervisor for temporary replacement on leave approval' },
    { key: 'APP_THEME_PRIMARY', value: '#059669', category: 'GENERAL', description: 'Primary Emerald/Forest Green Brand Theme' },
    { key: 'APP_THEME_ACCENT', value: '#84cc16', category: 'GENERAL', description: 'Secondary Lime Green Brand Theme' }
  ];

  for (const s of settings) {
    await prisma.systemSetting.create({ data: s });
  }

  await ensureInitialAdmin();
  console.log('--- Seed Data Finished Successfully ---');
}

main()
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
