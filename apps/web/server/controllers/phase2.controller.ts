import { Request, Response } from 'express';
import prisma from '../db';
import { AuthRequest } from '../middleware/auth';

const SAFE_USER_SELECT = { id: true, name: true, email: true, role: true };

async function canAccessStudentMedical(user: NonNullable<AuthRequest['user']>, studentId: string, write: boolean): Promise<boolean> {
  if (user.role === 'ADMIN') return true;
  if (!write && user.role === 'TEACHER') return true;
  if (!write && user.role === 'STUDENT') {
    const student = await prisma.studentProfile.findUnique({ where: { userId: user.id } });
    return Boolean(student && student.id === studentId);
  }
  if (user.role === 'PARENT') {
    const parent = await prisma.parentProfile.findUnique({ where: { userId: user.id } });
    const student = await prisma.studentProfile.findUnique({ where: { id: studentId } });
    return Boolean(parent && student && student.parentId === parent.id);
  }
  return false;
}

// ==========================================
// 1. MEDICAL HEALTH RECORDS
// ==========================================
export async function getMedicalRecord(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const { studentId } = req.params;
  try {
    const allowed = await canAccessStudentMedical(user, studentId, false);
    if (!allowed) return res.status(403).json({ error: 'Forbidden: Insufficient privileges to access this medical record' });

    let record = await prisma.medicalRecord.findUnique({
      where: { studentId }
    });

    if (!record) {
      // Return a blank structure rather than 404 so UI can easily fill it in
      return res.json({
        studentId,
        allergies: 'None reported',
        medicalHistory: 'No chronic condition registry',
        immunizationChecks: JSON.stringify({
          MMR: 'CHECKED',
          DTaP: 'CHECKED',
          Polio: 'CHECKED',
          HepB: 'CHECKED',
          Varicella: 'PENDING'
        })
      });
    }

    return res.json(record);
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}

export async function saveMedicalRecord(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const { studentId, allergies, medicalHistory, immunizationChecks } = req.body ?? {};
  if (typeof studentId !== 'string' || !studentId.trim()) return res.status(400).json({ error: 'studentId is required' });

  try {
    const trimmedStudentId = studentId.trim();
    const student = await prisma.studentProfile.findUnique({ where: { id: trimmedStudentId } });
    if (!student) return res.status(404).json({ error: 'Student profile not found' });

    const allowed = await canAccessStudentMedical(user, trimmedStudentId, true);
    if (!allowed) return res.status(403).json({ error: 'Forbidden: Insufficient privileges to modify this medical record' });

    const record = await prisma.medicalRecord.upsert({
      where: { studentId: trimmedStudentId },
      update: {
        allergies: allergies || 'None reported',
        medicalHistory: medicalHistory || 'No chronic condition registry',
        immunizationChecks: immunizationChecks || '{}'
      },
      create: {
        studentId: trimmedStudentId,
        allergies: allergies || 'None reported',
        medicalHistory: medicalHistory || 'No chronic condition registry',
        immunizationChecks: immunizationChecks || '{}'
      }
    });

    return res.json({ success: true, record });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}

// ==========================================
// 2. RESOURCE REQUISITIONS
// ==========================================
export async function getRequisitions(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    if (user.role === 'ADMIN') {
      const requisitions = await prisma.resourceRequisition.findMany({
        include: { teacher: { include: { user: { select: SAFE_USER_SELECT } } } },
        orderBy: { createdAt: 'desc' }
      });
      return res.json(requisitions);
    } else if (user.role === 'TEACHER') {
      const teacher = await prisma.teacherProfile.findUnique({
        where: { userId: user.id }
      });
      if (!teacher) return res.status(404).json({ error: 'Teacher profile not found' });

      const requisitions = await prisma.resourceRequisition.findMany({
        where: { teacherId: teacher.id },
        orderBy: { createdAt: 'desc' }
      });
      return res.json(requisitions);
    } else {
      return res.status(403).json({ error: 'Access denied' });
    }
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}

export async function createRequisition(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user || user.role !== 'TEACHER') return res.status(403).json({ error: 'Only teachers can file requisitions' });

  const { itemName, quantity, estimatedCost } = req.body ?? {};
  if (typeof itemName !== 'string' || !itemName.trim() || quantity === undefined || quantity === null || estimatedCost === undefined || estimatedCost === null) {
    return res.status(400).json({ error: 'itemName, quantity and estimatedCost are required' });
  }

  const parsedQty = typeof quantity === 'boolean' ? Number.NaN : Number(quantity);
  const parsedCost = typeof estimatedCost === 'boolean' ? Number.NaN : Number(estimatedCost);
  if (!Number.isInteger(parsedQty) || parsedQty <= 0) {
    return res.status(400).json({ error: 'quantity must be a positive integer' });
  }
  if (!Number.isFinite(parsedCost) || parsedCost <= 0) {
    return res.status(400).json({ error: 'estimatedCost must be a positive finite number' });
  }

  try {
    const teacher = await prisma.teacherProfile.findUnique({
      where: { userId: user.id }
    });
    if (!teacher) return res.status(404).json({ error: 'Teacher profile not found' });

    const reqRecord = await prisma.resourceRequisition.create({
      data: {
        teacherId: teacher.id,
        itemName: itemName.trim(),
        quantity: parsedQty,
        estimatedCost: Math.round(parsedCost * 100) / 100,
        status: 'PENDING'
      }
    });

    return res.json({ success: true, requisition: reqRecord });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}

export async function updateRequisitionStatus(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user || user.role !== 'ADMIN') return res.status(403).json({ error: 'Only administrators can update status' });

  const { id } = req.params;
  const { status } = req.body; // APPROVED or REJECTED

  if (!status || !['APPROVED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ error: 'Invalid status parameter' });
  }

  try {
    const existing = await prisma.resourceRequisition.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'Requisition not found' });

    const reqRecord = await prisma.resourceRequisition.update({
      where: { id },
      data: { status }
    });

    return res.json({ success: true, requisition: reqRecord });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}

// ==========================================
// 3. FACULTY PROFESSIONAL DEVELOPMENT
// ==========================================
export async function getDevelopmentCredits(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const { teacherId } = req.params;
  try {
    if (user.role === 'TEACHER') {
      const teacher = await prisma.teacherProfile.findUnique({ where: { userId: user.id } });
      if (!teacher || teacher.id !== teacherId) {
        return res.status(403).json({ error: 'Forbidden: You can only view your own development credits' });
      }
    } else if (user.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Forbidden: Insufficient privileges' });
    }

    const courses = await prisma.professionalDevelopment.findMany({
      where: { teacherId }
    });
    const totalCredits = courses.reduce((sum, c) => sum + c.creditsEarned, 0);
    return res.json({ courses, totalCredits });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}

export async function addDevelopmentCredit(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user || user.role !== 'TEACHER') return res.status(403).json({ error: 'Only teachers can log credentials' });

  const { courseTitle, creditsEarned, completionDate, status } = req.body ?? {};
  if (typeof courseTitle !== 'string' || !courseTitle.trim() || creditsEarned === undefined || creditsEarned === null || !completionDate) {
    return res.status(400).json({ error: 'courseTitle, creditsEarned, and completionDate are required' });
  }

  const parsedCredits = typeof creditsEarned === 'boolean' ? Number.NaN : Number(creditsEarned);
  if (!Number.isInteger(parsedCredits) || parsedCredits <= 0) {
    return res.status(400).json({ error: 'creditsEarned must be a positive integer' });
  }

  const parsedDate = new Date(completionDate);
  if (Number.isNaN(parsedDate.getTime())) {
    return res.status(400).json({ error: 'completionDate must be a valid date' });
  }

  try {
    const teacher = await prisma.teacherProfile.findUnique({
      where: { userId: user.id }
    });
    if (!teacher) return res.status(404).json({ error: 'Teacher profile not found' });

    const course = await prisma.professionalDevelopment.create({
      data: {
        teacherId: teacher.id,
        courseTitle: courseTitle.trim(),
        creditsEarned: parsedCredits,
        completionDate: parsedDate,
        status: status || 'COMPLETED'
      }
    });

    return res.json({ success: true, course });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}
