import type { PlatformDatabase } from './contracts.ts';
import type {
  BusinessRow,
  CustomerRow,
  ExpenseRow,
  FinancialAccountRow,
  FinancialAccountType,
  FinancialTransactionRow,
  FinancialTransactionType,
  KhataTransactionRow,
  KhataTxType,
  ProductRow,
  ProductVariantRow,
  PurchaseItemRow,
  PurchaseRow,
  SaleItemRow,
  SaleRow,
  StaffRow,
  StockMovementRow,
  StockMovementType,
  SupplierRow,
} from '../server/db/types.ts';

/**
 * Web-Standard Async Business Repository (Part 1: Core Financial, Ledger, Inventory, Sales & Purchases)
 * Compatible with Cloudflare D1 (`PlatformDatabase`) and zero Node-only APIs.
 */

export class HttpStatusError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode: number = 400) {
    super(message);
    this.name = 'HttpStatusError';
    this.statusCode = statusCode;
  }
}

export function pkrToPaisa(pkr: number): number {
  return Math.round(Number(pkr) * 100);
}

export function paisaToPkr(paisa: number): number {
  return Number(paisa || 0) / 100;
}

let idSeq = 0;
export function generateId(prefix: string): string {
  idSeq = (idSeq + 1) % 1_000_000;
  return `${prefix}_${Date.now()}_${idSeq}_${Math.random().toString(36).slice(2, 6)}`;
}

export function isPositiveFinite(val: unknown): boolean {
  const n = Number(val);
  return Number.isFinite(n) && n > 0;
}

export function isNonNegativeFinite(val: unknown): boolean {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0;
}

export const DEFAULT_FINANCIAL_ACCOUNTS: Array<{ type: FinancialAccountType; name: string }> = [
  { type: 'cash', name: 'Cash in Hand (نقد کیش)' },
  { type: 'bank', name: 'Bank Account (بینک اکاؤنٹ)' },
  { type: 'easypaisa', name: 'Easypaisa (ایزی پیسہ)' },
  { type: 'jazzcash', name: 'JazzCash (جاز کیش)' },
];

// =============================================================================
// WEBCRYPTO INTEROPERABLE PIN HASHING (PBKDF2-SHA256)
// =============================================================================

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const len = Math.floor(clean.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function pbkdf2Sha256Derive(pin: string, saltBytes: Uint8Array): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes.buffer.slice(saltBytes.byteOffset, saltBytes.byteOffset + saltBytes.byteLength) as ArrayBuffer,
      iterations: 100_000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return new Uint8Array(bits);
}

export async function hashShopPinWebCrypto(pin: string): Promise<string> {
  const saltBytes = crypto.getRandomValues(new Uint8Array(16));
  const derived = await pbkdf2Sha256Derive(pin, saltBytes);
  return `pbkdf2_sha256$${bytesToHex(saltBytes)}$${bytesToHex(derived)}`;
}

export async function verifyShopPinWebCrypto(pin: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith('pbkdf2_sha256$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) return false;
    const [, saltHex, derivedHex] = parts;
    const derived = await pbkdf2Sha256Derive(pin, hexToBytes(saltHex));
    const stored = hexToBytes(derivedHex);
    return timingSafeEqualBytes(derived, stored);
  }
  // Legacy plaintext compatibility (upgraded transparently on verification)
  if (!storedHash.startsWith('scrypt$')) {
    return storedHash === pin;
  }
  return false;
}

export async function verifyOrSetShopPin(
  db: PlatformDatabase,
  businessId: string,
  pin: string,
  isSetting: boolean = false
): Promise<{ success: boolean; message: string; role: 'owner' }> {
  const trimmed = pin.trim();
  if (trimmed.length < 4 || trimmed.length > 16) {
    throw new HttpStatusError('Security PIN must be between 4 and 16 characters.', 400);
  }

  await ensureBusinessExists(db, businessId);
  const user = await db.queryFirst<{ id: string; password_hash: string | null }>(
    "SELECT id, password_hash FROM users WHERE business_id = ? AND role = 'owner' LIMIT 1",
    [businessId]
  );

  if (isSetting) {
    const hashed = await hashShopPinWebCrypto(trimmed);
    if (user) {
      await db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [hashed, user.id]);
    } else {
      await db.execute(
        `INSERT INTO users (id, business_id, username, full_name, role, password_hash, created_at)
         VALUES (?, ?, 'owner', 'Dukandaar', 'owner', ?, ?)`,
        [generateId('user'), businessId, hashed, new Date().toISOString()]
      );
    }
    return { success: true, message: 'Shop security PIN updated successfully.', role: 'owner' };
  }

  if (!user || !user.password_hash) {
    return { success: true, message: 'PIN verification successful (Default).', role: 'owner' };
  }

  const valid = await verifyShopPinWebCrypto(trimmed, user.password_hash);
  if (valid) {
    if (!String(user.password_hash).startsWith('pbkdf2_sha256$')) {
      const upgraded = await hashShopPinWebCrypto(trimmed);
      await db.execute('UPDATE users SET password_hash = ? WHERE id = ?', [upgraded, user.id]);
    }
    return { success: true, message: 'PIN verification verified.', role: 'owner' };
  }

  throw new HttpStatusError('Ghalat PIN! Baraye meherbani sahi 4-digit PIN darj karein.', 401);
}

// =============================================================================
// BUSINESS & CENTRAL FINANCIAL ACCOUNTS
// =============================================================================

export async function ensureBusinessExists(
  db: PlatformDatabase,
  businessId: string,
  profile?: {
    name?: string;
    businessType?: string;
    ownerName?: string;
    phone?: string;
    email?: string;
    address?: string;
    country?: string;
    currency?: string;
    preferredLanguage?: string;
    themeColor?: string;
  }
): Promise<BusinessRow> {
  const existing = await db.queryFirst<BusinessRow>('SELECT * FROM businesses WHERE id = ?', [businessId]);
  if (existing) {
    await ensureDefaultFinancialAccountsOnly(db, businessId);
    return existing;
  }

  const now = new Date().toISOString();
  const trialEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

  await db.batch([
    {
      sql: `INSERT OR IGNORE INTO businesses (
        id, name, business_type, owner_name, phone, email, address,
        country, currency, preferred_language, logo_url, tagline,
        theme_color, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
      params: [
        businessId,
        profile?.name || 'Meri Dukaan',
        profile?.businessType || 'kiryana',
        profile?.ownerName || 'Dukandaar',
        profile?.phone || '03001234567',
        profile?.email || null,
        profile?.address || null,
        profile?.country || 'Pakistan',
        profile?.currency || 'PKR',
        profile?.preferredLanguage || 'ur',
        profile?.themeColor || '#0a5e54',
        now,
        now,
      ],
    },
    {
      sql: `INSERT OR IGNORE INTO users (id, business_id, username, full_name, phone, role, permissions, is_active, created_at)
            VALUES (?, ?, 'owner', ?, ?, 'owner', '["all"]', 1, ?)`,
      params: [
        `usr_${businessId}_owner`,
        businessId,
        profile?.ownerName || 'Dukandaar',
        profile?.phone || '03001234567',
        now,
      ],
    },
    {
      sql: `INSERT OR IGNORE INTO subscriptions (id, business_id, status, plan, price_pkr, trial_end_date, created_at, updated_at)
            VALUES (?, ?, 'trial', 'monthly_700', 700, ?, ?, ?)`,
      params: [`sub_${businessId}`, businessId, trialEnd, now, now],
    },
  ]);

  await ensureDefaultFinancialAccountsOnly(db, businessId);
  const created = await db.queryFirst<BusinessRow>('SELECT * FROM businesses WHERE id = ?', [businessId]);
  if (!created) {
    throw new HttpStatusError(`Failed to initialize business ${businessId}`, 500);
  }
  return created;
}

async function ensureDefaultFinancialAccountsOnly(db: PlatformDatabase, businessId: string): Promise<void> {
  const existing = await db.queryAll<{ type: string }>(
    'SELECT type FROM financial_accounts WHERE business_id = ? AND is_active = 1',
    [businessId]
  );
  const existingTypes = new Set(existing.map((e) => e.type));
  const missing = DEFAULT_FINANCIAL_ACCOUNTS.filter((acc) => !existingTypes.has(acc.type));
  if (missing.length === 0) return;

  const now = new Date().toISOString();
  await db.batch(
    missing.map((acc) => ({
      sql: `INSERT OR IGNORE INTO financial_accounts (
        id, business_id, name, type, account_number, bank_name,
        opening_balance_paisa, current_balance_paisa, is_active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, NULL, NULL, 0, 0, 1, ?, ?)`,
      params: [`acc_${businessId}_${acc.type}`, businessId, acc.name, acc.type, now, now],
    }))
  );
}

export async function getFinancialAccounts(db: PlatformDatabase, businessId: string): Promise<FinancialAccountRow[]> {
  await ensureBusinessExists(db, businessId);
  return db.queryAll<FinancialAccountRow>(
    'SELECT * FROM financial_accounts WHERE business_id = ? AND is_active = 1 ORDER BY type ASC',
    [businessId]
  );
}

export async function resolveTargetFinancialAccount(
  db: PlatformDatabase,
  businessId: string,
  accountId?: string,
  paymentMethod?: string
): Promise<FinancialAccountRow> {
  await ensureBusinessExists(db, businessId);

  if (accountId) {
    const byId = await db.queryFirst<FinancialAccountRow>(
      'SELECT * FROM financial_accounts WHERE business_id = ? AND id = ?',
      [businessId, accountId]
    );
    if (byId) return byId;
  }

  let accType: FinancialAccountType = 'cash';
  const method = (paymentMethod || 'cash').toLowerCase();
  if (method === 'bank' || method.includes('bank')) accType = 'bank';
  else if (method === 'easypaisa' || method.includes('easy')) accType = 'easypaisa';
  else if (method === 'jazzcash' || method.includes('jazz')) accType = 'jazzcash';

  const byType = await db.queryFirst<FinancialAccountRow>(
    'SELECT * FROM financial_accounts WHERE business_id = ? AND type = ?',
    [businessId, accType]
  );
  if (!byType) {
    throw new HttpStatusError(`Financial account of type ${accType} not found for business ${businessId}`, 404);
  }
  return byType;
}

export async function getFinancialTransactions(
  db: PlatformDatabase,
  businessId: string,
  accountId?: string,
  limit: number = 200
): Promise<FinancialTransactionRow[]> {
  if (accountId) {
    return db.queryAll<FinancialTransactionRow>(
      'SELECT * FROM financial_transactions WHERE business_id = ? AND account_id = ? ORDER BY created_at DESC LIMIT ?',
      [businessId, accountId, limit]
    );
  }
  return db.queryAll<FinancialTransactionRow>(
    'SELECT * FROM financial_transactions WHERE business_id = ? ORDER BY created_at DESC LIMIT ?',
    [businessId, limit]
  );
}

export async function recordFinancialTransaction(
  db: PlatformDatabase,
  businessId: string,
  data: {
    accountId?: string;
    accountType?: FinancialAccountType;
    type: FinancialTransactionType;
    amountPkr: number;
    category: string;
    referenceType?: string;
    referenceId?: string;
    description?: string;
    createdBy?: string;
  }
): Promise<{ transaction: FinancialTransactionRow; account: FinancialAccountRow }> {
  const amountPaisa = pkrToPaisa(data.amountPkr);
  if (amountPaisa <= 0) {
    throw new HttpStatusError('Financial transaction amount must be greater than zero', 400);
  }

  const account = await resolveTargetFinancialAccount(db, businessId, data.accountId, data.accountType);
  const previousBalPaisa = account.current_balance_paisa;
  const isMoneyIn = data.type === 'money_in' || data.type === 'transfer_in';
  const newBalPaisa = previousBalPaisa + (isMoneyIn ? amountPaisa : -amountPaisa);
  const now = new Date().toISOString();
  const txId = generateId('ftx');

  await db.batch([
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [newBalPaisa, now, account.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        txId,
        businessId,
        account.id,
        data.type,
        amountPaisa,
        previousBalPaisa,
        newBalPaisa,
        data.category,
        data.referenceType || null,
        data.referenceId || null,
        data.description?.trim() || null,
        data.createdBy || 'Owner',
        now,
      ],
    },
  ]);

  const updatedAccount = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    account.id,
  ]))!;
  const transaction = (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
    txId,
  ]))!;

  return { transaction, account: updatedAccount };
}

export async function transferBetweenAccounts(
  db: PlatformDatabase,
  businessId: string,
  input: {
    fromAccountType?: string;
    fromAccountId?: string;
    toAccountType?: string;
    toAccountId?: string;
    amountPkr: number;
    description?: string;
    createdBy?: string;
  }
): Promise<{
  fromAccount: FinancialAccountRow;
  toAccount: FinancialAccountRow;
  fromTx: FinancialTransactionRow;
  toTx: FinancialTransactionRow;
}> {
  const amountPaisa = pkrToPaisa(input.amountPkr);
  if (amountPaisa <= 0) {
    throw new HttpStatusError('Transfer amount must be positive', 400);
  }

  const fromAcc = await resolveTargetFinancialAccount(db, businessId, input.fromAccountId, input.fromAccountType);
  const toAcc = await resolveTargetFinancialAccount(db, businessId, input.toAccountId, input.toAccountType);
  if (fromAcc.id === toAcc.id) {
    throw new HttpStatusError('Source and destination accounts must be distinct', 400);
  }

  const now = new Date().toISOString();
  const transferId = generateId('trf');
  const fromTxId = generateId('ftx');
  const toTxId = generateId('ftx');

  const fromPrevBal = fromAcc.current_balance_paisa;
  const fromNewBal = fromPrevBal - amountPaisa;
  const toPrevBal = toAcc.current_balance_paisa;
  const toNewBal = toPrevBal + amountPaisa;
  const desc = input.description?.trim() || `Transfer from ${fromAcc.name} to ${toAcc.name}`;
  const creator = input.createdBy || 'Owner';

  await db.batch([
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [fromNewBal, now, fromAcc.id],
    },
    {
      sql: 'UPDATE financial_accounts SET current_balance_paisa = ?, updated_at = ? WHERE id = ?',
      params: [toNewBal, now, toAcc.id],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'transfer_out', ?, ?, ?, 'transfer', 'account_transfer', ?, ?, ?, ?)`,
      params: [fromTxId, businessId, fromAcc.id, amountPaisa, fromPrevBal, fromNewBal, transferId, desc, creator, now],
    },
    {
      sql: `INSERT INTO financial_transactions (
        id, business_id, account_id, type, amount_paisa,
        previous_balance_paisa, new_balance_paisa, category,
        reference_type, reference_id, description, created_by, created_at
      ) VALUES (?, ?, ?, 'transfer_in', ?, ?, ?, 'transfer', 'account_transfer', ?, ?, ?, ?)`,
      params: [toTxId, businessId, toAcc.id, amountPaisa, toPrevBal, toNewBal, transferId, desc, creator, now],
    },
  ]);

  const updatedFromAcc = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    fromAcc.id,
  ]))!;
  const updatedToAcc = (await db.queryFirst<FinancialAccountRow>('SELECT * FROM financial_accounts WHERE id = ?', [
    toAcc.id,
  ]))!;
  const fromTx = (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
    fromTxId,
  ]))!;
  const toTx = (await db.queryFirst<FinancialTransactionRow>('SELECT * FROM financial_transactions WHERE id = ?', [
    toTxId,
  ]))!;

  return { fromAccount: updatedFromAcc, toAccount: updatedToAcc, fromTx, toTx };
}

// =============================================================================
// KHATA & PARTY PAYMENTS
// =============================================================================

export async function createCustomer(
  db: PlatformDatabase,
  businessId: string,
  data: {
    name: string;
    phone?: string | null;
    address?: string;
    openingBalancePkr?: number;
    creditLimitPkr?: number;
    notes?: string;
  }
): Promise<CustomerRow> {
  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const customerId = generateId('cust');
  const openingBalancePaisa = pkrToPaisa(data.openingBalancePkr || 0);

  const stmts = [
    {
      sql: `INSERT INTO customers (
        id, business_id, name, phone, address,
        opening_balance_paisa, current_balance_paisa, credit_limit_paisa,
        is_active, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      params: [
        customerId,
        businessId,
        data.name.trim(),
        (data.phone || '').trim(),
        data.address?.trim() || null,
        openingBalancePaisa,
        openingBalancePaisa,
        pkrToPaisa(data.creditLimitPkr || 0),
        data.notes?.trim() || null,
        now,
        now,
      ],
    },
    {
      sql: `INSERT INTO audit_logs (id, business_id, user_id, action, entity_type, entity_id, details, created_at)
            VALUES (?, ?, 'Owner', 'CREATE_CUSTOMER', 'customer', ?, ?, ?)`,
      params: [generateId('aud'), businessId, customerId, `Created customer ${data.name}`, now],
    },
  ];

  if (openingBalancePaisa !== 0) {
    stmts.push({
      sql: `INSERT INTO khata_transactions (
        id, business_id, party_type, party_id, party_name,
        type, amount_paisa, previous_balance_paisa, new_balance_paisa,
        reference_type, reference_id, notes, idempotency_key,
        created_by, created_at, is_voided
      ) VALUES (?, ?, 'customer', ?, ?, ?, ?, 0, ?, 'opening_balance', NULL, 'Initial Opening Balance', ?, 'System', ?, 0)`,
      params: [
        generateId('kh'),
        businessId,
        customerId,
        data.name.trim(),
        openingBalancePaisa > 0 ? 'credit_given' : 'payment_received',
        Math.abs(openingBalancePaisa),
        openingBalancePaisa,
        `open_bal_${customerId}`,
        now,
      ],
    });
  }

  await db.batch(stmts);
  return (await db.queryFirst<CustomerRow>('SELECT * FROM customers WHERE id = ?', [customerId]))!;
}

export async function recordKhataTransaction(
  db: PlatformDatabase,
  businessId: string,
  data: {
    partyType: 'customer' | 'supplier';
    partyId: string;
    partyName: string;
    type: KhataTxType;
    amountPkr: number;
    referenceType?: 'invoice' | 'purchase' | 'manual' | 'void_reversal' | 'opening_balance';
    referenceId?: string;
    notes?: string;
    idempotencyKey?: string;
    createdBy?: string;
  }
): Promise<KhataTransactionRow> {
  const amountPaisa = pkrToPaisa(data.amountPkr);
  if (amountPaisa <= 0) {
    throw new HttpStatusError('Khata transaction amount must be greater than zero', 400);
  }

  if (data.idempotencyKey) {
    const existing = await db.queryFirst<KhataTransactionRow>(
      'SELECT * FROM khata_transactions WHERE business_id = ? AND idempotency_key = ?',
      [businessId, data.idempotencyKey]
    );
    if (existing) return existing;
  }

  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const txId = generateId('kh');

  let previousBalPaisa = 0;
  let newBalPaisa = 0;
  let partyUpdateSql = '';

  if (data.partyType === 'customer') {
    const cust = await db.queryFirst<CustomerRow>(
      'SELECT * FROM customers WHERE business_id = ? AND id = ?',
      [businessId, data.partyId]
    );
    if (!cust) {
      throw new HttpStatusError(`Customer ${data.partyId} not found in business ${businessId}`, 404);
    }
    previousBalPaisa = cust.current_balance_paisa;
    const delta = data.type === 'credit_given' || data.type === 'reversal_payment' ? amountPaisa : -amountPaisa;
    newBalPaisa = previousBalPaisa + delta;
    partyUpdateSql = 'UPDATE customers SET current_balance_paisa = ?, updated_at = ? WHERE id = ?';
  } else {
    const supp = await db.queryFirst<SupplierRow>(
      'SELECT * FROM suppliers WHERE business_id = ? AND id = ?',
      [businessId, data.partyId]
    );
    if (!supp) {
      throw new HttpStatusError(`Supplier ${data.partyId} not found in business ${businessId}`, 404);
    }
    previousBalPaisa = supp.payable_balance_paisa;
    const delta = data.type === 'purchase_credit' || data.type === 'reversal_payment' ? amountPaisa : -amountPaisa;
    newBalPaisa = previousBalPaisa + delta;
    partyUpdateSql = 'UPDATE suppliers SET payable_balance_paisa = ?, updated_at = ? WHERE id = ?';
  }

  await db.batch([
    {
      sql: partyUpdateSql,
      params: [newBalPaisa, now, data.partyId],
    },
    {
      sql: `INSERT INTO khata_transactions (
        id, business_id, party_type, party_id, party_name,
        type, amount_paisa, previous_balance_paisa, new_balance_paisa,
        reference_type, reference_id, notes, idempotency_key,
        created_by, created_at, is_voided
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      params: [
        txId,
        businessId,
        data.partyType,
        data.partyId,
        data.partyName.trim(),
        data.type,
        amountPaisa,
        previousBalPaisa,
        newBalPaisa,
        data.referenceType || 'manual',
        data.referenceId || null,
        data.notes?.trim() || null,
        data.idempotencyKey || null,
        data.createdBy || 'Owner',
        now,
      ],
    },
    {
      sql: `INSERT INTO audit_logs (id, business_id, user_id, action, entity_type, entity_id, details, created_at)
            VALUES (?, ?, ?, 'RECORD_KHATA_TX', 'khata_transaction', ?, ?, ?)`,
      params: [
        generateId('aud'),
        businessId,
        data.createdBy || 'Owner',
        txId,
        `${data.partyType.toUpperCase()} ${data.partyName}: ${data.type} Rs. ${data.amountPkr}`,
        now,
      ],
    },
  ]);

  return (await db.queryFirst<KhataTransactionRow>('SELECT * FROM khata_transactions WHERE id = ?', [txId]))!;
}

export async function recordCustomerPaymentWithAccount(
  db: PlatformDatabase,
  businessId: string,
  data: {
    customerId: string;
    customerName: string;
    amountPkr: number;
    paymentMethod: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    notes?: string;
    createdBy?: string;
  }
) {
  const khataTx = await recordKhataTransaction(db, businessId, {
    partyType: 'customer',
    partyId: data.customerId,
    partyName: data.customerName,
    type: 'payment_received',
    amountPkr: data.amountPkr,
    referenceType: 'manual',
    notes: data.notes || `Wasooli via ${data.paymentMethod.toUpperCase()}`,
    createdBy: data.createdBy || 'Owner',
  });

  const finResult = await recordFinancialTransaction(db, businessId, {
    accountType: data.paymentMethod,
    type: 'money_in',
    amountPkr: data.amountPkr,
    category: 'customer_payment',
    referenceType: 'khata',
    referenceId: khataTx.id,
    description: `Customer payment received from ${data.customerName} via ${data.paymentMethod.toUpperCase()}`,
    createdBy: data.createdBy || 'Owner',
  });

  const updatedCustomer = (await db.queryFirst<CustomerRow>('SELECT * FROM customers WHERE id = ?', [
    data.customerId,
  ]))!;

  return {
    khataTx,
    financialTx: finResult.transaction,
    updatedCustomer,
    updatedAccount: finResult.account,
  };
}

export async function recordSupplierPaymentWithAccount(
  db: PlatformDatabase,
  businessId: string,
  data: {
    supplierId: string;
    supplierName: string;
    amountPkr: number;
    paymentMethod: 'cash' | 'bank' | 'easypaisa' | 'jazzcash';
    notes?: string;
    createdBy?: string;
  }
) {
  const khataTx = await recordKhataTransaction(db, businessId, {
    partyType: 'supplier',
    partyId: data.supplierId,
    partyName: data.supplierName,
    type: 'payment_made',
    amountPkr: data.amountPkr,
    referenceType: 'manual',
    notes: data.notes || `Adaigi via ${data.paymentMethod.toUpperCase()}`,
    createdBy: data.createdBy || 'Owner',
  });

  const finResult = await recordFinancialTransaction(db, businessId, {
    accountType: data.paymentMethod,
    type: 'money_out',
    amountPkr: data.amountPkr,
    category: 'supplier_payment',
    referenceType: 'khata',
    referenceId: khataTx.id,
    description: `Supplier payment to ${data.supplierName} via ${data.paymentMethod.toUpperCase()}`,
    createdBy: data.createdBy || 'Owner',
  });

  const updatedSupplier = (await db.queryFirst<SupplierRow>('SELECT * FROM suppliers WHERE id = ?', [
    data.supplierId,
  ]))!;

  return {
    khataTx,
    financialTx: finResult.transaction,
    updatedSupplier,
    updatedAccount: finResult.account,
  };
}

// =============================================================================
// MULTI-UNIT, PRODUCTS, STOCK MOVEMENTS & VARIANTS
// =============================================================================

export function calculateBaseQuantity(
  product: { unit: string; conversion_factor?: number; secondary_unit?: string | null },
  itemUnit?: string,
  itemQuantity: number = 1
): number {
  if (!itemUnit || !product) return itemQuantity;
  const prodUnit = (product.unit || 'unit').toLowerCase().trim();
  const inputUnit = itemUnit.toLowerCase().trim();
  if (inputUnit === prodUnit) return itemQuantity;

  const factor = Number(product.conversion_factor) || 1;
  const secUnit = (product.secondary_unit || '').toLowerCase().trim();

  if (secUnit && inputUnit === secUnit && factor > 1) {
    return itemQuantity * factor;
  }
  if (inputUnit === 'carton' || inputUnit === 'box' || inputUnit === 'dabba' || inputUnit === 'peti') {
    return itemQuantity * (factor > 1 ? factor : 12);
  }
  if (inputUnit === 'dozen' || inputUnit === 'darjan') {
    return itemQuantity * 12;
  }
  if (inputUnit === 'bag' || inputUnit === 'bori' || inputUnit === 'sack') {
    return itemQuantity * (factor > 1 ? factor : 50);
  }
  if (inputUnit === 'mann' || inputUnit === 'mon' || inputUnit === 'maund') {
    return itemQuantity * 40;
  }
  return itemQuantity;
}

export async function createProduct(
  db: PlatformDatabase,
  businessId: string,
  data: {
    id?: string;
    name: string;
    sku?: string;
    barcode?: string;
    categoryName?: string;
    purchasePricePkr: number;
    sellingPricePkr: number;
    wholesalePricePkr?: number;
    initialStock?: number;
    lowStockThreshold?: number;
    unit?: string;
    secondaryUnit?: string;
    conversionFactor?: number;
    variantsJson?: string;
    notes?: string;
    imageUrl?: string;
    createdBy?: string;
  }
): Promise<ProductRow> {
  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const productId = data.id || generateId('prod');
  const sku = data.sku?.trim() || `SKU-${Date.now().toString().slice(-6)}-${Math.random().toString(36).slice(2, 5)}`;
  const initialStock = Number(data.initialStock) || 0;
  const purchasePricePaisa = pkrToPaisa(data.purchasePricePkr || 0);
  const sellingPricePaisa = pkrToPaisa(data.sellingPricePkr || 0);
  const wholesalePricePaisa = pkrToPaisa(data.wholesalePricePkr || 0);
  const catName = data.categoryName?.trim() || 'General';

  const stmts = [
    {
      sql: `INSERT OR IGNORE INTO categories (id, business_id, name, slug, created_at)
            VALUES (?, ?, ?, ?, ?)`,
      params: [generateId('cat'), businessId, catName, catName.toLowerCase().replace(/\s+/g, '-'), now],
    },
    {
      sql: `INSERT INTO products (
        id, business_id, category_name, name, sku, barcode,
        purchase_price_paisa, selling_price_paisa, wholesale_price_paisa, current_stock,
        low_stock_threshold, unit, secondary_unit, conversion_factor, variants_json,
        image_url, notes, is_active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      params: [
        productId,
        businessId,
        catName,
        data.name.trim(),
        sku,
        data.barcode?.trim() || null,
        purchasePricePaisa,
        sellingPricePaisa,
        wholesalePricePaisa,
        initialStock,
        data.lowStockThreshold || 5,
        data.unit?.trim() || 'unit',
        data.secondaryUnit?.trim() || null,
        Number(data.conversionFactor) || 1,
        data.variantsJson?.trim() || null,
        data.imageUrl || null,
        data.notes?.trim() || null,
        now,
        now,
      ],
    },
  ];

  if (initialStock > 0) {
    stmts.push({
      sql: `INSERT INTO stock_movements (
        id, business_id, product_id, movement_type, quantity_change,
        previous_stock, new_stock, unit_cost_paisa, reference_type,
        reference_id, notes, created_by, created_at
      ) VALUES (?, ?, ?, 'opening', ?, 0, ?, ?, 'initial', NULL, 'Initial stock entry', ?, ?)`,
      params: [generateId('sm'), businessId, productId, initialStock, initialStock, purchasePricePaisa, data.createdBy || 'Owner', now],
    });
  }

  await db.batch(stmts);
  return (await db.queryFirst<ProductRow>('SELECT * FROM products WHERE id = ?', [productId]))!;
}

export async function adjustStock(
  db: PlatformDatabase,
  businessId: string,
  productId: string,
  delta: number,
  movementType: StockMovementType,
  reason: string,
  createdBy: string = 'Owner',
  referenceType: 'invoice' | 'purchase' | 'manual' | 'void' | 'initial' = 'manual',
  referenceId: string | null = null
): Promise<{ product: ProductRow; movement: StockMovementRow }> {
  const product = await db.queryFirst<ProductRow>('SELECT * FROM products WHERE business_id = ? AND id = ?', [
    businessId,
    productId,
  ]);
  if (!product) {
    throw new HttpStatusError(`Product ${productId} not found in business ${businessId}`, 404);
  }

  const prevStock = product.current_stock;
  const newStock = Math.max(0, prevStock + delta);
  const now = new Date().toISOString();
  const movementId = generateId('sm');

  await db.batch([
    {
      sql: `INSERT INTO stock_movements (
        id, business_id, product_id, movement_type, quantity_change,
        previous_stock, new_stock, unit_cost_paisa, reference_type,
        reference_id, notes, created_by, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        movementId,
        businessId,
        productId,
        movementType,
        delta,
        prevStock,
        newStock,
        product.purchase_price_paisa,
        referenceType,
        referenceId,
        reason,
        createdBy,
        now,
      ],
    },
    {
      sql: 'UPDATE products SET current_stock = ?, updated_at = ? WHERE id = ?',
      params: [newStock, now, productId],
    },
  ]);

  const updatedProduct = (await db.queryFirst<ProductRow>('SELECT * FROM products WHERE id = ?', [productId]))!;
  const movement = (await db.queryFirst<StockMovementRow>('SELECT * FROM stock_movements WHERE id = ?', [movementId]))!;
  return { product: updatedProduct, movement };
}

export async function getProductVariants(
  db: PlatformDatabase,
  businessId: string,
  productId: string
): Promise<ProductVariantRow[]> {
  return db.queryAll<ProductVariantRow>(
    'SELECT * FROM product_variants WHERE business_id = ? AND product_id = ? ORDER BY name ASC',
    [businessId, productId]
  );
}

export async function createProductVariant(
  db: PlatformDatabase,
  businessId: string,
  data: {
    productId: string;
    name: string;
    sku?: string;
    purchasePricePkr?: number;
    sellingPricePkr?: number;
    initialStock?: number;
  }
): Promise<ProductVariantRow> {
  const prod = await db.queryFirst<{ id: string }>('SELECT id FROM products WHERE business_id = ? AND id = ?', [
    businessId,
    data.productId,
  ]);
  if (!prod) {
    throw new HttpStatusError(`Product ${data.productId} not found`, 404);
  }

  const id = generateId('var');
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO product_variants (
      id, business_id, product_id, name, sku, purchase_price_paisa,
      selling_price_paisa, current_stock, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      businessId,
      data.productId,
      data.name.trim(),
      data.sku?.trim() || null,
      pkrToPaisa(data.purchasePricePkr || 0),
      pkrToPaisa(data.sellingPricePkr || 0),
      Number(data.initialStock) || 0,
      now,
      now,
    ]
  );

  return (await db.queryFirst<ProductVariantRow>('SELECT * FROM product_variants WHERE id = ?', [id]))!;
}

// =============================================================================
// SALES, PURCHASES & EXPENSES
// =============================================================================

export async function getSales(db: PlatformDatabase, businessId: string, limit: number = 100): Promise<SaleRow[]> {
  return db.queryAll<SaleRow>('SELECT * FROM sales WHERE business_id = ? ORDER BY created_at DESC LIMIT ?', [
    businessId,
    limit,
  ]);
}

export async function createSale(
  db: PlatformDatabase,
  businessId: string,
  input: {
    invoiceNumber?: string;
    customerId?: string;
    customerName?: string;
    customerPhone?: string;
    salesmanId?: string;
    salesmanName?: string;
    salesmanCommissionPkr?: number;
    collectedBySalesman?: boolean;
    items: Array<{
      productId?: string;
      productName?: string;
      quantity: number;
      unitPricePkr: number;
      purchasePricePkr?: number;
      unit?: string;
      variantId?: string;
      variantName?: string;
    }>;
    discountPkr?: number;
    taxPkr?: number;
    paidAmountPkr?: number;
    paymentMethod?: 'cash' | 'jazzcash' | 'easypaisa' | 'bank' | 'credit';
    notes?: string;
    createdBy?: string;
    idempotencyKey?: string;
  }
): Promise<{ sale: SaleRow; items: SaleItemRow[] }> {
  if (!input.items || input.items.length === 0) {
    throw new HttpStatusError('Sale must contain at least one item', 400);
  }

  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const saleId = generateId('inv');

  let invoiceNo = input.invoiceNumber?.trim();
  if (!invoiceNo) {
    const countRow = await db.queryFirst<{ cnt: number }>('SELECT COUNT(*) as cnt FROM sales WHERE business_id = ?', [
      businessId,
    ]);
    invoiceNo = `INV-${1000 + Number(countRow?.cnt || 0) + 1}`;
  }

  // Resolve or auto-create customer
  const cleanCustomerName = (input.customerName || 'Walk-in Customer').trim() || 'Walk-in Customer';
  const rawCustomerId = input.customerId?.trim();
  const isWalkIn = !rawCustomerId || rawCustomerId === 'walk-in' || rawCustomerId === 'walkin';
  let finalCustomerId: string | null = null;

  if (!isWalkIn && rawCustomerId) {
    const existingCust = await db.queryFirst<{ id: string }>(
      'SELECT id FROM customers WHERE business_id = ? AND id = ?',
      [businessId, rawCustomerId]
    );
    if (existingCust) {
      finalCustomerId = existingCust.id;
    } else {
      const byName = await db.queryFirst<{ id: string }>(
        'SELECT id FROM customers WHERE business_id = ? AND name = ?',
        [businessId, cleanCustomerName]
      );
      if (byName) {
        finalCustomerId = byName.id;
      } else {
        const idTaken = await db.queryFirst<{ id: string }>('SELECT id FROM customers WHERE id = ?', [rawCustomerId]);
        const newCustId = idTaken ? generateId('cust') : rawCustomerId;
        await db.execute(
          `INSERT INTO customers (
            id, business_id, name, phone, address,
            opening_balance_paisa, current_balance_paisa, credit_limit_paisa,
            is_active, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, NULL, 0, 0, 0, 1, 'Auto-synced from POS sale', ?, ?)`,
          [newCustId, businessId, cleanCustomerName, input.customerPhone?.trim() || '', now, now]
        );
        finalCustomerId = newCustId;
      }
    }
  }

  // Salesman lookup
  let salesmanName = input.salesmanName?.trim() || null;
  let salesmanStaff: StaffRow | null = null;
  let finalSalesmanId: string | null = null;
  if (input.salesmanId) {
    salesmanStaff = await db.queryFirst<StaffRow>('SELECT * FROM staff WHERE business_id = ? AND id = ?', [
      businessId,
      input.salesmanId,
    ]);
    if (salesmanStaff) {
      finalSalesmanId = salesmanStaff.id;
      if (!salesmanName) salesmanName = salesmanStaff.name;
    }
  }

  let subtotalPaisa = 0;
  const preparedItems: Array<{
    id: string;
    productId: string;
    productName: string;
    quantity: number;
    unitPricePaisa: number;
    purchasePricePaisa: number;
    totalPaisa: number;
    unit: string;
    variantId?: string;
    variantName?: string;
  }> = [];

  for (let idx = 0; idx < input.items.length; idx++) {
    const item = input.items[idx];
    let pName = item.productName?.trim();
    let resolvedProductId = item.productId?.trim() || '';

    let dbProd = resolvedProductId
      ? await db.queryFirst<{ id: string; name: string; purchase_price_paisa: number; unit: string }>(
          'SELECT id, name, purchase_price_paisa, unit FROM products WHERE business_id = ? AND id = ?',
          [businessId, resolvedProductId]
        )
      : null;

    if (!dbProd && pName) {
      dbProd = await db.queryFirst<{ id: string; name: string; purchase_price_paisa: number; unit: string }>(
        'SELECT id, name, purchase_price_paisa, unit FROM products WHERE business_id = ? AND name = ?',
        [businessId, pName]
      );
      if (dbProd) resolvedProductId = dbProd.id;
    }

    if (!dbProd) {
      const safeName = pName || 'Product';
      const safeUnit = item.unit?.trim() || 'unit';
      const safePurchasePaisa = Math.max(0, pkrToPaisa(item.purchasePricePkr ?? 0));
      const safeSellingPaisa = Math.max(0, pkrToPaisa(item.unitPricePkr ?? 0));
      const idTaken = resolvedProductId
        ? await db.queryFirst<{ id: string }>('SELECT id FROM products WHERE id = ?', [resolvedProductId])
        : null;
      if (!resolvedProductId || idTaken) {
        resolvedProductId = generateId('prod');
      }
      const sku = `SKU-${Date.now().toString().slice(-6)}-${idx}-${Math.random().toString(36).slice(2, 5)}`;
      await db.execute(
        `INSERT INTO products (
          id, business_id, category_name, name, sku, barcode,
          purchase_price_paisa, selling_price_paisa, wholesale_price_paisa, current_stock,
          low_stock_threshold, unit, secondary_unit, conversion_factor, variants_json,
          image_url, notes, is_active, created_at, updated_at
        ) VALUES (?, ?, 'General', ?, ?, NULL, ?, ?, 0, 0, 5, ?, NULL, 1, NULL, NULL, 'Auto-synced from POS sale', 1, ?, ?)`,
        [resolvedProductId, businessId, safeName, sku, safePurchasePaisa, safeSellingPaisa, safeUnit, now, now]
      );
      dbProd = { id: resolvedProductId, name: safeName, purchase_price_paisa: safePurchasePaisa, unit: safeUnit };
    }

    if (!pName) pName = dbProd.name;
    const defaultUnit = item.unit || dbProd.unit || 'unit';
    const unitPricePaisa = pkrToPaisa(item.unitPricePkr);
    const purchasePricePaisa =
      item.purchasePricePkr !== undefined ? pkrToPaisa(item.purchasePricePkr) : dbProd.purchase_price_paisa || 0;
    const qty = Math.max(0.001, Number(item.quantity) || 1);
    const totalPaisa = Math.round(qty * unitPricePaisa);
    subtotalPaisa += totalPaisa;

    preparedItems.push({
      id: generateId('si'),
      productId: dbProd.id,
      productName: pName,
      quantity: qty,
      unitPricePaisa,
      purchasePricePaisa,
      totalPaisa,
      unit: defaultUnit,
      variantId: item.variantId,
      variantName: item.variantName,
    });
  }

  const discountPaisa = pkrToPaisa(input.discountPkr || 0);
  const taxPaisa = pkrToPaisa(input.taxPkr || 0);
  const totalPaisa = Math.max(0, subtotalPaisa - discountPaisa + taxPaisa);
  const paidAmountPaisa = Math.min(totalPaisa, pkrToPaisa(input.paidAmountPkr || 0));
  const paymentMethod = input.paymentMethod || 'cash';

  let commissionPaisa = 0;
  if (input.salesmanCommissionPkr !== undefined) {
    commissionPaisa = pkrToPaisa(input.salesmanCommissionPkr);
  } else if (salesmanStaff && (salesmanStaff.commission_rate_percentage || 0) > 0) {
    commissionPaisa = Math.round(totalPaisa * ((salesmanStaff.commission_rate_percentage || 0) / 100));
  }

  const paymentStatus: 'paid' | 'unpaid' | 'partial' =
    paidAmountPaisa === 0 ? 'unpaid' : paidAmountPaisa < totalPaisa ? 'partial' : 'paid';

  await db.execute(
    `INSERT INTO sales (
      id, business_id, invoice_number, customer_id, customer_name,
      customer_phone, salesman_id, salesman_name, salesman_commission_paisa,
      subtotal_paisa, discount_paisa, tax_paisa,
      total_amount_paisa, paid_amount_paisa, payment_method, payment_status,
      notes, created_by, created_at, is_voided
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      saleId,
      businessId,
      invoiceNo,
      finalCustomerId,
      cleanCustomerName,
      input.customerPhone?.trim() || null,
      finalSalesmanId,
      salesmanName,
      commissionPaisa,
      subtotalPaisa,
      discountPaisa,
      taxPaisa,
      totalPaisa,
      paidAmountPaisa,
      paymentMethod,
      paymentStatus,
      input.notes?.trim() || null,
      input.createdBy || 'Owner',
      now,
    ]
  );

  if (commissionPaisa > 0 && finalSalesmanId) {
    await db.batch([
      {
        sql: `INSERT INTO staff_transactions (
          id, business_id, staff_id, type, amount_paisa, date, notes, created_by, created_at
        ) VALUES (?, ?, ?, 'commission', ?, ?, ?, ?, ?)`,
        params: [
          generateId('st'),
          businessId,
          finalSalesmanId,
          commissionPaisa,
          now.slice(0, 10),
          `Commission on Invoice #${invoiceNo} (${salesmanName || 'Salesman'})`,
          input.createdBy || 'Owner',
          now,
        ],
      },
      {
        sql: `INSERT INTO commissions (
          id, business_id, party_name, type, related_sale_id, deal_reference,
          rate_percentage, amount_paisa, paid_amount_paisa, status, date, notes, created_at, updated_at
        ) VALUES (?, ?, ?, 'payable', ?, ?, ?, ?, 0, 'unpaid', ?, ?, ?, ?)`,
        params: [
          generateId('comm'),
          businessId,
          salesmanName || 'Salesman',
          saleId,
          invoiceNo,
          salesmanStaff?.commission_rate_percentage || null,
          commissionPaisa,
          now.slice(0, 10),
          `Sales commission on Invoice #${invoiceNo}`,
          now,
          now,
        ],
      },
    ]);
  }

  if (input.collectedBySalesman && finalSalesmanId && paidAmountPaisa > 0) {
    await db.execute(
      'UPDATE staff SET cash_in_hand_paisa = COALESCE(cash_in_hand_paisa, 0) + ? WHERE business_id = ? AND id = ?',
      [paidAmountPaisa, businessId, finalSalesmanId]
    );
  }

  for (const pItem of preparedItems) {
    await db.execute(
      `INSERT INTO sale_items (
        id, sale_id, business_id, product_id, product_name,
        quantity, unit_price_paisa, purchase_price_paisa, total_paisa, unit,
        variant_id, variant_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        pItem.id,
        saleId,
        businessId,
        pItem.productId,
        pItem.productName,
        pItem.quantity,
        pItem.unitPricePaisa,
        pItem.purchasePricePaisa,
        pItem.totalPaisa,
        pItem.unit,
        pItem.variantId || null,
        pItem.variantName || null,
      ]
    );

    const prod = await db.queryFirst<{
      current_stock: number;
      unit: string;
      secondary_unit?: string | null;
      conversion_factor?: number;
    }>('SELECT current_stock, unit, secondary_unit, conversion_factor FROM products WHERE business_id = ? AND id = ?', [
      businessId,
      pItem.productId,
    ]);

    if (prod) {
      const baseQty = calculateBaseQuantity(prod, pItem.unit, pItem.quantity);
      if (pItem.variantId) {
        const variant = await db.queryFirst<{ current_stock: number }>(
          'SELECT current_stock FROM product_variants WHERE business_id = ? AND id = ?',
          [businessId, pItem.variantId]
        );
        if (variant) {
          await db.execute('UPDATE product_variants SET current_stock = ?, updated_at = ? WHERE id = ?', [
            Math.max(0, variant.current_stock - pItem.quantity),
            now,
            pItem.variantId,
          ]);
        }
      }
      await adjustStock(
        db,
        businessId,
        pItem.productId,
        -baseQty,
        'sale',
        `Sale Invoice #${invoiceNo}${pItem.unit && pItem.unit !== prod.unit ? ` (${pItem.quantity} ${pItem.unit} = ${baseQty} ${prod.unit})` : ''}`,
        input.createdBy || 'Owner',
        'invoice',
        saleId
      );
    }
  }

  if (paidAmountPaisa > 0 && paymentMethod !== 'credit') {
    const validAccounts: Record<string, FinancialAccountType> = {
      cash: 'cash',
      bank: 'bank',
      easypaisa: 'easypaisa',
      jazzcash: 'jazzcash',
    };
    const accType: FinancialAccountType = validAccounts[paymentMethod] || 'cash';
    await recordFinancialTransaction(db, businessId, {
      accountType: accType,
      type: 'money_in',
      amountPkr: paisaToPkr(paidAmountPaisa),
      category: 'sale',
      referenceType: 'invoice',
      referenceId: saleId,
      description: `Sale received for Invoice #${invoiceNo} (${cleanCustomerName}) via ${accType.toUpperCase()}`,
      createdBy: input.createdBy || 'Owner',
    });
  }

  const unpaidPaisa = totalPaisa - paidAmountPaisa;
  if (unpaidPaisa > 0 && finalCustomerId) {
    await recordKhataTransaction(db, businessId, {
      partyType: 'customer',
      partyId: finalCustomerId,
      partyName: cleanCustomerName,
      type: 'credit_given',
      amountPkr: paisaToPkr(unpaidPaisa),
      referenceType: 'invoice',
      referenceId: saleId,
      notes: `Invoice #${invoiceNo} baqaya udhaar`,
      idempotencyKey: `sale_khata_${saleId}`,
      createdBy: input.createdBy || 'Owner',
    });
  }

  await db.execute(
    `INSERT INTO audit_logs (id, business_id, user_id, action, entity_type, entity_id, details, created_at)
     VALUES (?, ?, ?, 'CREATE_SALE', 'sale', ?, ?, ?)`,
    [
      generateId('aud'),
      businessId,
      input.createdBy || 'Owner',
      saleId,
      `Created Invoice #${invoiceNo} for ${cleanCustomerName} - Total: Rs. ${paisaToPkr(totalPaisa)}`,
      now,
    ]
  );

  const sale = (await db.queryFirst<SaleRow>('SELECT * FROM sales WHERE id = ?', [saleId]))!;
  const items = await db.queryAll<SaleItemRow>('SELECT * FROM sale_items WHERE sale_id = ?', [saleId]);
  return { sale, items };
}

export async function getPurchases(db: PlatformDatabase, businessId: string, limit: number = 100): Promise<PurchaseRow[]> {
  return db.queryAll<PurchaseRow>('SELECT * FROM purchases WHERE business_id = ? ORDER BY created_at DESC LIMIT ?', [
    businessId,
    limit,
  ]);
}

export async function createPurchase(
  db: PlatformDatabase,
  businessId: string,
  input: {
    supplierId?: string;
    supplierName?: string;
    supplierInvoiceNo?: string;
    items: Array<{
      productId?: string;
      productName: string;
      quantity: number;
      costPricePkr: number;
      unit?: string;
      variantId?: string;
      variantName?: string;
    }>;
    paidAmountPkr?: number;
    paymentMethod?: 'cash' | 'jazzcash' | 'easypaisa' | 'bank' | 'credit';
    notes?: string;
    date?: string;
    createdBy?: string;
  }
): Promise<{ purchase: PurchaseRow; items: PurchaseItemRow[] }> {
  if (!input.items || input.items.length === 0) {
    throw new HttpStatusError('Purchase must contain at least one item', 400);
  }

  await ensureBusinessExists(db, businessId);
  const now = new Date().toISOString();
  const purchaseId = generateId('purch');
  const supplierName = (input.supplierName || 'Market Purchase').trim() || 'Market Purchase';

  let finalSupplierId: string | undefined = input.supplierId?.trim() || undefined;
  if (finalSupplierId) {
    const existingById = await db.queryFirst<{ id: string }>(
      'SELECT id FROM suppliers WHERE business_id = ? AND id = ?',
      [businessId, finalSupplierId]
    );
    if (!existingById) finalSupplierId = undefined;
  }

  if (!finalSupplierId) {
    const existingSupp = await db.queryFirst<{ id: string }>(
      'SELECT id FROM suppliers WHERE business_id = ? AND name = ?',
      [businessId, supplierName]
    );
    if (existingSupp) {
      finalSupplierId = existingSupp.id;
    } else {
      const suppId = generateId('supp');
      await db.execute(
        `INSERT INTO suppliers (id, business_id, name, phone, company_name, payable_balance_paisa, is_active, notes, created_at, updated_at)
         VALUES (?, ?, ?, '', NULL, 0, 1, 'Auto-created from purchase bill', ?, ?)`,
        [suppId, businessId, supplierName, now, now]
      );
      finalSupplierId = suppId;
    }
  }

  let totalAmountPaisa = 0;
  const preparedItems: Array<{
    id: string;
    productId: string;
    productName: string;
    quantity: number;
    costPricePaisa: number;
    totalPaisa: number;
    unit: string;
    variantId?: string;
    variantName?: string;
  }> = [];

  for (const item of input.items) {
    const qty = Math.max(0.001, Number(item.quantity) || 1);
    const costPricePaisa = pkrToPaisa(item.costPricePkr || 0);
    const totalPaisa = Math.round(qty * costPricePaisa);
    totalAmountPaisa += totalPaisa;

    let pId = item.productId?.trim();
    if (pId) {
      const existsInBiz = await db.queryFirst<{ id: string }>(
        'SELECT id FROM products WHERE business_id = ? AND id = ?',
        [businessId, pId]
      );
      if (!existsInBiz) pId = undefined;
    }
    if (!pId) {
      const match = await db.queryFirst<{ id: string }>('SELECT id FROM products WHERE business_id = ? AND name = ?', [
        businessId,
        item.productName.trim(),
      ]);
      if (match) {
        pId = match.id;
      } else {
        const createdProd = await createProduct(db, businessId, {
          name: item.productName.trim(),
          categoryName: 'General',
          purchasePricePkr: item.costPricePkr || 0,
          sellingPricePkr: (item.costPricePkr || 0) * 1.2,
          initialStock: 0,
          unit: item.unit || 'unit',
        });
        pId = createdProd.id;
      }
    }

    preparedItems.push({
      id: generateId('pi'),
      productId: pId,
      productName: item.productName.trim(),
      quantity: qty,
      costPricePaisa,
      totalPaisa,
      unit: item.unit || 'unit',
      variantId: item.variantId,
      variantName: item.variantName,
    });
  }

  const paidAmountPaisa = pkrToPaisa(input.paidAmountPkr || 0);
  const balanceAmountPaisa = Math.max(0, totalAmountPaisa - paidAmountPaisa);
  const paymentStatus: 'paid' | 'unpaid' | 'partial' =
    balanceAmountPaisa === 0 ? 'paid' : paidAmountPaisa > 0 ? 'partial' : 'unpaid';

  await db.execute(
    `INSERT INTO purchases (
      id, business_id, supplier_id, supplier_name, supplier_invoice_no,
      total_amount_paisa, paid_amount_paisa, balance_amount_paisa,
      payment_status, date, notes, created_by, created_at, is_voided
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
    [
      purchaseId,
      businessId,
      finalSupplierId || null,
      supplierName,
      input.supplierInvoiceNo?.trim() || `PUR-${Date.now().toString().slice(-4)}`,
      totalAmountPaisa,
      paidAmountPaisa,
      balanceAmountPaisa,
      paymentStatus,
      input.date || now,
      input.notes?.trim() || null,
      input.createdBy || 'Owner',
      now,
    ]
  );

  for (const pItem of preparedItems) {
    await db.execute(
      `INSERT INTO purchase_items (
        id, purchase_id, business_id, product_id, product_name,
        quantity, cost_price_paisa, total_paisa, unit, variant_id, variant_name
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        pItem.id,
        purchaseId,
        businessId,
        pItem.productId,
        pItem.productName,
        pItem.quantity,
        pItem.costPricePaisa,
        pItem.totalPaisa,
        pItem.unit,
        pItem.variantId || null,
        pItem.variantName || null,
      ]
    );

    const prod = await db.queryFirst<{
      current_stock: number;
      unit: string;
      secondary_unit?: string | null;
      conversion_factor?: number;
    }>('SELECT current_stock, unit, secondary_unit, conversion_factor FROM products WHERE business_id = ? AND id = ?', [
      businessId,
      pItem.productId,
    ]);
    const baseQty = prod ? calculateBaseQuantity(prod, pItem.unit, pItem.quantity) : pItem.quantity;

    if (pItem.variantId) {
      const variant = await db.queryFirst<{ current_stock: number }>(
        'SELECT current_stock FROM product_variants WHERE business_id = ? AND id = ?',
        [businessId, pItem.variantId]
      );
      if (variant) {
        await db.execute('UPDATE product_variants SET current_stock = ?, updated_at = ? WHERE id = ?', [
          Math.max(0, variant.current_stock + pItem.quantity),
          now,
          pItem.variantId,
        ]);
      }
    }

    await adjustStock(
      db,
      businessId,
      pItem.productId,
      baseQty,
      'purchase',
      `Purchase Bill #${input.supplierInvoiceNo || purchaseId}${pItem.unit && prod && pItem.unit !== prod.unit ? ` (${pItem.quantity} ${pItem.unit} = ${baseQty} ${prod.unit})` : ''}`,
      input.createdBy || 'Owner',
      'purchase',
      purchaseId
    );
  }

  if (paidAmountPaisa > 0 && input.paymentMethod !== 'credit') {
    const validAccounts: Record<string, FinancialAccountType> = {
      cash: 'cash',
      bank: 'bank',
      easypaisa: 'easypaisa',
      jazzcash: 'jazzcash',
    };
    const accType: FinancialAccountType = (input.paymentMethod && validAccounts[input.paymentMethod.toLowerCase()]) || 'cash';
    await recordFinancialTransaction(db, businessId, {
      accountType: accType,
      type: 'money_out',
      amountPkr: paisaToPkr(paidAmountPaisa),
      category: 'purchase',
      referenceType: 'purchase',
      referenceId: purchaseId,
      description: `Purchase payment for Bill #${input.supplierInvoiceNo || purchaseId} (${supplierName}) via ${accType.toUpperCase()}`,
      createdBy: input.createdBy || 'Owner',
    });
  }

  if (balanceAmountPaisa > 0 && finalSupplierId) {
    await recordKhataTransaction(db, businessId, {
      partyType: 'supplier',
      partyId: finalSupplierId,
      partyName: supplierName,
      type: 'purchase_credit',
      amountPkr: paisaToPkr(balanceAmountPaisa),
      referenceType: 'purchase',
      referenceId: purchaseId,
      notes: `Purchase Bill #${input.supplierInvoiceNo || ''}`,
      idempotencyKey: `purch_khata_${purchaseId}`,
      createdBy: input.createdBy || 'Owner',
    });
  }

  const purchase = (await db.queryFirst<PurchaseRow>('SELECT * FROM purchases WHERE id = ?', [purchaseId]))!;
  const items = await db.queryAll<PurchaseItemRow>('SELECT * FROM purchase_items WHERE purchase_id = ?', [purchaseId]);
  return { purchase, items };
}

export async function getExpenses(db: PlatformDatabase, businessId: string, limit: number = 100): Promise<ExpenseRow[]> {
  return db.queryAll<ExpenseRow>('SELECT * FROM expenses WHERE business_id = ? ORDER BY date DESC LIMIT ?', [
    businessId,
    limit,
  ]);
}

export async function createExpense(
  db: PlatformDatabase,
  businessId: string,
  data: {
    category: string;
    amountPkr: number;
    paidVia?: string;
    notes?: string;
    date?: string;
    createdBy?: string;
  }
): Promise<ExpenseRow> {
  const amountPaisa = pkrToPaisa(data.amountPkr);
  if (amountPaisa <= 0) {
    throw new HttpStatusError('Expense amount must be greater than zero', 400);
  }

  const now = new Date().toISOString();
  const id = generateId('exp');
  const paidViaStr = data.paidVia || 'Cash';
  const methodLower = paidViaStr.toLowerCase();
  let accountType: FinancialAccountType = 'cash';
  if (methodLower.includes('bank')) accountType = 'bank';
  else if (methodLower.includes('easypaisa')) accountType = 'easypaisa';
  else if (methodLower.includes('jazzcash')) accountType = 'jazzcash';

  const finRes = await recordFinancialTransaction(db, businessId, {
    accountType,
    type: 'money_out',
    amountPkr: data.amountPkr,
    category: 'expense',
    referenceType: 'expense',
    referenceId: id,
    description: `Expense: ${data.category}${data.notes ? ` - ${data.notes}` : ''} (paid via ${paidViaStr})`,
    createdBy: data.createdBy || 'Owner',
  });

  await db.execute(
    `INSERT INTO expenses (id, business_id, category, amount_paisa, paid_via, account_id, notes, date, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      businessId,
      data.category.trim(),
      amountPaisa,
      paidViaStr,
      finRes.account.id,
      data.notes?.trim() || null,
      data.date || now,
      data.createdBy || 'Owner',
      now,
    ]
  );

  return (await db.queryFirst<ExpenseRow>('SELECT * FROM expenses WHERE id = ?', [id]))!;
}

export async function getBusinessProfile(db: PlatformDatabase, businessId: string): Promise<BusinessRow | null> {
  return db.queryFirst<BusinessRow>('SELECT * FROM businesses WHERE id = ?', [businessId]);
}

export async function updateBusinessProfile(
  db: PlatformDatabase,
  businessId: string,
  data: Partial<{
    name: string;
    businessType: string;
    ownerName: string;
    phone: string;
    email: string;
    address: string;
    country: string;
    currency: string;
    preferredLanguage: string;
    logoUrl: string;
    tagline: string;
    themeColor: string;
  }>
): Promise<BusinessRow> {
  await ensureBusinessExists(db, businessId);
  const existing = (await db.queryFirst<BusinessRow>('SELECT * FROM businesses WHERE id = ?', [businessId]))!;
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE businesses
     SET name = ?, business_type = ?, owner_name = ?, phone = ?, email = ?, address = ?,
         country = ?, currency = ?, preferred_language = ?, logo_url = ?, tagline = ?,
         theme_color = ?, updated_at = ?
     WHERE id = ?`,
    [
      data.name?.trim() || existing.name,
      data.businessType?.trim() || existing.business_type,
      data.ownerName?.trim() || existing.owner_name,
      data.phone?.trim() || existing.phone,
      data.email !== undefined ? data.email?.trim() || null : existing.email ?? null,
      data.address !== undefined ? data.address?.trim() || null : existing.address ?? null,
      data.country?.trim() || existing.country || 'Pakistan',
      data.currency?.trim() || existing.currency || 'PKR',
      data.preferredLanguage?.trim() || existing.preferred_language || 'ur',
      data.logoUrl !== undefined ? data.logoUrl || null : existing.logo_url ?? null,
      data.tagline !== undefined ? data.tagline?.trim() || null : existing.tagline ?? null,
      data.themeColor?.trim() || existing.theme_color || '#0a5e54',
      now,
      businessId,
    ]
  );
  return (await db.queryFirst<BusinessRow>('SELECT * FROM businesses WHERE id = ?', [businessId]))!;
}

export async function getCustomers(db: PlatformDatabase, businessId: string, search?: string): Promise<CustomerRow[]> {
  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    return db.queryAll<CustomerRow>(
      'SELECT * FROM customers WHERE business_id = ? AND is_active = 1 AND (name LIKE ? OR phone LIKE ?) ORDER BY current_balance_paisa DESC, name ASC',
      [businessId, q, q]
    );
  }
  return db.queryAll<CustomerRow>(
    'SELECT * FROM customers WHERE business_id = ? AND is_active = 1 ORDER BY current_balance_paisa DESC, name ASC',
    [businessId]
  );
}

export async function getSuppliers(db: PlatformDatabase, businessId: string, search?: string): Promise<SupplierRow[]> {
  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    return db.queryAll<SupplierRow>(
      'SELECT * FROM suppliers WHERE business_id = ? AND is_active = 1 AND (name LIKE ? OR phone LIKE ?) ORDER BY payable_balance_paisa DESC, name ASC',
      [businessId, q, q]
    );
  }
  return db.queryAll<SupplierRow>(
    'SELECT * FROM suppliers WHERE business_id = ? AND is_active = 1 ORDER BY payable_balance_paisa DESC, name ASC',
    [businessId]
  );
}

export async function createSupplier(
  db: PlatformDatabase,
  businessId: string,
  data: { name: string; phone?: string; companyName?: string; notes?: string }
): Promise<SupplierRow> {
  if (!data.name || !data.name.trim()) {
    throw new HttpStatusError('Supplier name is required', 400);
  }
  await ensureBusinessExists(db, businessId);
  const id = generateId('sup');
  const now = new Date().toISOString();
  await db.execute(
    `INSERT INTO suppliers (id, business_id, name, phone, company_name, payable_balance_paisa, notes, is_active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, 1, ?, ?)`,
    [id, businessId, data.name.trim(), (data.phone || '03000000000').trim(), data.companyName?.trim() || null, data.notes?.trim() || null, now, now]
  );
  return (await db.queryFirst<SupplierRow>('SELECT * FROM suppliers WHERE id = ?', [id]))!;
}

export async function getProducts(db: PlatformDatabase, businessId: string, search?: string): Promise<ProductRow[]> {
  if (search && search.trim()) {
    const q = `%${search.trim()}%`;
    return db.queryAll<ProductRow>(
      'SELECT * FROM products WHERE business_id = ? AND is_active = 1 AND (name LIKE ? OR sku LIKE ? OR barcode LIKE ?) ORDER BY name ASC',
      [businessId, q, q, q]
    );
  }
  return db.queryAll<ProductRow>(
    'SELECT * FROM products WHERE business_id = ? AND is_active = 1 ORDER BY name ASC',
    [businessId]
  );
}

export async function updateProduct(
  db: PlatformDatabase,
  businessId: string,
  productId: string,
  data: Partial<{
    name: string;
    categoryName: string;
    sku: string;
    barcode: string;
    purchasePricePkr: number;
    sellingPricePkr: number;
    wholesalePricePkr: number;
    lowStockThreshold: number;
    unit: string;
    secondaryUnit: string;
    conversionFactor: number;
    variantsJson: string;
    imageUrl: string;
    notes: string;
  }>
): Promise<ProductRow> {
  const existing = await db.queryFirst<ProductRow>('SELECT * FROM products WHERE id = ? AND business_id = ?', [
    productId,
    businessId,
  ]);
  if (!existing) {
    throw new HttpStatusError(`Product ${productId} not found`, 404);
  }
  const now = new Date().toISOString();
  await db.execute(
    `UPDATE products
     SET name = ?, category_name = ?, sku = ?, barcode = ?, purchase_price_paisa = ?,
         selling_price_paisa = ?, wholesale_price_paisa = ?, low_stock_threshold = ?,
         unit = ?, secondary_unit = ?, conversion_factor = ?, variants_json = ?,
         image_url = ?, notes = ?, updated_at = ?
     WHERE id = ? AND business_id = ?`,
    [
      data.name?.trim() || existing.name,
      data.categoryName?.trim() || existing.category_name,
      data.sku?.trim() || existing.sku,
      data.barcode !== undefined ? data.barcode?.trim() || null : existing.barcode ?? null,
      data.purchasePricePkr !== undefined ? pkrToPaisa(data.purchasePricePkr) : existing.purchase_price_paisa,
      data.sellingPricePkr !== undefined ? pkrToPaisa(data.sellingPricePkr) : existing.selling_price_paisa,
      data.wholesalePricePkr !== undefined ? pkrToPaisa(data.wholesalePricePkr) : existing.wholesale_price_paisa ?? null,
      data.lowStockThreshold !== undefined ? Number(data.lowStockThreshold) || 5 : existing.low_stock_threshold,
      data.unit?.trim() || existing.unit,
      data.secondaryUnit !== undefined ? data.secondaryUnit?.trim() || null : existing.secondary_unit ?? null,
      data.conversionFactor !== undefined ? Number(data.conversionFactor) || 1 : existing.conversion_factor || 1,
      data.variantsJson !== undefined ? data.variantsJson || null : existing.variants_json ?? null,
      data.imageUrl !== undefined ? data.imageUrl || null : existing.image_url ?? null,
      data.notes !== undefined ? data.notes?.trim() || null : existing.notes ?? null,
      now,
      productId,
      businessId,
    ]
  );
  return (await db.queryFirst<ProductRow>('SELECT * FROM products WHERE id = ?', [productId]))!;
}

export async function getKhataTransactions(
  db: PlatformDatabase,
  businessId: string,
  partyId?: string,
  limit: number = 100
): Promise<KhataTransactionRow[]> {
  if (partyId) {
    return db.queryAll<KhataTransactionRow>(
      'SELECT * FROM khata_transactions WHERE business_id = ? AND party_id = ? AND is_voided = 0 ORDER BY date DESC, created_at DESC LIMIT ?',
      [businessId, partyId, limit]
    );
  }
  return db.queryAll<KhataTransactionRow>(
    'SELECT * FROM khata_transactions WHERE business_id = ? AND is_voided = 0 ORDER BY date DESC, created_at DESC LIMIT ?',
    [businessId, limit]
  );
}

