import { Response } from 'express';
import prisma from '../db';
import { AuthRequest } from '../middleware/auth';

// ==========================================
// 1. DYNAMIC MULTI-TIER INVOICE GENERATOR
// ==========================================
export async function createStudentInvoice(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user || user.role !== 'ADMIN') return res.status(403).json({ error: 'Access denied: Administrator credentials required' });

  const { studentId, description, amount, dueDate } = req.body ?? {};
  if (typeof studentId !== 'string' || typeof description !== 'string' || !studentId.trim() || !description.trim() || amount === undefined || amount === null) {
    return res.status(400).json({ error: 'studentId, description, and amount are required' });
  }

  const parsedAmount = typeof amount === 'boolean' ? Number.NaN : Number(amount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ error: 'amount must be a positive finite number' });
  }

  const parsedDueDate = dueDate ? new Date(dueDate) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  if (Number.isNaN(parsedDueDate.getTime())) {
    return res.status(400).json({ error: 'dueDate must be a valid date' });
  }

  try {
    const student = await prisma.studentProfile.findUnique({
      where: { id: studentId },
      include: { user: true }
    });
    if (!student) return res.status(404).json({ error: 'Student profile not found' });

    const invoice = await prisma.feeInvoice.create({
      data: {
        studentId,
        description: description.trim(),
        amount: Math.round(parsedAmount * 100) / 100,
        status: 'UNPAID',
        dueDate: parsedDueDate
      }
    });

    // Log to Audit trail
    await prisma.auditLog.create({
      data: {
        action: 'INVOICE_GENERATED',
        performedBy: user.email,
        details: `Billed student ${student.user.name}: "${description}" for $${amount}`
      }
    });

    return res.json({ success: true, invoice });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}

// ==========================================
// 2. FINANCIAL BALANCE WAIVER DESK
// ==========================================
export async function applyFeeWaiver(req: AuthRequest, res: Response) {
  const user = req.user;
  if (!user || user.role !== 'ADMIN') return res.status(403).json({ error: 'Access denied: Administrator credentials required' });

  const { studentId, amount, reason } = req.body ?? {};
  if (typeof studentId !== 'string' || typeof reason !== 'string' || !studentId.trim() || !reason.trim() || amount === undefined || amount === null) {
    return res.status(400).json({ error: 'studentId, amount, and reason are required' });
  }

  const waiveVal = typeof amount === 'boolean' ? Number.NaN : Number(amount);
  if (!Number.isFinite(waiveVal) || waiveVal <= 0) {
    return res.status(400).json({ error: 'Waiver value must be a positive finite number' });
  }

  try {
    const student = await prisma.studentProfile.findUnique({
      where: { id: studentId },
      include: { user: true }
    });
    if (!student) return res.status(404).json({ error: 'Student profile not found' });

    // Fetch unpaid or overdue invoices
    const invoices = await prisma.feeInvoice.findMany({
      where: {
        studentId,
        status: { in: ['UNPAID', 'OVERDUE'] }
      },
      orderBy: { dueDate: 'asc' }
    });

    if (invoices.length === 0) {
      return res.status(400).json({ error: 'No active outstanding billings found for this student.' });
    }

    let remainingWaiver = waiveVal;
    let waivedCount = 0;

    for (const inv of invoices) {
      if (remainingWaiver <= 0) break;

      if (inv.amount <= remainingWaiver) {
        remainingWaiver -= inv.amount;
        // Mark invoice fully paid/waived
        await prisma.feeInvoice.update({
          where: { id: inv.id },
          data: { amount: 0, status: 'PAID', paidAt: new Date(), transactionId: `WAIVE-${Date.now().toString().slice(-6)}` }
        });
      } else {
        // Partially waive invoice
        const nextAmount = Math.max(0, Math.round((inv.amount - remainingWaiver) * 100) / 100);
        remainingWaiver = 0;
        await prisma.feeInvoice.update({
          where: { id: inv.id },
          data: { amount: nextAmount }
        });
      }
      waivedCount++;
    }

    const appliedWaiver = Math.round((waiveVal - remainingWaiver) * 100) / 100;

    // Log to Audit trail
    await prisma.auditLog.create({
      data: {
        action: 'FEE_WAIVER_APPLIED',
        performedBy: user.email,
        details: `Waived $${appliedWaiver} for student ${student.user.name}. Reason: "${reason}". Applied to ${waivedCount} billings.`
      }
    });

    return res.json({
      success: true,
      appliedAmount: appliedWaiver,
      message: `Successfully applied $${appliedWaiver} fee waiver. Oldest outstanding invoices updated.`
    });
  } catch (error: any) {
    return res.status(500).json({ error: error.message });
  }
}
