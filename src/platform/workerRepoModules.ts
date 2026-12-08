import type { PlatformDatabase } from './contracts.ts';
import type {
  AssetRow,
  CommissionRow,
  CustomerRow,
  FinancialAccountRow,
  FinancialAccountType,
  FinancialTransactionRow,
  KhataTransactionRow,
  LiabilityPaymentRow,
  LiabilityRow,
  ProductRow,
  ReturnRow,
  SaleRow,
  SpecializedToolEntryRow,
  StaffRow,
  StaffTransactionRow,
  StockMovementRow,
  SupplierRow,
  TransportTripRow,
} from '../server/db/types.ts';
import {
  adjustStock,
  ensureBusinessExists,
  generateId,
  HttpStatusError,
  paisaToPkr,
  pkrToPaisa,
  resolveTargetFinancialAccount,
} from './workerRepoCore.ts';

// =============================================================================
// STAFF & PAYROLL
// =============================================================================

export async function createStaff(
  db: PlatformDatabase,
  businessId: string,
  data: {
    employeeId?: string;
    name: string;
    phone?: string;
    role?: string;
    joiningDate?: string;
    salaryPkr: number;
    commissionRatePercentage?: number;
  }
): Promise<StaffRow> {
  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const id = generateId('staff');
  const salaryPaisa = pkrToPaisa(data.salaryPkr || 0);

  await db.execute(
    `INSERT INTO staff (
      id, business_id, employee_id, name, phone, role, joining_date,
      salary_paisa, advance_balance_paisa, commission_rate_percentage, cash_in_hand_paisa,
      status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 'active', ?, ?)`,
    [
      id,
      businessId,
      data.employeeId?.trim() || `EMP-${Date.now().toString().slice(-4)}`,
      data.name.trim(),
      data.phone?.trim() || null,
      data.role?.trim() || 'Staff',
      data.joiningDate || now.split('T')[0],
      salaryPaisa,
      data.commissionRatePercentage || 0,
      now,
      now,
    ]
  );

  return (await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE id = ?', [id]))!;
}

export async function getStaffList(db: PlatformDatabase, businessId: string): Promise<StaffRow[]> {
  return db.queryAll<StaffRow>('SELECT * FROM staff WHERE business_id = ? ORDER BY name ASC', [businessId]);
}

export async function recordStaffTransaction(
  db: PlatformDatabase,
  businessId: string,
  input: {
    staffId: string;
    type: 'salary_payment' | 'advance' | 'commission' | 'bonus' | 'other_payment';
    amountPkr: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    date?: string;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
): Promise<{
  staffTransaction: StaffTransactionRow;
  financialTransaction: FinancialTransactionRow;
  account: FinancialAccountRow;
  staff: StaffRow;
}> {
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) {
    throw new HttpStatusError('Staff transaction amount must be positive', 400);
  }

  if (input.idempotencyKey) {
    const existing = await db.queryFirst<StaffTransactionRow>(
      'SELECT * FROM staff_transactions WHERE business_id = ? AND idempotency_key = ?',
      [businessId, input.idempotencyKey]
    );
    if (existing) {
      const finTx = existing.financial_transaction_id
        ? (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
            existing.financial_transaction_id,
          ])) || ({} as FinancialTransactionRow)
        : ({} as FinancialTransactionRow);
      const acc = existing.account_id
        ? (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
            existing.account_id,
          ])) || ({} as FinancialAccountRow)
        : ({} as FinancialAccountRow);
      const staff = (await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE id = ?', [existing.staff_id]))!;
      return { staffTransaction: existing, financialTransaction: finTx, account: acc, staff };
    }
  }

  const staff = await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE business_id = ? AND id = ?', [
    businessId,
    input.staffId,
  ]);
  if (!staff) {
    throw new HttpStatusError(`Staff member with ID ${input.staffId} not found`, 404);
  }

  const targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
  const now = new Date().toISOString();
  const txDate = input.date || now.split('T')[0];
  const staffTxId = generateId('stx');
  const finTxId = generateId('ftx');

  const prevBal = targetAccount.current_balance_paisa;
  const newBal = prevBal - amountPaisa;
  const categoryName = `staff_${input.type}`;
  const desc = `${input.type === 'salary_payment' ? 'Salary Paid' : input.type === 'advance' ? 'Advance Given' : 'Payment'} to ${staff.name} (${staff.employee_id || 'Staff'})`;

  const stmts = [
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBal, now, targetAccount.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'money_out', ?, ?, ?, ?, 'staff', ?, ?, ?, ?)`,
      params: [
        finTxId,
        businessId,
        targetAccount.id,
        amountPaisa,
        prevBal,
        newBal,
        categoryName,
        staff.id,
        desc,
        input.createdBy || 'Owner',
        now,
      ],
    },
    {
      sql: `INSERT INTO staff_transactions (
        id, business_id, staff_id, type, amount_paisa,
        account_id, financial_transaction_id, date, notes,
        idempotency_key, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        staffTxId,
        businessId,
        staff.id,
        input.type,
        amountPaisa,
        targetAccount.id,
        finTxId,
        txDate,
        input.notes?.trim() || null,
        input.idempotencyKey || null,
        input.createdBy || 'Owner',
        now,
      ],
    },
  ];

  let newAdvanceBal = staff.advance_balance_paisa;
  if (input.type === 'advance') {
    newAdvanceBal += amountPaisa;
    stmts.push({
      sql: 'UPDATE staff SET advance_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newAdvanceBal, now, staff.id],
    });
  } else if (input.type === 'salary_payment' && staff.advance_balance_paisa > 0 && input.notes?.includes('deduct_advance')) {
    newAdvanceBal = Math.max(0, staff.advance_balance_paisa - amountPaisa);
    stmts.push({
      sql: 'UPDATE staff SET advance_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newAdvanceBal, now, staff.id],
    });
  }

  await db.batch(stmts);

  const updatedStaff = (await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE id = ?', [staff.id]))!;
  const updatedAccount = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    targetAccount.id,
  ]))!;
  const staffTx = (await db.queryFirst<StaffTransactionRow>('SELECT * FROM staff_transactions WHERE id = ?', [staffTxId]))!;
  const finTx = (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
    finTxId,
  ]))!;

  return { staffTransaction: staffTx, financialTransaction: finTx, account: updatedAccount, staff: updatedStaff };
}

export async function getStaffTransactions(
  db: PlatformDatabase,
  businessId: string,
  staffId?: string,
  limit: number = 100
): Promise<StaffTransactionRow[]> {
  if (staffId) {
    return db.queryAll<StaffTransactionRow>(
      'SELECT * FROM staff_transactions WHERE business_id = ? AND staff_id = ? ORDER BY date DESC, created_at DESC LIMIT ?',
      [businessId, staffId, limit]
    );
  }
  return db.queryAll<StaffTransactionRow>(
    'SELECT * FROM staff_transactions WHERE business_id = ? ORDER BY date DESC, created_at DESC LIMIT ?',
    [businessId, limit]
  );
}

// =============================================================================
// SALESMEN MODULE
// =============================================================================

export async function createSalesman(
  db: PlatformDatabase,
  businessId: string,
  input: {
    name: string;
    phone?: string;
    employeeId?: string;
    salaryPkr?: number;
    commissionRatePercentage?: number;
  }
): Promise<StaffRow> {
  return createStaff(db, businessId, {
    name: input.name,
    phone: input.phone,
    employeeId: input.employeeId,
    role: 'Salesman',
    salaryPkr: input.salaryPkr || 0,
    commissionRatePercentage: input.commissionRatePercentage || 0,
  });
}

export async function getSalesmen(db: PlatformDatabase, businessId: string): Promise<StaffRow[]> {
  return db.queryAll<StaffRow>(
    "SELECT * FROM staff WHERE business_id = ? AND (LOWER(role) = 'salesman' OR commission_rate_percentage > 0) ORDER BY name ASC",
    [businessId]
  );
}

export async function recordSalesmanRecovery(
  db: PlatformDatabase,
  businessId: string,
  input: {
    salesmanId: string;
    customerId: string;
    amountPkr: number;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
): Promise<{
  staff: StaffRow;
  customer: CustomerRow;
  khataTransaction: KhataTransactionRow;
}> {
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) throw new HttpStatusError('Recovery amount must be positive', 400);

  if (input.idempotencyKey) {
    const existing = await db.queryFirst<KhataTransactionRow>(
      'SELECT * FROM khata_transactions WHERE business_id = ? AND idempotency_key = ?',
      [businessId, input.idempotencyKey]
    );
    if (existing) {
      const s = (await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE id = ?', [input.salesmanId]))!;
      const c = (await db.queryFirst<CustomerRow>('SELECT * FROM customers WHERE id = ?', [input.customerId]))!;
      return { staff: s, customer: c, khataTransaction: existing };
    }
  }

  const salesman = await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE business_id = ? AND id = ?', [
    businessId,
    input.salesmanId,
  ]);
  if (!salesman) throw new HttpStatusError(`Salesman ${input.salesmanId} not found`, 404);

  const customer = await db.queryFirst<CustomerRow>('SELECT * FROM customers WHERE business_id = ? AND id = ?', [
    businessId,
    input.customerId,
  ]);
  if (!customer) throw new HttpStatusError(`Customer ${input.customerId} not found`, 404);

  const now = new Date().toISOString();
  const txId = generateId('kt');
  const prevBal = customer.current_balance_paisa;
  const newBal = prevBal - amountPaisa;
  const newCashInHand = (salesman.cash_in_hand_paisa || 0) + amountPaisa;

  await db.batch([
    {
      sql: 'UPDATE customers SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBal, now, customer.id],
    },
    {
      sql: `INSERT INTO khata_transactions (
        id, business_id, party_type, party_id, party_name, type,
        amount_paisa, previous_balance_paisa, new_balance_paisa,
        reference_type, reference_id, notes, idempotency_key, created_by, created_at, is_voided
      ) VALUES (?, ?, 'customer', ?, ?, 'payment_received', ?, ?, ?, 'manual', ?, ?, ?, ?, ?, 0)`,
      params: [
        txId,
        businessId,
        customer.id,
        customer.name,
        amountPaisa,
        prevBal,
        newBal,
        salesman.id,
        input.notes || `Wasooli collected by Salesman ${salesman.name}`,
        input.idempotencyKey || null,
        input.createdBy || salesman.name,
        now,
      ],
    },
    {
      sql: 'UPDATE staff SET cash_in_hand_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newCashInHand, now, salesman.id],
    },
    {
      sql: `INSERT INTO audit_logs (id, business_id, user_id, action, entity_type, entity_id, details, created_at)
            VALUES (?, ?, ?, 'SALESMAN_RECOVERY', 'staff', ?, ?, ?)`,
      params: [
        generateId('aud'),
        businessId,
        input.createdBy || salesman.name,
        salesman.id,
        `Salesman ${salesman.name} collected Rs. ${input.amountPkr} recovery from ${customer.name}`,
        now,
      ],
    },
  ]);

  const updatedStaff = (await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE id = ?', [salesman.id]))!;
  const updatedCust = (await db.queryFirst<CustomerRow>('SELECT * FROM customers WHERE id = ?', [customer.id]))!;
  const khataTx = (await db.queryFirst<KhataTransactionRow>('SELECT * FROM khata_transactions WHERE id = ?', [txId]))!;
  return { staff: updatedStaff, customer: updatedCust, khataTransaction: khataTx };
}

export async function settleSalesmanCash(
  db: PlatformDatabase,
  businessId: string,
  input: {
    salesmanId: string;
    depositAmountPkr: number;
    targetAccountType?: FinancialAccountType;
    accountId?: string;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
) {
  const depositPaisa = pkrToPaisa(input.depositAmountPkr);
  if (depositPaisa <= 0) throw new HttpStatusError('Deposit amount must be positive', 400);

  const salesman = await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE business_id = ? AND id = ?', [
    businessId,
    input.salesmanId,
  ]);
  if (!salesman) throw new HttpStatusError(`Salesman ${input.salesmanId} not found`, 404);

  const currentCashInHand = salesman.cash_in_hand_paisa || 0;
  if (depositPaisa > currentCashInHand) {
    throw new HttpStatusError(
      `Deposit amount (Rs. ${input.depositAmountPkr}) exceeds salesman cash in hand (Rs. ${paisaToPkr(currentCashInHand)})`,
      400
    );
  }

  const targetAccount = await resolveTargetFinancialAccount(
    db,
    businessId,
    input.accountId,
    input.targetAccountType || 'cash'
  );
  const now = new Date().toISOString();
  const staffTxId = generateId('stx');
  const finTxId = generateId('ftx');
  const prevBal = targetAccount.current_balance_paisa;
  const newBal = prevBal + depositPaisa;

  await db.batch([
    {
      sql: 'UPDATE staff SET cash_in_hand_paisa = ?, updated_at = ? WHERE id = ?',
      params: [currentCashInHand - depositPaisa, now, salesman.id],
    },
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBal, now, targetAccount.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'money_in', ?, ?, ?, 'salesman_settlement', 'staff', ?, ?, ?, ?)`,
      params: [
        finTxId,
        businessId,
        targetAccount.id,
        depositPaisa,
        prevBal,
        newBal,
        salesman.id,
        `Salesman cash deposit from ${salesman.name} into ${targetAccount.type.toUpperCase()}`,
        input.createdBy || 'Owner',
        now,
      ],
    },
    {
      sql: `INSERT INTO staff_transactions (
        id, business_id, staff_id, type, amount_paisa,
        account_id, financial_transaction_id, date, notes,
        idempotency_key, created_by, created_at
      ) VALUES (?, ?, ?, 'other_payment', ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        staffTxId,
        businessId,
        salesman.id,
        depositPaisa,
        targetAccount.id,
        finTxId,
        now.split('T')[0],
        input.notes || `Cash handover/deposit to shop ${targetAccount.type}`,
        input.idempotencyKey || null,
        input.createdBy || 'Owner',
        now,
      ],
    },
  ]);

  const updatedStaff = (await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE id = ?', [salesman.id]))!;
  const updatedAccount = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    targetAccount.id,
  ]))!;
  const staffTx = (await db.queryFirst<StaffTransactionRow>('SELECT * FROM staff_transactions WHERE id = ?', [staffTxId]))!;
  const finTx = (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
    finTxId,
  ]))!;

  return { staff: updatedStaff, financialTransaction: finTx, account: updatedAccount, staffTransaction: staffTx };
}

export async function payoutSalesmanCommission(
  db: PlatformDatabase,
  businessId: string,
  input: {
    salesmanId: string;
    amountPkr: number;
    sourceAccountType?: FinancialAccountType;
    accountId?: string;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
) {
  return recordStaffTransaction(db, businessId, {
    staffId: input.salesmanId,
    type: 'commission',
    amountPkr: input.amountPkr,
    paymentMethod: input.sourceAccountType || 'cash',
    accountId: input.accountId,
    notes: input.notes || 'Salesman commission payout',
    idempotencyKey: input.idempotencyKey,
    createdBy: input.createdBy || 'Owner',
  });
}

export async function getSalesmanReport(db: PlatformDatabase, businessId: string, salesmanId: string) {
  const salesman = await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE business_id = ? AND id = ?', [
    businessId,
    salesmanId,
  ]);
  if (!salesman) throw new HttpStatusError(`Salesman ${salesmanId} not found`, 404);

  const sales = await db.queryAll<SaleRow>(
    'SELECT * FROM sales WHERE business_id = ? AND salesman_id = ? AND is_voided = 0 ORDER BY created_at DESC',
    [businessId, salesmanId]
  );

  let totalSalesPaisa = 0;
  let totalPaidPaisa = 0;
  let totalCreditPaisa = 0;
  let totalCommEarnedPaisa = 0;

  for (const s of sales) {
    totalSalesPaisa += s.total_amount_paisa;
    totalPaidPaisa += s.paid_amount_paisa;
    totalCreditPaisa += Math.max(0, s.total_amount_paisa - s.paid_amount_paisa);
    totalCommEarnedPaisa += s.salesman_commission_paisa || 0;
  }

  const commTxs = await db.queryAll<StaffTransactionRow>(
    "SELECT * FROM staff_transactions WHERE business_id = ? AND staff_id = ? AND type = 'commission'",
    [businessId, salesmanId]
  );

  let totalCommPaidPaisa = 0;
  for (const tx of commTxs) {
    if (tx.financial_transaction_id) totalCommPaidPaisa += tx.amount_paisa;
  }

  const recentTransactions = await db.queryAll<StaffTransactionRow>(
    'SELECT * FROM staff_transactions WHERE business_id = ? AND staff_id = ? ORDER BY date DESC, created_at DESC LIMIT 20',
    [businessId, salesmanId]
  );

  return {
    salesman,
    totalSalesCount: sales.length,
    totalSalesVolumePkr: paisaToPkr(totalSalesPaisa),
    totalPaidVolumePkr: paisaToPkr(totalPaidPaisa),
    totalCreditVolumePkr: paisaToPkr(totalCreditPaisa),
    totalCommissionEarnedPkr: paisaToPkr(totalCommEarnedPaisa),
    totalCommissionPaidPkr: paisaToPkr(totalCommPaidPaisa),
    pendingCommissionPkr: Math.max(0, paisaToPkr(totalCommEarnedPaisa - totalCommPaidPaisa)),
    cashInHandPkr: paisaToPkr(salesman.cash_in_hand_paisa || 0),
    recentSales: sales.slice(0, 15),
    recentTransactions,
  };
}

// =============================================================================
// COMMISSIONS / DALALI
// =============================================================================

export async function createCommission(
  db: PlatformDatabase,
  businessId: string,
  input: {
    partyName: string;
    type: 'payable' | 'receivable';
    relatedSaleId?: string;
    relatedPurchaseId?: string;
    dealReference?: string;
    ratePercentage?: number;
    amountPkr: number;
    date?: string;
    notes?: string;
    idempotencyKey?: string;
  }
): Promise<CommissionRow> {
  await ensureBusinessExists(db, businessId);
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) throw new HttpStatusError('Commission amount must be positive', 400);

  const now = new Date().toISOString();
  const id = generateId('comm');

  await db.execute(
    `INSERT INTO commissions (
      id, business_id, party_name, type, related_sale_id, related_purchase_id,
      deal_reference, rate_percentage, amount_paisa, paid_amount_paisa,
      status, account_id, financial_transaction_id, date, notes,
      idempotency_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'unpaid', NULL, NULL, ?, ?, ?, ?, ?)`,
    [
      id,
      businessId,
      input.partyName.trim(),
      input.type,
      input.relatedSaleId || null,
      input.relatedPurchaseId || null,
      input.dealReference?.trim() || null,
      input.ratePercentage || null,
      amountPaisa,
      input.date || now.split('T')[0],
      input.notes?.trim() || null,
      input.idempotencyKey || null,
      now,
      now,
    ]
  );

  return (await db.queryFirst<CommissionRow>('SELECT * FROM commissions WHERE id = ?', [id]))!;
}

export async function getCommissions(
  db: PlatformDatabase,
  businessId: string,
  status?: string
): Promise<CommissionRow[]> {
  if (status) {
    return db.queryAll<CommissionRow>(
      'SELECT * FROM commissions WHERE business_id = ? AND status = ? ORDER BY date DESC, created_at DESC',
      [businessId, status]
    );
  }
  return db.queryAll<CommissionRow>('SELECT * FROM commissions WHERE business_id = ? ORDER BY date DESC, created_at DESC', [
    businessId,
  ]);
}

export async function payCommission(
  db: PlatformDatabase,
  businessId: string,
  input: {
    commissionId: string;
    amountPkr: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    notes?: string;
    createdBy?: string;
  }
) {
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) throw new HttpStatusError('Payment amount must be positive', 400);

  const comm = await db.queryFirst<CommissionRow>('SELECT * FROM commissions WHERE business_id = ? AND id = ?', [
    businessId,
    input.commissionId,
  ]);
  if (!comm) throw new HttpStatusError(`Commission record ${input.commissionId} not found`, 404);
  if (comm.type !== 'payable') throw new HttpStatusError('Cannot pay out a receivable commission record', 400);

  const targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
  const now = new Date().toISOString();
  const finTxId = generateId('ftx');
  const prevBal = targetAccount.current_balance_paisa;
  const newBal = prevBal - amountPaisa;
  const updatedPaid = comm.paid_amount_paisa + amountPaisa;
  const newStatus = updatedPaid >= comm.amount_paisa ? 'paid' : 'partial';

  await db.batch([
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBal, now, targetAccount.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'money_out', ?, ?, ?, 'commission_payout', 'commission', ?, ?, ?, ?)`,
      params: [
        finTxId,
        businessId,
        targetAccount.id,
        amountPaisa,
        prevBal,
        newBal,
        comm.id,
        `Commission / Dalali paid to ${comm.party_name}`,
        input.createdBy || 'Owner',
        now,
      ],
    },
    {
      sql: `UPDATE commissions
            SET paid_amount_paisa = ?, status = ?, account_id = ?, financial_transaction_id = ?, updated_at = ?
            WHERE id = ?`,
      params: [updatedPaid, newStatus, targetAccount.id, finTxId, now, comm.id],
    },
  ]);

  const updatedComm = (await db.queryFirst<CommissionRow>('SELECT * FROM commissions WHERE id = ?', [comm.id]))!;
  const updatedAcc = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    targetAccount.id,
  ]))!;
  const finTx = (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
    finTxId,
  ]))!;
  return { commission: updatedComm, financialTransaction: finTx, account: updatedAcc };
}

export async function receiveCommission(
  db: PlatformDatabase,
  businessId: string,
  input: {
    commissionId: string;
    amountPkr: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    notes?: string;
    createdBy?: string;
  }
) {
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) throw new HttpStatusError('Received amount must be positive', 400);

  const comm = await db.queryFirst<CommissionRow>('SELECT * FROM commissions WHERE business_id = ? AND id = ?', [
    businessId,
    input.commissionId,
  ]);
  if (!comm) throw new HttpStatusError(`Commission record ${input.commissionId} not found`, 404);
  if (comm.type !== 'receivable') throw new HttpStatusError('Cannot receive money for a payable commission record', 400);

  const targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
  const now = new Date().toISOString();
  const finTxId = generateId('ftx');
  const prevBal = targetAccount.current_balance_paisa;
  const newBal = prevBal + amountPaisa;
  const updatedPaid = comm.paid_amount_paisa + amountPaisa;
  const newStatus = updatedPaid >= comm.amount_paisa ? 'paid' : 'partial';

  await db.batch([
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBal, now, targetAccount.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'money_in', ?, ?, ?, 'commission_income', 'commission', ?, ?, ?, ?)`,
      params: [
        finTxId,
        businessId,
        targetAccount.id,
        amountPaisa,
        prevBal,
        newBal,
        comm.id,
        `Commission / Arhat earned from ${comm.party_name}`,
        input.createdBy || 'Owner',
        now,
      ],
    },
    {
      sql: `UPDATE commissions
            SET paid_amount_paisa = ?, status = ?, account_id = ?, financial_transaction_id = ?, updated_at = ?
            WHERE id = ?`,
      params: [updatedPaid, newStatus, targetAccount.id, finTxId, now, comm.id],
    },
  ]);

  const updatedComm = (await db.queryFirst<CommissionRow>('SELECT * FROM commissions WHERE id = ?', [comm.id]))!;
  const updatedAcc = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    targetAccount.id,
  ]))!;
  const finTx = (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
    finTxId,
  ]))!;
  return { commission: updatedComm, financialTransaction: finTx, account: updatedAcc };
}

// =============================================================================
// TRANSPORT TRIPS
// =============================================================================

export async function createTransportTrip(
  db: PlatformDatabase,
  businessId: string,
  input: {
    vehicleNo: string;
    driverName?: string;
    transporterName?: string;
    partyName?: string;
    route?: string;
    date?: string;
    relatedReference?: string;
    freightPkr?: number;
    dieselPkr?: number;
    labourPkr?: number;
    otherExpensePkr?: number;
    paidAmountPkr?: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    receivedAmountPkr?: number;
    receivePaymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
) {
  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const tripDate = input.date || now.split('T')[0];
  const tripId = generateId('trip');

  const freightPaisa = pkrToPaisa(input.freightPkr || 0);
  const dieselPaisa = pkrToPaisa(input.dieselPkr || 0);
  const labourPaisa = pkrToPaisa(input.labourPkr || 0);
  const otherPaisa = pkrToPaisa(input.otherExpensePkr || 0);
  const totalCostPaisa = freightPaisa + dieselPaisa + labourPaisa + otherPaisa;
  const paidAmountPaisa = pkrToPaisa(input.paidAmountPkr || 0);
  const remainingPaisa = Math.max(0, totalCostPaisa - paidAmountPaisa);
  const paymentStatus = remainingPaisa <= 0 ? 'paid' : paidAmountPaisa > 0 ? 'partial' : 'unpaid';
  const receivedAmountPaisa = pkrToPaisa(input.receivedAmountPkr || 0);
  const revenuePaisa = receivedAmountPaisa > 0 ? receivedAmountPaisa : freightPaisa;
  const tripProfitPaisa = revenuePaisa - (dieselPaisa + labourPaisa + otherPaisa);

  let finTxId: string | null = null;
  let targetAccount: FinancialAccountRow | undefined;

  if (paidAmountPaisa > 0) {
    targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
    finTxId = generateId('ftx');
    const prevBal = targetAccount.current_balance_paisa;
    const newBal = prevBal - paidAmountPaisa;
    await db.batch([
      {
        sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
        params: [newBal, now, targetAccount.id],
      },
      {
        sql: `INSERT INTO financial_transactions (
          id, business_id, account_id, type, amount_paisa,
          previous_balance_paisa, new_balance_paisa, category,
          reference_type, reference_id, description, created_by, created_at
        ) VALUES (?, ?, ?, 'money_out', ?, ?, ?, 'transport_expense', 'transport_trip', ?, ?, ?, ?)`,
        params: [
          finTxId,
          businessId,
          targetAccount.id,
          paidAmountPaisa,
          prevBal,
          newBal,
          tripId,
          `Transport Trip Expense for ${input.vehicleNo} (${input.route || 'Local'})`,
          input.createdBy || 'Owner',
          now,
        ],
      },
    ]);
  }

  if (receivedAmountPaisa > 0) {
    const recvAccount = await resolveTargetFinancialAccount(db, businessId, undefined, input.receivePaymentMethod || 'cash');
    const recvFinTxId = generateId('ftx');
    const prevBal = recvAccount.current_balance_paisa;
    const newBal = prevBal + receivedAmountPaisa;
    await db.batch([
      {
        sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
        params: [newBal, now, recvAccount.id],
      },
      {
        sql: `INSERT INTO financial_transactions (
          id, business_id, account_id, type, amount_paisa,
          previous_balance_paisa, new_balance_paisa, category,
          reference_type, reference_id, description, created_by, created_at
        ) VALUES (?, ?, ?, 'money_in', ?, ?, ?, 'freight_revenue', 'transport_trip', ?, ?, ?, ?)`,
        params: [
          recvFinTxId,
          businessId,
          recvAccount.id,
          receivedAmountPaisa,
          prevBal,
          newBal,
          tripId,
          `Freight income from ${input.partyName || 'Party'} on vehicle ${input.vehicleNo}`,
          input.createdBy || 'Owner',
          now,
        ],
      },
    ]);
  }

  await db.execute(
    `INSERT INTO transport_trips (
      id, business_id, vehicle_no, driver_name, transporter_name, party_name, route,
      date, related_reference, freight_paisa, diesel_paisa, labour_paisa,
      other_expense_paisa, total_cost_paisa, paid_amount_paisa,
      remaining_amount_paisa, received_amount_paisa, trip_profit_paisa,
      payment_status, account_id,
      financial_transaction_id, notes, idempotency_key, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      tripId,
      businessId,
      input.vehicleNo.trim(),
      input.driverName?.trim() || null,
      input.transporterName?.trim() || null,
      input.partyName?.trim() || null,
      input.route?.trim() || null,
      tripDate,
      input.relatedReference?.trim() || null,
      freightPaisa,
      dieselPaisa,
      labourPaisa,
      otherPaisa,
      totalCostPaisa,
      paidAmountPaisa,
      remainingPaisa,
      receivedAmountPaisa,
      tripProfitPaisa,
      paymentStatus,
      targetAccount?.id || null,
      finTxId,
      input.notes?.trim() || null,
      input.idempotencyKey || null,
      now,
      now,
    ]
  );

  const trip = (await db.queryFirst<TransportTripRow>('SELECT * FROM transport_trips WHERE id = ?', [tripId]))!;
  const acc = targetAccount
    ? (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [targetAccount.id])) ||
      undefined
    : undefined;
  return { trip, account: acc };
}

export async function getTransportTrips(
  db: PlatformDatabase,
  businessId: string,
  limit: number = 100
): Promise<TransportTripRow[]> {
  return db.queryAll<TransportTripRow>(
    'SELECT * FROM transport_trips WHERE business_id = ? ORDER BY date DESC, created_at DESC LIMIT ?',
    [businessId, limit]
  );
}

export async function getTransportSummary(db: PlatformDatabase, businessId: string) {
  const trips = await db.queryAll<TransportTripRow>('SELECT * FROM transport_trips WHERE business_id = ?', [businessId]);
  let freightPaisa = 0;
  let dieselPaisa = 0;
  let labourPaisa = 0;
  let otherPaisa = 0;
  let paidPaisa = 0;
  let remainingPaisa = 0;
  let receivedPaisa = 0;
  let profitPaisa = 0;

  for (const t of trips) {
    freightPaisa += t.freight_paisa || 0;
    dieselPaisa += t.diesel_paisa || 0;
    labourPaisa += t.labour_paisa || 0;
    otherPaisa += t.other_expense_paisa || 0;
    paidPaisa += t.paid_amount_paisa || 0;
    remainingPaisa += t.remaining_amount_paisa || 0;
    receivedPaisa += t.received_amount_paisa || 0;
    profitPaisa += t.trip_profit_paisa || 0;
  }

  return {
    totalTrips: trips.length,
    totalFreightPkr: paisaToPkr(freightPaisa),
    totalDieselPkr: paisaToPkr(dieselPaisa),
    totalLabourPkr: paisaToPkr(labourPaisa),
    totalOtherExpensePkr: paisaToPkr(otherPaisa),
    totalExpensePkr: paisaToPkr(dieselPaisa + labourPaisa + otherPaisa),
    totalPaidPkr: paisaToPkr(paidPaisa),
    totalUnpaidPkr: paisaToPkr(remainingPaisa),
    totalReceivedPkr: paisaToPkr(receivedPaisa),
    netProfitPkr: paisaToPkr(profitPaisa),
  };
}

// =============================================================================
// ASSETS & LIABILITIES
// =============================================================================

export async function getAssets(db: PlatformDatabase, businessId: string): Promise<AssetRow[]> {
  return db.queryAll<AssetRow>('SELECT * FROM assets WHERE business_id = ? ORDER BY purchase_date DESC, created_at DESC', [
    businessId,
  ]);
}

export async function createAsset(
  db: PlatformDatabase,
  businessId: string,
  input: {
    name: string;
    category: string;
    purchaseDate?: string;
    purchasePricePkr: number;
    currentValuePkr?: number;
    quantity?: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
) {
  const qty = Math.max(1, input.quantity || 1);
  const unitPricePaisa = pkrToPaisa(input.purchasePricePkr);
  const totalPricePaisa = unitPricePaisa * qty;
  const currentValPaisa = input.currentValuePkr ? pkrToPaisa(input.currentValuePkr) : totalPricePaisa;
  if (totalPricePaisa <= 0) throw new HttpStatusError('Asset purchase price must be positive', 400);

  const now = new Date().toISOString();
  const assetDate = input.purchaseDate || now.split('T')[0];
  const assetId = generateId('asset');
  const targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
  const finTxId = generateId('ftx');
  const prevBal = targetAccount.current_balance_paisa;
  const newBal = prevBal - totalPricePaisa;

  await db.batch([
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBal, now, targetAccount.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'money_out', ?, ?, ?, 'asset_purchase', 'asset', ?, ?, ?, ?)`,
      params: [
        finTxId,
        businessId,
        targetAccount.id,
        totalPricePaisa,
        prevBal,
        newBal,
        assetId,
        `Asset Acquisition: ${input.name} (${input.category}) - Qty: ${qty}`,
        input.createdBy || 'Owner',
        now,
      ],
    },
    {
      sql: `INSERT INTO assets (
        id, business_id, name, category, purchase_date, purchase_price_paisa,
        current_value_paisa, quantity, account_id, financial_transaction_id,
        notes, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        assetId,
        businessId,
        input.name.trim(),
        input.category.trim(),
        assetDate,
        unitPricePaisa,
        currentValPaisa,
        qty,
        targetAccount.id,
        finTxId,
        input.notes?.trim() || null,
        input.idempotencyKey || null,
        now,
        now,
      ],
    },
  ]);

  const asset = (await db.queryFirst<AssetRow>('SELECT * FROM assets WHERE id = ?', [assetId]))!;
  const acc = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    targetAccount.id,
  ]))!;
  return { asset, account: acc };
}

export async function updateAssetValue(
  db: PlatformDatabase,
  businessId: string,
  assetId: string,
  currentValuePkr: number
): Promise<AssetRow> {
  const existing = await db.queryFirst<AssetRow>('SELECT * FROM assets WHERE business_id = ? AND id = ?', [
    businessId,
    assetId,
  ]);
  if (!existing) throw new HttpStatusError(`Asset ${assetId} not found`, 404);

  const valPaisa = pkrToPaisa(currentValuePkr);
  const now = new Date().toISOString();
  await db.execute('UPDATE assets SET current_value_paisa = ?, updated_at = ? WHERE business_id = ? AND id = ?', [
    valPaisa,
    now,
    businessId,
    assetId,
  ]);
  return (await db.queryFirst<AssetRow>('SELECT * FROM assets WHERE id = ?', [assetId]))!;
}

export async function getLiabilities(db: PlatformDatabase, businessId: string): Promise<LiabilityRow[]> {
  return db.queryAll<LiabilityRow>('SELECT * FROM liabilities WHERE business_id = ? ORDER BY start_date DESC, created_at DESC', [
    businessId,
  ]);
}

export async function createLiability(
  db: PlatformDatabase,
  businessId: string,
  input: {
    name: string;
    type: 'bank_loan' | 'personal_loan' | 'committee' | 'other';
    creditorName: string;
    amountPkr: number;
    startDate?: string;
    dueDate?: string;
    notes?: string;
    depositLoanIntoAccount?: boolean;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    createdBy?: string;
  }
) {
  await ensureBusinessExists(db, businessId);
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) throw new HttpStatusError('Liability amount must be positive', 400);

  const now = new Date().toISOString();
  const startDate = input.startDate || now.split('T')[0];
  const liabilityId = generateId('liab');

  let targetAccount: FinancialAccountRow | undefined;
  if (input.depositLoanIntoAccount) {
    targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
    const finTxId = generateId('ftx');
    const prevBal = targetAccount.current_balance_paisa;
    const newBal = prevBal + amountPaisa;
    await db.batch([
      {
        sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
        params: [newBal, now, targetAccount.id],
      },
      {
        sql: `INSERT INTO financial_transactions (
          id, business_id, account_id, type, amount_paisa,
          previous_balance_paisa, new_balance_paisa, category,
          reference_type, reference_id, description, created_by, created_at
        ) VALUES (?, ?, ?, 'money_in', ?, ?, ?, 'liability_borrowing', 'liability', ?, ?, ?, ?)`,
        params: [
          finTxId,
          businessId,
          targetAccount.id,
          amountPaisa,
          prevBal,
          newBal,
          liabilityId,
          `Loan / Borrowing received from ${input.creditorName} (${input.name})`,
          input.createdBy || 'Owner',
          now,
        ],
      },
    ]);
  }

  await db.execute(
    `INSERT INTO liabilities (
      id, business_id, name, type, creditor_name, amount_paisa,
      remaining_balance_paisa, start_date, due_date, notes,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      liabilityId,
      businessId,
      input.name.trim(),
      input.type,
      input.creditorName.trim(),
      amountPaisa,
      amountPaisa,
      startDate,
      input.dueDate || null,
      input.notes?.trim() || null,
      now,
      now,
    ]
  );

  const liability = (await db.queryFirst<LiabilityRow>('SELECT * FROM liabilities WHERE id = ?', [liabilityId]))!;
  const account = targetAccount
    ? (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [targetAccount.id])) ||
      undefined
    : undefined;
  return { liability, account };
}

export async function recordLiabilityPayment(
  db: PlatformDatabase,
  businessId: string,
  input: {
    liabilityId: string;
    amountPkr: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    paymentDate?: string;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
) {
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) throw new HttpStatusError('Repayment amount must be positive', 400);

  const liab = await db.queryFirst<LiabilityRow>('SELECT * FROM liabilities WHERE business_id = ? AND id = ?', [
    businessId,
    input.liabilityId,
  ]);
  if (!liab) throw new HttpStatusError(`Liability ${input.liabilityId} not found`, 404);
  if (amountPaisa > liab.remaining_balance_paisa) {
    throw new HttpStatusError(
      `Repayment amount Rs. ${input.amountPkr} exceeds remaining balance Rs. ${paisaToPkr(liab.remaining_balance_paisa)}`,
      400
    );
  }

  const targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
  const now = new Date().toISOString();
  const pmtDate = input.paymentDate || now.split('T')[0];
  const pmtId = generateId('lpmt');
  const finTxId = generateId('ftx');
  const prevBal = targetAccount.current_balance_paisa;
  const newBal = prevBal - amountPaisa;
  const updatedRemaining = liab.remaining_balance_paisa - amountPaisa;

  await db.batch([
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBal, now, targetAccount.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'money_out', ?, ?, ?, 'liability_repayment', 'liability', ?, ?, ?, ?)`,
      params: [
        finTxId,
        businessId,
        targetAccount.id,
        amountPaisa,
        prevBal,
        newBal,
        liab.id,
        `Loan Repayment to ${liab.creditor_name} for ${liab.name}`,
        input.createdBy || 'Owner',
        now,
      ],
    },
    {
      sql: 'UPDATE liabilities SET remaining_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [updatedRemaining, now, liab.id],
    },
    {
      sql: `INSERT INTO liability_payments (
        id, business_id, liability_id, amount_paisa, account_id,
        financial_transaction_id, payment_date, notes, idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        pmtId,
        businessId,
        liab.id,
        amountPaisa,
        targetAccount.id,
        finTxId,
        pmtDate,
        input.notes?.trim() || null,
        input.idempotencyKey || null,
        now,
      ],
    },
  ]);

  const liability = (await db.queryFirst<LiabilityRow>('SELECT * FROM liabilities WHERE id = ?', [liab.id]))!;
  const account = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    targetAccount.id,
  ]))!;
  const payment = (await db.queryFirst<LiabilityPaymentRow>('SELECT * FROM liability_payments WHERE id = ?', [pmtId]))!;
  return { liability, payment, account };
}

export async function getLiabilityPayments(
  db: PlatformDatabase,
  businessId: string,
  liabilityId?: string
): Promise<LiabilityPaymentRow[]> {
  if (liabilityId) {
    return db.queryAll<LiabilityPaymentRow>(
      'SELECT * FROM liability_payments WHERE business_id = ? AND liability_id = ? ORDER BY payment_date DESC, created_at DESC',
      [businessId, liabilityId]
    );
  }
  return db.queryAll<LiabilityPaymentRow>(
    'SELECT * FROM liability_payments WHERE business_id = ? ORDER BY payment_date DESC, created_at DESC',
    [businessId]
  );
}

// =============================================================================
// RETURNS (SALES & PURCHASES)
// =============================================================================

export async function recordSaleReturn(
  db: PlatformDatabase,
  businessId: string,
  input: {
    originalReferenceId?: string;
    customerId?: string;
    customerName?: string;
    productId: string;
    quantity: number;
    unitPricePkr: number;
    refundAmountPkr?: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    reason?: string;
    createdBy?: string;
  }
) {
  if (input.quantity <= 0) throw new HttpStatusError('Return quantity must be greater than zero', 400);
  const prod = await db.queryFirst<ProductRow>('SELECT * FROM products WHERE business_id = ? AND id = ?', [
    businessId,
    input.productId,
  ]);
  if (!prod) throw new HttpStatusError(`Product ${input.productId} not found`, 404);

  const unitPricePaisa = pkrToPaisa(input.unitPricePkr);
  const totalAmountPaisa = Math.round(unitPricePaisa * input.quantity);
  const refundAmountPaisa = input.refundAmountPkr ? pkrToPaisa(input.refundAmountPkr) : 0;
  const now = new Date().toISOString();
  const returnId = generateId('ret');
  const prevStock = prod.current_stock;
  const newStock = prevStock + input.quantity;

  await db.batch([
    {
      sql: 'UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ?',
      params: [newStock, now, prod.id],
    },
    {
      sql: `INSERT INTO stock_movements (
        id, business_id, product_id, movement_type, quantity_change,
        previous_stock, new_stock, unit_cost_paisa, reference_type, reference_id,
        notes, created_by, created_at
      ) VALUES (?, ?, ?, 'sale_return', ?, ?, ?, ?, 'manual', ?, ?, ?, ?)`,
      params: [
        generateId('smv'),
        businessId,
        prod.id,
        input.quantity,
        prevStock,
        newStock,
        prod.purchase_price_paisa || 0,
        returnId,
        input.reason?.trim() || 'Sale return from customer',
        input.createdBy || 'Owner',
        now,
      ],
    },
  ]);

  let finTxId: string | null = null;
  let targetAccount: FinancialAccountRow | undefined;
  let updatedCustomer: CustomerRow | undefined;

  if (refundAmountPaisa > 0) {
    targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
    finTxId = generateId('ftx');
    const prevBal = targetAccount.current_balance_paisa;
    const newBal = prevBal - refundAmountPaisa;
    await db.batch([
      {
        sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
        params: [newBal, now, targetAccount.id],
      },
      {
        sql: `INSERT INTO financial_transactions (
          id, business_id, account_id, type, amount_paisa,
          previous_balance_paisa, new_balance_paisa, category,
          reference_type, reference_id, description, created_by, created_at
        ) VALUES (?, ?, ?, 'money_out', ?, ?, ?, 'sale_return_refund', 'sale_return', ?, ?, ?, ?)`,
        params: [
          finTxId,
          businessId,
          targetAccount.id,
          refundAmountPaisa,
          prevBal,
          newBal,
          returnId,
          `Refund for returned items: ${prod.name} (Qty: ${input.quantity})`,
          input.createdBy || 'Owner',
          now,
        ],
      },
    ]);
  } else if (input.customerId) {
    const cust = await db.queryFirst<CustomerRow>('SELECT * FROM customers WHERE business_id = ? AND id = ?', [
      businessId,
      input.customerId,
    ]);
    if (cust) {
      const prevBal = cust.current_balance_paisa;
      const newBal = Math.max(0, prevBal - totalAmountPaisa);
      await db.batch([
        {
          sql: 'UPDATE customers SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
          params: [newBal, now, cust.id],
        },
        {
          sql: `INSERT INTO khata_transactions (
            id, business_id, party_type, party_id, party_name,
            type, amount_paisa, previous_balance_paisa, new_balance_paisa,
            reference_type, reference_id, notes, created_by, created_at
          ) VALUES (?, ?, 'customer', ?, ?, 'reversal_credit', ?, ?, ?, 'invoice', ?, ?, ?, ?)`,
          params: [
            generateId('kh'),
            businessId,
            cust.id,
            cust.name,
            totalAmountPaisa,
            prevBal,
            newBal,
            returnId,
            `Sale Return: ${prod.name} (${input.quantity} ${prod.unit})`,
            input.createdBy || 'Owner',
            now,
          ],
        },
      ]);
      updatedCustomer = (await db.queryFirst<CustomerRow>('SELECT * FROM customers WHERE id = ?', [cust.id]))!;
    }
  }

  await db.execute(
    `INSERT INTO returns (
      id, business_id, return_type, original_reference_id, party_type,
      party_id, party_name, product_id, product_name, quantity,
      unit_price_paisa, total_amount_paisa, refund_amount_paisa,
      account_id, financial_transaction_id, reason, created_at
    ) VALUES (?, ?, 'sale_return', ?, 'customer', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      returnId,
      businessId,
      input.originalReferenceId || null,
      input.customerId || null,
      input.customerName || 'Customer',
      prod.id,
      prod.name,
      input.quantity,
      unitPricePaisa,
      totalAmountPaisa,
      refundAmountPaisa,
      targetAccount?.id || null,
      finTxId,
      input.reason?.trim() || null,
      now,
    ]
  );

  const returnRecord = (await db.queryFirst<ReturnRow>('SELECT * FROM returns WHERE id = ?', [returnId]))!;
  const updatedProduct = (await db.queryFirst<ProductRow>('SELECT * FROM products WHERE id = ?', [prod.id]))!;
  const account = targetAccount
    ? (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [targetAccount.id])) ||
      undefined
    : undefined;
  return { returnRecord, updatedProduct, account, customer: updatedCustomer };
}

export async function recordPurchaseReturn(
  db: PlatformDatabase,
  businessId: string,
  input: {
    originalReferenceId?: string;
    supplierId?: string;
    supplierName?: string;
    productId: string;
    quantity: number;
    costPricePkr: number;
    refundAmountPkr?: number;
    paymentMethod?: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    accountId?: string;
    reason?: string;
    createdBy?: string;
  }
) {
  if (input.quantity <= 0) throw new HttpStatusError('Return quantity must be greater than zero', 400);
  const prod = await db.queryFirst<ProductRow>('SELECT * FROM products WHERE business_id = ? AND id = ?', [
    businessId,
    input.productId,
  ]);
  if (!prod) throw new HttpStatusError(`Product ${input.productId} not found`, 404);
  if (prod.current_stock < input.quantity) {
    throw new HttpStatusError(
      `Insufficient stock to return. Current stock is ${prod.current_stock}, requested return is ${input.quantity}`,
      400
    );
  }

  const costPricePaisa = pkrToPaisa(input.costPricePkr);
  const totalAmountPaisa = Math.round(costPricePaisa * input.quantity);
  const refundAmountPaisa = input.refundAmountPkr ? pkrToPaisa(input.refundAmountPkr) : 0;
  const now = new Date().toISOString();
  const returnId = generateId('ret');
  const prevStock = prod.current_stock;
  const newStock = prevStock - input.quantity;

  await db.batch([
    {
      sql: 'UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ?',
      params: [newStock, now, prod.id],
    },
    {
      sql: `INSERT INTO stock_movements (
        id, business_id, product_id, movement_type, quantity_change,
        previous_stock, new_stock, unit_cost_paisa, reference_type, reference_id,
        notes, created_by, created_at
      ) VALUES (?, ?, ?, 'purchase_return', ?, ?, ?, ?, 'manual', ?, ?, ?, ?)`,
      params: [
        generateId('smv'),
        businessId,
        prod.id,
        -input.quantity,
        prevStock,
        newStock,
        costPricePaisa,
        returnId,
        input.reason?.trim() || 'Purchase return to supplier',
        input.createdBy || 'Owner',
        now,
      ],
    },
  ]);

  let finTxId: string | null = null;
  let targetAccount: FinancialAccountRow | undefined;
  let updatedSupplier: SupplierRow | undefined;

  if (refundAmountPaisa > 0) {
    targetAccount = await resolveTargetFinancialAccount(db, businessId, input.accountId, input.paymentMethod);
    finTxId = generateId('ftx');
    const prevBal = targetAccount.current_balance_paisa;
    const newBal = prevBal + refundAmountPaisa;
    await db.batch([
      {
        sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
        params: [newBal, now, targetAccount.id],
      },
      {
        sql: `INSERT INTO financial_transactions (
          id, business_id, account_id, type, amount_paisa,
          previous_balance_paisa, new_balance_paisa, category,
          reference_type, reference_id, description, created_by, created_at
        ) VALUES (?, ?, ?, 'money_in', ?, ?, ?, 'purchase_return_refund', 'purchase_return', ?, ?, ?, ?)`,
        params: [
          finTxId,
          businessId,
          targetAccount.id,
          refundAmountPaisa,
          prevBal,
          newBal,
          returnId,
          `Refund received for purchase return: ${prod.name}`,
          input.createdBy || 'Owner',
          now,
        ],
      },
    ]);
  } else if (input.supplierId) {
    const supp = await db.queryFirst<SupplierRow>('SELECT * FROM suppliers WHERE business_id = ? AND id = ?', [
      businessId,
      input.supplierId,
    ]);
    if (supp) {
      const prevBal = supp.payable_balance_paisa;
      const newBal = Math.max(0, prevBal - totalAmountPaisa);
      await db.batch([
        {
          sql: 'UPDATE suppliers SET payable_balance_paisa = ?, updated_at = ? WHERE id = ?',
          params: [newBal, now, supp.id],
        },
        {
          sql: `INSERT INTO khata_transactions (
            id, business_id, party_type, party_id, party_name,
            type, amount_paisa, previous_balance_paisa, new_balance_paisa,
            reference_type, reference_id, notes, created_by, created_at
          ) VALUES (?, ?, 'supplier', ?, ?, 'payment_made', ?, ?, ?, 'purchase', ?, ?, ?, ?)`,
          params: [
            generateId('kh'),
            businessId,
            supp.id,
            supp.name,
            totalAmountPaisa,
            prevBal,
            newBal,
            returnId,
            `Purchase Return: ${prod.name} (${input.quantity} ${prod.unit})`,
            input.createdBy || 'Owner',
            now,
          ],
        },
      ]);
      updatedSupplier = (await db.queryFirst<SupplierRow>('SELECT * FROM suppliers WHERE id = ?', [supp.id]))!;
    }
  }

  await db.execute(
    `INSERT INTO returns (
      id, business_id, return_type, original_reference_id, party_type,
      party_id, party_name, product_id, product_name, quantity,
      unit_price_paisa, total_amount_paisa, refund_amount_paisa,
      account_id, financial_transaction_id, reason, created_at
    ) VALUES (?, ?, 'purchase_return', ?, 'supplier', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      returnId,
      businessId,
      input.originalReferenceId || null,
      input.supplierId || null,
      input.supplierName || 'Supplier',
      prod.id,
      prod.name,
      input.quantity,
      costPricePaisa,
      totalAmountPaisa,
      refundAmountPaisa,
      targetAccount?.id || null,
      finTxId,
      input.reason?.trim() || null,
      now,
    ]
  );

  const returnRecord = (await db.queryFirst<ReturnRow>('SELECT * FROM returns WHERE id = ?', [returnId]))!;
  const updatedProduct = (await db.queryFirst<ProductRow>('SELECT * FROM products WHERE id = ?', [prod.id]))!;
  const account = targetAccount
    ? (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [targetAccount.id])) ||
      undefined
    : undefined;
  return { returnRecord, updatedProduct, account, supplier: updatedSupplier };
}

export async function getReturns(db: PlatformDatabase, businessId: string, limit: number = 100): Promise<ReturnRow[]> {
  return db.queryAll<ReturnRow>('SELECT * FROM returns WHERE business_id = ? ORDER BY created_at DESC LIMIT ?', [
    businessId,
    limit,
  ]);
}

// =============================================================================
// SPECIALIZED BUSINESS TOOL PERSISTENCE
// =============================================================================

export async function getSpecializedToolEntries(
  db: PlatformDatabase,
  businessId: string,
  toolId?: string
): Promise<SpecializedToolEntryRow[]> {
  if (toolId) {
    return db.queryAll<SpecializedToolEntryRow>(
      'SELECT * FROM specialized_tool_entries WHERE business_id = ? AND tool_id = ? ORDER BY updated_at DESC',
      [businessId, toolId]
    );
  }
  return db.queryAll<SpecializedToolEntryRow>(
    'SELECT * FROM specialized_tool_entries WHERE business_id = ? ORDER BY updated_at DESC',
    [businessId]
  );
}

export async function saveSpecializedToolEntry(
  db: PlatformDatabase,
  businessId: string,
  input: { id?: string; toolId: string; referenceTitle?: string; entryData: unknown }
): Promise<SpecializedToolEntryRow> {
  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const id = input.id || generateId('ste');
  const jsonStr = JSON.stringify(input.entryData || {});

  await db.execute(
    `INSERT INTO specialized_tool_entries (
      id, business_id, tool_id, reference_title, entry_data_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      reference_title = excluded.reference_title,
      entry_data_json = excluded.entry_data_json,
      updated_at = excluded.updated_at`,
    [id, businessId, input.toolId.trim(), input.referenceTitle?.trim() || null, jsonStr, now, now]
  );

  return (await db.queryFirst<SpecializedToolEntryRow>('SELECT * FROM specialized_tool_entries WHERE id = ?', [id]))!;
}

export async function deleteSpecializedToolEntry(
  db: PlatformDatabase,
  businessId: string,
  id: string
): Promise<boolean> {
  const res = await db.execute('DELETE FROM specialized_tool_entries WHERE business_id = ? AND id = ?', [businessId, id]);
  return res.changes > 0;
}

export async function recordSpecializedWastage(
  db: PlatformDatabase,
  businessId: string,
  input: {
    toolId: string;
    productId?: string;
    productName: string;
    quantity: number;
    unit?: string;
    estimatedLossPkr?: number;
    reason?: string;
    notes?: string;
    createdBy?: string;
  }
): Promise<{ entry: SpecializedToolEntryRow; stockMovement?: StockMovementRow }> {
  let stockMovement: StockMovementRow | undefined;
  if (input.productId && input.quantity > 0) {
    const res = await adjustStock(
      db,
      businessId,
      input.productId,
      -Math.abs(input.quantity),
      'damage',
      `Wastage recorded via ${input.toolId}: ${input.reason || 'Expired/Damaged/Lost'}`,
      input.createdBy || 'Owner',
      'manual'
    );
    stockMovement = res.movement;
  }

  const entry = await saveSpecializedToolEntry(db, businessId, {
    toolId: input.toolId,
    referenceTitle: `${input.productName} (${input.quantity} ${input.unit || 'unit'}) - Rs. ${input.estimatedLossPkr || 0}`,
    entryData: {
      productId: input.productId,
      productName: input.productName,
      quantity: input.quantity,
      unit: input.unit || 'unit',
      estimatedLossPkr: input.estimatedLossPkr || 0,
      reason: input.reason,
      notes: input.notes,
      date: new Date().toISOString(),
    },
  });

  return { entry, stockMovement };
}
