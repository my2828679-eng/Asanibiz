import type { PlatformDatabase } from './contracts.ts';
import { generateId, HttpStatusError, paisaToPkr, pkrToPaisa } from './workerRepoCore.ts';

export interface BusinessReferralRow {
  id: string;
  business_id: string;
  referral_code: string;
  referred_by_code: string | null;
  total_referred: number;
  converted_paid: number;
  reward_credits_pkr: number;
  status: string;
  created_at: string;
}

export interface ReferralEventRow {
  id: string;
  referrer_business_id: string;
  referred_business_id: string;
  subscription_status: string;
  reward_status: string;
  reward_amount_pkr: number;
  created_at: string;
  approved_at: string | null;
}

export async function getOrCreateBusinessReferral(
  db: PlatformDatabase,
  businessId: string,
  businessName?: string
): Promise<BusinessReferralRow> {
  let existing = await db.queryFirst<BusinessReferralRow>(
    'SELECT * FROM business_referrals WHERE business_id = ?',
    [businessId]
  );

  if (existing) {
    return existing;
  }

  const cleanName = (businessName || 'BIZ')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
  const rand = Math.floor(1000 + Math.random() * 9000);
  const referralCode = `REF-${cleanName}-${rand}`;
  const id = generateId('ref');
  const now = new Date().toISOString();

  await db.execute(
    `INSERT INTO business_referrals (id, business_id, referral_code, total_referred, converted_paid, reward_credits_pkr, status, created_at)
     VALUES (?, ?, ?, 0, 0, 0, 'active', ?)`,
    [id, businessId, referralCode, now]
  );

  return (await db.queryFirst<BusinessReferralRow>('SELECT * FROM business_referrals WHERE id = ?', [id]))!;
}

export async function applyReferralCodeForBusiness(
  db: PlatformDatabase,
  businessId: string,
  referralCode: string
): Promise<{ success: boolean; message: string }> {
  const cleanCode = referralCode.trim().toUpperCase();
  if (!cleanCode) {
    throw new HttpStatusError('Invalid referral code', 400);
  }

  const referral = await db.queryFirst<BusinessReferralRow>(
    'SELECT * FROM business_referrals WHERE business_id = ?',
    [businessId]
  );

  if (!referral) {
    await getOrCreateBusinessReferral(db, businessId);
  }

  const currentRef = await db.queryFirst<BusinessReferralRow>(
    'SELECT * FROM business_referrals WHERE business_id = ?',
    [businessId]
  );

  if (currentRef?.referred_by_code) {
    throw new HttpStatusError('A referral code has already been applied for this business.', 400);
  }

  // Find referrer
  const referrer = await db.queryFirst<BusinessReferralRow>(
    'SELECT * FROM business_referrals WHERE referral_code = ?',
    [cleanCode]
  );

  if (!referrer) {
    throw new HttpStatusError('Referral code not found or expired.', 404);
  }

  if (referrer.business_id === businessId) {
    throw new HttpStatusError('You cannot refer your own business.', 400);
  }

  const now = new Date().toISOString();
  const eventId = generateId('refe');

  await db.batch([
    {
      sql: 'UPDATE business_referrals SET referred_by_code = ? WHERE business_id = ?',
      params: [cleanCode, businessId],
    },
    {
      sql: 'UPDATE business_referrals SET total_referred = total_referred + 1 WHERE business_id = ?',
      params: [referrer.business_id],
    },
    {
      sql: `INSERT INTO referral_events (id, referrer_business_id, referred_business_id, subscription_status, reward_status, reward_amount_pkr, created_at)
            VALUES (?, ?, ?, 'free', 'pending', 500, ?)`,
      params: [eventId, referrer.business_id, businessId, now],
    },
  ]);

  return { success: true, message: 'Referral code successfully applied! Bonus will credit upon paid subscription activation.' };
}

export async function getReferralDashboard(db: PlatformDatabase, businessId: string) {
  const myRef = await getOrCreateBusinessReferral(db, businessId);
  const events = await db.queryAll<ReferralEventRow>(
    'SELECT * FROM referral_events WHERE referrer_business_id = ? ORDER BY created_at DESC',
    [businessId]
  );

  return {
    referralCode: myRef.referral_code,
    referralLink: `https://asanibiz.app/signup?ref=${myRef.referral_code}`,
    totalReferred: myRef.total_referred,
    convertedPaid: myRef.converted_paid,
    rewardCreditsPkr: myRef.reward_credits_pkr,
    events,
  };
}

export async function getAllReferralRecordsForAdmin(db: PlatformDatabase) {
  const referrals = await db.queryAll<BusinessReferralRow>('SELECT * FROM business_referrals ORDER BY created_at DESC');
  const events = await db.queryAll<ReferralEventRow>('SELECT * FROM referral_events ORDER BY created_at DESC');
  return { referrals, events };
}

export async function approveReferralRewardForAdmin(db: PlatformDatabase, eventId: string) {
  const event = await db.queryFirst<ReferralEventRow>('SELECT * FROM referral_events WHERE id = ?', [eventId]);
  if (!event) {
    throw new HttpStatusError('Referral event not found', 404);
  }
  if (event.reward_status === 'approved' || event.reward_status === 'paid') {
    throw new HttpStatusError('Referral reward already approved or paid.', 400);
  }

  const now = new Date().toISOString();
  await db.batch([
    {
      sql: "UPDATE referral_events SET reward_status = 'approved', approved_at = ? WHERE id = ?",
      params: [now, eventId],
    },
    {
      sql: 'UPDATE business_referrals SET converted_paid = converted_paid + 1, reward_credits_pkr = reward_credits_pkr + ? WHERE business_id = ?',
      params: [event.reward_amount_pkr, event.referrer_business_id],
    },
  ]);

  return { success: true, message: `Referral reward of Rs. ${event.reward_amount_pkr} approved and credited.` };
}
