import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import {
  AdminUser,
  RegisteredBusiness,
  SubscriptionPlan,
  PaymentRecord,
  ReferralRecord,
  AIUsageMetric,
  SystemActivityItem,
  AdminStats,
  BusinessAccountStatus,
  SubscriptionPlanId,
  InfrastructureTelemetry,
  AdminMunshiMessage
} from '../types/admin';
import { INITIAL_SUBSCRIPTION_PLANS } from '../data/adminDemoData';
import { useBusiness } from './BusinessContext';

interface AdminContextType {
  isAdminAuthenticated: boolean;
  adminUser: AdminUser | null;
  loginAdmin: (identifier: string, secret: string) => Promise<{ success: boolean; message?: string }>;
  logoutAdmin: () => void;
  businesses: RegisteredBusiness[];
  allBusinessesWithLive: RegisteredBusiness[];
  plans: SubscriptionPlan[];
  payments: PaymentRecord[];
  referrals: ReferralRecord[];
  aiUsage: AIUsageMetric[];
  systemActivities: SystemActivityItem[];
  stats: AdminStats;
  telemetry: InfrastructureTelemetry | null;
  fetchTelemetry: () => Promise<void>;
  isTelemetryLoading: boolean;
  adminMunshiMessages: AdminMunshiMessage[];
  queryAdminMunshi: (message: string, language?: string) => Promise<AdminMunshiMessage | null>;
  clearAdminMunshiChat: () => void;
  selectedBusinessId: string | null;
  setSelectedBusinessId: (id: string | null) => void;
  updateBusinessStatus: (
    businessId: string,
    newStatus: BusinessAccountStatus,
    newPlan?: SubscriptionPlanId,
    trialExtensionDays?: number
  ) => void;
  updateBusinessNotes: (businessId: string, notes: string) => void;
  recordManualPayment: (payment: Omit<PaymentRecord, 'id' | 'isDemo'>) => void;
  updatePlanPricing: (planId: SubscriptionPlanId, monthlyPkr: number, annualPkr: number) => void;
  filterBusinessType: string;
  setFilterBusinessType: (type: string) => void;
  filterStatus: string;
  setFilterStatus: (status: string) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
}

const AdminContext = createContext<AdminContextType | undefined>(undefined);

const AUTH_STORAGE_KEY = 'asanibiz_admin_session_v1';
const BUSINESSES_STORAGE_KEY = 'asanibiz_admin_businesses_v1';
const PLANS_STORAGE_KEY = 'asanibiz_admin_plans_v1';
const PAYMENTS_STORAGE_KEY = 'asanibiz_admin_payments_v1';

export const AdminProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { 
    profile, 
    updateProfile, 
    invoices, 
    products, 
    customers, 
    khataTransactions 
  } = useBusiness();

interface StoredAdminSession {
  user: AdminUser;
  token: string;
  expiresAt?: string;
}

  // Admin Auth State
  const [adminSession, setAdminSession] = useState<StoredAdminSession | null>(() => {
    try {
      const saved = localStorage.getItem(AUTH_STORAGE_KEY);
      if (!saved) return null;
      const parsed = JSON.parse(saved);
      if (parsed && parsed.user && parsed.token) return parsed;
      return null;
    } catch {
      return null;
    }
  });

  const adminUser = adminSession?.user || null;
  const adminToken = adminSession?.token || null;
  const isAdminAuthenticated = Boolean(adminUser && adminToken);

  // Businesses state
  const [businesses, setBusinesses] = useState<RegisteredBusiness[]>(() => {
    try {
      const saved = localStorage.getItem(BUSINESSES_STORAGE_KEY);
      if (!saved) return [];
      const parsed = JSON.parse(saved);
      return Array.isArray(parsed) ? parsed.filter((item) => item && item.isDemo !== true && !String(item.id || '').includes('_demo_')) : [];
    } catch {
      return [];
    }
  });

  // Plans state
  const [plans, setPlans] = useState<SubscriptionPlan[]>(() => {
    try {
      const saved = localStorage.getItem(PLANS_STORAGE_KEY);
      return saved ? JSON.parse(saved) : INITIAL_SUBSCRIPTION_PLANS;
    } catch {
      return INITIAL_SUBSCRIPTION_PLANS;
    }
  });

  // Payments state
  const [payments, setPayments] = useState<PaymentRecord[]>(() => {
    try {
      const saved = localStorage.getItem(PAYMENTS_STORAGE_KEY);
      if (!saved) return [];
      const parsed = JSON.parse(saved);
      return Array.isArray(parsed) ? parsed.filter((item) => item && item.isDemo !== true && !String(item.id || '').includes('_demo_')) : [];
    } catch {
      return [];
    }
  });

  // Referrals, AI Usage, and Activities
  const [referrals] = useState<ReferralRecord[]>([]);
  const [aiUsage] = useState<AIUsageMetric[]>([]);
  const [systemActivities, setSystemActivities] = useState<SystemActivityItem[]>([]);

  // Selected business for detail drawer/modal
  const [selectedBusinessId, setSelectedBusinessId] = useState<string | null>(null);

  // Infrastructure Telemetry & Admin Munshi state
  const [telemetry, setTelemetry] = useState<InfrastructureTelemetry | null>(null);
  const [isTelemetryLoading, setIsTelemetryLoading] = useState<boolean>(false);
  const [adminMunshiMessages, setAdminMunshiMessages] = useState<AdminMunshiMessage[]>([
    {
      id: 'munshi_init',
      sender: 'admin_munshi',
      text: 'اسلام علیکم ایڈمن صاحب! میں آپ کا ڈیڈیکیٹڈ "ایڈمن منشی" ہوں۔ آپ مجھ سے Cloudflare Workers، D1، R2، Workers AI لاگت، کسٹمر کوٹہ یا ریونیو کے بارے میں کوئی بھی سوال پوچھ سکتے ہیں۔',
      speechText: 'اسلام علیکم ایڈمن صاحب! میں آپ کا ایڈمن منشی ہوں۔ Cloudflare Workers، D1، R2، AI یا ریونیو کے بارے میں پوچھ سکتے ہیں۔',
      timestamp: new Date().toISOString(),
    }
  ]);

  // Filter & Search states
  const [filterBusinessType, setFilterBusinessType] = useState<string>('all');
  const [filterStatus, setFilterStatus] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Persist businesses
  useEffect(() => {
    try {
      localStorage.setItem(BUSINESSES_STORAGE_KEY, JSON.stringify(businesses));
    } catch (e) {
      console.warn('Failed to persist admin businesses:', e);
    }
  }, [businesses]);

  // Persist plans
  useEffect(() => {
    try {
      localStorage.setItem(PLANS_STORAGE_KEY, JSON.stringify(plans));
    } catch (e) {
      console.warn('Failed to persist admin plans:', e);
    }
  }, [plans]);

  // Persist payments
  useEffect(() => {
    try {
      localStorage.setItem(PAYMENTS_STORAGE_KEY, JSON.stringify(payments));
    } catch (e) {
      console.warn('Failed to persist admin payments:', e);
    }
  }, [payments]);

  // Map the current real logged-in store into the admin business registry
  const liveCurrentBusiness: RegisteredBusiness = useMemo(() => {
    const totalSales = invoices.reduce((acc, inv) => acc + (inv.totalAmount || 0), 0);
    const planId: SubscriptionPlanId = profile.subscription?.plan === 'annual' ? 'business' : 'pro';

    return {
      id: profile.id || 'biz_current_live_01',
      businessName: profile.businessName || 'میری دکان (Live Active Store)',
      ownerName: profile.ownerName || 'دوکاندار (Current User)',
      phone: profile.phone || '',
      email: profile.email || '',
      city: '',
      address: profile.address || 'مقامی دکان',
      businessType: profile.businessType || 'kiryana',
      registrationDate: profile.createdAt || new Date().toISOString(),
      lastActiveDate: new Date().toISOString(),
      status: profile.subscription?.status === 'trial' 
        ? 'trial' 
        : profile.subscription?.status === 'expired' 
        ? 'expired' 
        : 'active',
      plan: planId,
      trialEndDate: profile.subscription?.trialEndDate || '',
      renewalDate: '',
      autoRenew: true,
      totalSales,
      invoicesCount: invoices.length,
      khataCount: customers.length,
      productsCount: products.length,
      aiRequestsCount: 0,
      aiTokensUsed: 0,
      rewardPoints: profile.rewards?.points || 0,
      notes: 'یہ آپ کا موجودہ فعال کسٹمر اکاؤنٹ ہے (Real Local Tenant Data)۔',
      isDemo: false,
      isLiveCurrentStore: true
    };
  }, [profile, invoices, products, customers]);

  // Combined businesses (Live Store + Demo Businesses)
  const allBusinessesWithLive = useMemo(() => {
    return [liveCurrentBusiness, ...businesses];
  }, [liveCurrentBusiness, businesses]);

  // Filtered businesses according to toggle & search
  const visibleBusinesses = useMemo(() => {
    return allBusinessesWithLive.filter(b => {
      if (b.isDemo) return false;
      if (filterStatus !== 'all' && b.status !== filterStatus) return false;
      if (filterBusinessType !== 'all' && b.businessType !== filterBusinessType) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchesName = b.businessName.toLowerCase().includes(q);
        const matchesOwner = b.ownerName.toLowerCase().includes(q);
        const matchesPhone = b.phone.toLowerCase().includes(q);
        const matchesCity = b.city.toLowerCase().includes(q);
        return matchesName || matchesOwner || matchesPhone || matchesCity;
      }
      return true;
    });
  }, [allBusinessesWithLive, filterStatus, filterBusinessType, searchQuery]);

  // Comprehensive Admin Statistics
  const stats: AdminStats = useMemo(() => {
    const totalBusinesses = allBusinessesWithLive.length;
    const activeBusinesses = allBusinessesWithLive.filter(b => b.status === 'active').length;
    const trialUsers = allBusinessesWithLive.filter(b => b.status === 'trial').length;
    const paidSubscribers = allBusinessesWithLive.filter(b => b.status === 'active' && b.plan !== 'basic').length;
    const expiredSubscriptions = allBusinessesWithLive.filter(b => b.status === 'expired').length;
    const suspendedAccounts = allBusinessesWithLive.filter(b => b.status === 'suspended').length;
    
    // MRR Calculation
    const mrrPkr = allBusinessesWithLive.reduce((acc, b) => {
      if (b.status !== 'active') return acc;
      if (b.plan === 'pro') return acc + 700;
      if (b.plan === 'max') return acc + 1500;
      if (b.plan === 'business') return acc + 3500;
      return acc;
    }, 0);

    const totalPlatformGmvPkr = allBusinessesWithLive.reduce((acc, b) => acc + b.totalSales, 0);
    const totalAiRequests = allBusinessesWithLive.reduce((acc, b) => acc + b.aiRequestsCount, 0);
    const totalRewardCreditsIssuedPkr = referrals.reduce((acc, r) => acc + r.rewardCreditsPkr, 0);

    return {
      totalBusinesses,
      activeBusinesses,
      trialUsers,
      paidSubscribers,
      expiredSubscriptions,
      suspendedAccounts,
      newRegistrationsThisMonth: 0,
      mrrPkr,
      totalPlatformGmvPkr,
      totalAiRequests,
      totalRewardCreditsIssuedPkr,
      systemAlertsCount: expiredSubscriptions
    };
  }, [allBusinessesWithLive, referrals]);

  // Verify persisted admin session with server on mount
  useEffect(() => {
    if (!adminToken) return;
    let cancelled = false;
    fetch('/api/admin/session', {
      method: 'GET',
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${adminToken}`,
      },
    })
      .then((res) => {
        if (!res.ok && !cancelled) {
          setAdminSession(null);
          try {
            localStorage.removeItem(AUTH_STORAGE_KEY);
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {
        // Offline or network unreachable; keep cached session temporarily
      });
    return () => {
      cancelled = true;
    };
  }, [adminToken]);

  // Admin Login (Real Server Verification)
  const loginAdmin = useCallback(async (identifier: string, secret: string) => {
    const trimmedId = identifier.trim();
    const trimmedSecret = secret.trim();

    if (!trimmedId || !trimmedSecret) {
      return {
        success: false,
        message: 'برائے مہربانی ایڈمن ای میل اور پاس ورڈ/پن درج کریں۔',
      };
    }

    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: trimmedId, secret: trimmedSecret }),
      });
      const data = await res.json().catch(() => ({}));

      if (!res.ok || !data.success || !data.adminToken || !data.admin) {
        return {
          success: false,
          message:
            data.error ||
            'غلط ای میل یا سیکیورٹی اسناد! برائے مہربانی درست ایڈمن اسناد درج کریں۔',
        };
      }

      const user: AdminUser = {
        id: data.admin.id || 'adm_super_01',
        name: data.admin.name || 'Administrator',
        email: data.admin.email || trimmedId,
        phone: '0300-7860123',
        role: 'super_admin',
        lastLogin: data.admin.lastLogin || new Date().toISOString(),
      };

      const sessionObj: StoredAdminSession = {
        user,
        token: data.adminToken,
        expiresAt: data.expiresAt,
      };

      setAdminSession(sessionObj);
      try {
        localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(sessionObj));
      } catch (e) {
        console.warn('Storage error:', e);
      }

      setSystemActivities((prev) => [
        {
          id: `act_${Date.now()}`,
          type: 'admin_login',
          title: 'ایڈمن پورٹل رسائی',
          description: `${user.name} نے کامیابی سے ایڈمن پورٹل میں داخلہ لیا۔`,
          timestamp: new Date().toISOString(),
          severity: 'info',
          performedBy: user.email,
        },
        ...prev,
      ]);

      return { success: true };
    } catch {
      return {
        success: false,
        message: 'سرور سے رابطہ نہ ہو سکا۔ برائے مہربانی نیٹ ورک چیک کر کے دوبارہ کوشش کریں۔',
      };
    }
  }, []);

  // Admin Logout
  const logoutAdmin = useCallback(() => {
    const tokenSnapshot = adminToken;
    setAdminSession(null);
    setTelemetry(null);
    try {
      localStorage.removeItem(AUTH_STORAGE_KEY);
    } catch (e) {
      console.warn('Storage error:', e);
    }
    fetch('/api/admin/logout', {
      method: 'POST',
      credentials: 'include',
      headers: tokenSnapshot ? { Authorization: `Bearer ${tokenSnapshot}` } : {},
    }).catch(() => {});
  }, [adminToken]);

  // Update business status / extend trial
  const updateBusinessStatus = useCallback((
    businessId: string,
    newStatus: BusinessAccountStatus,
    newPlan?: SubscriptionPlanId,
    trialExtensionDays?: number
  ) => {
    // If updating current live store, sync with real BusinessProfile
    if (businessId === liveCurrentBusiness.id) {
      let currentTrialEnd = new Date(profile.subscription?.trialEndDate || Date.now());
      if (trialExtensionDays && trialExtensionDays > 0) {
        currentTrialEnd = new Date(currentTrialEnd.getTime() + trialExtensionDays * 86400000);
      }

      updateProfile({
        subscription: {
          ...profile.subscription,
          status: newStatus === 'active' ? 'active' : newStatus === 'trial' ? 'trial' : 'expired',
          trialEndDate: currentTrialEnd.toISOString(),
          plan: newPlan === 'business' ? 'annual' : 'monthly_700',
          pricePkr: newPlan === 'business' ? 3500 : 700
        }
      });
    }

    setBusinesses(prev => prev.map(b => {
      if (b.id !== businessId) return b;

      let newTrialEndDate = b.trialEndDate;
      if (trialExtensionDays && trialExtensionDays > 0) {
        const baseDate = new Date(b.trialEndDate).getTime() > Date.now() 
          ? new Date(b.trialEndDate) 
          : new Date();
        newTrialEndDate = new Date(baseDate.getTime() + trialExtensionDays * 86400000).toISOString();
      }

      return {
        ...b,
        status: newStatus,
        plan: newPlan || b.plan,
        trialEndDate: newTrialEndDate
      };
    }));

    // Log Activity
    setSystemActivities(prev => [
      {
        id: `act_${Date.now()}`,
        type: newStatus === 'trial' && trialExtensionDays ? 'trial_extended' : 'subscription_upgraded',
        title: trialExtensionDays ? `ٹرائل میں ${trialExtensionDays} دن کی توسیع` : `اکاؤنٹ اسٹیٹس تبدیل (${newStatus})`,
        description: `کاروبار ID ${businessId} کو اپڈیٹ کیا گیا بذریعہ ایڈمن۔`,
        businessId,
        timestamp: new Date().toISOString(),
        severity: 'success',
        performedBy: adminUser?.email || 'Admin'
      },
      ...prev
    ]);
  }, [liveCurrentBusiness.id, profile, updateProfile, adminUser]);

  // Update business notes
  const updateBusinessNotes = useCallback((businessId: string, notes: string) => {
    setBusinesses(prev => prev.map(b => b.id === businessId ? { ...b, notes } : b));
  }, []);

  // Record manual payment
  const recordManualPayment = useCallback((paymentData: Omit<PaymentRecord, 'id' | 'isDemo'>) => {
    const newRecord: PaymentRecord = {
      ...paymentData,
      id: `pay_rec_${Date.now()}`,
      isDemo: false,
      verifiedBy: adminUser?.name || 'Admin',
      date: new Date().toISOString()
    };

    setPayments(prev => [newRecord, ...prev]);

    // Also upgrade the business status to active
    updateBusinessStatus(paymentData.businessId, 'active', paymentData.planId);

    // Log to system activities
    setSystemActivities(prev => [
      {
        id: `act_${Date.now()}`,
        type: 'payment_received',
        title: `ادائیگی موصول: Rs. ${paymentData.amountPkr.toLocaleString()}`,
        description: `${paymentData.businessName} کی طرف سے ${paymentData.paymentMethod.toUpperCase()} سے فیس وصول کی گئی۔`,
        businessId: paymentData.businessId,
        businessName: paymentData.businessName,
        timestamp: new Date().toISOString(),
        severity: 'success',
        performedBy: adminUser?.email || 'Admin'
      },
      ...prev
    ]);
  }, [adminUser, updateBusinessStatus]);

  // Update Plan Pricing
  const updatePlanPricing = useCallback((planId: SubscriptionPlanId, monthlyPkr: number, annualPkr: number) => {
    setPlans(prev => prev.map(p => {
      if (p.id !== planId) return p;
      return {
        ...p,
        pricePkrMonthly: monthlyPkr,
        pricePkrAnnual: annualPkr
      };
    }));

    setSystemActivities(prev => [
      {
        id: `act_${Date.now()}`,
        type: 'plan_modified',
        title: `پلان قیمت اپڈیٹ (${planId.toUpperCase()})`,
        description: `ماہانہ فیس: Rs. ${monthlyPkr}، سالانہ فیس: Rs. ${annualPkr} مقرر کی گئی۔`,
        timestamp: new Date().toISOString(),
        severity: 'info',
        performedBy: adminUser?.email || 'Admin'
      },
      ...prev
    ]);
  }, [adminUser]);

  // Fetch Infrastructure Telemetry from backend (requires valid Admin session)
  const fetchTelemetry = useCallback(async () => {
    if (!adminToken) return;
    setIsTelemetryLoading(true);
    try {
      const bizParam = encodeURIComponent(JSON.stringify(allBusinessesWithLive.slice(0, 15)));
      const res = await fetch(`/api/admin/infrastructure-telemetry?businesses=${bizParam}`, {
        credentials: 'include',
        headers: {
          Authorization: `Bearer ${adminToken}`,
        },
      });
      if (res.status === 401) {
        setAdminSession(null);
        try {
          localStorage.removeItem(AUTH_STORAGE_KEY);
        } catch {
          // ignore
        }
        return;
      }
      if (res.ok) {
        const data = await res.json();
        if (data.telemetry) {
          setTelemetry(data.telemetry);
        }
      }
    } catch (err) {
      console.warn('[AdminContext] Telemetry fetch error:', err);
    } finally {
      setIsTelemetryLoading(false);
    }
  }, [allBusinessesWithLive, adminToken]);

  // Auto-fetch telemetry periodically while admin is authenticated
  useEffect(() => {
    if (!isAdminAuthenticated || !adminToken) return;
    fetchTelemetry();
    const interval = setInterval(fetchTelemetry, 25000);
    return () => clearInterval(interval);
  }, [fetchTelemetry, isAdminAuthenticated, adminToken]);

  // Query Admin Munshi
  const queryAdminMunshi = useCallback(async (
    message: string,
    language?: string
  ): Promise<AdminMunshiMessage | null> => {
    const userMsg: AdminMunshiMessage = {
      id: `msg_user_${Date.now()}`,
      sender: 'admin',
      text: message,
      timestamp: new Date().toISOString(),
    };

    setAdminMunshiMessages(prev => [...prev, userMsg]);

    try {
      const res = await fetch('/api/admin/munshi-chat', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify({
          message,
          language: language || profile.preferredLanguage || 'ur',
          businesses: allBusinessesWithLive.slice(0, 10),
        }),
      });

      if (!res.ok) {
        throw new Error('Admin Munshi query failed');
      }

      const data = await res.json();
      const munshiMsg: AdminMunshiMessage = {
        id: `msg_munshi_${Date.now()}`,
        sender: 'admin_munshi',
        text: data.reply || 'معلومات موصول نہیں ہو سکیں۔',
        speechText: data.speechSynthesisText || data.reply,
        timestamp: new Date().toISOString(),
        actionRoute: data.actionRoute,
        referencedMetrics: data.referencedMetrics,
      };

      setAdminMunshiMessages(prev => [...prev, munshiMsg]);
      return munshiMsg;
    } catch {
      const errMsg: AdminMunshiMessage = {
        id: `msg_err_${Date.now()}`,
        sender: 'admin_munshi',
        text: 'نیٹ ورک یا سرور میں مسئلہ پیش آیا ہے۔ برائے مہربانی دوبارہ کوشش کریں۔',
        timestamp: new Date().toISOString(),
      };
      setAdminMunshiMessages(prev => [...prev, errMsg]);
      return errMsg;
    }
  }, [profile.preferredLanguage, allBusinessesWithLive, adminToken]);

  const clearAdminMunshiChat = useCallback(() => {
    setAdminMunshiMessages([
      {
        id: `munshi_${Date.now()}`,
        sender: 'admin_munshi',
        text: 'چیٹ ری سیٹ کر دی گئی ہے۔ آپ مجھ سے ایڈمن ڈیش بورڈ، Cloudflare Workers، D1، R2، Workers AI یا ریونیو کے بارے میں کوئی بھی سوال پوچھ سکتے ہیں۔',
        speechText: 'چیٹ ری سیٹ ہو گئی۔ آپ کوئی بھی سوال پوچھ سکتے ہیں۔',
        timestamp: new Date().toISOString(),
      }
    ]);
  }, []);

  const value = {
    isAdminAuthenticated,
    adminUser,
    loginAdmin,
    logoutAdmin,
    businesses: visibleBusinesses,
    allBusinessesWithLive,
    plans,
    payments,
    referrals,
    aiUsage,
    systemActivities,
    stats,
    telemetry,
    fetchTelemetry,
    isTelemetryLoading,
    adminMunshiMessages,
    queryAdminMunshi,
    clearAdminMunshiChat,
    selectedBusinessId,
    setSelectedBusinessId,
    updateBusinessStatus,
    updateBusinessNotes,
    recordManualPayment,
    updatePlanPricing,
    filterBusinessType,
    setFilterBusinessType,
    filterStatus,
    setFilterStatus,
    searchQuery,
    setSearchQuery,
  };

  return (
    <AdminContext.Provider value={value}>
      {children}
    </AdminContext.Provider>
  );
};

export const useAdmin = () => {
  const context = useContext(AdminContext);
  if (!context) {
    throw new Error('useAdmin must be used within an AdminProvider');
  }
  return context;
};
